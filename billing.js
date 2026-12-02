// Stripe subscriptions for the bot, with no database and no npm packages.
//
// How access works:
//  - /subscribe?plan=weekly|monthly|yearly sends the visitor to Stripe Checkout for that plan's price.
//  - After paying, Stripe sends them to /auth/success, where we look up their
//    Stripe customer and give them an access key (customer id + signature),
//    stored in a cookie and shown on screen for use on other devices.
//  - On each request we check the signature, then ask Stripe whether that
//    customer has an active subscription (cached for a few minutes).
//
// Env: STRIPE_SECRET_KEY plus at least one of STRIPE_PRICE_WEEKLY, STRIPE_PRICE_MONTHLY,
//      STRIPE_PRICE_YEARLY (STRIPE_PRICE_ID also works as the monthly price),
//      APP_URL (optional, e.g. https://btc-oracle.onrender.com), SESSION_SECRET (optional).
// Without the two required vars, billing is off and everything is free.

const crypto = require("crypto");

const KEY = process.env.STRIPE_SECRET_KEY || "";
const PLANS = [
  { plan: "weekly", label: "Weekly", price: process.env.STRIPE_PRICE_WEEKLY || "" },
  { plan: "monthly", label: "Monthly", price: process.env.STRIPE_PRICE_MONTHLY || process.env.STRIPE_PRICE_ID || "" },
  { plan: "yearly", label: "Yearly", price: process.env.STRIPE_PRICE_YEARLY || "" },
].filter((p) => p.price);
const APP_URL = (process.env.APP_URL || "").replace(/\/$/, "");
const enabled = Boolean(KEY && PLANS.length);
const SECRET = process.env.SESSION_SECRET || crypto.createHash("sha256").update("btc-oracle:" + (KEY || "dev")).digest("hex");
const COOKIE = "pro_key";
const OWNER_COOKIE = "owner";
const OWNER_PASSWORD = process.env.OWNER_PASSWORD || "";
const OWNER_DAYS = 30;
// Free access codes: FREE_CODES="TIKTOK2026,JAYFREE". Anyone who enters one gets full access.
// Remove a code from the list to cancel it; everyone using it loses access on the next restart.
const CODE_COOKIE = "free_code";
const FREE_CODES = new Set(String(process.env.FREE_CODES || "").split(",").map((c) => c.trim().toUpperCase()).filter((c) => c.length >= 4));
const ownerTries = new Map(); // ip -> { n, since }  (brute-force limit)
const ACTIVE = new Set(["active", "trialing", "past_due"]); // past_due = grace while Stripe retries the card
const CACHE_MS = 5 * 60 * 1000;

const subCache = new Map(); // customer -> { ok, at }
let priceCache = null;

async function stripe(method, path, params) {
  const body = params ? new URLSearchParams(params).toString() : "";
  const url = `https://api.stripe.com/v1${path}${method === "GET" && body ? "?" + body : ""}`;
  const r = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: method === "GET" ? undefined : body,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error?.message || `Stripe HTTP ${r.status}`);
  return j;
}

// ---------------------------------------------------------------- access keys
const mac = (v) => crypto.createHmac("sha256", SECRET).update(v).digest("base64url").slice(0, 24);
const makeKey = (customer) => `${customer}.${mac(customer)}`;
function readKey(key) {
  const [customer, sig] = String(key || "").trim().split(".");
  if (!customer || !sig || !customer.startsWith("cus_")) return null;
  const want = mac(customer);
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  return customer;
}

async function isActive(customer) {
  const hit = subCache.get(customer);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.ok;
  try {
    const j = await stripe("GET", "/subscriptions", { customer, status: "all", limit: "10" });
    const ok = (j.data || []).some((s) => ACTIVE.has(s.status));
    subCache.set(customer, { ok, at: Date.now() });
    return ok;
  } catch (e) {
    console.error("Stripe subscription check failed:", e.message);
    return hit?.ok ?? false; // keep the last known answer if Stripe is briefly unreachable
  }
}

