'use strict';

// Pure match rules: ball generation, scoring, commentary, predictions and grounded Q&A.
// Nothing here touches I/O, so every rule can be unit-tested directly.

const crypto = require('node:crypto');

const BOWLERS = ['Mitchell Starc', 'Pat Cummins', 'Josh Hazlewood', 'Adam Zampa'];
const OUTCOMES = [0, 0, 1, 1, 1, 2, 2, 3, 4, 4, 6, 'w'];
const BUCKET_LABELS = ['0–5', '6–10', '11+'];

const runsBucket = runs => (runs <= 5 ? 0 : runs <= 10 ? 1 : 2);
const isLegal = b => !b.extraType || b.extraType === 'bye' || b.extraType === 'leg-bye';
const facedBy = b => b.extraType !== 'wide';
const plural = (n, word, pluralWord = `${word}s`) => `${n} ${n === 1 ? word : pluralWord}`;

// 10 for the right bucket, 3 for an adjacent one, 0 otherwise.
function scorePrediction(bucket, runs) {
  const actual = runsBucket(runs);
  if (bucket === actual) return 10;
  return Math.abs(bucket - actual) === 1 ? 3 : 0;
}

// Predictions are only accepted for the over that follows the latest delivery.
function nextOverAfter(last) {
  if (!last) return { innings: 1, over: 0 };
  if ((last.inningsWickets || 0) >= 10 ||
      last.legalBallCount >= 300 ||
      last.over >= 49) {
    return { innings: last.innings + 1, over: 0 };
  }
  return { innings: last.innings, over: last.over + 1 };
}

function emptyScore() {
  return { innings: 1, runs: 0, wickets: 0, legalBalls: 0 };
}

function addBall(s, b) {
  if (b.innings !== s.innings) Object.assign(s, emptyScore(), { innings: b.innings });
  s.runs += b.totalRuns;
  if (b.wicket) s.wickets += 1;
  if (isLegal(b)) s.legalBalls += 1;
  return s;
}

function summarize(s) {
  return {
    innings: s.innings,
    runs: s.runs,
    wickets: s.wickets,
    legalBalls: s.legalBalls,
    overs: `${Math.floor(s.legalBalls / 6)}.${s.legalBalls % 6}`,
    runRate: s.legalBalls ? Number((s.runs / (s.legalBalls / 6)).toFixed(2)) : 0,
  };
}

// One line per delivery, built only from the delivery's own fields.
function commentary(b) {
  if (b.wicket) return `WICKET! ${b.batter} departs for ${b.batterRuns}; ${b.bowler} breaks through.`;
  if (b.extraType === 'wide') return `Wide from ${b.bowler}; ${plural(b.totalRuns, 'extra run')}.`;
  const prefix = b.extraType === 'no-ball' ? 'No-ball. ' : '';
  if (b.batterRuns === 6) return `${prefix}SIX! ${b.batter} clears the rope off ${b.bowler}.`;
  if (b.batterRuns === 4) return `${prefix}FOUR! ${b.batter} finds the boundary against ${b.bowler}.`;
  if (b.batterRuns === 0) return `${prefix}Dot ball. ${b.bowler} keeps ${b.batter} quiet.`;
  return `${prefix}${plural(b.batterRuns, 'run')} for ${b.batter} off ${b.bowler}.`;
}

