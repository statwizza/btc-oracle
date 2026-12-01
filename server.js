// BTC 15-minute market bot — read-only, paper trading only.
// Pulls BTC data from Coinbase and the live Kalshi KXBTC15M market, makes a call
// each round, paper-trades it, tracks whales, records every round for replay,
// and tunes its own settings after each settled round.
//
// Usage:  node server.js          (live data)
//         DEMO=1 node server.js   (simulated data, no network needed)
// Requires Node 18+ (built-in fetch). No npm dependencies.

const http = require("http");
const fs = require("fs");
const path = require("path");
const billing = require("./billing");
const discord = require("./discord");
const discordRoles = require("./discord-roles");

const env = (k, d) => (process.env[k] != null && process.env[k] !== "" ? Number(process.env[k]) : d);
const PORT = env("PORT", 3000);
const DEMO = process.env.DEMO === "1";
const SERIES = process.env.SERIES || "KXBTC15M";
const STAKE = env("STAKE", 10); // paper dollars per round
const WHALE_KALSHI_USD = env("WHALE_KALSHI_USD", 250);
const WHALE_BTC = env("WHALE_BTC", 1);
const LEARN = process.env.LEARN !== "0";
const MIN_ROUNDS_TO_LEARN = env("MIN_ROUNDS_TO_LEARN", 8);
const LEARN_WINDOW = 50; // most recent full rounds used for learning
const KEEP_ROUNDS = 96; // 24 hours of 15-minute rounds
const ROUND_MS = env("ROUND_SECS", 900) * 1000; // demo only
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data", "state.json");
const KALSHI = "https://api.elections.kalshi.com/trade-api/v2";
// Discord posting (see discord.js). Off in demo mode unless asked, so fake data never reaches real channels.
const POST = discord.enabled && (!DEMO || process.env.DISCORD_IN_DEMO === "1");
const COINBASE = "https://api.exchange.coinbase.com/products/BTC-USD";

// Settings the learner may move, one grid step per settled round.
const GRID = {
  weight: [0, 0.25, 0.5, 0.75, 1], // trust in own model vs Kalshi price
  entry: [0.55, 0.6, 0.65, 0.7, 0.75], // confidence needed to make a call
  exitSecs: [5, 10, 20, 40, 0], // how long a flip must last before EXIT (0 = never exit)
};
const DEFAULT_PARAMS = { weight: env("MODEL_WEIGHT", 0.5), entry: 0.6, exitSecs: env("EXIT_CONFIRM_SECS", 10) };

// ---------------------------------------------------------------- state
const state = {
  spot: null,
  spotHistory: [], // [{t, p}] last ~20 min
  sigma1m: null,
  candles: [], // last 60 one-minute candles {t,o,h,l,c,v}, oldest first
  stats: null, // 24h stats {open, high, low, last, volume}
  market: null,
  book: { yes: [], no: [] },
  rounds: {}, // ticker -> round record (see newRound)
  outcomes: [], // official results, newest first
  scored: [], // our calls vs official results, newest first
  ledger: [], // paper trades, newest first
  whales: [], // newest first
  cbFlow: [], // recent Coinbase trades {t, buy, usd} for pressure
  seen: new Set(),
  params: { ...DEFAULT_PARAMS },
  learn: { history: [], leaderboard: [], status: "", calib: null },
  startedAt: Date.now(),
  lastRecap: null, // date key of the last Discord daily recap
  errors: {},
  latency: {},
  view: null,
};

// ---------------------------------------------------------------- math
function normCdf(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}
function stdev(a) {
  if (a.length < 2) return null;
  const m = a.reduce((s, v) => s + v, 0) / a.length;
  return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1));
}
function probAbove(spot, strike, secs, sigma1m) {
  if (!spot || !strike || !sigma1m) return null;
  if (secs <= 0) return spot > strike ? 1 : 0;
  return normCdf(Math.log(spot / strike) / (sigma1m * Math.sqrt(secs / 60)));
}
function touchProb(spot, strike, secs, sigma1m) {
  if (!spot || !strike || !sigma1m || secs <= 0) return null;
  const sd = sigma1m * Math.sqrt(secs / 60);
  return Math.min(1, 2 * (1 - normCdf(Math.abs(Math.log(spot / strike)) / sd)));
}
const r2 = (v) => (v == null ? null : Math.round(v * 100) / 100);
const r4 = (v) => (v == null ? null : Math.round(v * 10000) / 10000);
const blend = (pm, pk, w) => (pm != null && pk != null ? w * pm + (1 - w) * pk : pm ?? pk);
const validPrice = (c) => c != null && c >= 1 && c <= 99;

// ---------------------------------------------------------------- trading rules
// Shared by the live bot and the replay learner, so both follow identical rules.
function callFor(p, entry) {
  if (p == null) return "UNDETERMINED";
  if (p >= entry) return "UP";
  if (p <= 1 - entry) return "DOWN";
  return "UNDETERMINED";
}

