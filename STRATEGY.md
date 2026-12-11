# BTC Ledger — Strategy

## Idea

Trend-follow ETH, SOL and RAY against BTC on 15-minute candles, but only
when the trend is clear, and cut losers fast. The score is final BTC times
(1 − worst drawdown), so a trade must earn more than the drawdown it risks;
chasing every 15-minute wiggle pays 0.3% a round trip and loses to the fee.

## Signal (per asset, independent)

- Fast EMA (span 6) vs slow EMA (span 10) on closes, both in pBTC.
- `trend = (fast − slow) / slow`.
- **Buy** 30% of total holdings when `trend > +0.002` and holding nothing.
  The 0.2% dead zone keeps the bot out of chop: the naive 1-candle
  momentum baseline trades on every up candle and bleeds fees.
- **Sell** 100% of the position when `trend < −0.002`.
- **Stop-loss**: sell 100% when the close falls 3% below the position's
  volume-weighted entry. It rarely fires (it did not fire once on the
  practice window) but caps the damage if a trend breaks hard.

## Execution model

The bot simulates its own fills exactly like the replay: an order decided
on a line fills at the next candle's open (only when the next line is the
very next step), buys pay 0.3% on the spend, sells pay 0.3% on the
proceeds, and every trade is at least 20% of total holdings. It tracks its
BTC balance, positions and pending orders, so it never sends a buy it
knows the replay would reject for insufficient BTC, and never sends a
sell for a position it does not hold. Total holdings E is the BTC balance
plus every position valued at its latest close.

## Determinism

No randomness, no time, no network. The same candle lines always produce
the same decisions (verified: the local grader's two runs reproduce byte
for byte).

## Practice-window result (grade-local, --driver process)

- Score **1,042,357,411,488 pBTC** (1.0424 BTC)
- Final BTC **1,061,264,997,201 pBTC** (1.0613 BTC)
- Worst drawdown **17,816 millionths** (1.78%)
- 7 trades (ETH 1, SOL 1, RAY 5), 0 decisions rejected
- Parameters were tuned on this window only; the ranges around the pick
  (FAST 5–8, SLOW 10–18, THRESH 0.0015–0.003, BUY_PCT 20–40) all score
  1.037–1.042, so the pick sits in a flat, robust region rather than a
  sharp overfit peak.
