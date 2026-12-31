// Multi-timeframe EMA momentum (15m/1h/4h) + ATR% volatility filter for Kestrel FX Macro.

export function computeEma(closes, period) {
  if (!Array.isArray(closes) || closes.length === 0 || period <= 0) return [];
  const alpha = 2 / (period + 1);
  const out = new Array(closes.length);
  out[0] = closes[0];
  for (let i = 1; i < closes.length; i += 1) {
    out[i] = closes[i] * alpha + out[i - 1] * (1 - alpha);
  }
  return out;
}

export function computeAtrPct(candles, period = 14) {
  if (!Array.isArray(candles) || candles.length < period + 1) return 0;
  let sumTr = 0;
  const start = candles.length - period;
  for (let i = start; i < candles.length; i += 1) {
    const cur = candles[i];
    const prevClose = candles[i - 1].close;
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prevClose),
      Math.abs(cur.low - prevClose),
    );
    sumTr += tr;
  }
  const atr = sumTr / period;
  const lastClose = candles.at(-1)?.close ?? 0;
  return lastClose > 0 ? atr / lastClose : 0;
}

/**
 * Evaluates 15m/1h/4h aligned EMA direction with ATR% band filter.
 * Returns { direction: 1 | -1 | 0, spread15m, spread1h, spread4h, atrPct, rationale }.
 */
export function evaluateFxSignal({
  candles15m,
  candles1h,
  candles4h,
  config,
  mode = 'standard', // 'standard' | 'bootstrap' | 'relaxed'
}) {
  if (!Array.isArray(candles1h) || candles1h.length < config.slowEma1h + 2) {
    return { direction: 0, spread15m: 0, spread1h: 0, spread4h: 0, atrPct: 0, rationale: 'insufficient_1h' };
  }
  if (!Array.isArray(candles4h) || candles4h.length < config.slowEma4h + 2) {
    return { direction: 0, spread15m: 0, spread1h: 0, spread4h: 0, atrPct: 0, rationale: 'insufficient_4h' };
  }
  const has15m = Array.isArray(candles15m) && candles15m.length >= config.slowEma15m + 2;
  if (!has15m) {
    return { direction: 0, spread15m: 0, spread1h: 0, spread4h: 0, atrPct: 0, rationale: 'insufficient_15m' };
  }

  const atrPct = computeAtrPct(candles1h, config.atrPeriod);
  if (atrPct < config.minAtrPct1h || atrPct > config.maxAtrPct1h) {
    return {
      direction: 0,
      spread15m: 0,
      spread1h: 0,
      spread4h: 0,
      atrPct,
      rationale: `atr_out_of_band(${(atrPct * 100).toFixed(3)}%)`,
    };
  }

  const c15 = candles15m.map((b) => b.close);
  const c1h = candles1h.map((b) => b.close);
  const c4h = candles4h.map((b) => b.close);

  const f15 = computeEma(c15, config.fastEma15m).at(-1);
  const s15 = computeEma(c15, config.slowEma15m).at(-1);
  const f1h = computeEma(c1h, config.fastEma1h).at(-1);
  const s1h = computeEma(c1h, config.slowEma1h).at(-1);
  const f4h = computeEma(c4h, config.fastEma4h).at(-1);
  const s4h = computeEma(c4h, config.slowEma4h).at(-1);

  const spread15m = s15 > 0 ? (f15 - s15) / s15 : 0;
  const spread1h = s1h > 0 ? (f1h - s1h) / s1h : 0;
  const spread4h = s4h > 0 ? (f4h - s4h) / s4h : 0;

  const t15 = mode === 'relaxed' ? config.relaxedSpread15m : mode === 'bootstrap' ? config.bootstrapSpread15m : config.entrySpread15m;
  const t1h = mode === 'relaxed' ? config.relaxedSpread1h : mode === 'bootstrap' ? config.bootstrapSpread1h : config.entrySpread1h;
  const t4h = mode === 'relaxed' ? config.relaxedSpread4h : mode === 'bootstrap' ? config.bootstrapSpread4h : config.entrySpread4h;

  if (spread15m >= t15 && spread1h >= t1h && spread4h >= t4h) {
    return {
      direction: 1,
      spread15m,
      spread1h,
      spread4h,
      atrPct,
      rationale: `${mode}_long(15m=${(spread15m * 100).toFixed(3)}%,1h=${(spread1h * 100).toFixed(3)}%,4h=${(spread4h * 100).toFixed(3)}%,atr=${(atrPct * 100).toFixed(3)}%)`,
    };
  }
  if (spread15m <= -t15 && spread1h <= -t1h && spread4h <= -t4h) {
    return {
      direction: -1,
      spread15m,
      spread1h,
      spread4h,
      atrPct,
      rationale: `${mode}_short(15m=${(spread15m * 100).toFixed(3)}%,1h=${(spread1h * 100).toFixed(3)}%,4h=${(spread4h * 100).toFixed(3)}%,atr=${(atrPct * 100).toFixed(3)}%)`,
    };
  }

  return {
    direction: 0,
    spread15m,
    spread1h,
    spread4h,
    atrPct,
    rationale: `flat_${mode}(15m=${(spread15m * 100).toFixed(3)}%,1h=${(spread1h * 100).toFixed(3)}%,4h=${(spread4h * 100).toFixed(3)}%)`,
  };
}

