import {
  FINAL_DAY_CUTOFF_ISO,
  FX_UNIVERSE,
  KRAKEN_API_DEFAULT,
  NEW_YEAR_CLOSE_START_ISO,
  NEW_YEAR_FLATTEN_START_ISO,
  NEW_YEAR_REOPEN_ISO,
  RACE_WINDOW_END_ISO,
} from './config.mjs';

const FX_SYM_RE = /^[A-Z]{3}-[A-Z]{3}\.(KRAKEN|MASSIVE_FX)$/;
const ohlcCache = new Map();

export function isFxSymbol(symbol) {
  return typeof symbol === 'string' && FX_SYM_RE.test(symbol.trim().toUpperCase());
}

export function getPairConfig(symbol) {
  return FX_UNIVERSE.find((p) => p.symbol === String(symbol ?? '').trim().toUpperCase()) ?? null;
}

export function formatNyParts(nowMs) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(dtf.formatToParts(new Date(nowMs)).map((p) => [p.type, p.value]));
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute);
  return {
    weekday: parts.weekday,
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    minutesOfDay: hour * 60 + minute,
  };
}

/**
 * Returns the NY FX trading date (rolls over at 17:00 ET, so shifting NY wall clock +7h aligns 17:00 ET -> 00:00 next day).
 */
export function getFxTradingDay(nowMs) {
  const ny = formatNyParts(nowMs);
  if (ny.minutesOfDay < 17 * 60) {
    return ny.dateStr;
  }
  const [y, m, d] = ny.dateStr.split('-').map(Number);
  const nextUtc = new Date(Date.UTC(y, m - 1, d + 1));
  return nextUtc.toISOString().slice(0, 10);
}

/**
 * Evaluates FX market session state against NY time, daily rollover pause (16:55-17:15 ET),
 * Dec 31 16:30 ET pre-weekend flatten window, New Year/weekend closure, and Jan 4 final cutoff.
 */
export function getFxMarketSchedule(nowMs) {
  const flattenStart = Date.parse(NEW_YEAR_FLATTEN_START_ISO);
  const nyCloseStart = Date.parse(NEW_YEAR_CLOSE_START_ISO);
  const nyReopen = Date.parse(NEW_YEAR_REOPEN_ISO);
  const finalCutoff = Date.parse(FINAL_DAY_CUTOFF_ISO);
  const raceEnd = Date.parse(RACE_WINDOW_END_ISO);

  if (nowMs >= raceEnd) {
    return { canOpen: false, canClose: false, mustFlatten: false, reason: 'race_ended' };
  }
  if (nowMs >= finalCutoff) {
    return { canOpen: false, canClose: false, mustFlatten: false, reason: 'final_rollover_pause' };
  }
  if (nowMs >= nyCloseStart && nowMs < nyReopen) {
    return { canOpen: false, canClose: false, mustFlatten: false, reason: 'new_year_weekend_closed' };
  }
  if (nowMs >= flattenStart && nowMs < nyCloseStart) {
    return { canOpen: false, canClose: true, mustFlatten: true, reason: 'pre_new_year_flatten' };
  }

  const ny = formatNyParts(nowMs);
  // Weekend check (Friday >= 16:55 ET through Sunday < 17:15 ET).
  if (ny.weekday === 'Sat') {
    return { canOpen: false, canClose: false, mustFlatten: false, reason: 'weekend_closed' };
  }
  if (ny.weekday === 'Fri' && ny.minutesOfDay >= 16 * 60 + 55) {
    return { canOpen: false, canClose: false, mustFlatten: false, reason: 'friday_close' };
  }
  if (ny.weekday === 'Sun' && ny.minutesOfDay < 17 * 60 + 15) {
    return { canOpen: false, canClose: false, mustFlatten: false, reason: 'sunday_preopen' };
  }
  // Daily rollover pause: 16:55 to 17:15 ET.
  if (ny.minutesOfDay >= 16 * 60 + 55 && ny.minutesOfDay < 17 * 60 + 15) {
    return { canOpen: false, canClose: false, mustFlatten: false, reason: 'daily_rollover_pause' };
  }

  return { canOpen: true, canClose: true, mustFlatten: false, reason: 'open' };
}

