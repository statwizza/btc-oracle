'use strict';
// Everything that touches the network (or, in demo mode, the saved fixtures).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DEFAULT_ODDS_MARKETS } = require('./stats');
const { normName, normTeam } = require('./analyze');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const CACHE_DIR = path.join(DATA_DIR, 'cache');
const MANUAL_DIR = path.join(DATA_DIR, 'manual');
const FIXTURES = path.join(ROOT, 'fixtures');
const DEMO = process.env.DEMO === '1';

const LEAGUES = {
  nba: { name: 'NBA', pp: 7, espn: 'basketball/nba', odds: 'basketball_nba', logs: true },
  nfl: { name: 'NFL', pp: 9, espn: 'football/nfl', odds: 'americanfootball_nfl', logs: true },
  nhl: { name: 'NHL', pp: 8, espn: 'hockey/nhl', odds: 'icehockey_nhl', logs: false },
  cbb: { name: 'College BB', pp: 20, espn: 'basketball/mens-college-basketball', odds: 'basketball_ncaab', logs: false },
  cfb: { name: 'College FB', pp: 15, espn: 'football/college-football', odds: 'americanfootball_ncaaf', logs: false },
};

const MIN = 60 * 1000;
const TTL = { projections: 3 * MIN, injuries: 15 * MIN, teams: 24 * 60 * MIN, roster: 12 * 60 * MIN, gamelog: 4 * 60 * MIN, odds: 20 * MIN };

// ---------- cache ----------

function cachePath(key) {
  return path.join(CACHE_DIR, crypto.createHash('sha1').update(key).digest('hex').slice(0, 16) + '.json');
}
function readCache(key, ttl) {
  try {
    const c = JSON.parse(fs.readFileSync(cachePath(key), 'utf8'));
    if (Date.now() - c.t < ttl) return c.body;
  } catch { /* no cache */ }
  return undefined;
}
function writeCache(key, body) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(cachePath(key), JSON.stringify({ t: Date.now(), body }));
}

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
};

async function getJson(url, { ttl, headers = {}, cacheKey = url, timeout = 15000 } = {}) {
  if (ttl) {
    const hit = readCache(cacheKey, ttl);
    if (hit !== undefined) return hit;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, { headers: { ...BROWSER_HEADERS, ...headers }, signal: ctrl.signal });
    if (!res.ok) {
      const err = new Error(`${res.status} ${res.statusText} from ${new URL(url).host}`);
      err.status = res.status;
      err.headers = res.headers;
      throw err;
    }
    const body = await res.json();
    body.__headers = { remaining: res.headers.get('x-requests-remaining') };
    if (ttl) writeCache(cacheKey, body);
    return body;
  } finally {
    clearTimeout(timer);
  }
}

function fixture(league, rel) {
  try {
    return JSON.parse(fs.readFileSync(path.join(FIXTURES, league, rel), 'utf8'));
  } catch {
    return null;
  }
}

// Run fn over items, at most n at a time.
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const j = i++;
      try { out[j] = await fn(items[j]); } catch (e) { out[j] = { error: e }; }
    }
  }));
  return out;
}

// ---------- PrizePicks ----------

function manualFile(league) {
  return path.join(MANUAL_DIR, `prizepicks-${league}.json`);
}

// Save a board pasted by the user (for when PrizePicks blocks the request).
function saveManualBoard(league, json) {
  if (!json || !Array.isArray(json.data)) throw new Error('That is not the PrizePicks projections JSON (no "data" list).');
  fs.mkdirSync(MANUAL_DIR, { recursive: true });
  fs.writeFileSync(manualFile(league), JSON.stringify({ savedAt: Date.now(), body: json }));
}