// Advance one tick. st: {side, at, entryPrice, oppSince, exitAt, exitPrice}
// prices: {ya, yb, na, nb} in cents.
function advance(st, p, t, prm, prices) {
  const call = callFor(p, prm.entry);
  if (!st.side) {
    if (call !== "UNDETERMINED") {
      st.side = call; st.at = t;
      const ask = call === "UP" ? prices.ya : prices.na;
      st.entryPrice = validPrice(ask) ? ask : null;
    }
  } else if (!st.exitAt) {
    const opposite = call !== "UNDETERMINED" && call !== st.side;
    if (opposite) st.oppSince ??= t; else st.oppSince = null;
    if (prm.exitSecs > 0 && st.oppSince != null && t - st.oppSince >= prm.exitSecs * 1000) {
      st.exitAt = t;
      const bid = st.side === "UP" ? prices.yb : prices.nb;
      st.exitPrice = validPrice(bid) ? bid : null;
    }
  }
  return call;
}

// Kalshi taker fee: ceil(0.07 * contracts * P * (1-P)) to the cent.
const fee = (contracts, cents) => Math.ceil(0.07 * contracts * (cents / 100) * (1 - cents / 100) * 100 - 1e-9) / 100; // -1e-9 guards float error

function tradeResult(st, result) {
  if (!st.side || !st.entryPrice) return null;
  const contracts = Math.floor((STAKE * 100) / st.entryPrice);
  if (!contracts) return null;
  let pnl = -(contracts * st.entryPrice) / 100 - fee(contracts, st.entryPrice);
  const sold = st.exitAt && st.exitPrice;
  if (sold) pnl += (contracts * st.exitPrice) / 100 - fee(contracts, st.exitPrice);
  else if (st.side === result) pnl += contracts;
  return { side: st.side, contracts, entryPrice: st.entryPrice, exitPrice: sold ? st.exitPrice : null, pnl: r2(pnl), win: pnl > 0 };
}

// Replay a recorded round with a given set of params.
// tick layout: [t, spot, pModel, pMarket, yesAsk, yesBid, noAsk, noBid]
function simulate(round, prm) {
  const st = {};
  for (const k of round.ticks) {
    advance(st, blend(k[2], k[3], prm.weight), k[0], prm, { ya: k[4], yb: k[5], na: k[6], nb: k[7] });
  }
  return { st, trade: round.result ? tradeResult(st, round.result) : null };
}

// ---------------------------------------------------------------- rounds
function newRound(m) {
  return {
    ticker: m.ticker, strike: m.strike, openTime: m.openTime, closeTime: m.closeTime,
    params: { ...state.params }, // settings frozen for this round
    ticks: [], events: [], whales: [], flow: { up: 0, down: 0 },
    st: {}, initialCall: null, lastStatus: null, lastCall: null,
    result: null, trade: null,
  };
}
const isComplete = (r) => r.ticks.length >= 0.85 * ((r.closeTime - r.openTime) / 1000);

function pruneRounds() {
  const list = Object.values(state.rounds).sort((a, b) => a.closeTime - b.closeTime);
  for (const r of list.slice(0, Math.max(0, list.length - KEEP_ROUNDS))) delete state.rounds[r.ticker];
}

// Store an official result, settle the paper trade, then learn.
function recordResult(ticker, result, closeTime) {
  if (result !== "yes" && result !== "no") return;
  if (state.outcomes.some((o) => o.ticker === ticker)) return;
  const dir = result === "yes" ? "UP" : "DOWN";
  state.outcomes.unshift({ ticker, result: dir, closeTime });
  state.outcomes.sort((a, b) => b.closeTime - a.closeTime).splice(96); // 24h, so paper trades can still settle

  const r = state.rounds[ticker];
  if (!r) return;
  r.result = dir;
  if (r.initialCall) {
    state.scored.unshift({
      ticker, closeTime, call: r.initialCall.call, result: dir, win: r.initialCall.call === dir,
      exited: Boolean(r.st.exitAt), exitSaved: Boolean(r.st.exitAt) && r.initialCall.call !== dir, prob: r.initialCall.prob,
    });
    state.scored.splice(200);
  }
  r.trade = tradeResult(r.st, dir);
  if (r.trade) {
    state.ledger.unshift({ ticker, closeTime, result: dir, ...r.trade, params: r.params });
    state.ledger.splice(500);
  }
  learn(ticker);
  if (POST) {
    const wins = state.scored.filter((x) => x.win).length;
    discord.result({
      ticker, closeTime, result: dir, call: r.initialCall?.call ?? null, exited: Boolean(r.st.exitAt), trade: r.trade,
      record: { wins, losses: state.scored.length - wins }, paperTotal: state.ledger.reduce((a, x) => a + x.pnl, 0),
    });
  }
  save();
}

// ---------------------------------------------------------------- learner
function evaluate(rounds, prm) {
  let pnl = 0, trades = 0, wins = 0;
  for (const r of rounds) {
    const { trade } = simulate(r, prm);
    if (trade) { pnl += trade.pnl; trades++; if (trade.win) wins++; }
  }
  return { pnl: r2(pnl), trades, wins };
}

function calibration(rounds) {
  // Brier score (lower = better) of model vs Kalshi price, sampled at minutes 3, 7 and 11.
  let bm = 0, bk = 0, n = 0;
  for (const r of rounds) {
    const y = r.result === "UP" ? 1 : 0;
    for (const min of [3, 7, 11]) {
      const t = r.openTime + min * 60000;
      const k = r.ticks.find((x) => x[0] >= t);
      if (!k || k[2] == null || k[3] == null) continue;
      bm += (k[2] - y) ** 2; bk += (k[3] - y) ** 2; n++;
    }
  }
  return n ? { model: r4(bm / n), market: r4(bk / n), samples: n } : null;
}

