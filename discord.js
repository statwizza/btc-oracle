// Posts the bot's activity to Discord channels through webhooks.
// No Discord bot or library needed: each channel gets a webhook URL in an env var.
//
//   DISCORD_WHALE_WEBHOOK    #whale-alerts   big Kalshi bets and BTC trades
//   DISCORD_CALLS_WEBHOOK    #live-calls     new calls and EXITs
//   DISCORD_RESULTS_WEBHOOK  #results        each settled round
//   DISCORD_RECAP_WEBHOOK    #daily-recap    one summary a day (falls back to the results webhook)
//
//   DISCORD_MIN_WHALE_USD  only post Kalshi whales at least this big (default 500)
//   DISCORD_MIN_BTC        only post BTC whales at least this many BTC (default 2)
//   DISCORD_RECAP_HOUR_UTC hour of day (0-23, UTC) for the daily recap (default 0)
//   DISCORD_SITE_URL       link shown in posts (defaults to APP_URL)
//
// Any webhook left unset simply isn't used. Set DISCORD_TEST=1 to post a one-time "Connected"
// message to each channel on startup (remove it again once you have seen them).

const env = (k, d) => (process.env[k] != null && process.env[k] !== "" ? process.env[k] : d);
const HOOKS = {
  whales: env("DISCORD_WHALE_WEBHOOK", ""),
  calls: env("DISCORD_CALLS_WEBHOOK", ""),
  results: env("DISCORD_RESULTS_WEBHOOK", ""),
  recap: env("DISCORD_RECAP_WEBHOOK", env("DISCORD_RESULTS_WEBHOOK", "")),
};
const MIN_WHALE_USD = Number(env("DISCORD_MIN_WHALE_USD", 500));
const MIN_BTC = Number(env("DISCORD_MIN_BTC", 2));
const RECAP_HOUR = Number(env("DISCORD_RECAP_HOUR_UTC", 0));
const SITE = (env("DISCORD_SITE_URL", env("APP_URL", "")) || "").replace(/\/$/, "");
const NAME = "Stat & XTR's Market Bot";
const FOOT = { text: "Analytics and paper trading only · Not financial advice" };
const C = { up: 0x39e58c, down: 0xff5a6e, warn: 0xffb020, accent: 0xa970ff };

const valid = (u) => /^https:\/\/(?:canary\.|ptb\.)?(?:discord|discordapp)\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(u);
for (const [k, u] of Object.entries(HOOKS)) {
  if (u && !valid(u)) { console.error(`Discord: the ${k} webhook URL doesn't look like a Discord webhook, so it's ignored.`); HOOKS[k] = ""; }
}
const enabled = Object.values(HOOKS).some(Boolean);
const status = { sent: 0, failed: 0, lastError: null };

// ---------------------------------------------------------------- sending
// One queue per webhook. Embeds are batched (up to 10 per message) and messages
// are spaced out so Discord's rate limit (about 5 per 2 seconds) is never hit.
const queues = {};
function enqueue(kind, embed) {
  const url = HOOKS[kind];
  if (!url) return;
  const q = (queues[url] ||= { items: [], busy: false, nextAt: 0 });
  q.items.push(embed);
  if (q.items.length > 50) q.items.splice(0, q.items.length - 50); // never build an endless backlog
  pump(url);
}
async function pump(url) {
  const q = queues[url];
  if (q.busy || !q.items.length) return;
  q.busy = true;
  const wait = Math.max(0, q.nextAt - Date.now());
  if (wait) await new Promise((r) => setTimeout(r, wait));
  const batch = q.items.splice(0, 10);
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: NAME, embeds: batch, allowed_mentions: { parse: [] } }),
    });
    if (r.status === 429) {
      const j = await r.json().catch(() => ({}));
      q.items.unshift(...batch);
      q.nextAt = Date.now() + Math.ceil((j.retry_after || 2) * 1000) + 250;
    } else if (!r.ok) {
      status.failed++; status.lastError = `Discord HTTP ${r.status}`;
      if (r.status === 404 || r.status === 401) console.error("Discord: webhook not found. It may have been deleted; make a new one and update Render.");
      q.nextAt = Date.now() + 1000;
    } else {
      status.sent += batch.length;
      q.nextAt = Date.now() + 1200;
    }
  } catch (e) {
    status.failed++; status.lastError = e.message;
    q.nextAt = Date.now() + 5000;
  }
  q.busy = false;
  if (q.items.length) pump(url);
}

