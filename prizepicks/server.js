'use strict';
// Local web page for the PrizePicks research bot. No dependencies.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { buildBoard } = require('./lib/board');
const { saveManualBoard, LEAGUES, DEMO } = require('./lib/sources');
const auth = require('./lib/auth');

const PORT = Number(process.env.PORT) || 3100;
const INDEX = path.join(__dirname, 'public', 'index.html');

// One board per league+options, kept for 2 minutes so page reloads are instant.
const memo = new Map();
async function board(league, opts, force) {
  const key = JSON.stringify([league, opts]);
  const hit = memo.get(key);
  if (!force && hit && Date.now() - hit.t < 2 * 60 * 1000) return hit.p;
  const p = buildBoard(league, opts);
  memo.set(key, { t: Date.now(), p });
  p.catch(() => memo.delete(key));
  return p;
}

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

function readBody(req, limit = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('Too large')); req.destroy(); }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    // Render pings this to check the app is up: no data, no login.
    if (url.pathname === '/healthz') return send(res, 200, 'ok', 'text/plain');

    if (auth.misconfigured()) return send(res, 503, auth.setupPage(), 'text/html; charset=utf-8');

    if (url.pathname === '/login') {
      if (req.method === 'POST') {
        const form = new URLSearchParams(await readBody(req, 10 * 1024));
        const r = auth.checkPassword(req, form.get('password'));
        if (r.ok) {
          res.writeHead(303, { Location: '/', 'Set-Cookie': auth.sessionCookie(req) });
          return res.end();
        }
        return send(res, 401, auth.loginPage(r.msg), 'text/html; charset=utf-8');
      }
      return send(res, 200, auth.loginPage(), 'text/html; charset=utf-8');
    }
    if (url.pathname === '/logout') {
      res.writeHead(303, { Location: '/login', 'Set-Cookie': auth.clearCookie() });
      return res.end();
    }
    if (!auth.isSignedIn(req)) {
      if (url.pathname.startsWith('/api/')) return send(res, 401, { error: 'Signed out. Reload the page to sign in.' });
      res.writeHead(303, { Location: '/login' });
      return res.end();
    }

    if (req.method === 'GET' && url.pathname === '/') {
      return send(res, 200, fs.readFileSync(INDEX), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/api/leagues') {
      return send(res, 200, { demo: DEMO, login: auth.enabled(), leagues: Object.entries(LEAGUES).map(([id, l]) => ({ id, name: l.name })) });
    }
    if (req.method === 'GET' && url.pathname === '/api/board') {
      const league = url.searchParams.get('league') || 'nba';
      const opts = {
        allowRisk: url.searchParams.get('allowRisk') === '1',
        allowAlt: url.searchParams.get('allowAlt') === '1',
        maxPerGame: Number(url.searchParams.get('maxPerGame')) || 2,
      };
      const b = await board(league, opts, url.searchParams.get('refresh') === '1');
      return send(res, 200, b);
    }
    if (req.method === 'POST' && url.pathname === '/api/manual') {
      const league = url.searchParams.get('league') || 'nba';
      if (!LEAGUES[league]) return send(res, 400, { error: 'Unknown league' });
      let json;
      try { json = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: 'That is not valid JSON.' }); }
      saveManualBoard(league, json);
      memo.clear();
      return send(res, 200, { ok: true });
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    send(res, e.blocked ? 503 : 500, { error: e.message, blocked: !!e.blocked });
  }
});

server.listen(PORT, () => {
  console.log(`PrizePicks research bot${DEMO ? ' (demo data)' : ''}: http://localhost:${PORT}`);
  console.log(auth.enabled() ? 'Password login is on.' : auth.misconfigured()
    ? 'APP_PASSWORD is not set: the page stays locked until it is.' : 'No APP_PASSWORD: open to anyone who can reach this port.');
  if (!process.env.ODDS_API_KEY && !DEMO) console.log('Tip: set ODDS_API_KEY to compare PrizePicks lines with sportsbooks.');
});