/**
 * Evaluates exit rules for an open FX position (long or short).
 * Returns { shouldClose: boolean, reason: string, isStop: boolean }.
 */
export function evaluateFxExit({
  position,
  markPrice,
  unrealizedPnlUsd,
  equityUsd,
  signalDirection,
  mustFlatten,
  config,
}) {
  if (mustFlatten) {
    return { shouldClose: true, reason: 'pre_new_year_weekend_flatten', isStop: false };
  }
  const side = Number(position.side); // +1 long, -1 short
  const entry = Number(position.entryPrice);
  if (!(entry > 0) || !(markPrice > 0) || (side !== 1 && side !== -1)) {
    return { shouldClose: false, reason: 'invalid_position', isStop: false };
  }
  const favorableMove = ((markPrice - entry) / entry) * side;
  if (favorableMove <= -config.stopLossPriceFrac) {
    return { shouldClose: true, reason: `sl_price(${(favorableMove * 100).toFixed(3)}%)`, isStop: true };
  }
  if (Number.isFinite(unrealizedPnlUsd) && equityUsd > 0 && (unrealizedPnlUsd / equityUsd) <= -config.stopLossEquityFrac) {
    return { shouldClose: true, reason: `sl_equity(${((unrealizedPnlUsd / equityUsd) * 100).toFixed(3)}%)`, isStop: true };
  }
  if (favorableMove >= config.takeProfitPriceFrac) {
    return { shouldClose: true, reason: `tp_price(${(favorableMove * 100).toFixed(3)}%)`, isStop: false };
  }
  if (signalDirection !== 0 && signalDirection !== side) {
    return { shouldClose: true, reason: `trend_flip(${side > 0 ? 'long' : 'short'}->${signalDirection > 0 ? 'long' : 'short'})`, isStop: false };
  }
  return { shouldClose: false, reason: 'hold', isStop: false };
}

export function calcMppm(dailyReturns, { gamma = 10, periodsPerYear = 260, rfPerPeriod = 0 } = {}) {
  if (!Array.isArray(dailyReturns) || dailyReturns.length === 0) return 0;
  let sum = 0;
  for (const r of dailyReturns) {
    const ratio = (1 + r) / (1 + rfPerPeriod);
    if (!(ratio > 0) || !Number.isFinite(ratio)) return -100;
    sum += Math.pow(ratio, 1 - gamma);
  }
  const avg = sum / dailyReturns.length;
  if (!(avg > 0) || !Number.isFinite(avg)) return -100;
  return Math.max(-100, (periodsPerYear / (1 - gamma)) * Math.log(avg));
}

export function calcMaxDrawdown(equityCurve) {
  let peak = -Infinity;
  let maxDd = 0;
  for (const eq of equityCurve) {
    if (eq > peak) peak = eq;
    if (peak > 0) {
      const dd = (peak - eq) / peak;
      if (dd > maxDd) maxDd = dd;
    }
  }
  return maxDd;
}
