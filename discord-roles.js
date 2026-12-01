// Gives paying subscribers the Pro role in your Discord server, and takes it away
// when their subscription ends.
//
// Flow: a subscriber clicks LINK DISCORD -> Discord login (scopes identify + guilds.join)
// -> /discord/callback. We add them to the server if needed, give the Pro role, and save
// their Discord user id on their Stripe customer (metadata.discord_user_id).
// Every 20 minutes we re-check every linked customer with Stripe and add/remove the role.
// Only linked subscribers are managed; roles you hand out yourself are never touched.
//
// Env (all required to turn this on):
//   DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET   from Discord Developer Portal → your app → OAuth2
//   DISCORD_BOT_TOKEN                           from → Bot → Reset Token
//   DISCORD_GUILD_ID                            your server's ID
//   DISCORD_PRO_ROLE_ID                         the Pro role's ID
//   APP_URL                                     your site, e.g. https://btc-oracle.onrender.com
// The redirect URL to add in the Discord portal is APP_URL + /discord/callback

const billing = require("./billing");

const CLIENT_ID = process.env.DISCORD_CLIENT_ID || "";
const CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET || "";
const BOT_TOKEN = process.env.DISCORD_BOT_TOKEN || "";
const GUILD = process.env.DISCORD_GUILD_ID || "";
const ROLE = process.env.DISCORD_PRO_ROLE_ID || "";
const APP_URL = (process.env.APP_URL || "").replace(/\/$/, "");
const API = "https://discord.com/api/v10";
const enabled = Boolean(billing.enabled && CLIENT_ID && CLIENT_SECRET && BOT_TOKEN && GUILD && ROLE && APP_URL);
const REDIRECT = `${APP_URL}/discord/callback`;
const SYNC_MS = 20 * 60 * 1000;
const status = { lastSync: null, linked: 0, added: 0, removed: 0, lastError: null };
const applied = new Map(); // discord user id -> true/false (role state we last set this run)

if (!enabled && (CLIENT_ID || BOT_TOKEN || GUILD || ROLE)) {
  console.error("Discord roles: some settings are missing, so automatic Pro roles are off. Need DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, DISCORD_BOT_TOKEN, DISCORD_GUILD_ID, DISCORD_PRO_ROLE_ID, APP_URL and Stripe billing.");
}

async function discord(method, path, body, auth = `Bot ${BOT_TOKEN}`) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(API + path, {
      method,
      headers: { Authorization: auth, ...(body ? { "Content-Type": "application/json" } : {}), "User-Agent": "DiscordBot (btc-oracle, 1.0)" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 429) {
      const j = await r.json().catch(() => ({}));
      await new Promise((res) => setTimeout(res, Math.ceil((j.retry_after || 1) * 1000) + 100));
      continue;
    }
    if (r.status === 204) return { status: 204 };
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new Error(`Discord ${method} ${path.replace(/\d{15,}/g, "…")}: HTTP ${r.status} ${j.message || ""}`.trim());
      e.status = r.status; throw e;
    }
    return { status: r.status, ...j };
  }
  throw new Error("Discord kept rate limiting; try again later");
}

const addRole = (user) => discord("PUT", `/guilds/${GUILD}/members/${user}/roles/${ROLE}`);
async function removeRole(user) {
  try { await discord("DELETE", `/guilds/${GUILD}/members/${user}/roles/${ROLE}`); }
  catch (e) { if (e.status !== 404) throw e; } // they already left the server
}

// Signed, 10-minute "state" so a link can only finish for the subscriber who started it.
const makeState = (customer) => { const exp = Date.now() + 600000; return `${customer}.${exp}.${billing.mac(`dstate:${customer}:${exp}`)}`; };
function readState(state, customer) {
  const [c, exp, sig] = String(state || "").split(".");
  return c === customer && Number(exp) > Date.now() && sig === billing.mac(`dstate:${c}:${exp}`);
}

const linkedCache = new Map(); // customer -> { id, at }
async function linkedId(customer) {
  const hit = linkedCache.get(customer);
  if (hit && Date.now() - hit.at < 60000) return hit.id;
  const c = await billing.stripe("GET", `/customers/${customer}`);
  const id = c.metadata?.discord_user_id || null;
  linkedCache.set(customer, { id, at: Date.now() });
  return id;
}

