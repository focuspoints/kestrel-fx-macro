import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_CONFIG, FX_UNIVERSE } from './config.mjs';
import {
  baseQtyToUsdNotional,
  calcFxPnlUsd,
  fetchKrakenOhlc,
  formatNyParts,
  getFxTradingDay,
} from './market-data.mjs';
import { recordClosedTradeOutcome } from './risk.mjs';
import { calcMaxDrawdown, calcMppm, evaluateFxExit, evaluateFxSignal } from './strategy.mjs';

const INITIAL_EQUITY = 100_000;

export function buildCloseToCloseReturns(dailyCloseMap, startEquity) {
  const days = [...dailyCloseMap.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const rets = [];
  let prev = startEquity;
  for (const [, eq] of days) {
    if (prev > 0) rets.push((eq - prev) / prev);
    prev = eq;
  }
  return rets;
}

function isHistoricalFxOpen(tsMs) {
  const ny = formatNyParts(tsMs);
  if (ny.weekday === 'Sat') return false;
  if (ny.weekday === 'Fri' && ny.minutesOfDay >= 16 * 60 + 55) return false;
  if (ny.weekday === 'Sun' && ny.minutesOfDay < 17 * 60 + 15) return false;
  if (ny.minutesOfDay >= 16 * 60 + 55 && ny.minutesOfDay < 17 * 60 + 15) return false;
  return true;
}

function simulateFx({
  data,
  startMs,
  endMs,
  config,
  oneWayCostBps = 2.0,
  dailyFinancingBps = 0.45,
  useWickStops = false,
  spreadMultiplier = 1.0,
}) {
  const tsSet = new Set();
  for (const item of data) {
    for (const b of item.bars1h) {
      if (b.closeMs >= startMs && b.closeMs <= endMs) tsSet.add(b.closeMs);
    }
  }
  const timeline = [...tsSet].sort((a, b) => a - b);
  let equity = INITIAL_EQUITY;
  let realizedEquity = INITIAL_EQUITY;
  let totalCostsUsd = 0;
  let totalFinancingUsd = 0;
  let fills = 0;
  let closedTrades = 0;
  let wins = 0;
  const open = new Map();
  const pairCooldown = new Map();
  const state = { consecutiveLosses: 0, globalCooldownUntilMs: 0 };
  const dailyClose = new Map();
  const equityCurve = [INITIAL_EQUITY];
  let curFxDay = '';
  let dayStartEq = INITIAL_EQUITY;
  let dailyHalted = false;
  let lastFinancingDay = '';
  const lastSeenSpots = {};

  const idx1h = data.map((d) => new Map(d.bars1h.map((b, i) => [b.closeMs, i])));

  function updateAndGetCausalRefSpots(tsMs) {
    // Strictly causal carry-forward (ZERO look-ahead bias!).
    for (let i = 0; i < data.length; i += 1) {
      const bi = idx1h[i].get(tsMs);
      if (bi == null) continue;
      const sym = data[i].spec.symbol;
      const px = data[i].bars1h[bi].close;
      if (sym === 'EUR-USD.KRAKEN') lastSeenSpots['EUR-USD'] = px;
      if (sym === 'GBP-USD.KRAKEN') lastSeenSpots['GBP-USD'] = px;
      if (sym === 'USD-JPY.MASSIVE_FX') lastSeenSpots['USD-JPY'] = px;
    }
    return lastSeenSpots;
  }

  function markTotalEquity(tsMs, refSpots) {
    let unreal = 0;
    for (const pos of open.values()) {
      const bi = idx1h[pos.dIdx].get(tsMs);
      const px = bi != null ? data[pos.dIdx].bars1h[bi].close : pos.lastPrice;
      pos.lastPrice = px;
      const pnl = calcFxPnlUsd(pos.spec, pos.qty, pos.entryPrice, px, refSpots);
      if (Number.isFinite(pnl)) unreal += pnl;
    }
    return realizedEquity + unreal;
  }

  for (const tsMs of timeline) {
    const fxDay = getFxTradingDay(tsMs);
    const refSpots = updateAndGetCausalRefSpots(tsMs);
    equity = markTotalEquity(tsMs, refSpots);

    if (fxDay !== curFxDay) {
      curFxDay = fxDay;
      dayStartEq = equity;
      dailyHalted = false;
    }
    if ((equity - dayStartEq) / dayStartEq <= -config.dailyLossHaltFrac) dailyHalted = true;

    const ny = formatNyParts(tsMs);
    // Overnight financing once per weekday rollover at 17:00 ET (Sun/Mon/Tue/Wed/Thu = 7x/week: 3x Wed, 3x Thu for USD-CAD).
    const isRolloverDay = ny.weekday === 'Sun' || ny.weekday === 'Mon' || ny.weekday === 'Tue' || ny.weekday === 'Wed' || ny.weekday === 'Thu';
    if (isRolloverDay && ny.minutesOfDay >= 17 * 60 && lastFinancingDay !== fxDay) {
      lastFinancingDay = fxDay;
      for (const pos of open.values()) {
        const mult = pos.spec.isUsdCAD
          ? (ny.weekday === 'Thu' ? 3 : 1)
          : (ny.weekday === 'Wed' ? 3 : 1);
        const notional = baseQtyToUsdNotional(pos.spec, pos.qty, pos.lastPrice, refSpots);
        if (Number.isFinite(notional) && notional > 0) {
          const fin = notional * (dailyFinancingBps / 10000) * mult;
          realizedEquity -= fin;
          totalFinancingUsd += fin;
        }
      }
    }

    const marketOpen = isHistoricalFxOpen(tsMs);
    const mode = fills < config.minTargetFills ? 'bootstrap' : 'standard';
    const slip = (oneWayCostBps * spreadMultiplier) / 10000;

    if (marketOpen) {
      // 1. Exits (in wick mode, test ONLY stop-loss against adverse wick; TP/flip use close).
      for (const [sym, pos] of [...open.entries()]) {
        const bi = idx1h[pos.dIdx].get(tsMs);
        if (bi == null) continue;
        const item = data[pos.dIdx];
        const bar = item.bars1h[bi];
        const bars1hSlice = item.bars1h.slice(Math.max(0, bi - 120), bi + 1);
        const bars4hSlice = item.bars4h.filter((b) => b.closeMs <= tsMs).slice(-120);
        const sig = evaluateFxSignal({ candles15m: bars1hSlice, candles1h: bars1hSlice, candles4h: bars4hSlice, config, mode });

        let dec = evaluateFxExit({
          position: pos,
          markPrice: bar.close,
          unrealizedPnlUsd: calcFxPnlUsd(pos.spec, pos.qty, pos.entryPrice, bar.close, refSpots),
          equityUsd: equity,
          signalDirection: sig.direction,
          mustFlatten: false,
          config,
        });
        let execMid = bar.close;
        if (useWickStops) {
          const wickPx = pos.side > 0 ? bar.low : bar.high;
          const wickDec = evaluateFxExit({
            position: pos,
            markPrice: wickPx,
            unrealizedPnlUsd: calcFxPnlUsd(pos.spec, pos.qty, pos.entryPrice, wickPx, refSpots),
            equityUsd: equity,
            signalDirection: 0,
            mustFlatten: false,
            config,
          });
          if (wickDec.isStop) {
            dec = wickDec;
            execMid = wickPx;
          }
        }
        if (!dec.shouldClose) continue;

        // Apply half-spread + slippage ONCE via exitPx (no double-counted costUsd subtraction!).
        const exitPx = pos.side > 0 ? execMid * (1 - slip) : execMid * (1 + slip);
        const pnlNetUsd = calcFxPnlUsd(pos.spec, pos.qty, pos.entryPrice, exitPx, refSpots);
        const notional = baseQtyToUsdNotional(pos.spec, pos.qty, execMid, refSpots);
        totalCostsUsd += notional * slip;
        realizedEquity += Number.isFinite(pnlNetUsd) ? pnlNetUsd : 0;
        fills += 1;
        closedTrades += 1;
        if (pnlNetUsd > 0) wins += 1;
        recordClosedTradeOutcome(state, pnlNetUsd, tsMs, config);
        pairCooldown.set(sym, tsMs + (dec.isStop ? config.stopCooldownMs : (mode === 'standard' ? config.pairCooldownMs : config.bootstrapCooldownMs)));
        open.delete(sym);
      }

      // 2. Entries.
      let grossUsd = 0;
      for (const pos of open.values()) {
        const n = baseQtyToUsdNotional(pos.spec, pos.qty, pos.lastPrice, refSpots);
        if (Number.isFinite(n)) grossUsd += n;
      }

      for (let i = 0; i < data.length; i += 1) {
        if (dailyHalted || open.size >= config.maxOpenPairs || tsMs < state.globalCooldownUntilMs) break;
        const item = data[i];
        const sym = item.spec.symbol;
        if (open.has(sym) || tsMs < (pairCooldown.get(sym) ?? 0)) continue;
        const bi = idx1h[i].get(tsMs);
        if (bi == null || bi < 24) continue;

        const bars1hSlice = item.bars1h.slice(Math.max(0, bi - 120), bi + 1);
        const bars4hSlice = item.bars4h.filter((b) => b.closeMs <= tsMs).slice(-120);
        const sig = evaluateFxSignal({ candles15m: bars1hSlice, candles1h: bars1hSlice, candles4h: bars4hSlice, config, mode });
        if (sig.direction === 0) continue;

        const spot = item.bars1h[bi].close;
        const frac = mode === 'standard' ? config.maxOrderNotionalFrac : config.bootstrapOrderNotionalFrac;
        const targetUsd = Math.min(equity * frac, Math.max(0, equity * config.maxGrossNotionalFrac - grossUsd));
        const unitUsd = baseQtyToUsdNotional(item.spec, 1, spot, refSpots);
        if (!(unitUsd > 0) || !(targetUsd >= 100)) continue;

        const qty = (targetUsd / unitUsd) * sig.direction;
        // Apply half-spread + slippage ONCE via entryPx (no double-counted deduction).
        const entryPx = sig.direction > 0 ? spot * (1 + slip) : spot * (1 - slip);
        totalCostsUsd += targetUsd * slip;
        fills += 1;
        grossUsd += targetUsd;
        open.set(sym, {
          dIdx: i,
          spec: item.spec,
          side: sig.direction,
          qty,
          entryPrice: entryPx,
          lastPrice: spot,
        });
      }
    }

    equity = markTotalEquity(tsMs, refSpots);
    equityCurve.push(equity);
    // Filter on the weekday of fxDay itself (NOT tsMs calendar weekday) so Fri 17:00-23:59 ET does not create bogus Saturday splits.
    const fxDow = new Date(`${fxDay}T12:00:00Z`).getUTCDay();
    if (fxDow >= 1 && fxDow <= 5) {
      dailyClose.set(fxDay, equity);
    }
  }

  const dailyReturns = buildCloseToCloseReturns(dailyClose, INITIAL_EQUITY);
  const endEquity = equityCurve.at(-1) ?? INITIAL_EQUITY;
  return {
    trades: closedTrades,
    fills,
    winRatePct: closedTrades > 0 ? Number(((wins / closedTrades) * 100).toFixed(2)) : 0,
    totalReturnPct: Number((((endEquity - INITIAL_EQUITY) / INITIAL_EQUITY) * 100).toFixed(4)),
    maxDrawdownPct: Number((calcMaxDrawdown(equityCurve) * 100).toFixed(4)),
    mppmGamma10: Number(calcMppm(dailyReturns, { gamma: 10, periodsPerYear: 260 }).toFixed(4)),
    mppmGamma3: Number(calcMppm(dailyReturns, { gamma: 3, periodsPerYear: 260 }).toFixed(4)),
    totalCostsUsd: Number(totalCostsUsd.toFixed(2)),
    totalFinancingUsd: Number(totalFinancingUsd.toFixed(2)),
    endEquityUsd: Number(endEquity.toFixed(2)),
    days: dailyReturns.length,
  };
}

async function run() {
  const nowMs = Date.now();
  const data = [];
  for (const spec of FX_UNIVERSE) {
    const [bars1h, bars4h] = await Promise.all([
      fetchKrakenOhlc({ pair: spec.pair, intervalMin: 60, nowMs }),
      fetchKrakenOhlc({ pair: spec.pair, intervalMin: 240, nowMs }),
    ]);
    data.push({ spec, bars1h, bars4h });
  }

  const minTs = Math.max(...data.map((d) => d.bars1h[0]?.closeMs ?? 0));
  const splitMs = minTs + (nowMs - minTs) * 0.65;

  const isRes = simulateFx({ data, startMs: minTs, endMs: splitMs - 1, config: DEFAULT_CONFIG });
  const oosRes = simulateFx({ data, startMs: splitMs, endMs: nowMs, config: DEFAULT_CONFIG });
  const fullRes = simulateFx({ data, startMs: minTs, endMs: nowMs, config: DEFAULT_CONFIG });
  const sensitivityOos = [
    { label: 'base_2bps', oneWayCostBps: 2.0, spreadMultiplier: 1.0, useWickStops: false },
    { label: 'wider_spread_2x', oneWayCostBps: 2.0, spreadMultiplier: 2.0, useWickStops: false },
    { label: 'wick_stop_conservative', oneWayCostBps: 2.0, spreadMultiplier: 1.0, useWickStops: true },
    { label: 'high_financing_1bps', oneWayCostBps: 2.0, spreadMultiplier: 1.0, dailyFinancingBps: 1.0, useWickStops: false },
  ].map((v) => ({
    label: v.label,
    ...simulateFx({
      data,
      startMs: splitMs,
      endMs: nowMs,
      config: DEFAULT_CONFIG,
      oneWayCostBps: v.oneWayCostBps,
      spreadMultiplier: v.spreadMultiplier,
      dailyFinancingBps: v.dailyFinancingBps ?? 0.45,
      useWickStops: v.useWickStops,
    }),
  }));

  const report = {
    generatedAt: new Date(nowMs).toISOString(),
    methodology: 'Kraken public 1h & 4h OHLC across all 8 FX pairs with NY 17:00 ET trading-day splits (close-to-close, 260 annualization), causal carry-forward cross rates, 120-bar EMA warmup, single-counted 2bps one-way spread/slippage baked into fill prices, weekend/rollover closures, and overnight financing (3x Wed, 3x Thu for USD-CAD). 1h bars stand in for the 15m leg because Kraken public 15m history spans only ~7.5 days.',
    dataSources: data.map((d) => ({ symbol: d.spec.symbol, pair: d.spec.pair, bars1h: d.bars1h.length, bars4h: d.bars4h.length })),
    windows: { inSample: isRes, outOfSample: oosRes, full: fullRes },
    sensitivityOos,
  };

  const outPath = resolve('results/backtest.json');
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({ ok: true, outPath, windows: report.windows, sensitivityOos }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  run().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