/**
 * Checks account.domains[].in_session for domain === 'fx'.
 * Returns null if schema omits fx domain so callers fall back to getFxMarketSchedule cleanly.
 */
export function getFxDomainInSession(account) {
  const domains = Array.isArray(account?.domains) ? account.domains : null;
  if (!domains) return null;
  const fx = domains.find((d) => d?.domain === 'fx');
  if (!fx || typeof fx.in_session !== 'boolean') return null;
  return fx.in_session;
}

/**
 * Converts base-currency qty into USD notional. Returns NaN when conversion rate is missing or qty is non-finite.
 */
export function baseQtyToUsdNotional(spec, qty, pairSpot, refSpots = {}) {
  const numQty = Number(qty);
  if (!Number.isFinite(numQty)) return NaN;
  const absQty = Math.abs(numQty);
  if (absQty === 0) return 0;
  if (spec.base === 'USD') return absQty;
  if (spec.quote === 'USD') {
    return Number.isFinite(pairSpot) && pairSpot > 0 ? absQty * pairSpot : NaN;
  }
  if (spec.base === 'EUR') {
    const eurUsd = Number(refSpots['EUR-USD'] ?? refSpots.EURUSD ?? 0);
    return eurUsd > 0 ? absQty * eurUsd : NaN;
  }
  return NaN;
}

/**
 * Computes unrealized PnL in USD for any FX pair (long or short).
 */
export function calcFxPnlUsd(spec, qty, entryPrice, markPrice, refSpots = {}) {
  const q = Number(qty);
  const e = Number(entryPrice);
  const m = Number(markPrice);
  if (!Number.isFinite(q) || !(e > 0) || !(m > 0)) return NaN;
  if (q === 0) return 0;
  const rawQuotePnl = (m - e) * q;
  if (spec.quote === 'USD') return rawQuotePnl;
  if (spec.base === 'USD') return rawQuotePnl / m;
  if (spec.quote === 'GBP') {
    const gbpUsd = Number(refSpots['GBP-USD'] ?? refSpots.GBPUSD ?? 0);
    return gbpUsd > 0 ? rawQuotePnl * gbpUsd : NaN;
  }
  if (spec.quote === 'JPY') {
    const usdJpy = Number(refSpots['USD-JPY'] ?? refSpots.USDJPY ?? 0);
    return usdJpy > 0 ? rawQuotePnl / usdJpy : NaN;
  }
  return NaN;
}

