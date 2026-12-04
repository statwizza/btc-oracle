'use strict';
// Build lineups from rated picks and work out what each entry type pays.

// PrizePicks payout multipliers for standard lines. PrizePicks changes these from
// time to time and by state: check your app and edit them here if they differ.
const PAYOUTS = {
  power: { 2: { 2: 3 }, 3: { 3: 5 }, 4: { 4: 10 }, 5: { 5: 20 }, 6: { 6: 37.5 } },
  flex: {
    3: { 3: 2.25, 2: 1.25 },
    4: { 4: 5, 3: 1.5 },
    5: { 5: 10, 4: 2, 3: 0.4 },
    6: { 6: 25, 5: 2, 4: 0.4 },
  },
};

// Chance of exactly k hits for each k, treating legs as independent.
function hitDistribution(probs) {
  let dist = [1];
  for (const p of probs) {
    const next = new Array(dist.length + 1).fill(0);
    dist.forEach((q, k) => { next[k] += q * (1 - p); next[k + 1] += q * p; });
    dist = next;
  }
  return dist;
}

// Expected return per $1 entered (1.00 = break even).
function expectedReturn(probs, type, payouts = PAYOUTS) {
  const table = payouts[type]?.[probs.length];
  if (!table) return null;
  const dist = hitDistribution(probs);
  let ev = 0;
  for (const [k, mult] of Object.entries(table)) ev += (dist[Number(k)] || 0) * mult;
  return ev;
}

// Per-leg hit rate needed to break even if every leg had the same chance.
function breakEven(size, type, payouts = PAYOUTS) {
  let lo = 0, hi = 1;
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    const ev = expectedReturn(new Array(size).fill(mid), type, payouts);
    if (ev == null) return null;
    if (ev < 1) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

function* combos(arr, k, start = 0, acc = []) {
  if (acc.length === k) { yield acc.slice(); return; }
  for (let i = start; i <= arr.length - (k - acc.length); i++) {
    acc.push(arr[i]);
    yield* combos(arr, k, i + 1, acc);
    acc.pop();
  }
}

/**
 * Pick the best lineup of `size` legs.
 * Rules: one pick per player, at least two teams (a PrizePicks rule),
 * no injured-out players, and by default no questionable players
 * and no goblin/demon lines (they pay differently).
 */
function bestLineups(picks, opts = {}) {
  const {
    size = 2, type = 'power', allowRisk = false, allowAlt = false,
    maxPerGame = 2, minProb = 0.5, pool = 16, count = 3, payouts = PAYOUTS,
  } = opts;
  if (!payouts[type]?.[size]) return [];

  // Best-rated prop per player.
  const byPlayer = new Map();
  for (const p of picks) {
    if (p.prob == null || p.excluded || p.prob < minProb) continue;
    if (!allowRisk && p.injury) continue;
    if (!allowAlt && p.oddsType !== 'standard') continue;
    const cur = byPlayer.get(p.player);
    if (!cur || p.prob > cur.prob) byPlayer.set(p.player, p);
  }
  const cands = [...byPlayer.values()].sort((a, b) => b.prob - a.prob).slice(0, pool);

  const results = [];
  for (const legs of combos(cands, size)) {
    if (new Set(legs.map((l) => l.team)).size < 2) continue;
    const perGame = new Map();
    let ok = true;
    for (const l of legs) {
      const g = l.gameId || `${l.team}-${l.opponent}`;
      perGame.set(g, (perGame.get(g) || 0) + 1);
      if (perGame.get(g) > maxPerGame) { ok = false; break; }
    }
    if (!ok) continue;
    const probs = legs.map((l) => l.prob);
    const ev = expectedReturn(probs, type, payouts);
    results.push({ legs, ev, allHit: probs.reduce((a, b) => a * b, 1) });
  }
  results.sort((a, b) => b.ev - a.ev);
  return results.slice(0, count).map((r) => ({ ...r, type, size, breakEven: breakEven(size, type, payouts) }));
}

module.exports = { PAYOUTS, hitDistribution, expectedReturn, breakEven, bestLineups };
