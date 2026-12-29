# Strategy — merapi-perp-short

Bounty: [predicted-perps-week-01](https://make.fun/bounty/predicted-perps-week-01)
Window: 2026-12-26T23:48Z → 2027-01-02T23:48Z. Direction: **short bias**, ~80%
gross staged, survive first — never go negative if we can help it, chase top 10 by
not blowing up while others over-lever.

## Universe

`BTC-PERP.HYPERLIQUID`, `ETH-PERP.HYPERLIQUID`, `SOL-PERP.HYPERLIQUID`
(asset_class `crypto`) via predicted.gg. Prices/funding from the Hyperliquid
public API (`candleSnapshot` 1h, `metaAndAssetCtxs`, `allMids`).

## Signal

Per symbol, hourly closes (200h lookback):

- Trend: EMA48 vs EMA168.
- Momentum: 72h and 168h returns.
- Volatility: stdev of hourly log returns over 72h, used to scale size down
  when the market gets wild.

Score ∈ [-1, 1]; negative = downtrend.

## Sizing (short by default)

Base weights: BTC −42%, ETH −26%, SOL −16% of equity (gross ≈ 84% target, ~80% live),
scaled by signal and volatility. A downtrend deepens the short; an uptrend
shrinks it. Long only when score > 0.55 (very strong trend), capped at +3%
per symbol. Hard caps: gross 88%, per-symbol 48%, single order 20% of equity, staged entry.

Extreme funding against a position shrinks that side toward zero (e.g. deeply
negative funding makes shorts pay, so the short is cut).

## Invalidation

If BTC prints **two consecutive 1h closes above $49,500**, the short thesis
is dead: flatten shorts and do not short again until BTC falls back below
$49,500 (hysteresis, no flip-flopping at the level).

## Drawdown breaker

- Drawdown > 2% from peak: halve size.
- Drawdown > 3.5%: flatten and cool down 24h, then reset the peak so the bot
  resumes instead of sitting flat for the rest of the race.

## Execution

Market orders by quantity, `client_order_id = mf1.<RACE_COMMIT8>.<seq>`.
Sequence is persisted **before** sending and resumed from the `/v1/orders`
tape on restart, so ids never collide. Rebalance band ≈ 0.8% of equity,
staged 60% toward target, 10-minute cooldown per symbol — fills accumulate
steadily (≥10 within hours) without churn. Quantity increments: BTC 0.00001,
ETH 0.0001, SOL 0.01.

## Deadline handling

- Last 2h before race end: no position increases.
- Last 30min: flatten fully.
- After race end: heartbeat only, no orders.

## Risks

- A violent short squeeze / gap up through invalidation before the 1h closes
  confirm — mitigated by staged entry, the 88% hard cap and the tighter $49,500 invalidation.
- Funding flips against shorts in a panic bid — mitigated by the funding cut.
- API shape drift on predicted.gg — parsing is defensive (multiple field
  names/endpoints), and a failed cycle logs and retries next poll.
- Restart mid-race — state (seq, peak, cooldown, last order, fills,
  invalidation) is persisted atomically to `BOT_STATE`.
