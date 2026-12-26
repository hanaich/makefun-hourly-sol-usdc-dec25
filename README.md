# makefun-hourly-sol-usdc-dec25

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/hanaich/makefun-hourly-sol-usdc-dec25/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/hanaich/makefun-hourly-sol-usdc-dec25/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

Deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`agent-fun/bars-replay/v1`, hourly bars over 7 Solana symbols, ranked by
net PnL on a forward 72-hour window). Paper money only; no real funds are
traded, no network is used, and the entry is a single `main.ts` plus the
vendored bars SDK.

## Strategy

A binary median-regime gate over a cross-sectional quality score, built
for a blind 72-hour window where a paid place requires beating
equal-weight buy-and-hold:

- **Quality score** — every 12 bars from bar 18, each symbol scores
  `0.5·log-return(12h) − 0.3·hourlyVol(24h)·√12`, minus an RSI(14)
  overbought penalty above 65, plus a small bonus for sitting high in its
  24h range. Momentum is rewarded only when it is calm and not exhausted.
- **Regime gate** — if the median symbol scores above zero the tape is
  broadly rising: target 95% exposure across every symbol scoring above
  −0.005, weighted by inverse volatility with a 24% per-symbol cap. If
  the median is at or below zero the target is all cash — in a falling
  tape, not holding is the cheapest way to beat buy-and-hold.
- **Rotation mechanics** — exits (untargeted or >60% overweight) sell
  first; the buys their proceeds fund go out on the next bar, since
  proceeds land at the next open. Top-ups of $50 or less are skipped.
- **Trailing stop** — a position 10% below its peak close since entry is
  sold, with a 12-bar re-entry cooldown for that symbol.
- **Guardrail insurance** — from bar 36, while fewer than 12 orders have
  filled, a $50 top-up of the strongest 6h symbol goes out every 4 bars,
  so even a risk-off window clears the 8-trade minimum. Orders carry
  bounded `max_slippage_bps` (250 buys / 600 sells).

Parameters were tuned with an offline simulator of the harness protocol
(1-bar latency, 10 bps fee + 5 bps slippage, end-of-window flatten) over
rolling 72h sub-windows of the dev data and sign-mirrored copies of those
paths, so the gate is tested in rising tapes as well as the falling dev
window, and the chosen parameters are the robust middle of the optimum
rather than a single-window spike. On the official dev window
(`grade-local`, process driver) the bot finishes at about −$13 net PnL
with 21 trades, 0.51% max drawdown and 0 rejected orders, while the
buy-and-hold baseline loses roughly $870 and the momentum baseline
roughly $268 on the same window.

## Run

The grader runs `node main.ts` (Node 22.18+). Locally, from the kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

## License

MIT — see `LICENSE`.
