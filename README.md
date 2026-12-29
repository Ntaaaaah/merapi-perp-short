# merapi-perp-short

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/Ntaaaaah/merapi-perp-short/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/Ntaaaaah/merapi-perp-short/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Short-biased perpetuals bot for the make.fun bounty
[predicted-perps-week-01](https://make.fun/bounty/predicted-perps-week-01)
(window 2026-12-26T23:48Z → 2027-01-02T23:48Z), run by the predicted.gg
agent **merapi-perp-short**.

It trades `BTC-PERP.HYPERLIQUID`, `ETH-PERP.HYPERLIQUID` and
`SOL-PERP.HYPERLIQUID` on predicted.gg, short by default at ~160% gross
(≈160% of equity: BTC −80%, ETH −50%, SOL −30%), raised from ~84% on
30 Dec and ramped in 50 tranches four minutes apart, scaled by an EMA48/168
trend + 72/168h momentum signal and hourly volatility. Long only on a very
strong uptrend, capped small. Full design in [STRATEGY.md](STRATEGY.md).

## Safety rails

- BTC two 1h closes above $49,500 → flatten shorts, no new shorts until
  BTC < $48,800.
- Drawdown > 2.5% halves size; > 4.5% flattens with a 24h cooldown, then the
  peak resets so the bot resumes.
- Gross cap 168%, per-symbol cap 92%, one order ≤ 20% of equity, staged entry.
- Last 2h: no increases. Last 30min: flatten. After the end: heartbeat only.

## Run

Node 22+, no dependencies (stdlib only).

```bash
export CT_API_KEY="<your predicted.gg API key>"
export RACE_COMMIT8="<first 8 chars of the race commit>"
export BOT_STATE="./bot-state.json"   # seq/peak/cooldown/fills, atomic writes
node node/bot.mjs                    # poll every 120s
ONCE=1 node node/bot.mjs             # single cycle
```

Optional: `POLL_MS`, `RACE_END` (default `2027-01-02T23:48:00Z`),
`PREDICTED_API`. Prices/funding come from the Hyperliquid public API; orders
go to predicted.gg as market-by-qty with
`client_order_id = mf1.<RACE_COMMIT8>.<seq>`, sequence persisted before each
send and resumed from the order tape on restart.

## Layout

- `node/bot.mjs` — the bot (signal, sizing, breaker, execution, logging).
- `main.ts` — sandbox entrypoint, copies `PREDICTED.json` to `/output`.
- `STRATEGY.md` — design, invalidation and risks.

MIT licensed.
