import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  API_BASE_DEFAULT,
  ASSET_CLASS,
  DEFAULT_CONFIG,
  FILL_RELAX_START_ISO,
  FX_UNIVERSE,
  KRAKEN_API_DEFAULT,
} from './config.mjs';
import {
  baseQtyToUsdNotional,
  calcFxPnlUsd,
  fetchKrakenOhlc,
  fetchKrakenTickers,
  formatIncrementString,
  getFxDomainInSession,
  getFxMarketSchedule,
  getPairConfig,
  isFxSymbol,
  roundQtyToIncrement,
} from './market-data.mjs';
import { checkFxOrderRisk, recordClosedTradeOutcome, updateDailyBreaker } from './risk.mjs';
import {
  acquireLock,
  allocateClientOrderId,
  loadState,
  reconcileOrdersFromHistory,
  saveState,
  writeHeartbeat,
} from './state.mjs';
import { evaluateFxExit, evaluateFxSignal } from './strategy.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;

function requiredEnv(...names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function venueJson(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(25_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`Venue HTTP ${res.status} ${path}: ${text.slice(0, 400)}`);
    err.status = res.status;
    throw err;
  }
  return JSON.parse(text);
}

export async function fetchAllVenueOrders(baseUrl, apiKey, maxPages = 50) {
  const all = [];
  const seen = new Set();
  let cursor = null;
  for (let page = 0; page < maxPages; page += 1) {
    const qs = cursor
      ? `/v1/orders?limit=100&cursor=${encodeURIComponent(cursor)}`
      : '/v1/orders?limit=100';
    const doc = await venueJson(baseUrl, apiKey, qs);
    if (!doc || !Array.isArray(doc.items)) {
      throw new Error(`Malformed /v1/orders response on page ${page}`);
    }
    let added = 0;
    for (const item of doc.items) {
      const key = item?.id ?? item?.client_order_id;
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      all.push(item);
      added += 1;
    }
    if (!doc.has_more) return all;
    if (added === 0) {
      throw new Error(`/v1/orders returned has_more=true with 0 new orders after ${all.length} orders`);
    }
    cursor = doc.next_cursor ?? doc.cursor ?? null;
    if (!cursor) {
      throw new Error(`/v1/orders returned has_more=true without next_cursor after ${all.length} orders`);
    }
  }
  throw new Error(`/v1/orders exceeded pagination limit (${maxPages * 100} orders)`);
}

function logEvent(level, msg, fields = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields }));
}

function buildInstrumentMap(items) {
  const map = new Map();
  for (const item of items) {
    if (item?.asset_class !== ASSET_CLASS || !isFxSymbol(item?.symbol)) continue;
    const active = item.status == null ? true : item.status === 'active';
    map.set(item.symbol, {
      symbol: item.symbol,
      tradable: item.tradable === true && active && item.close_only !== true,
      minQty: Number(item.min_qty ?? 1),
      qtyIncrement: Number(item.qty_increment ?? 1),
      priceIncrement: Number(item.price_increment ?? 0.00001),
    });
  }
  return map;
}

/**
 * Reconciles async/previous-tick closes against filled venue orders to feed real net PnL into the 3-loss 4h breaker.
 */