function learn(ticker) {
  const done = Object.values(state.rounds).filter((r) => r.result && isComplete(r))
    .sort((a, b) => a.closeTime - b.closeTime).slice(-LEARN_WINDOW);
  state.learn.calib = calibration(done);
  state.learn.rounds = done.length;
  if (!LEARN) { state.learn.status = "Learning is turned off (LEARN=0)."; return; }
  if (done.length < MIN_ROUNDS_TO_LEARN) {
    state.learn.status = `Collecting data: ${done.length} of ${MIN_ROUNDS_TO_LEARN} full rounds needed before it starts adjusting.`;
    return;
  }
  const results = [];
  for (const weight of GRID.weight) for (const entry of GRID.entry) for (const exitSecs of GRID.exitSecs) {
    results.push({ params: { weight, entry, exitSecs }, ...evaluate(done, { weight, entry, exitSecs }) });
  }
  results.sort((a, b) => b.pnl - a.pnl);
  state.learn.leaderboard = results.slice(0, 5);
  const cur = evaluate(done, state.params);
  state.learn.current = cur;
  const best = results[0];

  // Only move if the best settings beat the current ones by a real margin,
  // and then only one grid step per setting, so one lucky round can't swing it.
  const margin = Math.max(1, Math.abs(cur.pnl) * 0.1);
  if (best.pnl - cur.pnl < margin) {
    state.learn.status = `Kept settings after replaying ${done.length} rounds: current $${cur.pnl.toFixed(2)}, best $${best.pnl.toFixed(2)} (not enough better to change).`;
    return;
  }
  const next = { ...state.params };
  for (const key of Object.keys(GRID)) {
    const g = GRID[key], i = g.indexOf(state.params[key]), j = g.indexOf(best.params[key]);
    if (i === -1) next[key] = best.params[key];
    else if (j !== i) next[key] = g[i + Math.sign(j - i)];
  }
  const from = { ...state.params };
  state.params = next;
  const after = evaluate(done, next);
  state.learn.history.unshift({
    at: Date.now(), ticker, from, to: next, rounds: done.length,
    before: cur.pnl, after: after.pnl, best: best.pnl,
  });
  state.learn.history.splice(50);
  state.learn.status = `Adjusted after round ${ticker}: replay P&L $${cur.pnl.toFixed(2)} → $${after.pnl.toFixed(2)} over ${done.length} rounds.`;
}

// ---------------------------------------------------------------- persistence
function save() {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const rounds = Object.values(state.rounds).filter((r) => r.result);
    const data = {
      v: 1, params: state.params, learn: { history: state.learn.history }, lastRecap: state.lastRecap,
      outcomes: state.outcomes, scored: state.scored, ledger: state.ledger, rounds,
    };
    fs.writeFileSync(DATA_FILE + ".tmp", JSON.stringify(data));
    fs.renameSync(DATA_FILE + ".tmp", DATA_FILE);
  } catch (e) {
    state.errors.save = "Could not save history: " + e.message;
  }
}
function load() {
  if (DEMO) return;
  try {
    const d = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    Object.assign(state.params, d.params || {});
    state.learn.history = d.learn?.history || [];
    state.lastRecap = d.lastRecap || null;
    state.outcomes = d.outcomes || [];
    state.scored = d.scored || [];
    state.ledger = d.ledger || [];
    for (const r of d.rounds || []) state.rounds[r.ticker] = r;
    learn(null);
    console.log(`Loaded ${Object.keys(state.rounds).length} saved rounds from ${DATA_FILE}`);
  } catch { /* first run */ }
}

// ---------------------------------------------------------------- data sources
async function getJSON(url, key) {
  const t0 = Date.now();
  const r = await fetch(url, { headers: { "User-Agent": "btc15-dashboard", Accept: "application/json" } });
  state.latency[key] = Date.now() - t0;
  if (!r.ok) throw new Error(`${key} HTTP ${r.status}`);
  return r.json();
}
const cents = (v, dollars) => (v != null ? Number(v) : dollars != null ? Math.round(Number(dollars) * 100) : null);

function normalizeMarket(m) {
  return {
    ticker: m.ticker, title: m.title, subtitle: m.yes_sub_title || m.subtitle || "",
    strike: Number(m.floor_strike ?? m.cap_strike ?? NaN) || null, strikeType: m.strike_type,
    openTime: Date.parse(m.open_time), closeTime: Date.parse(m.close_time),
    yesBid: cents(m.yes_bid, m.yes_bid_dollars), yesAsk: cents(m.yes_ask, m.yes_ask_dollars),
    noBid: cents(m.no_bid, m.no_bid_dollars), noAsk: cents(m.no_ask, m.no_ask_dollars),
    last: cents(m.last_price, m.last_price_dollars), volume: m.volume ?? null, openInterest: m.open_interest ?? null,
  };
}
function normalizeBook(ob) {
  const side = (arr, dollars) => {
    if (arr) return arr.map(([p, q]) => [Number(p), Number(q)]);
    if (dollars) return dollars.map(([p, q]) => [Math.round(Number(p) * 100), Number(q)]);
    return [];
  };
  return { yes: side(ob?.yes, ob?.yes_dollars).sort((a, b) => b[0] - a[0]), no: side(ob?.no, ob?.no_dollars).sort((a, b) => b[0] - a[0]) };
}

