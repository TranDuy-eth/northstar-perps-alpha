# northstar-perps-alpha

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/TranDuy-eth/northstar-perps-alpha/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/TranDuy-eth/northstar-perps-alpha/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Low-variance, dollar-neutral crypto perpetuals strategy engineered for **predicted-perps-week-01** on [predicted.gg](https://predicted.gg), optimized for annualized **MPPM (γ = 10)** over UTC daily splits (`365` periods/year).

Built strictly with **Node.js 22 standard library only** (zero third-party dependencies).

## Strategy Overview

Annualized `MPPM(gamma = 10)` imposes a steep `(gamma / 2) * sigma^2 = 5 * sigma^2` variance penalty on daily returns and scores any liquidation at `-100`. Rather than taking leveraged directional bets, `node/bot.mjs` runs a **market-neutral funding-carry + volatility-targeted cross-sectional momentum** portfolio across the most liquid Hyperliquid perpetuals (`BTC`, `ETH`, `SOL`, `HYPE`, `SUI`, `AVAX`, `LINK`, `DOGE` — mapped strictly to `<BASE>-PERP.HYPERLIQUID` with `asset_class: "crypto"`).

### Alpha Factors (v2)
1. **Funding-Carry Factor (50% weight):** Cross-sectional z-score of `-funding` (hourly rate from Hyperliquid `metaAndAssetCtxs`) blended with normalized premium basis. Longs collect negative funding; shorts collect positive funding to keep net carry positive.
2. **Historical 1h Candle Momentum + Exhaustion Filter (50% weight):** Fetches 48h of `1h` candles from Hyperliquid `candleSnapshot` (with rolling-price fallback) and computes volatility-adjusted 4h + 24h log returns, dampened when extreme moves signal short-term exhaustion/mean-reversion risk.

### Portfolio Construction, Maker Execution & Risk Guardrails (v2)
- **Strict Tradable Symbol Intersection:** Intersects candidate symbols strictly with live `GET /v1/instruments?asset_class=crypto&instrument_type=perp` (`tradable === true`) to skip unlisted contracts cleanly with zero `422 unknown_symbol` errors.
- **Passive Maker Limit Execution:** Routine entries, trims, and exits use `type: "limit"` (`time_in_force: "gtc"`) resting at Hyperliquid `l2Book` BBO (`bestBid` for buys, `bestAsk` for sells, falling back to `impactPxs` then `markPx * (1 -/+ 0.0002)`). Prices are formatted by `formatHyperliquidLimitPrice` to satisfy both instrument `price_increment` and Hyperliquid's `<= 5` significant figures OR whole-number rule. Unfilled resting orders older than `4` minutes (`STALE_ORDER_MS = 240_000`) are cancelled via `DELETE /v1/orders/<id>`, and duplicate orders on the same symbol are suppressed.
- **Anti-Churn Fee Discipline:** Enforces `RAMP_COOLDOWN_MS = 20m`, `STEADY_COOLDOWN_MS = 4h`, `REBALANCE_MIN_FRAC = 15%` equity drift floor, rank hysteresis (`SWAP_SCORE_MARGIN = 0.70` z-score), and `MAX_ORDERS_PER_UTC_DAY = 6` once `window_fills >= 12`.
- **Leg-Level Trailing Profit Lock:** Arms at `+1.8%` unrealized profit per leg and exits passively on a `0.8%` giveback from peak profit to protect gains under `MPPM(gamma = 10)`.
- **Dollar-Neutral Inverse-Vol Weighting:** Selects top-ranked longs and bottom-ranked shorts with matched long/short gross exposure so net BTC/market beta stays near zero.
- **Max Gross Exposure:** `<= 0.80x` equity (default `0.72x` = `0.36x` long / `0.36x` short; zero liquidation risk).
- **Max Single-Order Notional:** `<= 18%` of equity (strictly below predicted.gg's `25%` per-order limit).
- **Drawdown Circuit Breakers:** Cancels open orders and flattens all positions via `type: "market"` (`position_effect: "close"`) until the next UTC day if equity falls `-1.5%` from UTC-day open or `-3.0%` from peak equity.
- **Hard Perp-Only Guard:** Every outbound order is asserted to match `/^[A-Z0-9]+-PERP\.HYPERLIQUID$/` with `asset_class === "crypto"`.
- **100% Order Tagging:** Every order carries `client_order_id = "mf1.<commit8>.<n>"` with a monotonically increasing `seq` persisted outside the repository.
- **Day-1 Tranching:** Scales into the initial balanced long/short legs in 3 small tranches spaced `20m` apart to pass `window_fills >= 10` organically without artificial churn.

## Repository Layout

- `main.ts` — Offline, network-isolated sandbox entrypoint (copies `/bot/PREDICTED.json` to `/output/PREDICTED.json` deterministically).
- `PREDICTED.json` — Bind-by-receipt link to the bound predicted.gg agent.
- `node/bind.mjs` — Starter bind-by-receipt script (computes deterministic `mf1:<base32>` nonce and writes `PREDICTED.json`).
- `node/bot.mjs` — Live crypto perpetuals trading bot (supports `--dry-run` against public Hyperliquid data).
- `node/package.json` — Zero-dependency ESM manifest.

## Usage

### Dry-run (no API keys required)
```bash
node node/bot.mjs --dry-run --commit8 00000000
```

### Live trading (run on your own host with env vars — never commit keys)
```bash
CT_API_KEY=... RACE_COMMIT8=<8-hex-sha> node node/bot.mjs
```

Optional environment variables:
- `PREDICTED_API_URL` / `CT_API_URL` (default `https://api.predicted.gg`)
- `TRADE_SYMBOLS` (default `BTC-PERP.HYPERLIQUID,ETH-PERP.HYPERLIQUID,SOL-PERP.HYPERLIQUID,HYPE-PERP.HYPERLIQUID,SUI-PERP.HYPERLIQUID,AVAX-PERP.HYPERLIQUID,LINK-PERP.HYPERLIQUID,DOGE-PERP.HYPERLIQUID`)
- `POLL_INTERVAL_SEC` (default `60`)
- `MAX_GROSS_LEVERAGE` (default `0.72`, capped at `0.80`)
- `MAX_ORDER_EQUITY_FRAC` (default `0.18`, capped at `0.18`)
- `STATE_FILE` (external path for persisting monotonic `seq`, UTC-day open equity, peak equity, and rolling price history)
- `ONCE=1` (run one evaluation tick and exit)

## License

MIT — see [LICENSE](LICENSE).
