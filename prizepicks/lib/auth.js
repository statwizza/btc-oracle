'use strict';
// Password login for when the bot is hosted online. Set APP_PASSWORD to turn it on.
// After one login the phone stays signed in for 90 days (a signed cookie).
const crypto = require('crypto');

const PASSWORD = process.env.APP_PASSWORD || '';
// On Render (it sets RENDER=true) the page must never run without a password.
const MUST_HAVE_PASSWORD = !!process.env.RENDER;
const COOKIE = 'pp_session';
const DAYS = 90;
// Changing the password signs every device out, because the key comes from it.
const KEY = crypto.createHash('sha256').update('pp-bot:' + PASSWORD).digest();

const enabled = () => PASSWORD.length > 0;
const misconfigured = () => MUST_HAVE_PASSWORD && !enabled();

function sign(expires) {
  return crypto.createHmac('sha256', KEY).update(String(expires)).digest('hex');
}
function makeToken() {
  const expires = Date.now() + DAYS * 864e5;
  return `${expires}.${sign(expires)}`;
}
function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

function isSignedIn(req) {
  if (!enabled()) return true;
  const t = readCookie(req, COOKIE);
  if (!t) return false;
  const [expires, mac] = t.split('.');
  return Number(expires) > Date.now() && safeEqual(mac, sign(expires));
}

// Slow down password guessing: 5 wrong tries per IP, or 30 from everywhere, then
// sign-in is locked for 15 minutes. Devices already signed in are not affected.
const WINDOW = 15 * 60 * 1000;
const tries = new Map();
function clientIp(req) {
  // The last address is the one Render's proxy added; earlier ones can be faked.
  const xs = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return xs.length ? xs[xs.length - 1] : req.socket.remoteAddress || '';
}
function over(key, max) {
  const t = tries.get(key);
  return !!t && t.count >= max && Date.now() - t.first < WINDOW;
}
const lockedOut = (ip) => over(ip, 5) || over('*', 30);
function bump(key) {
  const t = tries.get(key);
  if (!t || Date.now() - t.first > WINDOW) tries.set(key, { count: 1, first: Date.now() });
  else t.count++;
}
function recordFailure(ip) {
  bump(ip);
  bump('*');
}

function checkPassword(req, given) {
  const ip = clientIp(req);
  if (lockedOut(ip)) return { ok: false, msg: 'Too many wrong tries. Wait 15 minutes.' };
  const want = crypto.createHash('sha256').update(PASSWORD).digest();
  const got = crypto.createHash('sha256').update(String(given || '')).digest();
  if (enabled() && crypto.timingSafeEqual(want, got)) {
    tries.delete(ip);
    return { ok: true };
  }
  recordFailure(ip);
  return { ok: false, msg: 'Wrong password.' };
}

function sessionCookie(req) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `${COOKIE}=${makeToken()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${DAYS * 86400}${secure}`;
}
const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;

function loginPage(msg = '') {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in · PrizePicks Research Bot</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1115;color:#e8eaef;font:16px system-ui,sans-serif}
form{box-sizing:border-box;background:#171a21;border:1px solid #262b35;border-radius:12px;padding:24px;width:min(340px,90vw)}
h1{font-size:18px;margin:0 0 16px}input,button{width:100%;box-sizing:border-box;font:inherit;padding:12px;border-radius:8px;border:1px solid #262b35}
input{background:#0f1115;color:#e8eaef;margin-bottom:12px}button{background:#7aa2ff;color:#0b1020;border-color:#7aa2ff;font-weight:600}
p{color:#ef6461;margin:0 0 12px;font-size:14px}</style></head><body>
<form method="POST" action="/login"><h1>PrizePicks Research Bot</h1>${msg ? `<p>${msg}</p>` : ''}
<input type="password" name="password" placeholder="Password" autocomplete="current-password" autofocus required>
<button>Sign in</button></form></body></html>`;
}

const setupPage = () => `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font:16px system-ui;background:#0f1115;color:#e8eaef;padding:24px">
<h1 style="font-size:18px">Set a password first</h1>
<p>This bot is online, so it will not open until it has a password. In the Render dashboard, open this service,
go to <b>Environment</b>, add <code>APP_PASSWORD</code> with a password of your choice, and save. It restarts by itself.</p></body></html>`;

module.exports = { enabled, misconfigured, isSignedIn, checkPassword, sessionCookie, clearCookie, loginPage, setupPage };
