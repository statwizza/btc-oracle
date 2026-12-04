#!/usr/bin/env node
'use strict';
// Print the best lineups and top picks in the terminal.
//   node cli.js [league] [--size 3] [--type power|flex] [--risk] [--alt] [--top 15]
const { buildBoard } = require('./lib/board');

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const VALUE_FLAGS = ['--size', '--type', '--top'];
const league = args.find((a, i) => !a.startsWith('--') && !VALUE_FLAGS.includes(args[i - 1])) || 'nba';
const size = Number(opt('size', 0));
const type = opt('type', 'power');
const top = Number(opt('top', 15));

const pct = (p) => (p == null ? '  – ' : `${(p * 100).toFixed(0)}%`.padStart(4));
const rate = (r) => (r ? `${r.hits}/${r.n}` : '–');

function leg(l) {
  const bits = [l.form?.l10 ? `L10 over ${rate(l.form.l10)}` : null, l.book ? `books ${l.book.avgPoint.toFixed(1)}` : null, ...l.flags];
  return `  ${pct(l.prob)}  ${l.player} (${l.team} vs ${l.opponent})  ${l.side.toUpperCase()} ${l.line} ${l.stat}` +
    `${l.oddsType !== 'standard' ? ` [${l.oddsType}]` : ''}\n        ${bits.filter(Boolean).join(' · ')}`;
}

buildBoard(league, { allowRisk: flag('risk'), allowAlt: flag('alt') }).then((b) => {
  console.log(`\n${b.leagueName} board · ${b.counts.props} props · ${b.counts.rated} rated · ${b.counts.excluded} on injured-out players`);
  for (const w of b.warnings) console.log(`! ${w}`);

  const keys = size ? [`${type}-${size}`] : Object.keys(b.lineups);
  for (const k of keys) {
    const best = b.lineups[k]?.[0];
    console.log(`\n== ${k.replace('-', ' ').toUpperCase()} (break-even ${pct(b.breakEvens[k])} per leg) ==`);
    if (!best) { console.log('  Not enough rated picks.'); continue; }
    console.log(`  Expected return per $1: ${best.ev.toFixed(2)} · all legs hit: ${pct(best.allHit)}`);
    for (const l of best.legs) console.log(leg(l));
  }

  console.log(`\n== Top ${top} standard picks ==`);
  b.props.filter((p) => p.prob != null && !p.excluded && p.oddsType === 'standard').slice(0, top).forEach((p) => console.log(leg(p)));

  const out = b.props.filter((p) => p.excluded);
  if (out.length) console.log(`\nSkipped (injured out): ${[...new Set(out.map((p) => p.player))].join(', ')}`);
  console.log('\nThis is a summary of public information, not a prediction.\n');
}).catch((e) => { console.error(e.message); process.exit(1); });
