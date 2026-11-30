// BTC 15-minute market dashboard — read-only.
// Pulls BTC spot from Coinbase and the live Kalshi KXBTC15M market, computes a
// simple probability model, and serves a dashboard at http://localhost:3000.
//
// Usage:  node server.js          (live data)
//         DEMO=1 node server.js   (simulated data, no network needed)
// Requires Node 18+ (built-in fetch). No npm dependencies.

const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = Number(process.env.PORT) || 3000;
const DEMO = process.env.DEMO === "1";
const SERIES = process.env.SERIES || "KXBTC15M";
const MODEL_WEIGHT = Number(process.env.MODEL_WEIGHT ?? 0.5); // 0 = market only, 1 = model only
const EXIT_CONFIRM_MS = Number(process.env.EXIT_CONFIRM_SECS ?? 10) * 1000; // opposite read must hold this long
const KALSHI = "https://api.elections.kalshi.com/trade-api/v2";
const COINBASE = "https://api.exchange.coinbase.com/products/BTC-USD";

// ---------------------------------------------------------------- state
const state = {
  spot: null,
  spotHistory: [], // [{t, p}] last ~20 min, one point per poll
  sigma1m: null, // stdev of 1-minute log returns
  market: null, // normalized Kalshi market
  book: { yes: [], no: [] },
  windows: {}, // ticker -> { initialCall, lockedAt, lockedMinute, events: [] }
  outcomes: [], // official results, newest first: { ticker, result: "UP"|"DOWN", closeTime }
  scored: [], // our calls vs official results, newest first
  startedAt: Date.now(),
  lastLiveCall: {},
  errors: {},
  latency: {},
};

// ---------------------------------------------------------------- math
function normCdf(x) {
  // Abramowitz–Stegun 7.1.26
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

function stdev(a) {
  if (a.length < 2) return null;
  const m = a.reduce((s, v) => s + v, 0) / a.length;
  return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1));
}

// Probability BTC finishes above `strike` in `secs` seconds, driftless log-normal.
function probAbove(spot, strike, secs, sigma1m) {
  if (!spot || !strike || !sigma1m) return null;
  if (secs <= 0) return spot > strike ? 1 : 0;
  const sd = sigma1m * Math.sqrt(secs / 60);
  return normCdf(Math.log(spot / strike) / sd);
}

// Chance the price touches the strike at some point before close (reflection principle).
function touchProb(spot, strike, secs, sigma1m) {
  if (!spot || !strike || !sigma1m || secs <= 0) return null;
  const sd = sigma1m * Math.sqrt(secs / 60);
  return Math.min(1, 2 * (1 - normCdf(Math.abs(Math.log(spot / strike)) / sd)));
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
    ticker: m.ticker,
    title: m.title,
    subtitle: m.yes_sub_title || m.subtitle || "",
    strike: Number(m.floor_strike ?? m.cap_strike ?? NaN) || null,
    strikeType: m.strike_type,
    openTime: Date.parse(m.open_time),
    closeTime: Date.parse(m.close_time),
    yesBid: cents(m.yes_bid, m.yes_bid_dollars),
    yesAsk: cents(m.yes_ask, m.yes_ask_dollars),
    noBid: cents(m.no_bid, m.no_bid_dollars),
    noAsk: cents(m.no_ask, m.no_ask_dollars),
    last: cents(m.last_price, m.last_price_dollars),
    volume: m.volume ?? null,
    openInterest: m.open_interest ?? null,
  };
}

function normalizeBook(ob) {
  const side = (arr, dollars) => {
    if (arr) return arr.map(([p, q]) => [Number(p), Number(q)]);
    if (dollars) return dollars.map(([p, q]) => [Math.round(Number(p) * 100), Number(q)]);
    return [];
  };
  // Kalshi returns bids ascending by price; show best (highest) first.
  return {
    yes: side(ob?.yes, ob?.yes_dollars).sort((a, b) => b[0] - a[0]),
    no: side(ob?.no, ob?.no_dollars).sort((a, b) => b[0] - a[0]),
  };
}