function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
const origin = (req) => APP_URL || `${req.headers["x-forwarded-proto"] || "http"}://${req.headers.host}`;
function setKeyCookie(req, res, key) {
  const secure = origin(req).startsWith("https") ? "; Secure" : "";
  res.setHeader("Set-Cookie", `${COOKIE}=${encodeURIComponent(key)}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${secure}`);
}

// Who is asking? { billing, paid, customer }
// Owner sessions: "<expiry>.<signature>". The signature covers a hash of the
// password, so changing OWNER_PASSWORD signs every owner out.
const pwTag = () => crypto.createHash("sha256").update("owner-pw:" + OWNER_PASSWORD).digest("hex");
const makeOwner = (exp) => `${exp}.${mac(`owner:${exp}:${pwTag()}`)}`;
function isOwner(req) {
  if (!OWNER_PASSWORD) return false;
  const [exp, sig] = String(cookies(req)[OWNER_COOKIE] || "").split(".");
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const want = makeOwner(exp).split(".")[1];
  return sig.length === want.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want));
}
function passwordMatches(given) {
  const a = crypto.createHash("sha256").update(String(given)).digest();
  const b = crypto.createHash("sha256").update(OWNER_PASSWORD).digest();
  return OWNER_PASSWORD.length > 0 && crypto.timingSafeEqual(a, b);
}
function tooManyTries(req) {
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  const t = ownerTries.get(ip);
  if (t && Date.now() - t.since > 15 * 60 * 1000) ownerTries.delete(ip);
  return { ip, blocked: (ownerTries.get(ip)?.n || 0) >= 5 };
}

// Cookie holds "<CODE>.<signature>"; it only works while CODE is still in FREE_CODES.
const makeCode = (code) => `${code}.${mac("code:" + code)}`;
function readCode(req) {
  const raw = String(cookies(req)[CODE_COOKIE] || "");
  const i = raw.lastIndexOf(".");
  if (i < 1) return null;
  const code = raw.slice(0, i), sig = raw.slice(i + 1), want = mac("code:" + code);
  if (!FREE_CODES.has(code) || sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  return code;
}

// ---------------------------------------------------------------- gift day passes
// Every subscriber gets one gift key: "gift.<customer>.<signature>". A friend who
// enters it gets 24 hours of access on that browser. Redemption is recorded on the
// buyer's Stripe customer (metadata gift_redeemed_at), so each gift works once,
// even across restarts, without a database.
const PASS_COOKIE = "day_pass";
const PASS_MS = 24 * 3600 * 1000;
const makeGift = (customer) => `gift.${customer}.${mac("gift:" + customer)}`;
function readGift(key) {
  const [tag, customer, sig] = String(key || "").trim().split(".");
  if (tag !== "gift" || !customer?.startsWith("cus_") || !sig) return null;
  const want = mac("gift:" + customer);
  return sig.length === want.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want)) ? customer : null;
}
const makePass = (exp, customer) => `${exp}.${customer}.${mac(`pass:${exp}:${customer}`)}`;
function readPass(req) {
  const [exp, customer, sig] = String(cookies(req)[PASS_COOKIE] || "").split(".");
  if (!exp || !customer || !sig || Number(exp) < Date.now()) return null;
  const want = mac(`pass:${exp}:${customer}`);
  return sig.length === want.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want)) ? Number(exp) : null;
}
async function giftStatus(customer) {
  const c = await stripe("GET", `/customers/${customer}`);
  const at = Number(c.metadata?.gift_redeemed_at) || null;
  return { redeemedAt: at };
}

async function user(req) {
  if (!enabled) return { billing: false, paid: true, customer: null };
  if (isOwner(req)) return { billing: true, paid: true, customer: null, owner: true };
  const code = readCode(req);
  if (code) return { billing: true, paid: true, customer: null, freeCode: code };
  const customer = readKey(cookies(req)[COOKIE]);
  if (customer && (await isActive(customer))) return { billing: true, paid: true, customer };
  const passUntil = readPass(req);
  if (passUntil) return { billing: true, paid: true, customer: null, dayPass: passUntil };
  return { billing: true, paid: false, customer };
}

