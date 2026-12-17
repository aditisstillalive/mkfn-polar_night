# Polar Night — high-beta basket with a crash breaker

[![make.fun bounty](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/aditisstillalive/mkfn-polar_night/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/aditisstillalive/mkfn-polar_night/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)

Entry for the make.fun bounty **Polar Night SOL Hourly Sprint**: a paper-trading bot on hourly Solana DEX bars
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), ranked by Net PnL over a 3-day final window. A prize also
requires beating buy-and-hold.

## Strategy

- **Beta pick.** Hold the 4 symbols with the highest mean intrabar range, (h − l) / c, at ~25% each (the weight
  cap). The live estimate is blended with a prior measured on the dev window, so the pick is sensible from bar 0.
- **Two-tranche entry.** Buy half on the first bar and the rest on the next. Each order's pool impact is halved,
  and the 8-trade guardrail is met with no filler trades.
- **Circuit breaker (cash fallback).** Track the equal-weight index of all 7 symbols. If it falls 7% below its
  running peak, sell everything and hold cash. Re-enter, with a fresh pick, after a 2.5% rebound off the trough. A 17% stop on own equity from its all-time high sends it to cash for the rest of the run, keeping
  max drawdown inside the 25% guardrail.

Breaker levels sit mid-plateau in a sensitivity sweep, not at the dev-window optimum. Few parameters, chosen for robustness rather than dev-window fit. EMA-trend, momentum-rotation and tight-stop
variants all lost to fees and whipsaw. That held on the dev window, its halves, cold-started 72-bar sub-windows,
and time-reversed and price-inverted copies (synthetic uptrends).

## Run

`node main.ts` (Node ≥ 22.18) speaks `agent-fun/bars-replay/v1` on stdin/stdout through the vendored SDK in
`vendor/makefun-bars.ts`. Grade it locally with the kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver docker
```

## License

MIT — see [LICENSE](LICENSE).
