'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');

let nextPort = 3900 + Math.floor(Math.random() * 500);

// Start the server with extra env vars; resolves once it is listening.
function start(env) {
  const port = nextPort++;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppbot-'));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, APP_PASSWORD: '', RENDER: '', DEMO: '1', PORT: String(port), DATA_DIR: dataDir, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => { if (String(d).includes('http://localhost')) resolve({ child, base: `http://localhost:${port}` }); });
    child.on('exit', (c) => reject(new Error(`server exited ${c}`)));
  });
}

const get = (url, opts = {}) => fetch(url, { redirect: 'manual', ...opts });
const login = (base, password) => get(`${base}/login`, {
  method: 'POST', body: new URLSearchParams({ password }), headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
});

test('password login protects the page and the data', async () => {
  const { child, base } = await start({ APP_PASSWORD: 'hunter2' });
  try {
    assert.equal((await get(`${base}/healthz`)).status, 200);
    const home = await get(`${base}/`);
    assert.equal(home.status, 303);
    assert.equal(home.headers.get('location'), '/login');
    assert.equal((await get(`${base}/api/board`)).status, 401);
    assert.equal((await get(`${base}/api/manual`, { method: 'POST', body: '{}' })).status, 401);

    assert.equal((await login(base, 'wrong')).status, 401);

    const ok = await login(base, 'hunter2');
    assert.equal(ok.status, 303);
    const cookie = ok.headers.get('set-cookie').split(';')[0];
    const page = await get(`${base}/`, { headers: { cookie } });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /PrizePicks Research Bot/);
    assert.equal((await get(`${base}/api/leagues`, { headers: { cookie } })).status, 200);

    // A forged cookie is refused.
    const forged = cookie.replace(/\.[0-9a-f]+$/, '.' + '0'.repeat(64));
    assert.equal((await get(`${base}/api/leagues`, { headers: { cookie: forged } })).status, 401);
  } finally {
    child.kill();
  }
});

test('too many wrong passwords locks sign-in', async () => {
  const { child, base } = await start({ APP_PASSWORD: 'hunter2' });
  try {
    for (let i = 0; i < 5; i++) await login(base, 'nope');
    const r = await login(base, 'hunter2');
    assert.equal(r.status, 401);
    assert.match(await r.text(), /Too many wrong tries/);
  } finally {
    child.kill();
  }
});

test('on Render with no password, nothing is served', async () => {
  const { child, base } = await start({ RENDER: 'true' });
  try {
    assert.equal((await get(`${base}/healthz`)).status, 200);
    const r = await get(`${base}/api/board`);
    assert.equal(r.status, 503);
    assert.match(await r.text(), /APP_PASSWORD/);
  } finally {
    child.kill();
  }
});

test('locally with no password, the page is open', async () => {
  const { child, base } = await start({});
  try {
    assert.equal((await get(`${base}/`)).status, 200);
  } finally {
    child.kill();
  }
});