// Plans with live amounts from Stripe (cached for an hour).
async function plans() {
  if (!enabled) return [];
  if (priceCache && Date.now() - priceCache.at < 60 * 60 * 1000) return priceCache.v;
  const out = [];
  let failed = false;
  for (const p of PLANS) {
    try {
      const pr = await stripe("GET", `/prices/${p.price}`);
      out.push({ plan: p.plan, label: p.label, amount: pr.unit_amount / 100, currency: pr.currency, interval: pr.recurring?.interval || null, intervalCount: pr.recurring?.interval_count || 1 });
    } catch (e) {
      failed = true;
      console.error(`Stripe price lookup failed for ${p.plan}:`, e.message);
      out.push({ plan: p.plan, label: p.label, amount: null, currency: null, interval: null, intervalCount: 1 });
    }
  }
  priceCache = { at: failed ? Date.now() - 55 * 60 * 1000 : Date.now(), v: out }; // retry soon if Stripe failed
  return out;
}

// What a free visitor's /api/state looks like: Pro fields emptied, shape kept.
function redact(v) {
  return {
    ...v,
    locked: true,
    action: v.action ? { verb: "LOCKED", side: null, status: null, sideProb: null, text: "HOLD and EXIT calls are part of Pro." } : v.action,
    whales: [],
    flowRecord: { right: 0, total: 0 },
    paper: { stake: v.paper.stake, total: null, trades: 0, wins: 0, equity: [], ledger: [], best: 0, worst: 0 },
    learn: { status: "", history: [], leaderboard: [], calib: null, enabled: v.learn.enabled, minRounds: v.learn.minRounds },
    window: v.window ? { initialCall: v.window.initialCall, events: [], flow: { up: 0, down: 0 }, openTrade: null } : v.window,
    scalp: null,
  };
}