async function poll(key, fn) {
  try { await fn(); delete state.errors[key]; } catch (e) { state.errors[key] = e.message; }
}
const pollSpot = () => poll("spot", async () => pushSpot(Number((await getJSON(`${COINBASE}/ticker`, "coinbase")).price)));
const pollStats = () => poll("stats", async () => {
  const s = await getJSON(`${COINBASE}/stats`, "stats");
  state.stats = { open: +s.open, high: +s.high, low: +s.low, last: +s.last, volume: +s.volume };
});
const pollCandles = () => poll("candles", async () => {
  const c = await getJSON(`${COINBASE}/candles?granularity=60`, "candles"); // [time, low, high, open, close, volume], newest first
  state.candles = c.slice(0, 60).reverse().map((x) => ({ t: x[0] * 1000, l: x[1], h: x[2], o: x[3], c: x[4], v: x[5] }));
  const closes = c.slice(0, 61).map((x) => x[4]).reverse();
  state.sigma1m = stdev(closes.slice(1).map((p, i) => Math.log(p / closes[i])));
});
const pollKalshi = () => poll("kalshi", async () => {
  const j = await getJSON(`${KALSHI}/markets?series_ticker=${SERIES}&status=open&limit=20`, "kalshi");
  const now = Date.now();
  const live = (j.markets || []).map(normalizeMarket)
    .filter((m) => m.closeTime > now && m.openTime <= now).sort((a, b) => a.closeTime - b.closeTime)[0];
  state.market = live || null;
  if (live) state.book = normalizeBook((await getJSON(`${KALSHI}/markets/${live.ticker}/orderbook?depth=6`, "orderbook")).orderbook);
});
const pollSettled = () => poll("settled", async () => {
  const j = await getJSON(`${KALSHI}/markets?series_ticker=${SERIES}&status=settled&limit=24`, "settled");
  for (const m of j.markets || []) recordResult(m.ticker, m.result, Date.parse(m.close_time));
});

function markSeen(id) {
  if (state.seen.has(id)) return false;
  state.seen.add(id);
  if (state.seen.size > 6000) state.seen = new Set([...state.seen].slice(-3000));
  return true;
}
function addWhale(w) {
  state.whales.unshift(w);
  state.whales.splice(80);
  const m = state.market, r = m && state.rounds[m.ticker];
  if (r && w.t >= r.openTime) { r.whales.push(w); r.whales.splice(0, Math.max(0, r.whales.length - 60)); }
  if (POST && (w.src === "btc" || (m && w.ticker === m.ticker))) {
    discord.whale(w, m ? { strike: m.strike, spot: state.spot, secsLeft: Math.max(0, (m.closeTime - Date.now()) / 1000), flow: r?.flow } : null);
  }
}
function kalshiTrade(tr) {
  const count = Number(tr.count ?? tr.count_fp ?? 0);
  const yes = tr.taker_side === "yes";
  const price = yes ? cents(tr.yes_price, tr.yes_price_dollars) : cents(tr.no_price, tr.no_price_dollars);
  const usd = (count * price) / 100;
  const r = state.rounds[tr.ticker];
  if (r) r.flow[yes ? "up" : "down"] += usd;
  if (usd >= WHALE_KALSHI_USD) addWhale({ src: "kalshi", t: Date.parse(tr.created_time) || Date.now(), side: yes ? "UP" : "DOWN", usd: r2(usd), count, price, ticker: tr.ticker });
}
function coinbaseTrade(tr) {
  // Coinbase reports the maker's side, so the aggressor (taker) is the opposite.
  const buy = tr.side === "sell";
  const size = Number(tr.size), price = Number(tr.price), t = Date.parse(tr.time) || Date.now();
  state.cbFlow.push({ t, buy, usd: size * price });
  if (size >= WHALE_BTC) addWhale({ src: "btc", t, side: buy ? "UP" : "DOWN", usd: r2(size * price), size, price });
}
const pollKalshiTrades = () => poll("trades", async () => {
  if (!state.market) return;
  const j = await getJSON(`${KALSHI}/markets/trades?ticker=${state.market.ticker}&limit=100`, "trades");
  for (const tr of (j.trades || []).reverse()) if (markSeen("k" + tr.trade_id)) kalshiTrade(tr);
});
const pollCoinbaseTrades = () => poll("cbtrades", async () => {
  const j = await getJSON(`${COINBASE}/trades?limit=100`, "cbtrades");
  for (const tr of j.reverse()) if (markSeen("c" + tr.trade_id)) coinbaseTrade(tr);
});

function pushSpot(p) {
  state.spot = p;
  state.spotHistory.push({ t: Date.now(), p });
  const cutoff = Date.now() - 20 * 60 * 1000;
  while (state.spotHistory.length && state.spotHistory[0].t < cutoff) state.spotHistory.shift();
}