async function pollSpot() {
  try {
    const t = await getJSON(`${COINBASE}/ticker`, "coinbase");
    pushSpot(Number(t.price));
    delete state.errors.spot;
  } catch (e) {
    state.errors.spot = e.message;
  }
}

async function pollVol() {
  try {
    // [time, low, high, open, close, volume], newest first
    const c = await getJSON(`${COINBASE}/candles?granularity=60`, "candles");
    const closes = c.slice(0, 61).map((x) => x[4]).reverse();
    const rets = closes.slice(1).map((p, i) => Math.log(p / closes[i]));
    state.sigma1m = stdev(rets);
    delete state.errors.vol;
  } catch (e) {
    state.errors.vol = e.message;
  }
}

// Store an official result and, if we made a call that window, score it.
function recordResult(ticker, result, closeTime) {
  if (result !== "yes" && result !== "no") return;
  if (state.outcomes.some((o) => o.ticker === ticker)) return;
  const dir = result === "yes" ? "UP" : "DOWN";
  state.outcomes.unshift({ ticker, result: dir, closeTime });
  state.outcomes.sort((a, b) => b.closeTime - a.closeTime).splice(24);
  const w = state.windows[ticker];
  if (w?.initialCall) {
    state.scored.unshift({
      ticker, closeTime, call: w.initialCall.call, result: dir,
      win: w.initialCall.call === dir,
      exited: Boolean(w.exited),
      // If we flagged EXIT, did that save us? (call lost but we got out)
      exitSaved: Boolean(w.exited) && w.initialCall.call !== dir,
      prob: w.initialCall.prob,
    });
    state.scored.splice(100);
  }
}

async function pollSettled() {
  try {
    const j = await getJSON(`${KALSHI}/markets?series_ticker=${SERIES}&status=settled&limit=24`, "settled");
    for (const m of j.markets || []) recordResult(m.ticker, m.result, Date.parse(m.close_time));
    delete state.errors.settled;
  } catch (e) {
    state.errors.settled = e.message;
  }
}

async function pollKalshi() {
  try {
    const j = await getJSON(`${KALSHI}/markets?series_ticker=${SERIES}&status=open&limit=20`, "kalshi");
    const now = Date.now();
    const live = (j.markets || [])
      .map(normalizeMarket)
      .filter((m) => m.closeTime > now && m.openTime <= now)
      .sort((a, b) => a.closeTime - b.closeTime)[0];
    state.market = live || null;
    if (live) {
      const ob = await getJSON(`${KALSHI}/markets/${live.ticker}/orderbook?depth=6`, "orderbook");
      state.book = normalizeBook(ob.orderbook);
    }
    delete state.errors.kalshi;
  } catch (e) {
    state.errors.kalshi = e.message;
  }
}

function pushSpot(p) {
  state.spot = p;
  state.spotHistory.push({ t: Date.now(), p });
  const cutoff = Date.now() - 20 * 60 * 1000;
  while (state.spotHistory.length && state.spotHistory[0].t < cutoff) state.spotHistory.shift();
}

