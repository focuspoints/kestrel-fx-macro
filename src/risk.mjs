import { ASSET_CLASS } from './config.mjs';
import { baseQtyToUsdNotional, getFxTradingDay, getPairConfig, isFxSymbol } from './market-data.mjs';

function isFinitePositive(x) {
  return Number.isFinite(x) && x > 0;
}

function isValidEntryAge(ageMs, maxAgeMs) {
  // Reject both stale (> maxAgeMs) and negative clock skew beyond 60s.
  return Number.isFinite(ageMs) && ageMs >= -60_000 && ageMs <= maxAgeMs;
}

/**
 * Validates every FX order against purity, schedule, staleness, caps, and circuit breakers.
 */
export function checkFxOrderRisk({
  symbol,
  assetClass,
  side,
  qty,
  spot,
  refSpots = {},
  equityUsd,
  existingPairNotionalUsd = 0,
  totalGrossNotionalUsd = 0,
  exposureIncomplete = false,
  openPairsCount = 0,
  isReducing = false,
  spreadPct = 0,
  quoteAgeMs = 0,
  dailyHalted = false,
  globalCooldownUntilMs = 0,
  pairCooldownUntilMs = 0,
  schedule = { canOpen: true, canClose: true },
  instrumentTradable = true,
  nowMs = Date.now(),
  config,
}) {
  if (assetClass !== ASSET_CLASS) {
    return { allowed: false, reason: `purity_reject_class:${assetClass}` };
  }
  if (!isFxSymbol(symbol)) {
    return { allowed: false, reason: `purity_reject_symbol:${symbol}` };
  }
  const spec = getPairConfig(symbol);
  if (side !== 'buy' && side !== 'sell') {
    return { allowed: false, reason: `invalid_side:${side}` };
  }
  if (!isFinitePositive(qty)) {
    return { allowed: false, reason: 'invalid_qty' };
  }

  // Risk-reducing closes NEVER block on quoteAgeMs so SL and Dec 31 mustFlatten always execute when market is open.
  if (isReducing) {
    if (!schedule.canClose) {
      return { allowed: false, reason: `market_closed_exit:${schedule.reason}` };
    }
    return { allowed: true, reason: 'exit_approved' };
  }

  // Entries require known pair config, complete exposure snapshot, and valid open session.
  if (!spec) {
    return { allowed: false, reason: `unknown_pair:${symbol}` };
  }
  if (!schedule.canOpen) {
    return { allowed: false, reason: `market_closed_entry:${schedule.reason}` };
  }
  if (exposureIncomplete) {
    return { allowed: false, reason: 'exposure_incomplete_fail_closed' };
  }
  if (!instrumentTradable) {
    return { allowed: false, reason: 'instrument_delisted_close_only' };
  }
  if (dailyHalted) {
    return { allowed: false, reason: 'daily_loss_halt' };
  }
  if (!Number.isFinite(nowMs)) {
    return { allowed: false, reason: 'invalid_clock' };
  }
  if (Number.isFinite(globalCooldownUntilMs) && globalCooldownUntilMs > 0 && nowMs < globalCooldownUntilMs) {
    return { allowed: false, reason: 'global_loss_cooldown' };
  }
  if (Number.isFinite(pairCooldownUntilMs) && pairCooldownUntilMs > 0 && nowMs < pairCooldownUntilMs) {
    return { allowed: false, reason: 'pair_cooldown_active' };
  }
  if (!isFinitePositive(equityUsd)) {
    return { allowed: false, reason: 'invalid_equity' };
  }
  if (!Number.isFinite(existingPairNotionalUsd) || existingPairNotionalUsd < 0) {
    return { allowed: false, reason: 'invalid_pair_notional' };
  }
  if (!Number.isFinite(totalGrossNotionalUsd) || totalGrossNotionalUsd < 0) {
    return { allowed: false, reason: 'invalid_gross_notional' };
  }
  if (!Number.isFinite(openPairsCount) || openPairsCount < 0 || openPairsCount >= config.maxOpenPairs) {
    return { allowed: false, reason: 'max_open_pairs' };
  }
  if (!Number.isFinite(spreadPct) || spreadPct < 0 || spreadPct > config.maxSpreadPct) {
    return { allowed: false, reason: `spread_too_wide:${Number.isFinite(spreadPct) ? (spreadPct * 10000).toFixed(1) : 'inf'}bps` };
  }
  if (!isValidEntryAge(quoteAgeMs, config.maxQuoteAgeMs)) {
    return { allowed: false, reason: `stale_quote:${Number.isFinite(quoteAgeMs) ? Math.round(quoteAgeMs / 1000) : 'invalid'}s` };
  }

  const orderUsd = baseQtyToUsdNotional(spec, qty, spot, refSpots);
  if (!isFinitePositive(orderUsd)) {
    return { allowed: false, reason: 'missing_usd_conversion_rate' };
  }

  if (orderUsd > equityUsd * config.maxOrderNotionalFrac + 1e-6) {
    return { allowed: false, reason: `order_cap_exceeded:${orderUsd.toFixed(0)}>${(equityUsd * config.maxOrderNotionalFrac).toFixed(0)}` };
  }
  if (existingPairNotionalUsd + orderUsd > equityUsd * config.maxPairNotionalFrac + 1e-6) {
    return { allowed: false, reason: `pair_cap_exceeded:${(existingPairNotionalUsd + orderUsd).toFixed(0)}` };
  }
  if (totalGrossNotionalUsd + orderUsd > equityUsd * config.maxGrossNotionalFrac + 1e-6) {
    return { allowed: false, reason: `gross_cap_exceeded:${(totalGrossNotionalUsd + orderUsd).toFixed(0)}` };
  }

  return { allowed: true, reason: 'entry_approved', orderUsd };
}

/**
 * Daily loss circuit breaker aligned to NY FX trading day cutoff (17:00 ET).
 */
export function updateDailyBreaker(state, equityUsd, nowMs, config) {
  if (!isFinitePositive(equityUsd)) {
    return { fxDay: state.fxDay || '', dayRet: 0, dailyHalted: Boolean(state.dailyHalted) };
  }
  const fxDay = getFxTradingDay(nowMs);
  if (state.fxDay !== fxDay) {
    state.fxDay = fxDay;
    state.dayStartEquityUsd = equityUsd;
    state.dailyHalted = false;
  }
  if (!(state.dayStartEquityUsd > 0)) {
    state.dayStartEquityUsd = equityUsd;
  }
  const dayRet = (equityUsd - state.dayStartEquityUsd) / state.dayStartEquityUsd;
  if (dayRet <= -config.dailyLossHaltFrac) {
    state.dailyHalted = true;
  }
  return { fxDay, dayRet, dailyHalted: state.dailyHalted };
}

export function recordClosedTradeOutcome(state, pnlUsd, nowMs, config) {
  if (!Number.isFinite(pnlUsd)) {
    // Unknown PnL must NOT silently reset consecutiveLosses; log conservatively by leaving counter intact.
    return;
  }
  if (pnlUsd < 0) {
    state.consecutiveLosses = (Number(state.consecutiveLosses) || 0) + 1;
    if (state.consecutiveLosses >= config.consecutiveLossTrigger) {
      state.globalCooldownUntilMs = nowMs + config.globalLossCooldownMs;
      state.consecutiveLosses = 0;
    }
  } else if (pnlUsd > 0) {
    state.consecutiveLosses = 0;
  }
}
