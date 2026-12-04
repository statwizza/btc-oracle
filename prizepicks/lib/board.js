'use strict';
// Pulls every source together into one rated board plus suggested lineups.
const src = require('./sources');
const an = require('./analyze');
const { bestLineups, breakEven, PAYOUTS } = require('./lineup');

async function buildBoard(league = 'nba', opts = {}) {
  const L = src.LEAGUES[league];
  if (!L) throw new Error(`Unknown league "${league}". Try: ${Object.keys(src.LEAGUES).join(', ')}`);
  const warnings = [];

  const pj = await src.getProjections(league);
  if (pj.warning) warnings.push(pj.warning);
  let props = an.parseProjections(pj.body, league);
  // Only upcoming games (keep a few minutes of slack for late lines).
  props = props.filter((p) => !p.start || Date.parse(p.start) > Date.now() - 5 * 60 * 1000 || src.DEMO);

  // Injuries, logs and odds are extras: if one fails, the rest still work.
  const [injRes, oddsRes] = await Promise.allSettled([src.getInjuries(league), src.getBookOdds(league)]);
  const injuries = injRes.status === 'fulfilled' ? an.indexInjuries(injRes.value) : new Map();
  if (injRes.status === 'rejected') warnings.push(`Injury report unavailable: ${injRes.reason.message}`);
  const odds = oddsRes.status === 'fulfilled' ? oddsRes.value : { events: [] };
  if (oddsRes.status === 'rejected') warnings.push(`Sportsbook odds unavailable: ${oddsRes.reason.message}`);
  if (odds.note) warnings.push(odds.note);
  const books = an.indexBookLines(odds.events, league);

  // Game logs, for players whose stat we can compute.
  const logs = new Map();
  if (L.logs) {
    try {
      const needed = new Map();
      for (const p of props) if (p.statKey) needed.set(an.normName(p.player), p.team);
      const ids = await src.getPlayerIds(league, new Set(props.map((p) => p.team)));
      const todo = [...needed.keys()].filter((n) => ids.has(n));
      const missing = needed.size - todo.length;
      const got = await src.pool(todo, 6, (n) => src.getGameLog(league, ids.get(n)));
      todo.forEach((n, i) => {
        if (got[i] && !got[i].error) logs.set(n, an.parseGameLog(got[i], league));
      });
      if (missing > 0 && !src.DEMO) warnings.push(`No ESPN match for ${missing} player(s): they are rated on sportsbook odds only, if any.`);
    } catch (e) {
      warnings.push(`Game logs unavailable: ${e.message}`);
    }
  }

  const ctx = { injuries, logs, books, teamOut: an.teamsOut(injuries) };
  const rated = props.map((p) => an.ratePick(p, ctx));
  rated.sort((a, b) => (b.prob ?? -1) - (a.prob ?? -1));

  const lineups = {};
  for (const type of ['power', 'flex']) {
    for (const size of Object.keys(PAYOUTS[type]).map(Number)) {
      lineups[`${type}-${size}`] = bestLineups(rated, { size, type, ...opts });
    }
  }

  const breakEvens = {};
  for (const type of ['power', 'flex']) {
    for (const size of Object.keys(PAYOUTS[type]).map(Number)) breakEvens[`${type}-${size}`] = breakEven(size, type);
  }

  return {
    league,
    leagueName: L.name,
    generatedAt: new Date().toISOString(),
    source: pj.source,
    counts: {
      props: rated.length,
      rated: rated.filter((r) => r.prob != null).length,
      excluded: rated.filter((r) => r.excluded).length,
      withLogs: logs.size,
      withBooks: rated.filter((r) => r.book).length,
    },
    warnings,
    injuries: [...injuries.values()].sort((a, b) => a.team.localeCompare(b.team)),
    props: rated,
    lineups,
    breakEvens,
    payouts: PAYOUTS,
  };
}

module.exports = { buildBoard };