// ---------------------------------------------------------------- demo mode
const demo = { price: 58200, strike: null, window: null, ticks: [] };
function demoTick() {
  const now = Date.now();
  const win = Math.floor(now / 900000) * 900000;
  // random walk with ~$40 per-minute volatility
  demo.price *= Math.exp((Math.random() - 0.5) * 2 * 0.00012);
  demo.ticks.push(demo.price);
  if (demo.ticks.length > 120) demo.ticks.shift();
  if (demo.window !== win) {
    if (demo.window && state.market) recordResult(state.market.ticker, demo.price > demo.strike ? "yes" : "no", state.market.closeTime);
    demo.window = win;
    demo.strike = Math.round(demo.price * 100) / 100;
  }
  pushSpot(demo.price);
  state.sigma1m = 0.00069;
  const secs = (win + 900000 - now) / 1000;
  const fair = probAbove(demo.price, demo.strike, secs, state.sigma1m);
  const noisy = Math.min(0.99, Math.max(0.01, fair + (Math.random() - 0.5) * 0.06));
  const mid = Math.round(noisy * 100);
  const d = new Date(win + 900000);
  state.market = {
    ticker: `${SERIES}-DEMO-${String(d.getUTCHours()).padStart(2, "0")}${String(d.getUTCMinutes()).padStart(2, "0")}`,
    title: "BTC price up in next 15 mins? (DEMO)",
    subtitle: "",
    strike: demo.strike,
    strikeType: "greater",
    openTime: win,
    closeTime: win + 900000,
    yesBid: Math.max(1, mid - 1), yesAsk: Math.min(99, mid + 1),
    noBid: Math.max(1, 99 - mid), noAsk: Math.min(99, 101 - mid),
    last: mid, volume: 800000 + Math.floor(Math.random() * 400000), openInterest: 500000,
  };
  state.book = {
    yes: Array.from({ length: 6 }, (_, i) => [Math.max(1, mid - 1 - i), Math.floor(Math.random() * 12000)]),
    no: Array.from({ length: 6 }, (_, i) => [Math.max(1, 99 - mid - i), Math.floor(Math.random() * 7000)]),
  };
  state.latency = { kalshi: 0, coinbase: 0 };
}

// ---------------------------------------------------------------- signal logic
function callFor(p) {
  if (p == null) return "UNDETERMINED";
  if (p >= 0.6) return "UP";
  if (p <= 0.4) return "DOWN";
  return "UNDETERMINED";
}

