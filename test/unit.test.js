'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const M = require('../lib/match');
const { rulesBlock } = require('../lib/moderation');

// A deterministic random source. Values are consumed in order and then cycle, so a
// two-value pattern gives every ball the same outcome without extras.
const seq = (...values) => {
  let i = 0;
  return n => {
    const v = values[i++ % values.length];
    assert.ok(v < n, `rng value ${v} out of range ${n}`);
    return v;
  };
};
const ball = (over = {}) => ({
  innings: 1,
  over: 0,
  ball: 1,
  legalBallCount: 1,
  batter: 'Rohit Sharma',
  bowler: 'Jasprit Bumrah',
  batterRuns: 0,
  totalRuns: 0,
  wicket: false,
  extraType: null,
  ...over,
});

test('prediction buckets split at 5 and 10 runs', () => {
  assert.equal(M.runsBucket(0), 0);
  assert.equal(M.runsBucket(5), 0);
  assert.equal(M.runsBucket(6), 1);
  assert.equal(M.runsBucket(10), 1);
  assert.equal(M.runsBucket(11), 2);
});

test('prediction scoring: 10 exact, 3 adjacent, 0 otherwise', () => {
  assert.equal(M.scorePrediction(1, 7), 10);
  assert.equal(M.scorePrediction(0, 7), 3);
  assert.equal(M.scorePrediction(2, 7), 3);
  assert.equal(M.scorePrediction(0, 14), 0);
});

test('next over is the one after the latest delivery', () => {
  assert.deepEqual(M.nextOverAfter(undefined), { innings: 1, over: 0 });
  assert.deepEqual(M.nextOverAfter(ball({ over: 3 })), { innings: 1, over: 4 });
});

test('legal balls drive overs and the next ball number', () => {
  const s = M.emptyScore();
  for (const b of [ball({ totalRuns: 1 }), ball({ totalRuns: 4, batterRuns: 4 }), ball({ extraType: 'wide', totalRuns: 1 })]) M.addBall(s, b);
  const out = M.summarize(s);
  assert.equal(out.legalBalls, 2, 'a wide is not a legal ball');
  assert.equal(out.overs, '0.2');
  assert.equal(out.runs, 6);
  assert.equal(out.runRate, 18);
});

test('wickets and runs roll over at six legal balls', () => {
  const balls = [];
  let prev;
  for (let i = 0; i < 7; i++) {
    prev = M.nextBall(prev, { seq: i + 1, id: String(i), now: 'x', rng: seq(2, 1) }); // 1 run, legal
    balls.push(prev);
  }
  assert.equal(prev.over, 1);
  assert.equal(prev.ball, 1);
  assert.equal(M.tally(balls).overs, '1.1');
});

test('a wide never scores off the bat and is not a legal ball', () => {
  const prev = ball({ legalBallCount: 5 });
  // outcome index 2 (1 run), extra yes (0), wide (1)
  const b = M.nextBall(prev, { seq: 6, id: 'w', now: 'x', rng: seq(2, 0, 1) });
  assert.equal(b.extraType, 'wide');
  assert.equal(b.batterRuns, 0);
  assert.equal(b.totalRuns, 1);
  assert.equal(b.legalBallCount, 5, 'legal count does not advance');
});

test('a wicket cannot be recorded on an extra', () => {
  const prev = ball({ legalBallCount: 2 });
  // outcome index 11 ("w"), extra yes (0), no-ball (0)
  const b = M.nextBall(prev, { seq: 3, id: 'n', now: 'x', rng: seq(11, 0, 0) });
  assert.equal(b.extraType, 'no-ball');
  assert.equal(b.wicket, false);
});

test('commentary describes extras correctly', () => {
  const wide = ball({ extraType: 'wide', batterRuns: 0, totalRuns: 1 });
  assert.match(M.commentary(wide), /^Wide from Jasprit Bumrah; 1 extra run\.$/);

  // three off the bat plus a no-ball is four runs in total, but not a boundary
  const nb = ball({ extraType: 'no-ball', batterRuns: 3, totalRuns: 4 });
  assert.doesNotMatch(M.commentary(nb), /FOUR/);
  assert.match(M.commentary(nb), /^No-ball\. 3 runs for Rohit Sharma/);

  assert.match(M.commentary(ball({ batterRuns: 4, totalRuns: 4 })), /^FOUR!/);
  assert.match(M.commentary(ball({ batterRuns: 6, totalRuns: 6 })), /^SIX!/);
  assert.match(M.commentary(ball({ wicket: true })), /^WICKET!/);
});

