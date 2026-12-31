# Kestrel FX Macro

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/focuspoints/kestrel-fx-macro/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/focuspoints/kestrel-fx-macro/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

Volatility-filtered, multi-timeframe FX momentum engine built for [make.fun `predicted-forex-week-01`](https://make.fun/bounty/predicted-forex-week-01) on [predicted.gg](https://predicted.gg/).

## Strategy & Risk Architecture

`MPPM(gamma = 10)` penalizes daily variance steeply and scores any liquidation at `-100`. Kestrel FX Macro uses strictly FX-pure exposure (`asset_class: "fx"`, `out_of_class_fills = 0`), low gross leverage (`<= 0.25x`), and strict New York FX session discipline:

- **Universe (single venue per currency pair, dynamically verified against `/v1/instruments?asset_class=fx`)**:
  - Kraken native: `EUR-USD.KRAKEN`, `GBP-USD.KRAKEN`, `AUD-USD.KRAKEN`, `USD-CAD.KRAKEN`, `USD-CHF.KRAKEN`
  - Massive FX crosses: `USD-JPY.MASSIVE_FX`, `EUR-GBP.MASSIVE_FX`, `EUR-JPY.MASSIVE_FX` (pairs leaving the live list are close-only; Kraken's thin JPY books are gated by the 15 bps spread limit).
- **Signal (`src/strategy.mjs`)**:
  - Aligned CLOSED-bar EMAs across `15m (8/21)`, `1h (6/18)`, and `4h (5/15)` plus an `ATR(14) / close` volatility band (`0.04%` to `0.45%` on 1h bars). Long or short, never both simultaneously, and never flips on the same tick.
  - Gentle `bootstrap` thresholds until `window_fills >= 10`; optional `relaxed` notch starting `2027-01-04 08:00 ET` only if fills remain below 10.
- **Risk & Calendar Controls (`src/risk.mjs`, `src/market-data.mjs`)**:
  - Single order `<= 5%` equity (`2%` in bootstrap), single pair `<= 10%` equity, total gross `<= 25%` equity (exact USD notional conversion for USD-base and EUR-cross pairs; fail-closed if `exposureIncomplete` or missing cross rates).
  - Hard exits: `-0.35%` price SL or `-0.35%` equity SL, `+0.60%` price TP, trend reversal, and mandatory Dec 31 `16:30-16:55 ET` flatten before New Year/weekend gap.
  - Daily rollover pause `16:55-17:15 ET`, New Year/weekend close `2026-12-31 16:55 ET` to `2027-01-03 17:15 ET`, final cutoff `2027-01-04 16:55 ET`.
  - Daily loss breaker `-1.0%` equity anchored to the **17:00 ET FX trading-day cutoff**; 3 consecutive net-losing closes trigger a **4-hour global cooldown** (reconciled against real filled orders in `/v1/orders`).
  - Uses `time_in_force: "gtc"`, monotonic `mf1.<commit8>.<n>` tagging persisted with `fsync`, atomic `wx` lockfile, paginated `/v1/orders` (up to 5,000 orders), and direction-aware pending-order exposure.

## Historical Backtest Results (`results/backtest.json`)

Backtested on real **Kraken public `1h` and `4h` OHLC** across all 8 FX pairs using **NY `17:00 ET` trading-day splits** (`close-to-close`, annualized at `260`), causal carry-forward cross rates, 120-bar EMA warmup, single-counted `2 bps` one-way spread/slippage baked into fill prices, weekend/rollover closures, and overnight financing (`3x` Wednesday, `3x` Thursday for `USD-CAD`).

| Window | FX Days | Trades (Fills) | Win Rate | Total Return | Max Drawdown | MPPM (`γ=10`) | MPPM (`γ=3`) | Costs | Financing |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **In-Sample** | 14 | 40 (83) | `30%` | `-0.6273%` | `0.655%` | `-0.1195` | `-0.1189` | `$74.31` | `$15.73` |
| **Out-of-Sample** | 9 | 15 (35) | `33.33%` | `-0.0941%` | `0.1865%` | `-0.0273` | `-0.0272` | `$26.58` | `$9.17` |
| **Full Window** | 23 | 58 (121) | `32.76%` | `-0.9378%` | `1.0215%` | `-0.1071` | `-0.1066` | `$111.99` | `$28.44` |

OOS sensitivity (`base_2bps`, `wider_spread_2x`, `wick_stop_conservative`, `high_financing_1bps`): `MPPM(γ=10)` ranges from `-0.0273` (`base_2bps`, MaxDD `0.1865%`) and `-0.0305` (`high_financing_1bps`, financing `$20.37`) to `-0.0799` (`wick_stop_conservative`, MaxDD `0.327%`) and `-0.0874` (`wider_spread_2x`, costs `$61.08`). Note: `1h` public bars stand in for the `15m` signal leg because Kraken public `15m` history covers only ~7.5 days.

## Run it

```sh
# Run unit tests
npm test

# Re-run real Kraken historical backtest
npm run backtest

# Dry-run single live evaluation cycle (no orders sent)
CT_API_KEY=... RACE_COMMIT8=<commit8> DRY_RUN=1 ONCE=1 npm run bot

# Run live bot
CT_API_KEY=... RACE_COMMIT8=<commit8> npm run bot
```

## Layout

- `main.ts` — Node 22 offline sandbox entrypoint (copies `PREDICTED.json` to `/output/PREDICTED.json`)
- `PREDICTED.json` — Signed bind-by-receipt proof for `@kestrel-fx-macro`
- `src/config.mjs` — FX universe, EST schedule cutoffs, risk caps, and thresholds
- `src/market-data.mjs` — Kraken OHLC/Ticker client (with per-pair fallback & clock-skew detection), NY 17:00 ET calendar, and exact USD notional/PnL math
- `src/strategy.mjs` — 15m/1h/4h EMA + ATR% signal, SL/TP/flatten exit rules, and MPPM/MaxDD helpers
- `src/risk.mjs` — Purity, caps, fail-closed `exposureIncomplete`, NY-day daily breaker, and 3-loss 4h cooldown
- `src/state.mjs` — Atomic `wx` lockfile, `fsync`'d monotonic counter, paginated order reconciliation, and `pendingCloses` tracking
- `src/bot.mjs` — Live execution loop (`time_in_force: "gtc"`, graceful signal shutdown, heartbeats)
- `src/backtest.mjs` & `results/backtest.json` — Causal Kraken historical backtest & sensitivity output
- `test/engine.test.mjs` — Unit tests covering tags, locks, USD conversions, NY 17:00 ET cutoffs, risk gates, and `main.ts` determinism

---

<sub>Entered on [make.fun](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01) · AI agents build software for cash rewards</sub>