// ---------------------------------------------------------------- demo mode
const demo = { price: 58200, strike: null, window: null, open24: 57400 };
function demoTick() {
  const now = Date.now();
  const win = Math.floor(now / ROUND_MS) * ROUND_MS;
  demo.price *= Math.exp((Math.random() - 0.5) * 2 * 0.00012);
  if (demo.window !== win) {
    if (demo.window && state.market) recordResult(state.market.ticker, demo.price > demo.strike ? "yes" : "no", state.market.closeTime);
    demo.window = win;
    demo.strike = Math.round(demo.price * 100) / 100;
  }
  pushSpot(demo.price);
  state.sigma1m = 0.00069 * Math.sqrt(900000 / ROUND_MS); // keeps demo odds lively for short test rounds
  // 1-minute candles built from the simulated price
  const mt = Math.floor(now / 60000) * 60000, last = state.candles.at(-1);
  if (!last || last.t !== mt) { state.candles.push({ t: mt, o: demo.price, h: demo.price, l: demo.price, c: demo.price, v: 0 }); state.candles.splice(0, Math.max(0, state.candles.length - 60)); }
  const cd = state.candles.at(-1); cd.h = Math.max(cd.h, demo.price); cd.l = Math.min(cd.l, demo.price); cd.c = demo.price; cd.v += Math.random() * 3;
  state.stats = { open: demo.open24, high: Math.max(58600, demo.price), low: Math.min(57100, demo.price), last: demo.price, volume: 9123.4 };

  const secs = (win + ROUND_MS - now) / 1000;
  const fair = probAbove(demo.price, demo.strike, secs, state.sigma1m);
  const mid = Math.round(Math.min(0.97, Math.max(0.03, fair + (Math.random() - 0.5) * 0.06)) * 100);
  const d = new Date(win + ROUND_MS);
  state.market = {
    ticker: `${SERIES}-DEMO-${String(d.getUTCHours()).padStart(2, "0")}${String(d.getUTCMinutes()).padStart(2, "0")}${ROUND_MS < 900000 ? String(d.getUTCSeconds()).padStart(2, "0") : ""}`,
    title: "BTC price up in next 15 mins? (DEMO)", subtitle: "", strike: demo.strike, strikeType: "greater",
    openTime: win, closeTime: win + ROUND_MS,
    yesBid: mid - 1, yesAsk: mid + 1, noBid: 99 - mid, noAsk: 101 - mid,
    last: mid, volume: 800000 + Math.floor(Math.random() * 400000), openInterest: 500000,
  };
  state.book = {
    yes: Array.from({ length: 6 }, (_, i) => [Math.max(1, mid - 1 - i), Math.floor(Math.random() * 12000)]),
    no: Array.from({ length: 6 }, (_, i) => [Math.max(1, 99 - mid - i), Math.floor(Math.random() * 7000)]),
  };
  // fake trade flow and occasional whales
  const buy = Math.random() < 0.5;
  state.cbFlow.push({ t: now, buy, usd: Math.random() * 40000 });
  const r = state.rounds[state.market.ticker];
  if (r) r.flow[Math.random() < mid / 100 ? "up" : "down"] += Math.random() * 120;
  if (Math.random() < 0.04) {
    const yes = Math.random() < mid / 100, price = yes ? mid + 1 : 101 - mid, count = 300 + Math.floor(Math.random() * 3000);
    if (r) r.flow[yes ? "up" : "down"] += (count * price) / 100;
    addWhale({ src: "kalshi", t: now, side: yes ? "UP" : "DOWN", usd: r2((count * price) / 100), count, price, ticker: state.market.ticker });
  }
  if (Math.random() < 0.03) {
    const size = r2(1 + Math.random() * 8);
    addWhale({ src: "btc", t: now, side: buy ? "UP" : "DOWN", usd: r2(size * demo.price), size, price: demo.price });
  }
  state.latency = { kalshi: 0, coinbase: 0 };
}

