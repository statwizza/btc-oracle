# BTC 15-min Market Watch

A live bot for Kalshi's 15-minute Bitcoin markets (`KXBTC15M`). It makes a call each
round, paper-trades it, tracks whales, records every round for replay, and tunes its
own settings after each settled round. It never places real trades and needs no API keys.

Tabs: **Live** (signal, HOLD/EXIT, scoreboard), **BTC** (price, candles, buy/sell pressure),
**Whales** (big Kalshi bets and Coinbase trades), **Profit** (paper P&L, equity curve, trade log),
**Replay** (scrub through any recorded round), **Learning** (current settings and why they changed).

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
| `MODEL_WEIGHT` | `0.5`      | Starting blend: 0 = Kalshi price only, 1 = model only |
| `STAKE`        | `10`       | Paper dollars per round                         |
| `WHALE_KALSHI_USD` | `250`  | Kalshi bet size that counts as a whale          |
| `WHALE_BTC`    | `1`        | Coinbase trade size (BTC) that counts as a whale|
| `LEARN`        | `1`        | Set to `0` to freeze the settings               |
| `MIN_ROUNDS_TO_LEARN` | `8` | Full rounds recorded before learning starts     |
| `DATA_FILE`    | `data/state.json` | Where rounds, trades and settings are saved |
| Stripe vars    | see below  | Turn on paid Pro access                          |

## How the numbers are made

- **Model P(UP)**: chance BTC ends above the target. It assumes price moves
  randomly, with the swing size taken from the last hour of 1-minute Coinbase candles.
- **Kalshi implied P(UP)**: midpoint of the YES bid/ask.
- **Blended**: weighted average of the two. UP when it is 60% or more, DOWN when it is 40% or less, otherwise UNDETERMINED.
- **Flip risk**: how close the blend is to 50/50 (100% = coin flip).
- **Touch odds**: chance price crosses the target at least once before close.
- **Initial call**: the first UP/DOWN read in each window, locked. The feed logs every change after that.

## Selling access with Stripe

Billing is off until `STRIPE_SECRET_KEY` and at least one plan price are set; until then
everything is free. Offer any mix of weekly, monthly and yearly plans; with more than one,
GET PRO opens a plan picker showing each price and the savings on longer plans. With them set:

Visitors without an active subscription see the subscription page (`public/subscribe.html`):
the pitch, the plans, the public scoreboard and an access-key box. Subscribers see the bot.
Set `FREE_PREVIEW=1` to also offer a limited preview at `/preview`:

- **Preview:** confidence gauge, market direction, Kalshi market, Bitcoin, scoreboard.
- **Pro:** HOLD/EXIT calls, whales, paper profit, alerts, and the LAB (replay, learning, trade log).

Visitors click **GET PRO**, pay on Stripe Checkout, and come back unlocked. They get an
access key to unlock other devices (**I HAVE A KEY**). **MANAGE** opens Stripe's customer
portal to cancel or change cards. Access is checked against Stripe every few minutes, so
a cancelled subscription locks again on its own. No database or webhook is needed.

| Variable | Meaning |
|---|---|
| `STRIPE_SECRET_KEY` | Secret key from Stripe → Developers → API keys (`sk_test_…` to test, `sk_live_…` for real) |
| `STRIPE_PRICE_WEEKLY` | Price ID (`price_…`) of a weekly recurring price |
| `STRIPE_PRICE_MONTHLY` | Price ID of a monthly recurring price (`STRIPE_PRICE_ID` also works) |
| `STRIPE_PRICE_YEARLY` | Price ID of a yearly recurring price |
| `APP_URL` | Optional. Public address, e.g. `https://btc-oracle.onrender.com` |
| `OWNER_PASSWORD` | Optional. Shows an OWNER LOGIN link on the subscription page; the password unlocks everything for 30 days on that device. Changing it signs owners out. |
| `PUBLIC_MIN_ROUNDS` | Optional. Scored rounds before the subscription page shows the track record (default `100`); until then it shows "publishing soon" and progress only. |
| `SESSION_SECRET` | Optional but recommended. Any long random text; signs access keys. Changing it invalidates all keys. |

Turn on the customer portal once: Stripe → Settings → Billing → Customer portal → Save.

### Gift day passes

Every subscriber gets one gift key (shown after checkout and under **🎁 GIFT** in the bot).
A friend enters it with **I HAVE A KEY** and gets 24 hours of full access on that browser.
Each gift works once; the redemption is stored on the buyer's Stripe customer as
`metadata.gift_redeemed_at`, so it survives restarts.

## Discord auto-posting

Make a webhook for each channel (Edit Channel → Integrations → Webhooks → New Webhook →
Copy Webhook URL) and add it in Render. Any you leave out are skipped.

| Variable | Posts |
|---|---|
| `DISCORD_WHALE_WEBHOOK` | Whales to `#whale-alerts` |
| `DISCORD_CALLS_WEBHOOK` | New calls and EXITs to `#live-calls` |
| `DISCORD_RESULTS_WEBHOOK` | Each settled round to `#results` |
| `DISCORD_RECAP_WEBHOOK` | Daily recap to `#daily-recap` (defaults to the results channel) |
| `DISCORD_MIN_WHALE_USD` | Smallest Kalshi whale to post (default `500`) |
| `DISCORD_MIN_BTC` | Smallest BTC whale to post, in BTC (default `2`) |
| `DISCORD_RECAP_HOUR_UTC` | Hour (UTC) for the daily recap (default `0`) |
| `DISCORD_SITE_URL` | Link shown in posts (defaults to `APP_URL`) |
| `DISCORD_TEST` | Set to `1` once to post a "Connected" message in each channel on startup |

Posts are batched and spaced to stay under Discord's rate limits. Demo mode never posts
unless `DISCORD_IN_DEMO=1`.

## How it learns

After each settled round it replays the last (up to) 50 recorded rounds with 125
combinations of three settings: trust in its own model vs Kalshi's price, the
confidence needed to make a call, and how long a flip must last before EXIT. If the
best combination beats the current one by a clear margin, each setting moves one
step toward it. Past-round results flatter whatever fits them best, so judge the
bot by the Profit tab, which only counts trades made live.

## Caveats

- On Render's free plan the disk is wiped on restart, so history, paper P&L and
  learned settings reset when the service sleeps or redeploys. A paid instance with a
  persistent disk (set `DATA_FILE` to a path on it) keeps them.

- Kalshi settles on the CF Benchmarks BTC index (averaged over the final minute),
  not on Coinbase, so near the target the two can disagree.
- Over 15 minutes, BTC is close to random and Kalshi's price already reflects
  what traders know. Nothing here is a proven edge, so don't trade on it as if it were.