// ---------------------------------------------------------------- formatting
const usd = (v, d = 2) => "$" + Number(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const kusd = (v) => (v >= 1e6 ? "$" + (v / 1e6).toFixed(2) + "M" : v >= 1e3 ? "$" + (v / 1e3).toFixed(1) + "k" : "$" + Math.round(v));
const signed = (v) => (v > 0 ? "+" : v < 0 ? "−" : "") + usd(Math.abs(v));
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const roundName = (ticker) => ticker.split("-").slice(-2).join("-");
const link = () => (SITE ? `\n[Open the bot](${SITE})` : "");

// ---------------------------------------------------------------- events
let startedAt = Date.now();

function whale(w, ctx) {
  if (!HOOKS.whales) return;
  if (w.t < startedAt - 30000) return; // skip old trades fetched right after a restart
  const k = w.src === "kalshi";
  if (k ? w.usd < MIN_WHALE_USD : w.size < MIN_BTC) return;
  const up = w.side === "UP";
  const lines = [];
  lines.push(k ? `💵 **${usd(w.usd)}** · ${w.count.toLocaleString("en-US")} ${up ? "YES" : "NO"} @ ${w.price}¢`
               : `💵 **${usd(w.usd, 0)}** · ${up ? "bought" : "sold"} ${w.size} BTC @ ${usd(w.price)}`);
  if (ctx?.strike && ctx?.spot) {
    const d = ctx.spot - ctx.strike;
    lines.push(`🎯 Target ${usd(ctx.strike)} · BTC now ${usd(ctx.spot)} (${d >= 0 ? "+" : "−"}${usd(Math.abs(d))})`);
  }
  if (ctx?.secsLeft != null) {
    const f = ctx.flow;
    lines.push(`⏱ ${mmss(ctx.secsLeft)} left${f && f.up + f.down > 0 ? ` · Round money ▲ ${kusd(f.up)} / ▼ ${kusd(f.down)}` : ""}`);
  }
  enqueue("whales", {
    title: `🐋 ${k ? "KALSHI" : "BTC"} WHALE · ${up ? (k ? "▲ UP" : "▲ BUY") : (k ? "▼ DOWN" : "▼ SELL")}`,
    description: lines.join("\n"),
    color: up ? C.up : C.down,
    timestamp: new Date(w.t).toISOString(),
    footer: FOOT,
  });
}

function call(c) {
  if (!HOOKS.calls) return;
  const up = c.side === "UP";
  const d = c.spot - c.strike;
  enqueue("calls", {
    title: `${up ? "🟢" : "🔴"} NEW CALL · ${c.side}`,
    description: [
      `**${c.side}** with **${Math.round(c.prob * 100)}%** confidence · round ${roundName(c.ticker)}`,
      `🎯 Target ${usd(c.strike)} · BTC ${usd(c.spot)} (${d >= 0 ? "+" : "−"}${usd(Math.abs(d))})`,
      `⏱ ${mmss(c.secsLeft)} left · minute ${c.minute.toFixed(1)} of 15`,
      c.entryPrice ? `💰 Paper entry: ${c.side === "UP" ? "YES" : "NO"} @ ${c.entryPrice}¢` : null,
      `Action: **HOLD ${c.side}**. EXIT is posted here if it truly flips.${link()}`,
    ].filter(Boolean).join("\n"),
    color: up ? C.up : C.down,
    timestamp: new Date(c.at).toISOString(),
    footer: FOOT,
  });
}

function exit(e) {
  if (!HOOKS.calls) return;
  const d = e.spot - e.strike;
  enqueue("calls", {
    title: `⚠️ EXIT · ${e.side} call flipped`,
    description: [
      `The **${e.side}** call has flipped and held. Exit signal.`,
      `🎯 Target ${usd(e.strike)} · BTC ${usd(e.spot)} (${d >= 0 ? "+" : "−"}${usd(Math.abs(d))})`,
      `⏱ ${mmss(e.secsLeft)} left${e.exitPrice ? ` · 💰 Paper sold @ ${e.exitPrice}¢` : ""}`,
    ].join("\n"),
    color: C.warn,
    timestamp: new Date(e.at).toISOString(),
    footer: FOOT,
  });
}

function result(x) {
  if (!HOOKS.results) return;
  const lines = [`Official result: **${x.result === "UP" ? "▲ UP" : "▼ DOWN"}** · round ${roundName(x.ticker)}`];
  if (x.call) lines.push(`Bot called **${x.call}**${x.exited ? " (then EXIT)" : ""} → ${x.call === x.result ? "✅ **WIN**" : "❌ **LOSS**"}`);
  else lines.push("Bot made no call this round (never reached its confidence level).");
  if (x.trade) lines.push(`💰 Paper P&L: **${signed(x.trade.pnl)}**`);
  const n = x.record.wins + x.record.losses;
  if (n) lines.push(`📊 Record: **${x.record.wins}–${x.record.losses}** (${Math.round((x.record.wins / n) * 100)}%) · Total paper P&L ${signed(x.paperTotal)}`);
  enqueue("results", {
    title: `🏁 ROUND RESULT · ${x.result}`,
    description: lines.join("\n") + link(),
    color: !x.call ? C.accent : x.call === x.result ? C.up : C.down,
    timestamp: new Date(x.closeTime || Date.now()).toISOString(),
    footer: FOOT,
  });
}

// Daily recap of the last 24 hours. Returns the date key it posted for (or null).
function recapIfDue(now, lastKey, ledger, scored, whales) {
  if (!HOOKS.recap) return null;
  const d = new Date(now);
  const key = d.toISOString().slice(0, 10);
  if (d.getUTCHours() !== RECAP_HOUR || key === lastKey) return null;
  const since = now - 86400000;
  const L = ledger.filter((x) => x.closeTime >= since), S = scored.filter((x) => x.closeTime >= since);
  const wins = S.filter((x) => x.win).length, pnl = L.reduce((a, x) => a + x.pnl, 0);
  const best = L.reduce((m, x) => (!m || x.pnl > m.pnl ? x : m), null), worst = L.reduce((m, x) => (!m || x.pnl < m.pnl ? x : m), null);
  const bigWhale = whales.filter((w) => w.t >= since && w.src === "kalshi").reduce((m, w) => (!m || w.usd > m.usd ? w : m), null);
  const lines = S.length
    ? [
        `✅ Calls won **${wins}** · ❌ lost **${S.length - wins}** · hit rate **${Math.round((wins / S.length) * 100)}%**`,
        `💰 Paper P&L: **${signed(pnl)}** over ${L.length} trade${L.length === 1 ? "" : "s"}`,
        best ? `🏆 Best round: ${roundName(best.ticker)} ${signed(best.pnl)}` : null,
        worst && worst !== best ? `💥 Worst round: ${roundName(worst.ticker)} ${signed(worst.pnl)}` : null,
        bigWhale ? `🐋 Biggest Kalshi whale: ${usd(bigWhale.usd)} on ${bigWhale.side}` : null,
      ]
    : ["No rounds were scored in the last 24 hours (the bot may have been restarting or asleep)."];
  enqueue("recap", {
    title: `📊 DAILY RECAP · ${key}`,
    description: lines.filter(Boolean).join("\n") + link(),
    color: pnl >= 0 ? C.up : C.down,
    timestamp: new Date(now).toISOString(),
    footer: FOOT,
  });
  return key;
}

function hello() {
  // One short message per channel on start, so you can see each webhook works.
  for (const [kind, label] of [["whales", "whale alerts"], ["calls", "live calls and EXITs"], ["results", "round results"]]) {
    enqueue(kind, { title: "✅ Connected", description: `This channel will receive **${label}**.`, color: C.accent, footer: FOOT });
  }
  if (HOOKS.recap && HOOKS.recap !== HOOKS.results) enqueue("recap", { title: "✅ Connected", description: `This channel will receive the **daily recap** at ${String(RECAP_HOUR).padStart(2, "0")}:00 UTC.`, color: C.accent, footer: FOOT });
}

module.exports = { enabled, status, whale, call, exit, result, recapIfDue, hello, hooks: Object.fromEntries(Object.entries(HOOKS).map(([k, v]) => [k, Boolean(v)])) };