export async function fetchKrakenOhlc({ apiBase = KRAKEN_API_DEFAULT, pair, intervalMin, nowMs = Date.now(), cacheTtlMs = 0 }) {
  const base = apiBase.replace(/\/+$/, '');
  const cacheKey = `${base}:${pair}:${intervalMin}`;
  if (cacheTtlMs > 0) {
    const hit = ohlcCache.get(cacheKey);
    if (hit && nowMs - hit.fetchedAtMs < cacheTtlMs) return hit.data;
  }
  const url = `${base}/OHLC?pair=${encodeURIComponent(pair)}&interval=${intervalMin}`;
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Kraken OHLC HTTP ${res.status} for ${pair}`);
  const doc = await res.json();
  if (Array.isArray(doc?.error) && doc.error.length > 0) {
    throw new Error(`Kraken OHLC error for ${pair}: ${doc.error.join(',')}`);
  }
  const result = doc?.result ?? {};
  const dataKey = Object.keys(result).find((k) => k !== 'last');
  if (!dataKey || !Array.isArray(result[dataKey])) {
    throw new Error(`Malformed Kraken OHLC response for ${pair}`);
  }
  const barMs = intervalMin * 60 * 1000;
  const candles = [];
  for (const row of result[dataKey]) {
    const openMs = Number(row[0]) * 1000;
    const closeMs = openMs + barMs;
    const open = Number(row[1]);
    const high = Number(row[2]);
    const low = Number(row[3]);
    const close = Number(row[4]);
    if (!Number.isFinite(openMs) || !(close > 0)) continue;
    if (closeMs > nowMs) continue;
    candles.push({ openMs, closeMs, open, high, low, close });
  }
  if (cacheTtlMs > 0) ohlcCache.set(cacheKey, { fetchedAtMs: nowMs, data: candles });
  return candles;
}

function parseTickerEntry(spec, entry, serverMs, fetchedAtMs) {
  const ask = Number(entry?.a?.[0]);
  const bid = Number(entry?.b?.[0]);
  const last = Number(entry?.c?.[0]);
  if (!(bid > 0) || !(ask >= bid)) return null;
  const mid = (bid + ask) / 2;
  const spreadPct = mid > 0 ? (ask - bid) / mid : Infinity;
  // Detect severe clock skew between Kraken HTTP Date header and local clock (do NOT clamp negative skew to 0).
  const clockSkewMs = Number.isFinite(serverMs) && serverMs > 0 ? fetchedAtMs - serverMs : NaN;
  return {
    symbol: spec.symbol,
    bid,
    ask,
    mid,
    last: last > 0 ? last : mid,
    spreadPct,
    timestampMs: Number.isFinite(serverMs) && serverMs > 0 ? serverMs : null,
    fetchedAtMs,
    clockSkewMs,
  };
}

export async function fetchKrakenTickers({ apiBase = KRAKEN_API_DEFAULT, pairs }) {
  const base = apiBase.replace(/\/+$/, '');
  const out = new Map();
  const fetchedAtMs = Date.now();
  try {
    const url = `${base}/Ticker?pair=${encodeURIComponent(pairs.join(','))}`;
    const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`Kraken Ticker HTTP ${res.status}`);
    const doc = await res.json();
    if (Array.isArray(doc?.error) && doc.error.length > 0) {
      throw new Error(`Kraken Ticker error: ${doc.error.join(',')}`);
    }
    const result = doc?.result ?? {};
    const dateHeader = res.headers.get('date');
    const serverMs = dateHeader ? Date.parse(dateHeader) : NaN;
    for (const spec of FX_UNIVERSE) {
      const entry = result[spec.krakenKey] ?? result[spec.pair];
      const parsed = entry ? parseTickerEntry(spec, entry, serverMs, fetchedAtMs) : null;
      if (parsed) out.set(spec.symbol, parsed);
    }
    return out;
  } catch {
    // Fallback per-pair so one bad Kraken pair never kills the entire universe.
    for (const spec of FX_UNIVERSE) {
      if (!pairs.includes(spec.pair)) continue;
      try {
        const res = await fetch(`${base}/Ticker?pair=${encodeURIComponent(spec.pair)}`, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) continue;
        const doc = await res.json();
        if (Array.isArray(doc?.error) && doc.error.length > 0) continue;
        const result = doc?.result ?? {};
        const key = Object.keys(result)[0];
        const dateHeader = res.headers.get('date');
        const serverMs = dateHeader ? Date.parse(dateHeader) : NaN;
        const parsed = key ? parseTickerEntry(spec, result[key], serverMs, Date.now()) : null;
        if (parsed) out.set(spec.symbol, parsed);
      } catch {
        // Skip unreachable pair.
      }
    }
    return out;
  }
}

export function roundQtyToIncrement(qty, step) {
  const s = Number(step);
  if (!(qty > 0) || !(s > 0)) return 0;
  const dec = Math.max(0, Math.min(8, (s.toFixed(10).replace(/0+$/, '').split('.')[1] ?? '').length));
  const floored = Math.floor((qty + 1e-12) / s) * s;
  return Number(Math.max(0, floored).toFixed(dec));
}

export function formatIncrementString(value, step) {
  const s = Number(step);
  const dec = s > 0 ? Math.max(0, Math.min(8, (s.toFixed(10).replace(/0+$/, '').split('.')[1] ?? '').length)) : 5;
  return Number(value).toFixed(dec);
}