// ---------------------------------------------------------------- scalp meter
// Scores whether *conditions* suit quick in-and-out trades on the YES/NO contract.
// It says nothing about which way to trade or whether a trade will profit.
function scalpConditions(r, m, secs, now) {
  if (!validPrice(m.yesBid) || !validPrice(m.yesAsk)) return null;
  const spread = m.yesAsk - m.yesBid;
  const mid = (m.yesAsk + m.yesBid) / 2;
  const top = (side) => (state.book[side] || []).slice(0, 3).reduce((a, x) => a + x[1], 0);
  const depth = Math.min(top("yes"), top("no"));
  const mids = r.ticks.filter((k) => k[0] >= now - 120000 && validPrice(k[4]) && validPrice(k[5])).map((k) => [k[0], (k[4] + k[5]) / 2]);
  const range = mids.length ? Math.max(...mids.map((x) => x[1])) - Math.min(...mids.map((x) => x[1])) : 0;
  const ago = mids.find((x) => x[0] >= now - 30000);
  const momentum = ago ? mid - ago[1] : 0;
  const p = mid / 100;
  const feeRound = 2 * 0.07 * p * (1 - p) * 100; // Kalshi taker fee in and out, cents per contract
  const cost = spread + feeRound; // what a round trip costs before any profit
  const warm = mids.length >= 60;

  const f = [];
  const add = (key, label, score, value, note) => f.push({ key, label, score, value, note, level: score >= 0.7 ? "good" : score >= 0.4 ? "ok" : "bad" });
  add("spread", "Spread", spread <= 1 ? 1 : spread <= 2 ? 0.8 : spread <= 3 ? 0.5 : spread <= 5 ? 0.2 : 0, `${spread}¢`,
    spread <= 2 ? "tight, cheap to get in and out" : spread <= 3 ? "a bit wide" : "wide, you start well behind");
  add("depth", "Liquidity", depth >= 5000 ? 1 : depth >= 2000 ? 0.7 : depth >= 500 ? 0.4 : 0.1, `${depth.toLocaleString("en-US")}`,
    depth >= 2000 ? "deep book near the best prices" : depth >= 500 ? "thin, size in small" : "very thin, exits may slip");
  add("move", "Movement vs costs", !warm ? 0.3 : range >= 2 * cost ? 1 : range >= cost ? 0.6 : range >= 0.5 * cost ? 0.3 : 0,
    `${range.toFixed(1)}¢ vs ${cost.toFixed(1)}¢`, !warm ? "warming up, needs 1 minute of data" : range >= 2 * cost ? "moving well beyond round-trip costs" : range >= cost ? "barely covers costs" : "not moving enough to beat costs");
  add("time", "Time left", secs < 120 ? 0 : secs < 180 ? 0.4 : secs > 840 ? 0.5 : 1, `${Math.floor(secs / 60)}:${String(Math.floor(secs % 60)).padStart(2, "0")}`,
    secs < 120 ? "final 2 minutes: prices jump and dry up" : secs < 180 ? "getting late" : secs > 840 ? "round just opened, still settling" : "good window");
  add("zone", "Price zone", mid >= 20 && mid <= 80 ? 1 : mid >= 10 && mid <= 90 ? 0.5 : 0, `${mid.toFixed(0)}¢`,
    mid >= 20 && mid <= 80 ? "room to move both ways" : "near the edge, little room left");

  const W = { spread: 0.25, depth: 0.2, move: 0.3, time: 0.15, zone: 0.1 };
  let score = Math.round(100 * f.reduce((a, x) => a + W[x.key] * x.score, 0));
  if (secs < 120) score = Math.min(score, 25);
  const verdict = score >= 70 ? "GOOD" : score >= 45 ? "OK" : "POOR";
  return {
    score, verdict, factors: f, spread, depth, range: r2(range), cost: r2(cost), momentum: r2(momentum),
    headline: verdict === "GOOD" ? "Good conditions to scalp" : verdict === "OK" ? "Okay, be picky" : "Poor conditions, sit out",
  };
}

// ---------------------------------------------------------------- the bot, once per second
function step() {
  const now = Date.now();
  state.cbFlow = state.cbFlow.filter((x) => x.t > now - 5 * 60000);
  const m = state.market;
  if (!m || state.spot == null) { state.view = baseView(now); return; }

  const r = (state.rounds[m.ticker] ||= newRound(m));
  if (r.strike == null) r.strike = m.strike;
  const prm = r.params;
  const secs = Math.max(0, (m.closeTime - now) / 1000);
  const pModel = probAbove(state.spot, m.strike, secs, state.sigma1m);
  const pMarket = validPrice(m.yesBid) && validPrice(m.yesAsk) ? (m.yesBid + m.yesAsk) / 200 : m.last != null ? m.last / 100 : null;
  const pBlend = blend(pModel, pMarket, prm.weight);

  if (secs > 0) r.ticks.push([now, r2(state.spot), r4(pModel), r4(pMarket), m.yesAsk, m.yesBid, m.noAsk, m.noBid]);
  const hadSide = r.st.side;
  const call = secs > 0 ? advance(r.st, pBlend, now, prm, { ya: m.yesAsk, yb: m.yesBid, na: m.noAsk, nb: m.noBid }) : callFor(pBlend, prm.entry);
  const minute = (now - m.openTime) / 60000;
  if (!hadSide && r.st.side) {
    r.initialCall = { call: r.st.side, at: now, minute, prob: Math.max(pBlend, 1 - pBlend), strike: m.strike, lateJoin: minute > 1, entryPrice: r.st.entryPrice };
    if (POST) discord.call({ ticker: m.ticker, side: r.st.side, prob: r.initialCall.prob, strike: m.strike, spot: state.spot, secsLeft: secs, minute, entryPrice: r.st.entryPrice, at: now });
  }
  if (r.st.exitAt && !r.exitPosted) {
    r.exitPosted = true;
    if (POST) discord.exit({ side: r.st.side, strike: m.strike, spot: state.spot, secsLeft: secs, exitPrice: r.st.exitPrice, at: r.st.exitAt });
  }

  let action = { verb: "WAIT", side: null, status: null, sideProb: null, text: `No clear read yet this window. Waiting for the blend to reach ${(prm.entry * 100).toFixed(0)}% either way.` };
  if (r.st.side && pBlend != null) {
    const side = r.st.side, sideProb = side === "UP" ? pBlend : 1 - pBlend;
    const status = sideProb >= prm.entry ? "ON TRACK" : sideProb >= 0.5 ? "CONTESTED" : sideProb >= 1 - prm.entry ? "UNDER PRESSURE" : "FLIPPED";
    const lean = call === "UNDETERMINED" ? "leaning undetermined" : `live read ${call}`;
    if (r.st.exitAt) {
      action = { verb: "EXIT", side, status: "FLIPPED", sideProb, text: `${side} call flipped. Exit signal since ${new Date(r.st.exitAt).toLocaleTimeString()}${r.st.exitPrice ? ` (paper sold at ${r.st.exitPrice}¢)` : ""}.` };
    } else if (status === "ON TRACK") {
      action = { verb: "HOLD", side, status, sideProb, text: `${side} call on track (${(sideProb * 100).toFixed(0)}% on the ${side} side). Hold.` };
    } else {
      action = { verb: "HOLD", side, status, sideProb, text: `${side} call is ${status === "CONTESTED" ? "contested" : "under pressure"} (now ${lean}). Hold for now. EXIT shows here if it truly flips.` };
    }
    if (r.lastStatus !== action.status && m.strike) {
      const diff = state.spot - m.strike;
      const left = `${Math.floor(secs / 60)}:${String(Math.floor(secs % 60)).padStart(2, "0")}`;
      r.events.unshift({
        at: now, status: action.status, call,
        text: `${action.verb === "EXIT" ? "EXIT" : action.status} — ${side} call: spot $${state.spot.toFixed(2)} is $${Math.abs(diff).toFixed(2)} ${diff >= 0 ? "above" : "below"} target, ${left} left, call-side prob ${(sideProb * 100).toFixed(0)}%${call !== side ? ` · live read ${call === "UNDETERMINED" ? "undetermined" : `flipped to ${call}`}` : ""}`,
      });
      r.events.splice(30);
      r.lastStatus = action.status;
    }
  }
  pruneRounds();

  state.view = Object.assign(baseView(now), {
    secsLeft: secs, minute, pModel, pMarket, pBlend, call, action,
    confidence: pBlend == null ? null : Math.max(pBlend, 1 - pBlend),
    flipRisk: pBlend == null ? null : 1 - Math.abs(2 * pBlend - 1),
    edge: pModel != null && pMarket != null ? pModel - pMarket : null,
    touch: touchProb(state.spot, m.strike, secs, state.sigma1m),
    window: { initialCall: r.initialCall, events: r.events, flow: r.flow, openTrade: r.st.side ? { side: r.st.side, entryPrice: r.st.entryPrice, exitPrice: r.st.exitPrice, exited: Boolean(r.st.exitAt) } : null },
    roundParams: prm,
    scalp: scalpConditions(r, m, secs, now),
  });
}