function reconcilePendingCloses(state, livePosMap, ordersByClientId, refSpots, nowMs, config) {
  for (const [sym, meta] of Object.entries(state.pendingCloses)) {
    const stillOpen = livePosMap.has(sym);
    const ord = meta.clientOrderId ? ordersByClientId.get(meta.clientOrderId) : null;
    const status = String(ord?.status ?? '').toLowerCase();
    const orderTerminal = status === 'filled' || status === 'canceled' || status === 'expired' || status === 'rejected';
    if (!orderTerminal) {
      if (!stillOpen) {
        meta.missingRetries = (meta.missingRetries ?? 0) + 1;
        if (meta.missingRetries < 3) continue; // Wait briefly for /v1/orders to catch up with /v1/positions.
      } else {
        continue;
      }
    }

    const filledQty = Number(ord?.filled_qty ?? 0);
    if (filledQty > 0) {
      const spec = getPairConfig(sym);
      const fillPx = Number(ord?.avg_fill_price ?? ord?.filled_avg_price ?? 0);
      const fees = Number(ord?.fees ?? 0);
      let realized = NaN;
      if (spec && fillPx > 0 && meta.entryPrice > 0) {
        const signedQty = meta.side > 0 ? filledQty : -filledQty;
        const gross = calcFxPnlUsd(spec, signedQty, meta.entryPrice, fillPx, refSpots);
        realized = Number.isFinite(gross) ? gross - (Number.isFinite(fees) ? fees : 0) : NaN;
      }
      recordClosedTradeOutcome(state, realized, nowMs, config);
      const coolMs = meta.isStop ? config.stopCooldownMs : meta.cooldownMs;
      state.pairCooldownUntil[sym] = nowMs + coolMs;
      logEvent('info', 'close_reconciled', {
        symbol: sym,
        client_order_id: meta.clientOrderId,
        filled_qty: filledQty,
        fill_px: fillPx || null,
        fees,
        realized_usd: Number.isFinite(realized) ? Number(realized.toFixed(2)) : null,
        consecutive_losses: state.consecutiveLosses,
      });
    }
    delete state.pendingCloses[sym];
  }
}

async function submitFxOrder({
  baseUrl,
  apiKey,
  state,
  statePath,
  commit8,
  symbol,
  side,
  qty,
  qtyTextOverride = null,
  qtyIncrement,
  reason,
  dryRun,
  nowMs,
  metadata = {},
}) {
  let qtyStr;
  let safeQty;
  if (qtyTextOverride) {
    qtyStr = qtyTextOverride;
    safeQty = Math.abs(Number(qtyTextOverride));
  } else {
    safeQty = roundQtyToIncrement(qty, qtyIncrement);
    qtyStr = formatIncrementString(safeQty, qtyIncrement);
  }
  if (!(safeQty > 0)) return { submitted: false, error: new Error('rounded_qty_zero'), filledQty: 0 };

  if (dryRun) {
    logEvent('info', 'dry_run_order_skipped', { symbol, side, qty: qtyStr, reason, ...metadata });
    return { submitted: false, dryRun: true, filledQty: 0, plannedQty: safeQty };
  }

  const clientOrderId = allocateClientOrderId(state, commit8, statePath);
  state.lastOrderAtMs = nowMs;
  saveState(statePath, state);

  try {
    // predicted.gg FX contract requires time_in_force: "gtc".
    const accepted = await venueJson(baseUrl, apiKey, '/v1/orders', {
      method: 'POST',
      body: JSON.stringify({
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side,
        type: 'market',
        qty: qtyStr,
        time_in_force: 'gtc',
      }),
    });
    const order = accepted?.order ?? accepted;
    const filledQty = Number(order?.filled_qty ?? 0);
    state.recentOrders.push({
      ts: new Date(nowMs).toISOString(),
      client_order_id: clientOrderId,
      order_id: order?.id ?? null,
      symbol,
      side,
      qty: qtyStr,
      filled_qty: String(order?.filled_qty ?? '0'),
      status: String(order?.status ?? 'unknown'),
      reason,
      ...metadata,
    });
    if (state.recentOrders.length > 60) state.recentOrders = state.recentOrders.slice(-60);
    if (filledQty > 0) state.windowFills = (Number(state.windowFills) || 0) + 1;
    saveState(statePath, state);
    logEvent('info', 'order_accepted', {
      client_order_id: clientOrderId,
      order_id: order?.id ?? null,
      symbol,
      side,
      qty: qtyStr,
      filled_qty: String(order?.filled_qty ?? '0'),
      status: String(order?.status ?? 'unknown'),
      reason,
      ...metadata,
    });
    return { submitted: true, order, filledQty, plannedQty: safeQty, clientOrderId };
  } catch (err) {
    state.recentOrders.push({
      ts: new Date(nowMs).toISOString(),
      client_order_id: clientOrderId,
      symbol,
      side,
      qty: qtyStr,
      status: 'error',
      error: err instanceof Error ? err.message.slice(0, 200) : String(err),
      reason,
    });
    if (state.recentOrders.length > 60) state.recentOrders = state.recentOrders.slice(-60);
    saveState(statePath, state);
    logEvent('warn', 'order_failed', {
      client_order_id: clientOrderId,
      symbol,
      side,
      qty: qtyStr,
      reason,
      error: err instanceof Error ? err.message : String(err),
    });
    return { submitted: false, error: err, filledQty: 0, plannedQty: safeQty, clientOrderId };
  }
}

