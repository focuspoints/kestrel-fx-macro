// Strategy parameters and hard risk bounds for Kestrel FX Macro.

export const COMPETITION_SLUG = 'predicted-forex-week-01';
export const ASSET_CLASS = 'fx';
export const API_BASE_DEFAULT = 'https://api.predicted.gg';
export const KRAKEN_API_DEFAULT = 'https://api.kraken.com/0/public';

export const RACE_WINDOW_START_ISO = '2026-12-27T18:38:00Z';
export const RACE_WINDOW_END_ISO = '2027-01-04T22:00:00Z';
export const GENESIS_AFTER_ISO = '2026-12-26T18:30:00Z';

// Pre-weekend / New Year closure windows (New York time converted to UTC EST -05:00).
export const NEW_YEAR_FLATTEN_START_ISO = '2026-12-31T21:30:00Z'; // 16:30 ET Dec 31
export const NEW_YEAR_CLOSE_START_ISO = '2026-12-31T21:55:00Z';   // 16:55 ET Dec 31 (rollover pause -> close)
export const NEW_YEAR_REOPEN_ISO = '2027-01-03T22:15:00Z';        // 17:15 ET Jan 3
export const FINAL_DAY_CUTOFF_ISO = '2027-01-04T21:55:00Z';       // 16:55 ET Jan 4
export const FILL_RELAX_START_ISO = '2027-01-04T13:00:00Z';       // 08:00 ET Jan 4

// Strictly one venue per currency pair (5 Kraken matching Kraken quotes + 3 Massive FX crosses).
export const FX_UNIVERSE = Object.freeze([
  Object.freeze({ symbol: 'EUR-USD.KRAKEN', pair: 'EURUSD', krakenKey: 'ZEURZUSD', base: 'EUR', quote: 'USD', venue: 'KRAKEN', isUsdCAD: false }),
  Object.freeze({ symbol: 'GBP-USD.KRAKEN', pair: 'GBPUSD', krakenKey: 'ZGBPZUSD', base: 'GBP', quote: 'USD', venue: 'KRAKEN', isUsdCAD: false }),
  Object.freeze({ symbol: 'AUD-USD.KRAKEN', pair: 'AUDUSD', krakenKey: 'AUDUSD', base: 'AUD', quote: 'USD', venue: 'KRAKEN', isUsdCAD: false }),
  Object.freeze({ symbol: 'USD-CAD.KRAKEN', pair: 'USDCAD', krakenKey: 'ZUSDZCAD', base: 'USD', quote: 'CAD', venue: 'KRAKEN', isUsdCAD: true }),
  Object.freeze({ symbol: 'USD-CHF.KRAKEN', pair: 'USDCHF', krakenKey: 'USDCHF', base: 'USD', quote: 'CHF', venue: 'KRAKEN', isUsdCAD: false }),
  Object.freeze({ symbol: 'USD-JPY.MASSIVE_FX', pair: 'USDJPY', krakenKey: 'ZUSDZJPY', base: 'USD', quote: 'JPY', venue: 'MASSIVE_FX', isUsdCAD: false }),
  Object.freeze({ symbol: 'EUR-GBP.MASSIVE_FX', pair: 'EURGBP', krakenKey: 'EURGBP', base: 'EUR', quote: 'GBP', venue: 'MASSIVE_FX', isUsdCAD: false }),
  Object.freeze({ symbol: 'EUR-JPY.MASSIVE_FX', pair: 'EURJPY', krakenKey: 'EURJPY', base: 'EUR', quote: 'JPY', venue: 'MASSIVE_FX', isUsdCAD: false }),
]);

export const DEFAULT_CONFIG = Object.freeze({
  // Conservative notional caps (fraction of equity) — avoids 5% margin liquidation cliff.
  maxPairNotionalFrac: 0.10,
  maxGrossNotionalFrac: 0.25,
  maxOrderNotionalFrac: 0.05,
  bootstrapOrderNotionalFrac: 0.02,
  maxOpenPairs: 5,

  // Multi-timeframe EMA trend alignment on CLOSED bars (15m / 1h / 4h).
  fastEma15m: 8,
  slowEma15m: 21,
  fastEma1h: 6,
  slowEma1h: 18,
  fastEma4h: 5,
  slowEma4h: 15,
  atrPeriod: 14,
  minAtrPct1h: 0.0004,
  maxAtrPct1h: 0.0045,

  // Entry thresholds (strict steady trend; gentler in bootstrap/Jan-4 morning if fills < 10).
  entrySpread15m: 0.0006,
  entrySpread1h: 0.0005,
  entrySpread4h: 0.0004,
  bootstrapSpread15m: 0.00025,
  bootstrapSpread1h: 0.0002,
  bootstrapSpread4h: 0.0001,
  relaxedSpread15m: 0.00015,
  relaxedSpread1h: 0.0001,
  relaxedSpread4h: 0.0,
  minTargetFills: 10,

  // Exit & circuit breaker rules.
  stopLossPriceFrac: 0.0035,
  stopLossEquityFrac: 0.0035,
  takeProfitPriceFrac: 0.0060,
  dailyLossHaltFrac: 0.01,
  consecutiveLossTrigger: 3,
  globalLossCooldownMs: 4 * 3600 * 1000,
  pairCooldownMs: 45 * 60 * 1000,
  bootstrapCooldownMs: 25 * 60 * 1000,
  stopCooldownMs: 90 * 60 * 1000,

  // Quote quality & timing.
  maxQuoteAgeMs: 5 * 60 * 1000,
  maxSpreadPct: 0.0015, // 15 bps max FX spread for clean fills
  minOrderIntervalMs: 30 * 1000,
  pollIntervalSec: 60,
  ohlcCacheTtl15mMs: 3 * 60 * 1000,
  ohlcCacheTtl1hMs: 12 * 60 * 1000,
  ohlcCacheTtl4hMs: 30 * 60 * 1000,
});