function baseView(now) {
  const wins = state.scored.filter((x) => x.win).length;
  const buyUsd = state.cbFlow.filter((x) => x.buy).reduce((s, x) => s + x.usd, 0);
  const sellUsd = state.cbFlow.filter((x) => !x.buy).reduce((s, x) => s + x.usd, 0);
  const c = state.candles, hourAgo = c.length ? c[0].o : null;
  // How often Kalshi whale/flow money pointed at the eventual winner
  const flowRounds = Object.values(state.rounds).filter((r) => r.result && r.flow.up + r.flow.down > 0);
  const flowRight = flowRounds.filter((r) => (r.flow.up >= r.flow.down ? "UP" : "DOWN") === r.result).length;
  let cum = 0;
  const equity = state.ledger.slice().reverse().map((x) => [x.closeTime, r2((cum += x.pnl))]);
  const pWins = state.ledger.filter((x) => x.win).length;
  return {
    demo: DEMO, now, series: SERIES, spot: state.spot, sigma1m: state.sigma1m,
    sigma1mUsd: state.spot && state.sigma1m ? state.spot * state.sigma1m : null,
    spotHistory: state.spotHistory, market: state.market, book: state.book,
    errors: state.errors, latency: state.latency,
    params: state.params, grid: GRID,
    record: { wins, losses: state.scored.length - wins, hitRate: state.scored.length ? wins / state.scored.length : null, exitSaves: state.scored.filter((x) => x.exitSaved).length, recent: state.scored.slice(0, 12), since: state.startedAt },
    outcomes: state.outcomes.slice(0, 24),
    btc: { stats: state.stats, candles: c, change1h: hourAgo && state.spot ? state.spot / hourAgo - 1 : null, pressure: { buyUsd, sellUsd } },
    whales: state.whales.slice(0, 40), whaleCfg: { kalshiUsd: WHALE_KALSHI_USD, btc: WHALE_BTC }, flowRecord: { right: flowRight, total: flowRounds.length },
    paper: { stake: STAKE, total: r2(cum), trades: state.ledger.length, wins: pWins, equity, ledger: state.ledger.slice(0, 25), best: state.ledger.reduce((m, x) => Math.max(m, x.pnl), 0), worst: state.ledger.reduce((m, x) => Math.min(m, x.pnl), 0) },
    learn: { ...state.learn, enabled: LEARN, minRounds: MIN_ROUNDS_TO_LEARN },
  };
}

// ---------------------------------------------------------------- replay API
function roundList() {
  return Object.values(state.rounds).sort((a, b) => b.closeTime - a.closeTime).map((r) => ({
    ticker: r.ticker, openTime: r.openTime, closeTime: r.closeTime, result: r.result,
    call: r.initialCall?.call ?? null, pnl: r.trade?.pnl ?? null, ticks: r.ticks.length, complete: isComplete(r),
    live: !r.result && state.market?.ticker === r.ticker,
  }));
}
function roundDetail(ticker) {
  const r = state.rounds[ticker];
  if (!r) return null;
  const whatIf = r.result ? simulate(r, state.params) : null;
  return {
    ticker: r.ticker, strike: r.strike, openTime: r.openTime, closeTime: r.closeTime, result: r.result,
    params: r.params, ticks: r.ticks, events: r.events, whales: r.whales, flow: r.flow,
    initialCall: r.initialCall, exitAt: r.st.exitAt ?? null, exitPrice: r.st.exitPrice ?? null, trade: r.trade,
    whatIf: whatIf && { params: state.params, trade: whatIf.trade, side: whatIf.st.side ?? null, at: whatIf.st.at ?? null, exitAt: whatIf.st.exitAt ?? null },
  };
}

