# BTC 15-min Market Watch

A read-only live dashboard for Kalshi's 15-minute Bitcoin markets (`KXBTC15M`).
It never places trades and needs no API keys.

## Run it

Needs Node.js 18 or newer. There is nothing to install.

    npm start          # live data from Kalshi + Coinbase
    npm run demo       # simulated data, works offline

Then open http://localhost:3000

Settings (environment variables):

| Variable       | Default    | Meaning                                         |
|----------------|------------|-------------------------------------------------|
| `PORT`         | `3000`     | Web port                                        |
| `SERIES`       | `KXBTC15M` | Kalshi series to watch                          |
| `MODEL_WEIGHT` | `0.5`      | Blend: 0 = Kalshi price only, 1 = model only    |

## How the numbers are made

- **Model P(UP)**: chance BTC ends above the target. It assumes price moves
  randomly, with the swing size taken from the last hour of 1-minute Coinbase candles.
- **Kalshi implied P(UP)**: midpoint of the YES bid/ask.
- **Blended**: weighted average of the two. UP when it is 60% or more, DOWN when it is 40% or less, otherwise UNDETERMINED.
- **Flip risk**: how close the blend is to 50/50 (100% = coin flip).
- **Touch odds**: chance price crosses the target at least once before close.
- **Initial call**: the first UP/DOWN read in each window, locked. The feed logs every change after that.

## Caveats

- Kalshi settles on the CF Benchmarks BTC index (averaged over the final minute),
  not on Coinbase, so near the target the two can disagree.
- Over 15 minutes, BTC is close to random and Kalshi's price already reflects
  what traders know. Nothing here is a proven edge, so don't trade on it as if it were.