// Generates the next delivery. `rng(n)` must return an integer in [0, n).
function nextBall(prev, { seq, id, now, rng = crypto.randomInt }) {
  const ended = prev && ((prev.inningsWickets || 0) >= 10 || prev.legalBallCount >= 300);
  const innings = prev ? prev.innings + (ended ? 1 : 0) : 1;
  const legal = prev && prev.innings === innings ? prev.legalBallCount : 0;
  const over = Math.floor(legal / 6);
  const ball = (legal % 6) + 1;
  const bowler = BOWLERS[over % BOWLERS.length];
  const players = ['Rohit Sharma', 'Virat Kohli', 'Shubman Gill', 'Shreyas Iyer', 'KL Rahul', 'Hardik Pandya', 'Axar Patel', 'Ravindra Jadeja', 'Kuldeep Yadav', 'Mohammed Siraj', 'Jasprit Bumrah'];
  const wickets = prev && !ended ? (prev.inningsWickets || 0) : 0;
  const batter = players[Math.min(wickets, 10)];

  const outcome = OUTCOMES[rng(OUTCOMES.length)];
  const extra = rng(14) === 0;
  const extraType = extra ? (rng(2) ? 'wide' : 'no-ball') : null;
  // A wicket only counts on a delivery that is not an extra; a wide never scores off the bat.
  const wicket = outcome === 'w' && !extra;
  const hit = typeof outcome === 'number' ? outcome : 0;
  const batterRuns = wicket || extraType === 'wide' ? 0 : hit;
  const totalRuns = batterRuns + (extra ? 1 : 0);
  const legalBallCount = legal + (extra ? 0 : 1);

  const b = {
    seq,
    id,
    matchId: 'demo',
    innings,
    over,
    ball,
    legalBallCount,
    inningsWickets: wickets + (wicket ? 1 : 0),
    batter,
    bowler,
    batterRuns,
    totalRuns,
    wicket,
    dismissal: wicket ? 'caught' : null,
    extraType,
    timestamp: now,
  };
  b.commentary = commentary(b);
  return b;
}

// Sums a list of deliveries. Used for running totals and for grounded answers.
function tally(balls) {
  const s = emptyScore();
  for (const b of balls) addBall(s, b);
  return summarize(s);
}

function leaderboard(predictions) {
  const rows = new Map();
  for (const p of predictions) {
    if (p.points == null) continue;
    const x = rows.get(p.userId) || { userId: p.userId, name: p.name, points: 0, correct: 0 };
    x.points += p.points;
    if (p.points === 10) x.correct += 1;
    rows.set(p.userId, x);
  }
  return [...rows.values()]
    .sort((a, b) => b.points - a.points || b.correct - a.correct || a.name.localeCompare(b.name))
    .slice(0, 20);
}

// True when the question names the player by any part of the name, e.g. "Rohit" or "Sharma".
function mentions(q, name) {
  return name
    .toLowerCase()
    .split(' ')
    .some(part => part.length > 2 && new RegExp(`\\b${part}\\b`).test(q));
}

const REFUSAL =
  'I can answer questions about the current score, run rate, boundaries, top scorer, top bowler and named players. That information is not in the stored match data.';

// Everything a grounded answer may use, computed from recorded deliveries for the current innings.
function facts(balls) {
  const innings = balls.at(-1)?.innings ?? 1;
  const current = balls.filter(b => b.innings === innings);
  const batters = new Map();
  const bowlers = new Map();
  for (const b of current) {
    const x = batters.get(b.batter) || { name: b.batter, runs: 0, balls: 0, fours: 0, sixes: 0 };
    x.runs += b.batterRuns;
    if (facedBy(b)) x.balls += 1;
    if (b.batterRuns === 4) x.fours += 1;
    if (b.batterRuns === 6) x.sixes += 1;
    batters.set(b.batter, x);
    const y = bowlers.get(b.bowler) || { name: b.bowler, wickets: 0 };
    if (b.wicket) y.wickets += 1;
    bowlers.set(b.bowler, y);
  }
  const batterList = [...batters.values()].sort((a, b) => b.runs - a.runs);
  const bowlerList = [...bowlers.values()].sort((a, b) => b.wickets - a.wickets);
  return {
    innings,
    batterList,
    bowlerList,
    team: tally(current),
    teamFours: batterList.reduce((n, x) => n + x.fours, 0),
    teamSixes: batterList.reduce((n, x) => n + x.sixes, 0),
  };
}