function snapshot() {
  const m = state.market;
  const now = Date.now();
  const out = {
    demo: DEMO, now, series: SERIES, spot: state.spot, sigma1m: state.sigma1m,
    sigma1mUsd: state.spot && state.sigma1m ? state.spot * state.sigma1m : null,
    spotHistory: state.spotHistory, market: m, book: state.book,
    errors: state.errors, latency: state.latency, modelWeight: MODEL_WEIGHT,
  };
  if (!m) return out;

  const secs = Math.max(0, (m.closeTime - now) / 1000);
  const pModel = probAbove(state.spot, m.strike, secs, state.sigma1m);
  const pMarket = m.yesBid != null && m.yesAsk != null && m.yesAsk > 0
    ? (m.yesBid + m.yesAsk) / 200
    : m.last != null ? m.last / 100 : null;
  const pBlend = pModel != null && pMarket != null
    ? MODEL_WEIGHT * pModel + (1 - MODEL_WEIGHT) * pMarket
    : pModel ?? pMarket;

  const call = callFor(pBlend);
  // Confidence in whichever side is favored (always >= 50%).
  const confidence = pBlend == null ? null : Math.max(pBlend, 1 - pBlend);
  // Flip risk: how close to a coin flip we are (100% = pure coin flip).
  const flipRisk = pBlend == null ? null : 1 - Math.abs(2 * pBlend - 1);

  // Per-window tracking: lock the first call, log every change.
  const w = (state.windows[m.ticker] ||= { initialCall: null, events: [] });
  const minute = (now - m.openTime) / 60000;
  if (!w.initialCall && call !== "UNDETERMINED") {
    w.initialCall = { call, at: now, minute, prob: confidence, strike: m.strike, lateJoin: minute > 1 };
  }
  // Action oracle: WAIT until a call locks, then HOLD it, EXIT only if the
  // live read sits on the opposite side for EXIT_CONFIRM_MS (avoids whipsaw).
  let action = { verb: "WAIT", side: null, status: null, sideProb: null, text: "No clear read yet this window. Waiting for the blend to reach 60% either way." };
  if (w.initialCall && pBlend != null) {
    const side = w.initialCall.call;
    const sideProb = side === "UP" ? pBlend : 1 - pBlend;
    const opposite = call !== "UNDETERMINED" && call !== side;
    if (opposite) w.oppositeSince ||= now; else w.oppositeSince = null;
    if (w.exited || (w.oppositeSince && now - w.oppositeSince >= EXIT_CONFIRM_MS)) w.exited ||= now;

    const status = sideProb >= 0.6 ? "ON TRACK" : sideProb >= 0.5 ? "CONTESTED" : sideProb >= 0.4 ? "UNDER PRESSURE" : "FLIPPED";
    const lean = call === "UNDETERMINED" ? "leaning undetermined" : `live read ${call}`;
    if (w.exited) {
      action = { verb: "EXIT", side, status: "FLIPPED", sideProb, text: `${side} call flipped (live read ${call}, ${side}-side prob ${(sideProb * 100).toFixed(0)}%). Exit signal since ${new Date(w.exited).toLocaleTimeString()}.` };
    } else if (status === "ON TRACK") {
      action = { verb: "HOLD", side, status, sideProb, text: `${side} call on track (${(sideProb * 100).toFixed(0)}% on the ${side} side). Hold.` };
    } else {
      action = { verb: "HOLD", side, status, sideProb, text: `${side} call is ${status === "CONTESTED" ? "contested" : "under pressure"} (now ${lean}). Hold for now. EXIT shows here if it truly flips.` };
    }

    if (w.lastStatus !== action.status && state.spot && m.strike) {
      const diff = state.spot - m.strike;
      const left = `${Math.floor(secs / 60)}:${String(Math.floor(secs % 60)).padStart(2, "0")}`;
      w.events.unshift({
        at: now, status: action.status, call,
        text: `${action.verb === "EXIT" ? "EXIT" : action.status} — ${side} call: spot $${state.spot.toFixed(2)} is $${Math.abs(diff).toFixed(2)} ${diff >= 0 ? "above" : "below"} target, ${left} left, call-side prob ${(sideProb * 100).toFixed(0)}%${call !== side ? ` · live read ${call === "UNDETERMINED" ? "undetermined" : `flipped to ${call}`}` : ""}`,
      });
      w.events = w.events.slice(0, 30);
      w.lastStatus = action.status;
    }
  }
  state.lastLiveCall[m.ticker] = call;

  // Clean up old windows
  // (keep enough past windows that late settlements can still be scored)
  const keys = Object.keys(state.windows);
  if (keys.length > 12) for (const k of keys.slice(0, keys.length - 12)) delete state.windows[k];

  const wins = state.scored.filter((x) => x.win).length;
  out.record = {
    wins, losses: state.scored.length - wins,
    hitRate: state.scored.length ? wins / state.scored.length : null,
    exitSaves: state.scored.filter((x) => x.exitSaved).length,
    recent: state.scored.slice(0, 12),
    since: state.startedAt,
  };
  out.outcomes = state.outcomes.slice(0, 24);

  Object.assign(out, {
    secsLeft: secs, minute, pModel, pMarket, pBlend, call, confidence, flipRisk, action,
    edge: pModel != null && pMarket != null ? pModel - pMarket : null,
    touch: touchProb(state.spot, m.strike, secs, state.sigma1m),
    window: w,
  });
  return out;
}

// ---------------------------------------------------------------- loops + server
if (DEMO) {
  demoTick();
  setInterval(() => { demoTick(); snapshot(); }, 1000);
} else {
  pollSpot(); pollVol(); pollKalshi(); pollSettled();
  setInterval(snapshot, 1000); // keep making/scoring calls even with no page open
  setInterval(pollSettled, 30000);
  setInterval(pollSpot, 1500);
  setInterval(pollKalshi, 3000);
  setInterval(pollVol, 60000);
}

const html = path.join(__dirname, "public", "index.html");
http.createServer((req, res) => {
  if (req.url.startsWith("/api/state")) {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    return res.end(JSON.stringify(snapshot()));
  }
  if (req.url === "/" || req.url === "/index.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return fs.createReadStream(html).pipe(res);
  }
  res.writeHead(404); res.end("not found");
}).listen(PORT, () => console.log(`Dashboard on http://localhost:${PORT}${DEMO ? "  (DEMO data)" : ""}`));

module.exports = { probAbove, normCdf, touchProb, callFor };
