'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const an = require('../lib/analyze');
const { statKey } = require('../lib/stats');

const fx = (rel) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', rel), 'utf8'));

test('normName strips accents, suffixes and punctuation', () => {
  assert.equal(an.normName('Luka Dončić'), 'luka doncic');
  assert.equal(an.normName('Jaren Jackson Jr.'), 'jaren jackson');
  assert.equal(an.normName("De'Aaron Fox"), 'de aaron fox');
  assert.equal(an.normName('Robert Williams III'), 'robert williams');
});

test('statKey maps PrizePicks stat names', () => {
  assert.equal(statKey('nba', 'Pts+Rebs+Asts'), 'pra');
  assert.equal(statKey('nba', '3-PT Made'), 'fg3m');
  assert.equal(statKey('nba', 'Blocked Shots'), 'blk');
  assert.equal(statKey('nfl', 'Rush+Rec Yds'), 'rushRecYds');
  assert.equal(statKey('nba', 'Dunks'), null);
});

test('parseProjections reads the real PrizePicks feed', () => {
  const props = an.parseProjections(fx('nba/projections.json'), 'nba');
  assert.ok(props.length > 100);
  const p = props.find((x) => x.player === 'Tyrese Maxey' && x.stat === 'Points' && x.oddsType === 'standard');
  assert.ok(p, 'Maxey points line present');
  assert.equal(p.team, 'PHI');
  assert.equal(p.statKey, 'pts');
  assert.equal(typeof p.line, 'number');
  assert.ok(['ATL', 'PHI'].includes(p.home));
});

test('parseGameLog: NBA rows are newest first with combo stats', () => {
  const games = an.parseGameLog(fx('nba/gamelogs/4431678.json'), 'nba');
  assert.ok(games.length >= 5);
  for (let i = 1; i < games.length; i++) assert.ok(games[i - 1].date >= games[i].date);
  const g = games[0];
  assert.equal(g.pra, g.pts + g.reb + g.ast);
  assert.equal(g.fg2m, g.fgm - g.fg3m);
  assert.ok(g.min > 0);
});

test('parseGameLog: NFL receiver and quarterback', () => {
  const wr = an.parseGameLog(fx('nfl/gamelogs/4362628.json'), 'nfl');
  assert.ok(wr.length > 0);
  assert.equal(wr[0].rushRecYds, wr[0].rushYds + wr[0].recYds);
  const qb = an.parseGameLog(fx('nfl/gamelogs/3139477.json'), 'nfl');
  assert.ok(qb.some((g) => g.passYds > 100));
});

test('overRate counts pushes as half', () => {
  assert.deepEqual(an.overRate([10, 20, 15, 5], 15), { hits: 1.5, n: 4, rate: 0.375 });
});

test('indexInjuries classifies out vs questionable', () => {
  const m = an.indexInjuries({
    injuries: [{ injuries: [
      { status: 'Out', athlete: { displayName: 'A Player', team: { abbreviation: 'ATL' } } },
      { status: 'Day-To-Day', athlete: { displayName: 'B Player', team: { abbreviation: 'GS' } } },
    ] }],
  });
  assert.equal(m.get('a player').level, 'out');
  assert.equal(m.get('b player').level, 'risk');
  assert.equal(an.normTeam('GSW'), m.get('b player').team);
});

function oddsEvent(over, under, point) {
  return [{ bookmakers: [{ key: 'dk', title: 'DraftKings', markets: [{ key: 'player_points', outcomes: [
    { name: 'Over', description: 'Test Guy', price: over, point },
    { name: 'Under', description: 'Test Guy', price: under, point },
  ] }] }] }];
}

test('sportsbook lines are de-vigged', () => {
  const books = an.indexBookLines(oddsEvent(-110, -110, 20.5), 'nba');
  const e = books.get('test guy|pts');
  assert.equal(e.length, 1);
  assert.ok(Math.abs(e[0].pOver - 0.5) < 1e-9);
});

test('a lower PrizePicks line than the books makes the over more likely', () => {
  const books = an.indexBookLines(oddsEvent(-110, -110, 24.5), 'nba');
  const same = an.bookProbOver(books.get('test guy|pts'), 24.5, 6);
  const lower = an.bookProbOver(books.get('test guy|pts'), 21.5, 6);
  assert.ok(Math.abs(same.p - 0.5) < 1e-6);
  assert.ok(lower.p > 0.65 && lower.p < 0.75, `got ${lower.p}`);
});

test('ratePick excludes injured-out players and keeps goblins on the over', () => {
  const games = Array.from({ length: 10 }, (_, i) => ({ date: `2026-11-${10 + i}`, pts: 5, min: 30 }));
  const ctx = {
    injuries: an.indexInjuries({ injuries: [{ injuries: [{ status: 'Out', athlete: { displayName: 'Hurt Guy', team: { abbreviation: 'ATL' } } }] }] }),
    logs: new Map([['cold guy', games]]),
    books: new Map(),
    teamOut: new Map(),
  };
  const hurt = an.ratePick({ player: 'Hurt Guy', team: 'ATL', statKey: 'pts', line: 10, oddsType: 'standard' }, ctx);
  assert.ok(hurt.excluded);
  const std = an.ratePick({ player: 'Cold Guy', team: 'ATL', statKey: 'pts', line: 10, oddsType: 'standard' }, ctx);
  assert.equal(std.side, 'under');
  assert.ok(std.prob > 0.7);
  const gob = an.ratePick({ player: 'Cold Guy', team: 'ATL', statKey: 'pts', line: 10, oddsType: 'goblin' }, ctx);
  assert.equal(gob.side, 'over');
  assert.ok(gob.prob < 0.3);
});

test('ratePick separates newly-out teammates from long absences', () => {
  const now = Date.parse('2026-12-04T12:00:00Z');
  const inj = an.indexInjuries({ injuries: [{ injuries: [
    { status: 'Out', date: '2026-12-03T20:00Z', athlete: { displayName: 'New Out', team: { abbreviation: 'ATL' } } },
    { status: 'Out', date: '2026-10-01T20:00Z', athlete: { displayName: 'Long Out', team: { abbreviation: 'ATL' } } },
  ] }] });
  const r = an.ratePick({ player: 'Healthy', team: 'ATL', statKey: 'pts', line: 10, oddsType: 'standard' },
    { injuries: inj, logs: new Map(), books: new Map(), teamOut: an.teamsOut(inj), now });
  assert.ok(r.flags.includes('Newly out teammates: New Out'));
  assert.ok(r.flags.includes('Also out: Long Out'));
});