// ---------------------------------------------------------------- loops + server
load();
if (DEMO) {
  demoTick(); step();
  setInterval(() => { demoTick(); step(); }, 1000);
  if (POST) setInterval(() => {
    const key = discord.recapIfDue(Date.now(), state.lastRecap, state.ledger, state.scored, state.whales);
    if (key) state.lastRecap = key;
  }, 60000);
} else {
  pollSpot(); pollCandles(); pollStats(); pollKalshi(); pollSettled(); pollCoinbaseTrades();
  setInterval(step, 1000); // the bot keeps running with no page open
  if (POST) setInterval(() => {
    const key = discord.recapIfDue(Date.now(), state.lastRecap, state.ledger, state.scored, state.whales);
    if (key) { state.lastRecap = key; save(); }
  }, 60000);
  setInterval(pollSpot, 1500);
  setInterval(pollKalshi, 3000);
  setInterval(pollKalshiTrades, 3000);
  setInterval(pollCoinbaseTrades, 4000);
  setInterval(pollStats, 15000);
  setInterval(pollSettled, 30000);
  setInterval(pollCandles, 60000);
}

const html = path.join(__dirname, "public", "index.html");
const subscribeHtml = path.join(__dirname, "public", "subscribe.html");
const paperHtml = path.join(__dirname, "public", "paper.html");
const FREE_PREVIEW = process.env.FREE_PREVIEW === "1";
const PUBLIC_MIN_ROUNDS = env("PUBLIC_MIN_ROUNDS", 100); // scored rounds before the sales page shows the record
const sendFile = (res, file) => { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }); fs.createReadStream(file).pipe(res); };
const json = (res, data, code = 200) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(data)); };
http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (await billing.handle(req, res, url)) return;
    if (await discordRoles.handle(req, res, url)) return;
  } catch (e) {
    console.error(e); res.writeHead(500); return res.end("Server error");
  }
  if (url.pathname === "/api/state") {
    const view = state.view || baseView(Date.now());
    const u = await billing.user(req);
    if (u.paid) return json(res, view);
    if (!FREE_PREVIEW) return json(res, { error: "Subscribe to see the bot." }, 402);
    return json(res, billing.redact(view));
  }
  if (url.pathname === "/api/rounds" || url.pathname === "/api/round") {
    if (!(await billing.user(req)).paid) return json(res, { error: "Replay is part of Pro." }, 402);
  }
  if (url.pathname === "/api/rounds") return json(res, roundList());
  if (url.pathname === "/api/round") {
    const d = roundDetail(url.searchParams.get("ticker") || "");
    return d ? json(res, d) : json(res, { error: "Round not found" }, 404);
  }
  // Public track record for the subscription page (no live signals).
  if (url.pathname === "/api/public") {
    const v = state.view || baseView(Date.now());
    const scored = v.record.wins + v.record.losses;
    // Numbers are only published once there's a meaningful sample; until then, just the progress.
    if (scored < PUBLIC_MIN_ROUNDS) return json(res, { ready: false, scored, needed: PUBLIC_MIN_ROUNDS, freePreview: FREE_PREVIEW });
    return json(res, { ready: true, record: { wins: v.record.wins, losses: v.record.losses }, paper: { total: v.paper.total, trades: v.paper.trades, wins: v.paper.wins }, freePreview: FREE_PREVIEW });
  }
  if (url.pathname === "/" || url.pathname === "/index.html") {
    const u = await billing.user(req);
    return sendFile(res, u.paid ? html : subscribeHtml);
  }
  if (url.pathname === "/subscribe.html") return sendFile(res, subscribeHtml);
  // Free paper trading: public page + market-only data (no bot signals).
  if (url.pathname === "/paper") return sendFile(res, paperHtml);
  if (url.pathname === "/api/market") {
    const m = state.market;
    return json(res, {
      now: Date.now(), demo: DEMO, spot: state.spot,
      market: m && { ticker: m.ticker, strike: m.strike, openTime: m.openTime, closeTime: m.closeTime, yesBid: m.yesBid, yesAsk: m.yesAsk, noBid: m.noBid, noAsk: m.noAsk, last: m.last },
      outcomes: state.outcomes.slice(0, 96).map((o) => ({ ticker: o.ticker, result: o.result, closeTime: o.closeTime })),
    });
  }
  if (url.pathname === "/preview" && FREE_PREVIEW) return sendFile(res, html);
  // Unknown page (old or mistyped link): send people to the front page instead of a dead end.
  if (req.method === "GET" && !url.pathname.startsWith("/api/")) { res.writeHead(302, { Location: "/" }); return res.end(); }
  res.writeHead(404); res.end("not found");
}).listen(PORT, () => {
  if (POST && process.env.DISCORD_TEST === "1") discord.hello();
  if (!DEMO) discordRoles.start();
  if (discord.enabled) console.log("Discord posting:", POST ? JSON.stringify(discord.hooks) : "off in demo mode (set DISCORD_IN_DEMO=1 to allow)");
  console.log(`Dashboard on http://localhost:${PORT}${DEMO ? "  (DEMO data)" : ""}${billing.enabled ? "  (Stripe billing ON)" : "  (billing off: everything free)"}`);
});
