'use strict';
// Pure functions: no network. Turn raw feeds into rated picks.
const { statKey, ODDS_MARKETS, ROW } = require('./stats');

// ---------- names and teams ----------

// "Luka Dončić Jr." -> "luka doncic"
function normName(s) {
  return String(s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[.'’`-]/g, ' ')
    .replace(/\b(jr|sr|ii|iii|iv|v)\b/g, ' ')
    .replace(/[^a-z ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// PrizePicks and ESPN spell a few team codes differently. Map both to one form.
const TEAM_ALIAS = {
  GSW: 'GS', NOP: 'NO', NYK: 'NY', SAS: 'SA', UTA: 'UTAH', WAS: 'WSH', PHO: 'PHX', BRK: 'BKN',
  JAC: 'JAX',
};
function normTeam(t) {
  const u = String(t || '').toUpperCase();
  return TEAM_ALIAS[u] || u;
}

// ---------- PrizePicks ----------

// Flatten the PrizePicks JSON:API payload into plain prop objects.
function parseProjections(payload, league) {
  const inc = new Map();
  for (const i of payload.included || []) inc.set(`${i.type}:${i.id}`, i);
  const out = [];
  for (const d of payload.data || []) {
    if (d.type !== 'projection') continue;
    const a = d.attributes || {};
    const pRef = d.relationships?.new_player?.data;
    const player = pRef && inc.get(`new_player:${pRef.id}`);
    if (!player) continue;
    const pa = player.attributes || {};
    if (pa.combo) continue; // two-player combo props: skip
    if (a.status && a.status !== 'pre_game') continue;
    const gRef = d.relationships?.game?.data;
    const game = gRef && inc.get(`game:${gRef.id}`);
    const teams = game?.attributes?.metadata?.game_info?.teams;
    const oddsType = a.odds_type || 'standard';
    out.push({
      id: d.id,
      league,
      player: pa.display_name || pa.name,
      team: pa.team,
      position: pa.position,
      opponent: a.description,
      stat: a.stat_type,
      statKey: statKey(league, a.stat_type),
      line: Number(a.line_score),
      oddsType, // standard | goblin | demon
      start: a.start_time,
      gameId: gRef?.id || a.game_id || null,
      home: teams?.home?.abbreviation || null,
      away: teams?.away?.abbreviation || null,
      promo: !!a.is_promo,
    });
  }
  return out;
}

// ---------- ESPN injuries ----------

const OUT_WORDS = /^(out|suspension|injured reserve|ir|doubtful|inactive)/i;
const RISK_WORDS = /(day-to-day|questionable|probable|game-time)/i;

// Returns Map(normName -> {status, team, comment, returnDate, level: 'out'|'risk'})
function indexInjuries(payload) {
  const map = new Map();
  for (const t of payload?.injuries || []) {
    for (const i of t.injuries || []) {
      const a = i.athlete || {};
      const status = i.status || i.type?.description || '';
      const level = OUT_WORDS.test(status) ? 'out' : RISK_WORDS.test(status) ? 'risk' : 'risk';
      map.set(normName(a.displayName), {
        name: a.displayName,
        status,
        level,
        team: normTeam(a.team?.abbreviation),
        comment: i.shortComment || '',
        returnDate: i.details?.returnDate || null,
        date: i.date || null,
      });
    }
  }
  return map;
}

// ---------- ESPN game logs ----------

// Returns games newest first: [{date, opp, home, min?, ...statKeys}]
function parseGameLog(payload, league) {
  const toRow = ROW[league];
  if (!payload || !toRow) return [];
  const names = payload.names || [];
  const seen = new Map();
  for (const st of payload.seasonTypes || []) {
    if (/preseason|all-star/i.test(st.displayName || '')) continue;
    for (const c of st.categories || []) {
      for (const e of c.events || []) {
        if (!e?.eventId || !Array.isArray(e.stats) || seen.has(e.eventId)) continue;
        const raw = {};
        names.forEach((n, i) => { raw[n] = e.stats[i]; });
        const meta = payload.events?.[e.eventId] || {};
        seen.set(e.eventId, {
          date: meta.gameDate || null,
          opp: normTeam(meta.opponent?.abbreviation),
          home: meta.atVs === 'vs',
          ...toRow(raw),
        });
      }
    }
  }
  const games = [...seen.values()];
  // A 0-minute NBA row is a DNP: drop it.
  const played = league === 'nba' ? games.filter((g) => g.min > 0) : games;
  return played.sort((a, b) => String(b.date).localeCompare(String(a.date)));
}

const mean = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
function sd(xs) {
  if (xs.length < 2) return null;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
}
function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Count how often the stat went over the line. A push counts as half.
function overRate(vals, line) {
  if (!vals.length) return null;
  let h = 0;
  for (const v of vals) h += v > line ? 1 : v === line ? 0.5 : 0;
  return { hits: h, n: vals.length, rate: h / vals.length };
}

// Summary of a player's recent form for one stat and line.
function formFor(games, key, line, opponent) {
  const vals = games.map((g) => g[key]).filter((v) => typeof v === 'number');
  if (!vals.length) return null;
  const l5 = vals.slice(0, 5), l10 = vals.slice(0, 10);
  const vsOpp = opponent ? games.filter((g) => g.opp === normTeam(opponent)).map((g) => g[key]) : [];
  const mins = games.map((g) => g.min).filter((m) => typeof m === 'number' && m > 0);
  return {
    last: vals.slice(0, 10),
    avgSeason: mean(vals), avgL5: mean(l5), avgL10: mean(l10), median: median(vals),
    sd: sd(vals),
    l5: overRate(l5, line), l10: overRate(l10, line), season: overRate(vals, line),
    vsOpp: vsOpp.length ? overRate(vsOpp, line) : null,
    minL5: mins.length ? mean(mins.slice(0, 5)) : null,
    minSeason: mins.length ? mean(mins) : null,
    games: vals.length,
  };
}

// ---------- sportsbook odds ----------

const americanToProb = (p) => (p < 0 ? -p / (-p + 100) : 100 / (p + 100));
// Prices are requested in american format (e.g. -115, +130).
function priceToProb(price) {
  if (typeof price !== 'number' || Math.abs(price) < 100) return null;
  return americanToProb(price);
}

// Standard normal CDF and its inverse (Acklam's approximation).
function phi(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989423 * Math.exp((-x * x) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
}
function phiInv(p) {
  p = Math.min(Math.max(p, 1e-6), 1 - 1e-6);
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771542, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425, hi = 1 - lo;
  let q, r;
  if (p < lo) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > hi) {
    q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  q = p - 0.5; r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

// Build Map("normName|statKey" -> [{book, point, pOver}]) from Odds API event payloads.
// pOver is the no-vig chance of the over at that book's line.
function indexBookLines(events, league) {
  const markets = ODDS_MARKETS[league] || {};
  const map = new Map();
  for (const ev of events || []) {
    for (const bk of ev.bookmakers || []) {
      for (const m of bk.markets || []) {
        const key = markets[m.key];
        if (!key) continue;
        // Pair Over/Under by player and point.
        const pairs = new Map();
        for (const o of m.outcomes || []) {
          if (!o.description || typeof o.point !== 'number') continue;
          const id = `${normName(o.description)}|${o.point}`;
          const p = pairs.get(id) || { name: o.description, point: o.point };
          if (/^over$/i.test(o.name)) p.over = priceToProb(o.price);
          if (/^under$/i.test(o.name)) p.under = priceToProb(o.price);
          pairs.set(id, p);
        }
        for (const p of pairs.values()) {
          if (p.over == null || p.under == null) continue;
          const pOver = p.over / (p.over + p.under); // remove the vig
          const k = `${normName(p.name)}|${key}`;
          if (!map.has(k)) map.set(k, []);
          map.get(k).push({ book: bk.title || bk.key, point: p.point, pOver });
        }
      }
    }
  }
  return map;
}

// Consensus chance of going over `line`, moving each book's number to our line
// with a normal curve when the lines differ.
function bookProbOver(entries, line, spread) {
  if (!entries?.length) return null;
  const s = spread && spread > 0 ? spread : Math.max(1, Math.sqrt(Math.abs(line)) * 1.1);
  const ps = entries.map((e) => {
    if (e.point === line) return e.pOver;
    const z = phiInv(e.pOver);
    return phi(z - (line - e.point) / s);
  });
  const avgPoint = mean(entries.map((e) => e.point));
  return { p: mean(ps), books: entries.length, avgPoint, list: entries };
}

// ---------- rating ----------

// Shrink a small-sample hit rate toward 50%.
const shrink = (r, k) => (r ? (r.hits + 0.5 * k) / (r.n + k) : null);

/**
 * Rate one prop. Returns the prop with:
 *   side: 'over'|'under', prob: chance estimate for that side (or null),
 *   excluded: reason string when the player should not be played,
 *   flags: list of short notes.
 */
function ratePick(prop, ctx) {
  const { injuries, logs, books, teamOut } = ctx;
  const flags = [];
  const nm = normName(prop.player);
  const inj = injuries?.get(nm) || null;
  let excluded = null;
  if (inj?.level === 'out') excluded = `${inj.status}${inj.comment ? ' — ' + inj.comment : ''}`;
  else if (inj) flags.push(`Injury: ${inj.status}`);

  // Teammates ruled out in the last 3 days matter most: long absences are already in the game logs.
  const now = ctx.now || Date.now();
  const outMates = (teamOut?.get(normTeam(prop.team)) || []).filter((m) => normName(m.name) !== nm);
  const fresh = outMates.filter((m) => m.date && now - Date.parse(m.date) < 3 * 864e5);
  if (fresh.length) flags.push(`Newly out teammates: ${fresh.map((m) => m.name).join(', ')}`);
  const longer = outMates.filter((m) => !fresh.includes(m));
  if (longer.length) flags.push(`Also out: ${longer.slice(0, 4).map((m) => m.name).join(', ')}${longer.length > 4 ? '…' : ''}`);

  const games = logs?.get(nm) || null;
  const form = games && prop.statKey ? formFor(games, prop.statKey, prop.line, prop.opponent) : null;
  if (form?.minL5 && form.minSeason && Math.abs(form.minL5 - form.minSeason) >= 4) {
    const d = form.minL5 - form.minSeason;
    flags.push(`Minutes ${d > 0 ? 'up' : 'down'} ${Math.abs(d).toFixed(1)} over last 5`);
  }

  const book = prop.statKey ? bookProbOver(books?.get(`${nm}|${prop.statKey}`), prop.line, form?.sd) : null;
  if (book) {
    const gap = book.avgPoint - prop.line;
    if (Math.abs(gap) >= 0.5) flags.push(`Books at ${book.avgPoint.toFixed(1)} (${gap > 0 ? '+' : ''}${gap.toFixed(1)} vs PP)`);
  }

  // Chance of the over from recent form: last 10 (weighted more) and season, each shrunk to 50%.
  let formOver = null;
  if (form) {
    const a = shrink(form.l10, 4), b = shrink(form.season, 6);
    formOver = a != null && b != null ? 0.6 * a + 0.4 * b : a ?? b;
  }
  let pOver = null, source = 'none';
  if (book && formOver != null) { pOver = 0.65 * book.p + 0.35 * formOver; source = 'books+form'; }
  else if (book) { pOver = book.p; source = 'books'; }
  else if (formOver != null) { pOver = formOver; source = 'form'; }

  // Goblins and demons can only be played over.
  const underAllowed = prop.oddsType === 'standard';
  let side = 'over', prob = pOver;
  if (pOver != null && underAllowed && 1 - pOver > pOver) { side = 'under'; prob = 1 - pOver; }
  if (!prop.statKey) flags.push('No stat history for this prop type');

  return { ...prop, side, prob, pOver, source, form, book, injury: inj, excluded, flags };
}

// Map(team -> [names out]) for "teammates out" notes.
function teamsOut(injuries) {
  const m = new Map();
  for (const v of injuries?.values() || []) {
    if (v.level !== 'out') continue;
    if (!m.has(v.team)) m.set(v.team, []);
    m.get(v.team).push({ name: v.name, date: v.date });
  }
  return m;
}

module.exports = {
  normName, normTeam, parseProjections, indexInjuries, parseGameLog, formFor, overRate,
  indexBookLines, bookProbOver, priceToProb, ratePick, teamsOut, phi, phiInv,
};