test('ask: top scorer and named players come from recorded deliveries', () => {
  const balls = [
    ball({ batter: 'Rohit Sharma', batterRuns: 4, totalRuns: 4 }),
    ball({ batter: 'Virat Kohli', batterRuns: 1, totalRuns: 1 }),
    ball({ batter: 'Rohit Sharma', batterRuns: 6, totalRuns: 6 }),
  ];
  assert.equal(M.ask('who is the top scorer?', balls), 'Rohit Sharma is the top scorer in innings 1 with 10 runs from 2 balls.');
  assert.equal(M.ask('What did Virat Kohli score?', balls), 'Virat Kohli has scored 1 run from 1 ball in innings 1.');
  assert.equal(M.ask('how many sixes did Rohit hit?', balls), 'Rohit Sharma has hit 1 six in innings 1.');
});

test('ask: wicket questions are not answered with the team score', () => {
  const balls = [
    ball({ bowler: 'Jasprit Bumrah', wicket: true }),
    ball({ bowler: 'Jasprit Bumrah', wicket: true }),
    ball({ bowler: 'Mohammed Siraj', batterRuns: 2, totalRuns: 2 }),
  ];
  assert.equal(M.ask('who has taken the most wickets?', balls), 'Jasprit Bumrah has the most wickets in innings 1, with 2 wickets.');
  assert.equal(M.ask('how many wickets did Bumrah take?', balls), 'Jasprit Bumrah has taken 2 wickets in innings 1.');
});

test('ask: refuses what the data cannot answer and never invents a figure', () => {
  const balls = [ball({ batterRuns: 1, totalRuns: 1 })];
  assert.equal(M.ask('what is the weather in Ahmedabad?', balls), M.REFUSAL);
  // An unknown player must be refused, not answered with the team score.
  assert.equal(M.ask('what did Dhoni score?', balls), M.REFUSAL);
  assert.equal(M.ask('', balls), null);
  assert.equal(M.ask('who is top scorer?', []), 'No deliveries have been recorded yet.');
});

test('ask: current score answer uses the team totals', () => {
  const balls = [ball({ batterRuns: 4, totalRuns: 4 }), ball({ wicket: true })];
  assert.equal(M.ask('what is the current score?', balls), 'The current score is 4/1 after 0.2 overs, with a run rate of 12.00.');
});

test('leaderboard sorts by points, then correct predictions', () => {
  const rows = M.leaderboard([
    { userId: 'a', name: 'Ann', points: 10 },
    { userId: 'b', name: 'Ben', points: 3 },
    { userId: 'b', name: 'Ben', points: 10 },
    { userId: 'c', name: 'Cy', points: null },
  ]);
  assert.deepEqual(rows.map(r => [r.name, r.points, r.correct]), [['Ben', 13, 1], ['Ann', 10, 1]]);
});

test('moderation rules catch abuse, spacing and stretched letters', () => {
  assert.equal(rulesBlock('you idiot'), true);
  assert.equal(rulesBlock('this is fuuuuucking great'), true);
  assert.equal(rulesBlock('f u c k off'), true);
  assert.equal(rulesBlock('kill yourself'), true);
  assert.equal(rulesBlock('What a catch by Jadeja!'), false);
  assert.equal(rulesBlock('Go India, 300 today'), false);
});

test('simulator starts a new innings after 10 wickets', () => {
  let prev;
  const balls = [];
  for (let i = 1; i <= 11; i++) {
    prev = M.nextBall(prev, {
      seq: i, id: String(i), now: 'x',
      rng: seq(11, 1)
    });
    balls.push(prev);
  }
  assert.equal(balls[9].inningsWickets, 10);
  assert.equal(balls[10].innings, 2);
  assert.equal(balls[10].inningsWickets, 1);
  assert.equal(balls[10].seq, 11);
  assert.equal(balls[10].over, 0);
});

test('simulator starts a new innings after 50 overs', () => {
  let prev;
  for (let i = 1; i <= 301; i++) {
    prev = M.nextBall(prev, {
      seq: i, id: String(i), now: 'x',
      rng: seq(2, 1)
    });
  }
  assert.equal(prev.innings, 2);
  assert.equal(prev.over, 0);
  assert.equal(prev.legalBallCount, 1);
  assert.equal(prev.seq, 301);
});

test('prediction target advances to the next innings', () => {
  assert.deepEqual(M.nextOverAfter({
    innings: 1, over: 20,
    inningsWickets: 10, legalBallCount: 123
  }), { innings: 2, over: 0 });
});