// ---------------------------------------------------------------- pages
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function page(res, title, body, code = 200) {
  res.writeHead(code, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Orbitron:wght@900&display=swap">
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px 16px; box-sizing: border-box; color: #ece6f7; font: 15px/1.5 system-ui, sans-serif;
    background: radial-gradient(ellipse 60% 45% at 20% 20%, rgba(122,60,255,.3), transparent 70%), radial-gradient(ellipse 55% 50% at 80% 80%, rgba(255,60,170,.18), transparent 70%), #05030c; }
  .box { max-width: 520px; width: 100%; background: rgba(22,13,38,.85); border: 1px solid #3a2363; border-radius: 16px; padding: 28px; }
  h1 { font: 900 22px "Orbitron", system-ui, sans-serif; letter-spacing: .06em; margin: 0 0 12px; }
  code { display: block; word-break: break-all; background: #0f0820; border: 1px solid #3a2363; border-radius: 10px; padding: 12px; font: 13px ui-monospace, Menlo, monospace; margin: 12px 0; user-select: all; }
  a.btn, button { display: inline-block; background: #39e58c; color: #05030c; font: 700 14px ui-monospace, Menlo, monospace; letter-spacing: .08em; padding: 10px 18px; border-radius: 999px; text-decoration: none; border: 0; cursor: pointer; margin: 6px 8px 0 0; }
  button.ghost { background: transparent; color: #a970ff; border: 1px solid #a970ff; }
  p { color: #c8bde0; }
</style></head><body><main class="box">${body}</main></body></html>`);
}

function readForm(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 4096) req.destroy(); });
    req.on("end", () => resolve(new URLSearchParams(data)));
  });
}

// ---------------------------------------------------------------- routes
// Returns true when it handled the request.
async function handle(req, res, url) {
  const p = url.pathname;
  if (!["/subscribe", "/auth/success", "/auth/key", "/auth/owner", "/billing", "/logout", "/api/me", "/api/gift"].includes(p)) return false;

  if (p === "/api/me") {
    const u = await user(req);
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ billing: u.billing, paid: u.paid, signedIn: Boolean(u.customer), owner: Boolean(u.owner), dayPass: u.dayPass || null, freeCode: u.freeCode || null, canGift: Boolean(u.customer && u.paid), ownerLogin: Boolean(OWNER_PASSWORD), plans: await plans() }));
    return true;
  }
  if (!enabled) { res.writeHead(303, { Location: "/" }); res.end(); return true; }

  try {
    if (p === "/subscribe") {
      const s = await stripe("POST", "/checkout/sessions", {
        mode: "subscription",
        "line_items[0][price]": (PLANS.find((p) => p.plan === url.searchParams.get("plan")) || PLANS.find((p) => p.plan === "monthly") || PLANS[0]).price,
        "line_items[0][quantity]": "1",
        allow_promotion_codes: "true",
        success_url: `${origin(req)}/auth/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${origin(req)}/`,
      });
      res.writeHead(303, { Location: s.url }); res.end();
      return true;
    }

    if (p === "/auth/success") {
      const id = url.searchParams.get("session_id") || "";
      if (!/^cs_[A-Za-z0-9_]+$/.test(id)) { page(res, "Payment", "<h1>Something's missing</h1><p>That link isn't complete. If you paid, use the access key from your receipt page, or contact the bot's owner.</p><a class='btn' href='/'>Back to the bot</a>", 400); return true; }
      const s = await stripe("GET", `/checkout/sessions/${id}`);
      if (s.status !== "complete" || !s.customer) { page(res, "Payment", "<h1>Payment not finished</h1><p>Stripe hasn't confirmed this payment yet. Try refreshing in a moment.</p><a class='btn' href='/'>Back to the bot</a>"); return true; }
      const key = makeKey(s.customer);
      subCache.delete(s.customer);
      setKeyCookie(req, res, key);
      page(res, "You're Pro", `<h1>You're Pro</h1>
<p>Thanks for subscribing. This browser is unlocked.</p>
<p>Your access key unlocks the bot on your phone or another computer. Save it somewhere safe and don't share it:</p>
<code id="k">${esc(key)}</code>
<button class="ghost" type="button" onclick="navigator.clipboard.writeText(document.getElementById('k').textContent).then(()=>this.textContent='COPIED',()=>{})">COPY KEY</button>
<h1 style="margin-top:26px;font-size:18px">🎁 Your new buyer bonus</h1>
<p>Give a friend a <b>free 24-hour pass</b>. Send them this gift key; they enter it with <b>I HAVE A KEY</b> on the site. It works once.</p>
<code id="g">${esc(makeGift(s.customer))}</code>
<button class="ghost" type="button" onclick="navigator.clipboard.writeText(document.getElementById('g').textContent).then(()=>this.textContent='COPIED',()=>{})">COPY GIFT KEY</button>
<p style="font-size:13px;opacity:.75">You can find it again anytime with the 🎁 GIFT button inside the bot.</p>
${process.env.DISCORD_CLIENT_ID && process.env.DISCORD_BOT_TOKEN ? '<h1 style="margin-top:26px;font-size:18px">💬 Get your Pro role on Discord</h1><p>Link your Discord account to unlock the Pro channels. You\'ll be added to the server if you\'re not in it yet.</p><a class="btn" href="/discord/link" style="background:#5865F2;color:#fff">LINK DISCORD</a>' : ""}
<a class="btn" href="/">OPEN THE BOT</a>`);
      return true;
    }

    if (p === "/auth/key" && req.method === "POST") {
      const key = (await readForm(req)).get("key") || "";
      const asCode = key.trim().toUpperCase();
      if (FREE_CODES.has(asCode)) {
        const secure = origin(req).startsWith("https") ? "; Secure" : "";
        res.writeHead(303, { Location: "/", "Set-Cookie": `${CODE_COOKIE}=${encodeURIComponent(makeCode(asCode))}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${secure}` });
        res.end();
        return true;
      }
      const giver = readGift(key);
      if (giver) {
        const { redeemedAt } = await giftStatus(giver);
        if (redeemedAt) {
          page(res, "Gift already used", `<h1>This gift was already used</h1><p>Each gift pass works once, and this one was redeemed on ${esc(new Date(redeemedAt).toUTCString())}. Subscribe to keep using the bot.</p><a class="btn" href="/">SEE PLANS</a>`, 410);
          return true;
        }
        const now = Date.now();
        await stripe("POST", `/customers/${giver}`, { "metadata[gift_redeemed_at]": String(now) });
        const exp = now + PASS_MS;
        const secure = origin(req).startsWith("https") ? "; Secure" : "";
        res.writeHead(200, { "Set-Cookie": `${PASS_COOKIE}=${makePass(exp, giver)}; Path=/; Max-Age=${PASS_MS / 1000}; HttpOnly; SameSite=Lax${secure}`, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/"><title>Day pass</title><p>Your 24-hour pass is active. <a href="/">Open the bot</a></p>`);
        return true;
      }
      const customer = readKey(key);
      if (customer && (await isActive(customer))) {
        setKeyCookie(req, res, key.trim());
        res.writeHead(303, { Location: "/" }); res.end();
      } else {
        page(res, "Key not accepted", `<h1>Key not accepted</h1><p>${customer ? "That key is valid, but its subscription isn't active. Renew to unlock again." : "That doesn't match an access key, gift pass or active code. Check the spelling, or the code may have ended."}</p><a class="btn" href="/">BACK</a>${customer ? '<a class="btn" href="/subscribe">SUBSCRIBE</a>' : ""}`, 401);
      }
      return true;
    }

    if (p === "/api/gift") {
      const u = await user(req);
      res.writeHead(u.customer && u.paid ? 200 : 403, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      if (!(u.customer && u.paid)) { res.end(JSON.stringify({ error: "Only subscribers have a gift pass." })); return true; }
      const st = await giftStatus(u.customer);
      res.end(JSON.stringify({ key: makeGift(u.customer), redeemedAt: st.redeemedAt }));
      return true;
    }

    if (p === "/billing") {
      const u = await user(req);
      if (!u.customer) { res.writeHead(303, { Location: "/" }); res.end(); return true; }
      const s = await stripe("POST", "/billing_portal/sessions", { customer: u.customer, return_url: `${origin(req)}/` });
      res.writeHead(303, { Location: s.url }); res.end();
      return true;
    }

    if (p === "/auth/owner" && req.method === "POST") {
      const { ip, blocked } = tooManyTries(req);
      if (blocked) { page(res, "Owner login", '<h1>Too many tries</h1><p>Wait 15 minutes and try again.</p><a class="btn" href="/">BACK</a>', 429); return true; }
      const pw = (await readForm(req)).get("password") || "";
      if (!passwordMatches(pw)) {
        const t = ownerTries.get(ip) || { n: 0, since: Date.now() };
        t.n++; ownerTries.set(ip, t);
        page(res, "Owner login", `<h1>Wrong password</h1><p>${OWNER_PASSWORD ? `${Math.max(0, 5 - t.n)} tries left before a 15-minute wait.` : "Owner login isn't set up. Add OWNER_PASSWORD in Render."}</p><a class="btn" href="/">BACK</a>`, 401);
        return true;
      }
      ownerTries.delete(ip);
      const exp = Date.now() + OWNER_DAYS * 86400000;
      const secure = origin(req).startsWith("https") ? "; Secure" : "";
      res.writeHead(303, { Location: "/", "Set-Cookie": `${OWNER_COOKIE}=${makeOwner(exp)}; Path=/; Max-Age=${OWNER_DAYS * 86400}; HttpOnly; SameSite=Lax${secure}` });
      res.end();
      return true;
    }

    if (p === "/logout") {
      res.writeHead(303, { Location: "/", "Set-Cookie": [`${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`, `${OWNER_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`, `${PASS_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`, `${CODE_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`] });
      res.end();
      return true;
    }
  } catch (e) {
    console.error("Billing error:", e.message);
    page(res, "Billing problem", `<h1>Billing problem</h1><p>Stripe returned an error, so nothing was charged by this step. Try again in a minute.</p><p style="font-size:13px;opacity:.7">${esc(e.message)}</p><a class="btn" href="/">BACK</a>`, 502);
    return true;
  }
  return false;
}

module.exports = { enabled, user, redact, handle, makeKey, readKey, makeGift, stripe, isActive, mac, origin, page, esc };
