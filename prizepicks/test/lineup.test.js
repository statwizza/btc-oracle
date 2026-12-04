'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { expectedReturn, breakEven, bestLineups, hitDistribution } = require('../lib/lineup');

test('hit distribution sums to 1', () => {
  const d = hitDistribution([0.6, 0.5, 0.7]);
  assert.ok(Math.abs(d.reduce((a, b) => a + b, 0) - 1) < 1e-12);
  assert.ok(Math.abs(d[3] - 0.21) < 1e-12);
});

test('power 2 break-even is sqrt(1/3)', () => {
  assert.ok(Math.abs(breakEven(2, 'power') - Math.sqrt(1 / 3)) < 1e-6);
});

test('flex EV counts partial payouts', () => {
  // 3-pick flex, all at 100%: pays 2.25x.
  assert.ok(Math.abs(expectedReturn([1, 1, 1], 'flex') - 2.25) < 1e-12);
  // All at 0%: pays nothing.
  assert.equal(expectedReturn([0, 0, 0], 'flex'), 0);
});

const pick = (player, team, prob, extra = {}) => ({
  player, team, prob, opponent: 'X', gameId: `${team}-g`, oddsType: 'standard', flags: [], ...extra,
});

test('bestLineups follows the rules', () => {
  const picks = [
    pick('A', 'ATL', 0.8), pick('A', 'ATL', 0.75), // same player twice
    pick('B', 'ATL', 0.78),
    pick('C', 'BOS', 0.7),
    pick('D', 'BOS', 0.9, { excluded: 'Out' }),
    pick('E', 'DAL', 0.95, { oddsType: 'goblin' }),
    pick('F', 'DAL', 0.85, { injury: { status: 'Day-To-Day' } }),
  ];
  const [best] = bestLineups(picks, { size: 2, type: 'power' });
  const names = best.legs.map((l) => l.player).sort();
  // A+B would score higher but are both ATL; D is out, E is a goblin, F is questionable.
  assert.deepEqual(names, ['A', 'C']);

  // Allowing goblins and questionable players brings them in.
  const [loose] = bestLineups(picks, { size: 2, type: 'power', allowAlt: true, allowRisk: true });
  // E+F are both DAL, so the best two-team pair is E+A.
  assert.deepEqual(loose.legs.map((l) => l.player).sort(), ['A', 'E']);
});

test('bestLineups caps picks from one game', () => {
  const picks = [pick('A', 'ATL', 0.9, { gameId: 'g1' }), pick('B', 'PHI', 0.9, { gameId: 'g1' }), pick('C', 'PHI', 0.9, { gameId: 'g1' }), pick('D', 'BOS', 0.6, { gameId: 'g2' })];
  const [best] = bestLineups(picks, { size: 3, type: 'power', maxPerGame: 2 });
  assert.equal(best.legs.filter((l) => l.gameId === 'g1').length, 2);
  assert.ok(best.legs.some((l) => l.player === 'D'));
});