async function getProjections(league) {
  const L = LEAGUES[league];
  if (DEMO) return { body: fixture(league, 'projections.json') || { data: [], included: [] }, source: 'demo' };
  const url = `https://api.prizepicks.com/projections?league_id=${L.pp}&per_page=250&single_stat=true`;
  try {
    const body = await getJson(url, {
      ttl: TTL.projections,
      headers: { Referer: 'https://app.prizepicks.com/', Origin: 'https://app.prizepicks.com' },
    });
    return { body, source: 'live' };
  } catch (e) {
    // Fall back to a board the user saved by hand.
    try {
      const m = JSON.parse(fs.readFileSync(manualFile(league), 'utf8'));
      const ageMin = Math.round((Date.now() - m.savedAt) / MIN);
      return { body: m.body, source: 'manual', warning: `PrizePicks blocked the request (${e.message}). Using the board you pasted ${ageMin} min ago.` };
    } catch {
      const err = new Error(`PrizePicks blocked the request (${e.message}). Paste the board by hand: see "Lines blocked?" on the page.`);
      err.blocked = true;
      throw err;
    }
  }
}

// ---------- ESPN ----------

async function getInjuries(league) {
  if (DEMO) return fixture(league, 'injuries.json');
  return getJson(`https://site.api.espn.com/apis/site/v2/sports/${LEAGUES[league].espn}/injuries`, { ttl: TTL.injuries });
}

// Map(normName -> ESPN athlete id) for the teams in `teamAbbrs`.
async function getPlayerIds(league, teamAbbrs) {
  const L = LEAGUES[league];
  const teamsJson = DEMO ? fixture(league, 'teams.json')
    : await getJson(`https://site.api.espn.com/apis/site/v2/sports/${L.espn}/teams`, { ttl: TTL.teams });
  const teams = (teamsJson?.sports?.[0]?.leagues?.[0]?.teams || []).map((t) => t.team);
  const want = new Set([...teamAbbrs].map(normTeam));
  const chosen = teams.filter((t) => want.has(normTeam(t.abbreviation)));
  const rosters = await pool(chosen, 6, (t) => (DEMO ? fixture(league, `rosters/${t.id}.json`)
    : getJson(`https://site.api.espn.com/apis/site/v2/sports/${L.espn}/teams/${t.id}/roster`, { ttl: TTL.roster })));
  const ids = new Map();
  for (const r of rosters) {
    let list = r?.athletes || [];
    if (list[0]?.items) list = list.flatMap((g) => g.items || []); // NFL groups by unit
    for (const a of list) if (a?.id) ids.set(normName(a.displayName || a.fullName), a.id);
  }
  return ids;
}

async function getGameLog(league, id) {
  if (DEMO) return fixture(league, `gamelogs/${id}.json`);
  return getJson(`https://site.web.api.espn.com/apis/common/v3/sports/${LEAGUES[league].espn}/athletes/${id}/gamelog`, { ttl: TTL.gamelog });
}

// ---------- Sportsbook odds (optional, needs ODDS_API_KEY) ----------

async function getBookOdds(league) {
  const key = process.env.ODDS_API_KEY;
  if (!key || DEMO) return { events: [], note: key ? null : 'No ODDS_API_KEY set: sportsbook comparison is off.' };
  const L = LEAGUES[league];
  const markets = (process.env.ODDS_MARKETS || '').trim() || (DEFAULT_ODDS_MARKETS[league] || []).join(',');
  if (!markets) return { events: [], note: 'No sportsbook markets for this league.' };
  const base = `https://api.the-odds-api.com/v4/sports/${L.odds}`;
  const list = await getJson(`${base}/events?apiKey=${key}`, { ttl: TTL.odds, cacheKey: `events:${L.odds}` });
  const soon = Date.now() + 30 * 60 * MIN;
  const upcoming = (Array.isArray(list) ? list : []).filter((e) => {
    const t = Date.parse(e.commence_time);
    return t > Date.now() - 10 * MIN && t < soon;
  });
  let remaining = null;
  const events = await pool(upcoming, 4, async (e) => {
    const body = await getJson(
      `${base}/events/${e.id}/odds?apiKey=${key}&regions=us&markets=${markets}&oddsFormat=american`,
      { ttl: TTL.odds, cacheKey: `odds:${e.id}:${markets}` },
    );
    if (body?.__headers?.remaining) remaining = body.__headers.remaining;
    return body;
  });
  return {
    events: events.filter((e) => e && !e.error),
    note: remaining != null ? `Odds API credits left: ${remaining}` : null,
  };
}

module.exports = {
  LEAGUES, DEMO, getProjections, getInjuries, getPlayerIds, getGameLog, getBookOdds, saveManualBoard, pool,
};
