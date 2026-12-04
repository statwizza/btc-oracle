'use strict';
// Maps PrizePicks stat names and sportsbook market keys onto one set of stat keys,
// and says how to compute each stat from one ESPN game-log row.

// Lowercase and drop everything but letters, digits and "+".
function canon(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9+]/g, '');
}

// PrizePicks stat_type (canonical) -> our key. Several spellings map to one key.
const PP_STATS = {
  nba: {
    points: 'pts', rebounds: 'reb', assists: 'ast', '3ptmade': 'fg3m', '3pointersmade': 'fg3m',
    'pts+rebs+asts': 'pra', 'pts+rebs': 'pr', 'pts+asts': 'pa', 'rebs+asts': 'ra',
    blockedshots: 'blk', blocks: 'blk', steals: 'stl', turnovers: 'tov', 'blks+stls': 'bs',
    fgattempted: 'fga', fgmade: 'fgm', '3ptattempted': 'fg3a', freethrowsattempted: 'fta',
    freethrowsmade: 'ftm', twopointersmade: 'fg2m', twopointersattempted: 'fg2a',
    personalfouls: 'pf', fantasyscore: 'fantasy',
  },
  nfl: {
    passyards: 'passYds', passingyards: 'passYds', passtds: 'passTd', passingtds: 'passTd',
    passcompletions: 'passCmp', completions: 'passCmp', passattempts: 'passAtt',
    int: 'int', interceptions: 'int', interceptionsthrown: 'int',
    rushyards: 'rushYds', rushingyards: 'rushYds', rushattempts: 'rushAtt', rushingattempts: 'rushAtt',
    receivingyards: 'recYds', recyards: 'recYds', receptions: 'rec', rectargets: 'tgt', targets: 'tgt',
    'rush+recyds': 'rushRecYds', 'rush+recyards': 'rushRecYds',
    'pass+rushyds': 'passRushYds', 'pass+rushyards': 'passRushYds',
    rushtds: 'rushTd', rectds: 'recTd', 'rush+rectds': 'rushRecTd',
  },
};

// Sportsbook (The Odds API) market key -> our key, per league.
const ODDS_MARKETS = {
  nba: {
    player_points: 'pts', player_rebounds: 'reb', player_assists: 'ast', player_threes: 'fg3m',
    player_points_rebounds_assists: 'pra', player_points_rebounds: 'pr', player_points_assists: 'pa',
    player_rebounds_assists: 'ra', player_blocks: 'blk', player_steals: 'stl',
    player_turnovers: 'tov', player_blocks_steals: 'bs',
  },
  nfl: {
    player_pass_yds: 'passYds', player_pass_tds: 'passTd', player_pass_completions: 'passCmp',
    player_pass_attempts: 'passAtt', player_pass_interceptions: 'int', player_rush_yds: 'rushYds',
    player_rush_attempts: 'rushAtt', player_receptions: 'rec', player_reception_yds: 'recYds',
    player_rush_reception_yds: 'rushRecYds', player_pass_rush_yds: 'passRushYds',
  },
  nhl: {
    player_points: 'pts', player_goals: 'goals', player_assists: 'ast',
    player_shots_on_goal: 'sog', player_total_saves: 'saves', player_blocked_shots: 'blk',
  },
};

// The markets fetched by default: the lines PrizePicks posts most. Each market costs
// one Odds API credit per game, so the list is kept short.
const DEFAULT_ODDS_MARKETS = {
  nba: ['player_points', 'player_rebounds', 'player_assists', 'player_threes', 'player_points_rebounds_assists'],
  nfl: ['player_pass_yds', 'player_rush_yds', 'player_reception_yds', 'player_receptions'],
  nhl: ['player_shots_on_goal', 'player_points', 'player_total_saves'],
};

const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};
// "13-25" -> [13, 25]
const pair = (v) => {
  const [a, b] = String(v || '').split('-').map(num);
  return [a || 0, b || 0];
};

// Turn one ESPN game-log row ({name: rawValue}) into our stat keys.
function nbaRow(r) {
  const [fgm, fga] = pair(r['fieldGoalsMade-fieldGoalsAttempted']);
  const [fg3m, fg3a] = pair(r['threePointFieldGoalsMade-threePointFieldGoalsAttempted']);
  const [ftm, fta] = pair(r['freeThrowsMade-freeThrowsAttempted']);
  const pts = num(r.points), reb = num(r.totalRebounds), ast = num(r.assists);
  const blk = num(r.blocks), stl = num(r.steals), tov = num(r.turnovers);
  return {
    min: num(r.minutes), pts, reb, ast, blk, stl, tov, pf: num(r.fouls),
    fgm, fga, fg3m, fg3a, ftm, fta, fg2m: fgm - fg3m, fg2a: fga - fg3a,
    pra: pts + reb + ast, pr: pts + reb, pa: pts + ast, ra: reb + ast, bs: blk + stl,
    // PrizePicks NBA fantasy scoring.
    fantasy: +(pts + reb * 1.2 + ast * 1.5 + blk * 3 + stl * 3 - tov).toFixed(1),
  };
}

function nflRow(r) {
  const o = {
    passYds: num(r.passingYards), passTd: num(r.passingTouchdowns), passCmp: num(r.completions),
    passAtt: num(r.passingAttempts), int: num(r.interceptions),
    rushYds: num(r.rushingYards), rushAtt: num(r.rushingAttempts), rushTd: num(r.rushingTouchdowns),
    rec: num(r.receptions), recYds: num(r.receivingYards), tgt: num(r.receivingTargets),
    recTd: num(r.receivingTouchdowns),
  };
  o.rushRecYds = o.rushYds + o.recYds;
  o.passRushYds = o.passYds + o.rushYds;
  o.rushRecTd = o.rushTd + o.recTd;
  return o;
}

const ROW = { nba: nbaRow, nfl: nflRow };

function statKey(league, ppStatType) {
  const table = PP_STATS[league];
  return table ? table[canon(ppStatType)] || null : null;
}

module.exports = { canon, statKey, PP_STATS, ODDS_MARKETS, DEFAULT_ODDS_MARKETS, ROW };
