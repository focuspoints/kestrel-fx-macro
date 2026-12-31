import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { buildCloseToCloseReturns } from '../src/backtest.mjs';
import { deriveBindNonce } from '../src/bind.mjs';
import { ASSET_CLASS, DEFAULT_CONFIG } from '../src/config.mjs';
import {
  baseQtyToUsdNotional,
  calcFxPnlUsd,
  formatIncrementString,
  getFxDomainInSession,
  getFxMarketSchedule,
  getFxTradingDay,
  getPairConfig,
  isFxSymbol,
  roundQtyToIncrement,
} from '../src/market-data.mjs';
import { checkFxOrderRisk, recordClosedTradeOutcome, updateDailyBreaker } from '../src/risk.mjs';
import {
  acquireLock,
  allocateClientOrderId,
  createInitialState,
  loadState,
  reconcileOrdersFromHistory,
} from '../src/state.mjs';
import { calcMppm, evaluateFxExit, evaluateFxSignal } from '../src/strategy.mjs';

describe('bind nonce, tags, locks, and reconciliation', () => {
  it('generates deterministic 44-char mf1 nonce (synthetic UUID)', () => {
    const fakeAcc = '00000000-0000-4000-8000-000000000002';
    const n = deriveBindNonce('predicted-forex-week-01', fakeAcc, 'agt_fxtest');
    assert.match(n, /^mf1:[a-z2-7]{40}$/);
    assert.equal(n, deriveBindNonce('predicted-forex-week-01', fakeAcc, 'agt_fxtest'));
  });

  it('persists monotonic counter, filters commit8 tags, counts outOfClassFills, extracts pending orders', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kestrel-st-'));
    try {
      const p = join(dir, 'state.json');
      const s = createInitialState('11223344');
      assert.equal(allocateClientOrderId(s, '11223344', p), 'mf1.11223344.1');
      const r = loadState(p, '11223344');
      assert.equal(r.orderCounter, 1);
      const { pendingOrders } = reconcileOrdersFromHistory(r, [
        { client_order_id: 'mf1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', asset_class: 'crypto', symbol: 'BTC-USD', status: 'accepted', filled_qty: '0', qty: '0.0001' },
        { client_order_id: 'mf1.11223344.4', asset_class: 'fx', symbol: 'EUR-USD.KRAKEN', status: 'filled', filled_qty: '1000', qty: '1000', accepted_at: '2026-12-31T02:00:00Z' },
        { client_order_id: 'mf1.deadbeef.7', asset_class: 'fx', symbol: 'AUD-USD.KRAKEN', status: 'filled', filled_qty: '1000', qty: '1000', accepted_at: '2026-12-31T02:00:30Z' },
        { client_order_id: 'mf1.11223344.5', asset_class: 'fx', symbol: 'GBP-USD.KRAKEN', status: 'accepted', filled_qty: '0', qty: '1500', side: 'buy', accepted_at: '2026-12-31T02:01:00Z' },
      ]);
      // Counter advances strictly past all TAG_RE (7); taggedAccepted counts only commit8 === 11223344 (2 of 3).
      assert.equal(r.orderCounter, 7);
      assert.equal(r.windowFills, 2);
      assert.equal(r.outOfClassFills, 0);
      assert.equal(r.taggedAccepted, 2);
      assert.equal(r.totalAccepted, 3);
      assert.equal(pendingOrders.length, 1);
      assert.equal(pendingOrders[0].symbol, 'GBP-USD.KRAKEN');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cleans dead-PID lockfile atomically', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kestrel-lk-'));
    try {
      const lp = join(dir, 'bot.lock');
      writeFileSync(lp, '999999\n', 'utf8');
      const rel = acquireLock(lp);
      assert.equal(Number(readFileSync(lp, 'utf8').trim()), process.pid);
      rel();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('FX purity, USD notional/PnL conversion, and NY 17:00 ET schedule', () => {
  it('enforces FX symbol regex and accurate USD notional & short/long PnL conversions', () => {
    assert.equal(isFxSymbol('EUR-USD.KRAKEN'), true);
    assert.equal(isFxSymbol('USD-JPY.MASSIVE_FX'), true);
    assert.equal(isFxSymbol('BTC-USD'), false);
    assert.equal(isFxSymbol('INTC270115C00050000'), false);

    const eurUsd = getPairConfig('EUR-USD.KRAKEN');
    const usdCad = getPairConfig('USD-CAD.KRAKEN');
    const eurGbp = getPairConfig('EUR-GBP.MASSIVE_FX');
    const eurJpy = getPairConfig('EUR-JPY.MASSIVE_FX');
    const refs = { 'EUR-USD': 1.06, 'GBP-USD': 1.27, 'USD-JPY': 160 };

    assert.equal(baseQtyToUsdNotional(eurUsd, 1000, 1.06, refs), 1060);
    assert.equal(baseQtyToUsdNotional(usdCad, 2000, 1.44, refs), 2000);
    assert.equal(baseQtyToUsdNotional(eurGbp, 1000, 0.83, refs), 1060);
    assert.equal(baseQtyToUsdNotional(eurJpy, 1000, 170, refs), 1060);
    assert.ok(Number.isNaN(baseQtyToUsdNotional(eurJpy, 1000, 170, {})));
    assert.ok(Math.abs(calcFxPnlUsd(usdCad, -1440, 1.44, 1.4544, refs) - (-1440 * 0.0144 / 1.4544)) < 1e-6);
    assert.ok(Math.abs(calcFxPnlUsd(eurGbp, 1000, 0.83, 0.84, refs) - 12.7) < 1e-6);
    assert.ok(Math.abs(calcFxPnlUsd(eurJpy, -1000, 170, 168.4, refs) - (1600 / 160)) < 1e-6);
    assert.ok(Number.isNaN(calcFxPnlUsd(eurJpy, -1000, 170, 168.4, {})));
    assert.equal(roundQtyToIncrement(123.456, 1), 123);
    assert.equal(formatIncrementString(123.456789123, 0.00000001), '123.45678912');
  });

  it('aligns FX trading day at 17:00 ET and handles rollover/flatten/New Year/domain fallback', () => {
    // 2026-12-30 16:50 ET = 21:50Z -> Dec 30; 17:05 ET = 22:05Z -> Dec 31
    assert.equal(getFxTradingDay(Date.parse('2026-12-30T21:50:00Z')), '2026-12-30');
    assert.equal(getFxTradingDay(Date.parse('2026-12-30T22:05:00Z')), '2026-12-31');
    assert.equal(getFxMarketSchedule(Date.parse('2026-12-31T15:00:00Z')).canOpen, true);
    assert.equal(getFxMarketSchedule(Date.parse('2026-12-30T22:00:00Z')).reason, 'daily_rollover_pause');
    const fl = getFxMarketSchedule(Date.parse('2026-12-31T21:40:00Z'));
    assert.equal(fl.canOpen, false);
    assert.equal(fl.mustFlatten, true);
    assert.equal(getFxMarketSchedule(Date.parse('2027-01-01T12:00:00Z')).reason, 'new_year_weekend_closed');
    assert.equal(getFxMarketSchedule(Date.parse('2027-01-03T22:20:00Z')).canOpen, true);
    assert.equal(getFxDomainInSession({ domains: [{ domain: 'fx', in_session: true }] }), true);
    assert.equal(getFxDomainInSession({}), null);
  });
});

describe('risk limits, breakers, exits, signals, and backtest returns', () => {
  it('enforces purity, caps, exposureIncomplete fail-closed, NaN/negative skew guards, and exit override', () => {
    const base = {
      assetClass: ASSET_CLASS,
      symbol: 'EUR-USD.KRAKEN',
      side: 'buy',
      spot: 1.06,
      refSpots: { 'EUR-USD': 1.06 },
      equityUsd: 100_000,
      spreadPct: 0.0002,
      quoteAgeMs: 1000,
      schedule: { canOpen: true, canClose: true, reason: 'open' },
      config: DEFAULT_CONFIG,
    };
    assert.equal(checkFxOrderRisk({ ...base, assetClass: 'crypto', qty: 1000 }).allowed, false);
    assert.equal(checkFxOrderRisk({ ...base, exposureIncomplete: true, qty: 1000 }).allowed, false);
    assert.equal(checkFxOrderRisk({ ...base, quoteAgeMs: -120_000, qty: 1000 }).allowed, false);
    assert.equal(checkFxOrderRisk({ ...base, qty: 6000 }).allowed, false);
    assert.equal(checkFxOrderRisk({ ...base, existingPairNotionalUsd: 7000, qty: 3500 }).allowed, false);
    assert.equal(checkFxOrderRisk({ ...base, totalGrossNotionalUsd: 23000, qty: 3000 }).allowed, false);
    assert.equal(checkFxOrderRisk({ ...base, openPairsCount: -1, qty: 1000 }).allowed, false);
    assert.equal(checkFxOrderRisk({ ...base, globalCooldownUntilMs: NaN, qty: 1000 }).allowed, true);
    assert.equal(checkFxOrderRisk({ ...base, qty: 2000 }).allowed, true);
    // Exits succeed even with stale quoteAgeMs while market is open.
    assert.equal(checkFxOrderRisk({ ...base, isReducing: true, quoteAgeMs: Infinity, dailyHalted: true, qty: 2000 }).allowed, true);

    const s = createInitialState('11223344');
    const tBefore = Date.parse('2026-12-30T21:50:00Z');
    const tAfter = Date.parse('2026-12-30T22:05:00Z'); // Next FX day (17:05 ET)
    updateDailyBreaker(s, 100_000, tBefore, DEFAULT_CONFIG);
    updateDailyBreaker(s, 98_900, tBefore + 60_000, DEFAULT_CONFIG);
    assert.equal(s.dailyHalted, true);
    // Resets at 17:00 ET FX day boundary, NOT 00:00 UTC!
    updateDailyBreaker(s, 98_900, tAfter, DEFAULT_CONFIG);
    assert.equal(s.dailyHalted, false);

    recordClosedTradeOutcome(s, -10, tBefore, DEFAULT_CONFIG);
    recordClosedTradeOutcome(s, NaN, tBefore + 500, DEFAULT_CONFIG); // must not reset counter
    recordClosedTradeOutcome(s, -10, tBefore + 1000, DEFAULT_CONFIG);
    recordClosedTradeOutcome(s, -10, tBefore + 2000, DEFAULT_CONFIG);
    assert.ok(s.globalCooldownUntilMs >= tBefore + 4 * 3600 * 1000);
  });

  it('triggers SL/TP/flatten exits, MTF ATR signal, and close-to-close MPPM (260)', () => {
    const pos = { side: 1, entryPrice: 1.06 };
    assert.equal(evaluateFxExit({ position: pos, markPrice: 1.056, unrealizedPnlUsd: -100, equityUsd: 100_000, signalDirection: 1, mustFlatten: false, config: DEFAULT_CONFIG }).isStop, true);
    assert.equal(evaluateFxExit({ position: pos, markPrice: 1.067, unrealizedPnlUsd: 200, equityUsd: 100_000, signalDirection: 1, mustFlatten: false, config: DEFAULT_CONFIG }).shouldClose, true);
    assert.equal(evaluateFxExit({ position: pos, markPrice: 1.06, unrealizedPnlUsd: 0, equityUsd: 100_000, signalDirection: 1, mustFlatten: true, config: DEFAULT_CONFIG }).reason, 'pre_new_year_weekend_flatten');

    const bars = Array.from({ length: 30 }, (_, i) => {
      const c = 1.05 + i * 0.0008;
      return { open: c - 0.0004, high: c + 0.0006, low: c - 0.0006, close: c };
    });
    const sig = evaluateFxSignal({ candles15m: bars, candles1h: bars, candles4h: bars, config: DEFAULT_CONFIG, mode: 'bootstrap' });
    assert.equal(sig.direction, 1);

    const rets = buildCloseToCloseReturns(new Map([['2026-12-28', 100_100], ['2026-12-29', 100_200]]), 100_000);
    assert.ok(calcMppm(rets, { gamma: 10, periodsPerYear: 260 }) > 0);
  });
});

describe('sandbox main.ts determinism', () => {
  it('writes byte-identical PREDICTED.json across two runs', () => {
    const t1 = mkdtempSync(join(tmpdir(), 'kestrel-s1-'));
    const t2 = mkdtempSync(join(tmpdir(), 'kestrel-s2-'));
    const fb = mkdtempSync(join(tmpdir(), 'kestrel-fb-'));
    try {
      const payload = JSON.stringify({ handle: 'kestrel', order: { id: 'o1' }, receipt: { signature: 's1' } });
      writeFileSync(join(fb, 'PREDICTED.json'), payload, 'utf8');
      const m = resolve('main.ts');
      execFileSync(process.execPath, [m], { env: { ...process.env, MAKEFUN_BOT_DIR: fb, MAKEFUN_OUTPUT_DIR: t1 } });
      execFileSync(process.execPath, [m], { env: { ...process.env, MAKEFUN_BOT_DIR: fb, MAKEFUN_OUTPUT_DIR: t2 } });
      assert.equal(Buffer.compare(readFileSync(join(t1, 'PREDICTED.json')), readFileSync(join(t2, 'PREDICTED.json'))), 0);
    } finally {
      rmSync(t1, { recursive: true, force: true });
      rmSync(t2, { recursive: true, force: true });
      rmSync(fb, { recursive: true, force: true });
    }
  });
});