export async function runTick({
  baseUrl,
  apiKey,
  krakenBase,
  commit8,
  state,
  statePath,
  heartbeatPath,
  config = DEFAULT_CONFIG,
  dryRun = false,
  tickCount = 1,
}) {
  const fetchStartMs = Date.now();
  const [account, positionsDoc, venueOrders, instDoc] = await Promise.all([
    venueJson(baseUrl, apiKey, '/v1/account'),
    venueJson(baseUrl, apiKey, '/v1/positions'),
    fetchAllVenueOrders(baseUrl, apiKey),
    venueJson(baseUrl, apiKey, '/v1/instruments?asset_class=fx&limit=100'),
  ]);

  const nowMs = Date.now();
  const equityUsd = Number(account?.equity ?? 0);
  if (!(equityUsd > 0)) throw new Error(`Invalid account equity: ${account?.equity}`);

  const instMap = buildInstrumentMap(Array.isArray(instDoc?.items) ? instDoc.items : []);
  const { pendingOrders, ordersByClientId } = reconcileOrdersFromHistory(state, venueOrders);

  if (state.outOfClassFills > 0) {
    logEvent('error', 'OUT_OF_CLASS_FILL_ALERT', { outOfClassFills: state.outOfClassFills });
  }

  const rawPositions = Array.isArray(positionsDoc?.items) ? positionsDoc.items : [];
  const livePosMap = new Map();
  for (const pos of rawPositions) {
    if (pos?.asset_class !== ASSET_CLASS || !isFxSymbol(pos?.symbol)) continue;
    const qty = Number(pos?.qty ?? 0);
    if (Math.abs(qty) <= 1e-12) continue;
    livePosMap.set(pos.symbol, pos);
  }
  for (const sym of Object.keys(state.positions)) {
    if (!livePosMap.has(sym)) delete state.positions[sym];
  }
  for (const [sym, pos] of livePosMap.entries()) {
    const existing = state.positions[sym] ?? {};
    const qty = Number(pos.qty);
    const avg = Number(pos.avg_cost ?? 0);
    const rawQtyStr = String(pos.qty ?? '').replace(/^-/, '');
    state.positions[sym] = {
      symbol: sym,
      qty,
      qtyText: rawQtyStr,
      side: qty > 0 ? 1 : -1,
      entryPrice: avg > 0 ? avg : (Number(existing.entryPrice) > 0 ? Number(existing.entryPrice) : Number(pos.mark_price ?? 0)),
      openedAtMs: Number(existing.openedAtMs ?? nowMs),
      rationale: existing.rationale ?? 'reconciled_from_venue',
    };
  }

  const tickers = await fetchKrakenTickers({
    apiBase: krakenBase,
    pairs: FX_UNIVERSE.map((p) => p.pair),
  });
  const refSpots = {
    'EUR-USD': tickers.get('EUR-USD.KRAKEN')?.mid ?? 0,
    'GBP-USD': tickers.get('GBP-USD.KRAKEN')?.mid ?? 0,
    'USD-JPY': tickers.get('USD-JPY.MASSIVE_FX')?.mid ?? 0,
  };

  // Reconcile any async/prior-tick closes before checking breakers.
  reconcilePendingCloses(state, livePosMap, ordersByClientId, refSpots, nowMs, config);

  // Track unchanged quote durations to catch silently frozen feeds behind HTTP Date headers.
  for (const [sym, tk] of tickers.entries()) {
    const prev = state.lastQuoteSnapshot[sym];
    if (prev && prev.bid === tk.bid && prev.ask === tk.ask) {
      tk.unchangedForMs = Math.max(0, nowMs - prev.changedAtMs);
    } else {
      state.lastQuoteSnapshot[sym] = { bid: tk.bid, ask: tk.ask, changedAtMs: nowMs };
      tk.unchangedForMs = 0;
    }
  }

  // Direction-aware worst-case gross & per-pair exposure (closing orders don't double-count).
  let exposureIncomplete = false;
  let totalGrossNotionalUsd = 0;
  const pairNotionalUsd = new Map();
  const pendingBuyQty = new Map();
  const pendingSellQty = new Map();
  const pendingSymbols = new Set();

  for (const p of pendingOrders) {
    pendingSymbols.add(p.symbol);
    if (p.remainingNotionalUsd > 0) {
      totalGrossNotionalUsd += p.remainingNotionalUsd;
      pairNotionalUsd.set(p.symbol, (pairNotionalUsd.get(p.symbol) ?? 0) + p.remainingNotionalUsd);
    } else if (p.side === 'buy') {
      pendingBuyQty.set(p.symbol, (pendingBuyQty.get(p.symbol) ?? 0) + p.remainingQty);
    } else if (p.side === 'sell') {
      pendingSellQty.set(p.symbol, (pendingSellQty.get(p.symbol) ?? 0) + p.remainingQty);
    } else {
      exposureIncomplete = true;
    }
  }

  const allSymbols = new Set([...livePosMap.keys(), ...pendingBuyQty.keys(), ...pendingSellQty.keys()]);
  for (const sym of allSymbols) {
    const pos = livePosMap.get(sym);
    const posQty = pos ? Number(pos.qty) : 0;
    const buyQ = pendingBuyQty.get(sym) ?? 0;
    const sellQ = pendingSellQty.get(sym) ?? 0;
    const worstQty = Math.max(Math.abs(posQty), Math.abs(posQty + buyQ), Math.abs(posQty - sellQ));
    const spec = getPairConfig(sym);
    const tk = tickers.get(sym);
    const spot = tk?.mid ?? Number(pos?.mark_price ?? 0);
    let usd = spec ? baseQtyToUsdNotional(spec, worstQty, spot, refSpots) : NaN;
    if (!Number.isFinite(usd) && pos && worstQty <= Math.abs(posQty) + 1e-9) {
      const mv = Math.abs(Number(pos.market_value ?? 0));
      if (Number.isFinite(mv) && mv > 0) usd = mv;
    }
    if (!Number.isFinite(usd)) {
      exposureIncomplete = true;
      continue;
    }
    const prevNotional = pairNotionalUsd.get(sym) ?? 0;
    const nextPair = prevNotional + usd;
    pairNotionalUsd.set(sym, nextPair);
    totalGrossNotionalUsd += usd;
  }

  const schedule = getFxMarketSchedule(nowMs);
  const fxDomain = getFxDomainInSession(account);
  if (fxDomain === null) {
    logEvent('warn', 'fx_domain_missing_fallback_to_calendar', {});
  }
  const effectiveSchedule = fxDomain === false
    ? { canOpen: false, canClose: false, mustFlatten: schedule.mustFlatten, reason: `domain_closed(${schedule.reason})` }
    : schedule;

  let breaker = updateDailyBreaker(state, equityUsd, nowMs, config);
  const mode = state.windowFills < config.minTargetFills
    ? (nowMs >= Date.parse(FILL_RELAX_START_ISO) ? 'relaxed' : 'bootstrap')
    : 'standard';

  const signals = new Map();
  for (const spec of FX_UNIVERSE) {
    try {
      const [c15, c1h, c4h] = await Promise.all([
        fetchKrakenOhlc({ apiBase: krakenBase, pair: spec.pair, intervalMin: 15, nowMs, cacheTtlMs: config.ohlcCacheTtl15mMs }),
        fetchKrakenOhlc({ apiBase: krakenBase, pair: spec.pair, intervalMin: 60, nowMs, cacheTtlMs: config.ohlcCacheTtl1hMs }),
        fetchKrakenOhlc({ apiBase: krakenBase, pair: spec.pair, intervalMin: 240, nowMs, cacheTtlMs: config.ohlcCacheTtl4hMs }),
      ]);
      signals.set(spec.symbol, evaluateFxSignal({ candles15m: c15, candles1h: c1h, candles4h: c4h, config, mode }));
    } catch (err) {
      logEvent('warn', 'ohlc_failed', { symbol: spec.symbol, error: String(err?.message ?? err) });
    }
  }

  // 1. EXITS FIRST (allows mustFlatten even if spec/ticker is absent, using exact venue pos.qtyText).
  let ordersSentThisTick = 0;
  for (const [sym, pos] of Object.entries(state.positions)) {
    if (pendingSymbols.has(sym)) continue;
    const spec = getPairConfig(sym);
    const tk = tickers.get(sym);
    const markPx = tk ? (pos.side > 0 ? tk.bid : tk.ask) : Number(livePosMap.get(sym)?.mark_price ?? 0);
    const sig = signals.get(sym) ?? { direction: 0 };
    const unrealUsd = spec && markPx > 0 ? calcFxPnlUsd(spec, pos.qty, pos.entryPrice, markPx, refSpots) : NaN;
    const exitDec = evaluateFxExit({
      position: pos,
      markPrice: markPx,
      unrealizedPnlUsd: unrealUsd,
      equityUsd,
      signalDirection: sig.direction,
      mustFlatten: effectiveSchedule.mustFlatten,
      config,
    });
    if (!exitDec.shouldClose) continue;

    const check = checkFxOrderRisk({
      symbol: sym,
      assetClass: ASSET_CLASS,
      side: pos.side > 0 ? 'sell' : 'buy',
      qty: Math.abs(pos.qty),
      spot: tk?.mid ?? markPx,
      refSpots,
      equityUsd,
      isReducing: true,
      schedule: effectiveSchedule,
      nowMs: Date.now(),
      config,
    });
    if (!check.allowed) {
      logEvent('info', 'exit_blocked', { symbol: sym, reason: exitDec.reason, gate: check.reason });
      continue;
    }

    const inst = instMap.get(sym);
    const res = await submitFxOrder({
      baseUrl,
      apiKey,
      state,
      statePath,
      commit8,
      symbol: sym,
      side: pos.side > 0 ? 'sell' : 'buy',
      qty: Math.abs(pos.qty),
      qtyTextOverride: pos.qtyText || null,
      qtyIncrement: inst?.qtyIncrement ?? (sym.endsWith('.MASSIVE_FX') ? 1 : 0.00000001),
      reason: exitDec.reason,
      dryRun,
      nowMs: Date.now(),
      metadata: { mark_px: markPx || null, unrealized_usd: Number.isFinite(unrealUsd) ? Number(unrealUsd.toFixed(2)) : null },
    });
    if (res.dryRun || res.submitted) {
      ordersSentThisTick += 1;
      pendingSymbols.add(sym);
      if (!res.dryRun) {
        const coolMs = exitDec.isStop ? config.stopCooldownMs : (mode === 'standard' ? config.pairCooldownMs : config.bootstrapCooldownMs);
        state.pendingCloses[sym] = {
          clientOrderId: res.clientOrderId,
          entryPrice: pos.entryPrice,
          side: pos.side,
          isStop: exitDec.isStop,
          cooldownMs: coolMs,
        };
        saveState(statePath, state);
      }
    }
  }

  breaker = updateDailyBreaker(state, equityUsd, Date.now(), config);

  // 2. ENTRIES (at most 1 per tick; halted if outOfClassFills > 0 or exposureIncomplete).
  let effectiveOpenPairs = new Set([...livePosMap.keys(), ...pendingSymbols]).size;
  if (effectiveSchedule.canOpen && !state.dailyHalted && state.outOfClassFills === 0 && !exposureIncomplete) {
    for (const spec of FX_UNIVERSE) {
      if (ordersSentThisTick >= 1) break;
      if (!dryRun && state.lastOrderAtMs > 0 && Date.now() - state.lastOrderAtMs < config.minOrderIntervalMs) break;
      if (livePosMap.has(spec.symbol) || pendingSymbols.has(spec.symbol)) continue;
      if (effectiveOpenPairs >= config.maxOpenPairs) break;

      const inst = instMap.get(spec.symbol);
      if (!inst || !inst.tradable) continue;
      const sig = signals.get(spec.symbol);
      const tk = tickers.get(spec.symbol);
      if (!sig || sig.direction === 0 || !tk) continue;

      const targetFrac = mode === 'standard' ? config.maxOrderNotionalFrac : config.bootstrapOrderNotionalFrac;
      const targetUsd = Math.min(
        equityUsd * targetFrac,
        equityUsd * config.maxPairNotionalFrac,
        Math.max(0, equityUsd * config.maxGrossNotionalFrac - totalGrossNotionalUsd),
      );
      const unitUsd = baseQtyToUsdNotional(spec, 1, tk.mid, refSpots);
      if (!(unitUsd > 0) || !(targetUsd > 0)) continue;
      const qty = roundQtyToIncrement(targetUsd / unitUsd, inst.qtyIncrement);
      if (!(qty >= inst.minQty)) continue;

      const side = sig.direction > 0 ? 'buy' : 'sell';
      // Combine HTTP Date skew check + unchanged-quote freeze detection (Kraken Ticker omits per-pair timestamp).
      const quoteAgeMs = Number.isFinite(tk.clockSkewMs)
        ? (tk.clockSkewMs < -60_000 ? tk.clockSkewMs : Math.max(tk.clockSkewMs, tk.unchangedForMs ?? 0))
        : Infinity;
      const check = checkFxOrderRisk({
        symbol: spec.symbol,
        assetClass: ASSET_CLASS,
        side,
        qty,
        spot: tk.mid,
        refSpots,
        equityUsd,
        existingPairNotionalUsd: pairNotionalUsd.get(spec.symbol) ?? 0,
        totalGrossNotionalUsd,
        exposureIncomplete,
        openPairsCount: effectiveOpenPairs,
        isReducing: false,
        spreadPct: tk.spreadPct,
        quoteAgeMs,
        dailyHalted: state.dailyHalted,
        globalCooldownUntilMs: state.globalCooldownUntilMs,
        pairCooldownUntilMs: state.pairCooldownUntil[spec.symbol] ?? 0,
        schedule: effectiveSchedule,
        instrumentTradable: inst.tradable,
        nowMs: Date.now(),
        config,
      });
      if (!check.allowed) {
        logEvent('info', 'entry_blocked', { symbol: spec.symbol, reason: check.reason });
        continue;
      }

      const res = await submitFxOrder({
        baseUrl,
        apiKey,
        state,
        statePath,
        commit8,
        symbol: spec.symbol,
        side,
        qty,
        qtyIncrement: inst.qtyIncrement,
        reason: `${sig.rationale}:${check.reason}`,
        dryRun,
        nowMs: Date.now(),
        metadata: {
          notional_usd: Number(check.orderUsd.toFixed(2)),
          spread_bps: Number((tk.spreadPct * 10000).toFixed(2)),
          spot: tk.mid,
        },
      });
      if (res.dryRun || res.submitted) {
        ordersSentThisTick += 1;
        effectiveOpenPairs += 1;
        totalGrossNotionalUsd += check.orderUsd;
        pendingSymbols.add(spec.symbol);
      }
    }
  }

  const hb = {
    timestamp: new Date().toISOString(),
    durationMs: Date.now() - fetchStartMs,
    tick: tickCount,
    status: 'ok',
    dryRun,
    commit8,
    equityUsd: Number(equityUsd.toFixed(2)),
    dayStartEquityUsd: Number(state.dayStartEquityUsd.toFixed(2)),
    fxDay: state.fxDay,
    dailyReturnPct: Number((breaker.dayRet * 100).toFixed(4)),
    dailyHalted: state.dailyHalted,
    consecutiveLosses: state.consecutiveLosses,
    globalCooldownActive: Date.now() < (state.globalCooldownUntilMs || 0),
    exposureIncomplete,
    outOfClassFills: state.outOfClassFills,
    schedule: effectiveSchedule,
    fxDomain,
    mode,
    openPairs: livePosMap.size,
    pendingOrdersCount: pendingOrders.length,
    totalGrossNotionalUsd: Number(totalGrossNotionalUsd.toFixed(2)),
    grossLeverage: Number((totalGrossNotionalUsd / equityUsd).toFixed(4)),
    orderCounter: state.orderCounter,
    windowFills: state.windowFills,
    taggedAccepted: state.taggedAccepted,
    totalAccepted: state.totalAccepted,
    signals: Object.fromEntries([...signals.entries()].map(([k, v]) => [k, { d: v.direction, r: v.rationale }])),
  };
  writeHeartbeat(heartbeatPath, hb);
  saveState(statePath, state);
  logEvent('info', 'tick_complete', hb);
  return hb;
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || API_BASE_DEFAULT).trim();
  const krakenBase = (process.env.KRAKEN_API_URL || KRAKEN_API_DEFAULT).trim();
  const apiKey = requiredEnv('CT_API_KEY');
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!COMMIT8_RE.test(commit8)) throw new Error(`RACE_COMMIT8 must be 8 hex chars: ${commit8}`);

  const statePath = resolve(process.env.STATE_PATH || './state/bot-state.json');
  const heartbeatPath = resolve(process.env.HEARTBEAT_PATH || './state/heartbeat.json');
  const lockPath = resolve(process.env.LOCK_PATH || './state/bot.lock');
  const pollSec = Math.max(15, Number(process.env.POLL_INTERVAL_SEC || DEFAULT_CONFIG.pollIntervalSec));
  const dryRun = process.env.DRY_RUN === '1';
  const once = process.env.ONCE === '1';

  const releaseLock = acquireLock(lockPath);
  let shuttingDown = false;
  let wakeup = null;
  const onSignal = () => {
    shuttingDown = true;
    if (wakeup) wakeup();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.on('exit', () => releaseLock());

  const state = loadState(statePath, commit8);
  let tickCount = 0;
  let backoffSec = 0;

  while (!shuttingDown) {
    tickCount += 1;
    try {
      await runTick({
        baseUrl,
        apiKey,
        krakenBase,
        commit8,
        state,
        statePath,
        heartbeatPath,
        config: DEFAULT_CONFIG,
        dryRun,
        tickCount,
      });
      backoffSec = 0;
    } catch (err) {
      backoffSec = backoffSec === 0 ? 30 : Math.min(300, backoffSec * 2);
      logEvent('error', 'tick_error', { tick: tickCount, backoffSec, error: String(err?.message ?? err) });
      try {
        writeHeartbeat(heartbeatPath, {
          timestamp: new Date().toISOString(),
          tick: tickCount,
          status: 'error',
          commit8,
          error: String(err?.message ?? err).slice(0, 200),
        });
      } catch { /* ignore */ }
    }
    if (once || shuttingDown) break;
    await new Promise((res) => {
      const t = setTimeout(res, (backoffSec > 0 ? backoffSec : pollSec) * 1000);
      wakeup = () => { clearTimeout(t); res(); };
    });
    wakeup = null;
  }
  releaseLock();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