// Picks the data tool a question needs, using keywords. Returns a route object.
function keywordRoute(q, f) {
  const namedBatter = f.batterList.find(x => mentions(q, x.name));
  const namedBowler = f.bowlerList.find(x => mentions(q, x.name));
  if (namedBowler && /wicket/.test(q)) return { tool: 'bowler', name: namedBowler.name, aspect: 'wickets' };
  if (namedBatter) {
    const name = namedBatter.name;
    if (/six/.test(q)) return { tool: 'batter', name, aspect: 'sixes' };
    if (/four|boundar/.test(q)) return { tool: 'batter', name, aspect: 'fours' };
    return { tool: 'batter', name, aspect: 'runs' };
  }
  // Only wicket counts are recorded per bowler; anything else about a bowler is refused.
  if (namedBowler) return { tool: 'refuse' };
  if (/top scor|most run|highest run|leading run|who.*scor/.test(q)) return { tool: 'top_scorer' };
  if (/most wicket|wicket tak|top bowler|best bowler|bowling figures|who.*bowl/.test(q)) return { tool: 'top_bowler' };
  if (/run rate|per over/.test(q)) return { tool: 'run_rate' };
  if (/six|four|boundar/.test(q)) return { tool: 'boundaries' };
  if (/current score|scoreboard|the score|score so far|wickets (have|has) fallen|how many wickets|how many runs (are|have|has)/.test(q)) {
    return { tool: 'current_score' };
  }
  return { tool: 'refuse' };
}

// Turns a validated route into a sentence. Every figure comes from `f`.
function answerFor(route, f) {
  const { innings, team } = f;
  switch (route.tool) {
    case 'batter': {
      const x = f.batterList.find(b => b.name === route.name);
      if (!x) return REFUSAL;
      if (route.aspect === 'sixes') return `${x.name} has hit ${plural(x.sixes, 'six', 'sixes')} in innings ${innings}.`;
      if (route.aspect === 'fours') return `${x.name} has hit ${plural(x.fours, 'four')} in innings ${innings}.`;
      return `${x.name} has scored ${plural(x.runs, 'run')} from ${plural(x.balls, 'ball')} in innings ${innings}.`;
    }
    case 'bowler': {
      const x = f.bowlerList.find(b => b.name === route.name);
      return x ? `${x.name} has taken ${plural(x.wickets, 'wicket')} in innings ${innings}.` : REFUSAL;
    }
    case 'top_scorer': {
      const top = f.batterList[0];
      return top
        ? `${top.name} is the top scorer in innings ${innings} with ${top.runs} runs from ${top.balls} balls.`
        : 'No runs have been recorded in this innings yet.';
    }
    case 'top_bowler': {
      const top = f.bowlerList[0];
      return top && top.wickets
        ? `${top.name} has the most wickets in innings ${innings}, with ${plural(top.wickets, 'wicket')}.`
        : `No bowler has taken a wicket in innings ${innings} yet.`;
    }
    case 'run_rate':
      return `After ${team.overs} overs the run rate is ${team.runRate.toFixed(2)}.`;
    case 'boundaries':
      return `The innings has ${plural(f.teamSixes, 'six', 'sixes')} and ${plural(f.teamFours, 'four')} so far.`;
    case 'current_score':
      return `The current score is ${team.runs}/${team.wickets} after ${team.overs} overs, with a run rate of ${team.runRate.toFixed(2)}.`;
    default:
      return REFUSAL;
  }
}

// Answers only from recorded deliveries. Returns null when the question is empty.
// Anything it cannot answer from the data gets REFUSAL rather than a guess.
function ask(question, balls) {
  const q = String(question ?? '').trim().toLowerCase();
  if (!q) return null;
  if (!balls.length) return 'No deliveries have been recorded yet.';
  const f = facts(balls);
  return answerFor(keywordRoute(q, f), f);
}

module.exports = {
  BUCKET_LABELS,
  runsBucket,
  scorePrediction,
  nextOverAfter,
  emptyScore,
  addBall,
  summarize,
  commentary,
  nextBall,
  tally,
  leaderboard,
  facts,
  keywordRoute,
  answerFor,
  ask,
  REFUSAL,
};


