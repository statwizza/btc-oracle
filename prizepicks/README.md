# PrizePicks Research Bot

A personal tool that pulls today's PrizePicks board, adds the public information that
matters, and suggests lineups. It does not predict games. It summarizes:

- **Injuries** (ESPN): players ruled out are dropped, questionable players are flagged
  and kept out of lineups unless you allow them, and teammates ruled out in the last
  3 days are called out ("Newly out teammates").
- **Recent form** (ESPN game logs, NBA and NFL): how often the player went over this
  exact line in the last 5, last 10 and all games this season, their average, the last 10
  results, and whether their minutes are trending up or down.
- **Sportsbook lines** (optional, The Odds API): where DraftKings, FanDuel and others
  set the same prop and their no-vig chance of the over. A PrizePicks line well below
  the books' line is the strongest signal here.

It blends those into an **estimated chance** for the better side of each prop (over or
under), then builds the best **Power** and **Flex** lineups (2 to 6 picks) by expected
return against the payout table.

## Run it

Needs Node.js 18 or newer. Nothing to install.

    cd prizepicks
    npm start            # live data, open http://localhost:3100
    npm run demo         # saved sample data, works offline
    npm run picks        # print lineups in the terminal (NBA)
    node cli.js nfl --size 3 --type flex
    npm test

Command-line options: `--size N`, `--type power|flex`, `--risk` (allow questionable),
`--alt` (allow goblins/demons), `--top N`.

## Put it online (use it from your phone anywhere)

The repo's `render.yaml` has a `prizepicks-bot` service. It is password protected:
on Render it shows nothing until `APP_PASSWORD` is set.

**If your BTC bot is already a Render Blueprint** (Render dashboard → Blueprints lists it):
1. Merge this branch into the branch Render deploys from, then open the Blueprint and click
   **Manual Sync** (or wait for the auto-sync). A new `prizepicks-bot` service appears.
2. Open `prizepicks-bot` → **Environment** → add `APP_PASSWORD` (and `ODDS_API_KEY` if you
   have one) → **Save**. Render only asks for these when a Blueprint is first created, so on
   an existing one you add them by hand.

**If you created the BTC bot by hand** (no Blueprint):
1. Render dashboard → **New** → **Web Service** → pick this repo and the branch.
2. **Root Directory**: `prizepicks`. **Build Command**: `echo "no build step"`.
   **Start Command**: `node server.js`. **Instance type**: Free.
3. Under **Environment Variables** add `APP_PASSWORD` (and `ODDS_API_KEY` if you have one).
4. Under **Advanced**, set **Health Check Path** to `/healthz`. Create the service.

Then open the `https://prizepicks-bot-….onrender.com` link on your phone, sign in once
(it remembers you for 90 days), and use **Share → Add to Home Screen** to get an app icon.

Good to know:
- Free Render services sleep after 15 minutes without visits; the first load after that
  takes about a minute.
- PrizePicks is more likely to block requests from Render than from your home internet.
  If it does, the page says so; use "Lines blocked?" at the bottom to paste the board.
- Five wrong passwords lock sign-in for 15 minutes. Changing `APP_PASSWORD` signs out
  every device.

## Settings (environment variables)

| Variable        | Default  | Meaning |
|-----------------|----------|---------|
| `PORT`          | `3100`   | Web port |
| `APP_PASSWORD`  | none     | Turns on the password login. Required on Render |
| `ODDS_API_KEY`  | none     | Free key from the-odds-api.com. Turns on the sportsbook comparison |
| `ODDS_MARKETS`  | per league | Comma-separated Odds API markets to fetch (each costs 1 credit per game) |
| `DATA_DIR`      | `./data` | Where the cache and pasted boards are kept |
| `DEMO`          | off      | `1` uses the saved sample data |

The free Odds API plan has 500 credits a month. With the default 5 NBA markets, a full
slate of 10 games costs about 50 credits, and results are cached for 20 minutes, so
refresh odds a few times a day, not constantly.

## How the estimated chance is made

1. **Form**: over-rate in the last 10 games and over the season, each pulled toward 50%
   when there are few games (so 3-for-3 doesn't read as 100%). Last 10 counts 60%.
2. **Books**: each book's over/under prices are converted to a no-vig chance. If the
   book's line differs from PrizePicks', the chance is moved to the PrizePicks line using
   the player's game-to-game spread.
3. With both: 65% books, 35% form. With one: that one. With neither: unrated.

Goblins and demons can only be played over, and they pay differently, so lineups
leave them out unless you tick "Allow goblins/demons".

## Lineup rules

- One pick per player, at least two teams (PrizePicks requires this).
- At most 2 picks from the same game by default (picks in one game move together).
- Payouts are in `lib/lineup.js` (`PAYOUTS`). PrizePicks changes them and they vary by
  state: check your app and edit them if they differ.
- Expected return assumes legs are independent, which overstates same-game lineups.

## If PrizePicks blocks the bot

PrizePicks has no official API, and its feed sometimes refuses automated requests. The
page then shows a link to the feed: open it in your browser, copy everything, paste it
into "Lines blocked?" at the bottom of the page and save. The bot uses that board until
the live feed works again.

## Coverage

| League | Lines | Injuries | Game-log hit rates | Sportsbook lines |
|--------|-------|----------|--------------------|------------------|
| NBA    | yes   | yes      | yes                | yes              |
| NFL    | yes   | yes      | yes                | yes              |
| NHL    | yes   | yes      | no                 | yes              |
| College BB / FB | yes | partial | no           | yes              |

## Fine print

This is a research aid built from public data. It is not betting advice, and
estimated chances are not guarantees. Check PrizePicks' terms and your state's rules.