// ---------------------------------------------------------------- routes
async function handle(req, res, url) {
  const p = url.pathname;
  if (p !== "/discord/link" && p !== "/discord/callback" && p !== "/api/discord") return false;

  if (p === "/api/discord") {
    const u = await billing.user(req);
    let linked = false;
    if (enabled && u.customer && u.paid) { try { linked = Boolean(await linkedId(u.customer)); } catch {} }
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ enabled, canLink: Boolean(enabled && u.customer && u.paid), linked }));
    return true;
  }

  const fail = (msg, code = 400) => { billing.page(res, "Discord", `<h1>Discord link didn't work</h1><p>${msg}</p><a class="btn" href="/">BACK TO THE BOT</a>`, code); return true; };
  if (!enabled) return fail("Discord linking isn't set up on this site yet.", 404);
  const u = await billing.user(req);
  if (!u.customer || !u.paid) return fail("Only active subscribers can link Discord. Open the bot with your subscription first.", 403);

  if (p === "/discord/link") {
    const q = new URLSearchParams({ client_id: CLIENT_ID, response_type: "code", redirect_uri: REDIRECT, scope: "identify guilds.join", state: makeState(u.customer), prompt: "consent" });
    res.writeHead(303, { Location: `https://discord.com/oauth2/authorize?${q}` }); res.end();
    return true;
  }

  // /discord/callback
  if (url.searchParams.get("error")) return fail("You cancelled the Discord login. Click LINK DISCORD again whenever you're ready.");
  if (!readState(url.searchParams.get("state"), u.customer)) return fail("That link expired or wasn't started from this browser. Click LINK DISCORD again.");
  try {
    const tok = await fetch(`${API}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: "authorization_code", code: url.searchParams.get("code") || "", redirect_uri: REDIRECT }),
    }).then((r) => r.json());
    if (!tok.access_token) return fail("Discord didn't accept the login. Try again.");
    const me = await discord("GET", "/users/@me", null, `Bearer ${tok.access_token}`);

    // Add to the server (with the role) if they're not in it; otherwise just add the role.
    const join = await discord("PUT", `/guilds/${GUILD}/members/${me.id}`, { access_token: tok.access_token, roles: [ROLE] });
    if (join.status === 204) await addRole(me.id);

    // If this subscriber had linked a different Discord account before, take the role off that one.
    const old = await linkedId(u.customer).catch(() => null);
    if (old && old !== me.id) await removeRole(old).catch(() => {});
    await billing.stripe("POST", `/customers/${u.customer}`, { "metadata[discord_user_id]": me.id, "metadata[discord_username]": me.username || "" });
    linkedCache.set(u.customer, { id: me.id, at: Date.now() });
    applied.set(me.id, true); if (old && old !== me.id) applied.set(old, false);
    status.added++;

    billing.page(res, "Discord linked", `<h1>Discord linked ✓</h1>
<p><b>${billing.esc(me.global_name || me.username)}</b> now has the <b>Pro</b> role in the server${join.status === 201 ? ", and you've been added to it" : ""}.</p>
<p>The role stays while your subscription is active and is removed automatically if it ends.</p>
<a class="btn" href="/">BACK TO THE BOT</a>`);
  } catch (e) {
    console.error("Discord link failed:", e.message);
    status.lastError = e.message;
    const hint = e.status === 403 ? " The bot needs the Manage Roles permission, and its role must be above Pro in Server Settings → Roles." : "";
    return fail(`Something went wrong talking to Discord.${hint} The owner has been shown the details in the server logs.`, 502);
  }
  return true;
}

// ---------------------------------------------------------------- periodic sync
async function sync() {
  if (!enabled) return;
  try {
    let after = null, linked = 0;
    do {
      const page = await billing.stripe("GET", "/customers", { limit: "100", ...(after ? { starting_after: after } : {}) });
      for (const c of page.data || []) {
        const id = c.metadata?.discord_user_id;
        if (!id) continue;
        linked++;
        const active = await billing.isActive(c.id);
        if (applied.get(id) === active) continue; // nothing changed since we last set it
        try {
          if (active) { await addRole(id); status.added++; }
          else { await removeRole(id); status.removed++; }
          applied.set(id, active);
        } catch (e) {
          if (e.status === 404) continue; // left the server; they get it back when they rejoin and the next sync runs
          throw e;
        }
        await new Promise((r) => setTimeout(r, 300)); // stay well under Discord's limits
      }
      after = page.has_more ? page.data.at(-1).id : null;
    } while (after);
    status.linked = linked; status.lastSync = Date.now(); status.lastError = null;
  } catch (e) {
    status.lastError = e.message;
    console.error("Discord role sync failed:", e.message);
  }
}
function start() {
  if (!enabled) return;
  console.log("Discord roles: on (guild " + GUILD + ")");
  setTimeout(sync, 60000);
  setInterval(sync, SYNC_MS);
}

module.exports = { enabled, handle, start, sync, status };
