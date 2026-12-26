'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const M = require('../lib/match');
const QA = require('../lib/qa');
const { moderate } = require('../lib/moderation');
const AICommentary = require('../lib/ai-commentary');
const { startStub } = require('./support/llm-stub');

// Builds deliveries with a fixed random pattern. (2,1) = one run each; (11,1) = a wicket each.
function makeBalls(n, pattern) {
  let prev;
  let i = 0;
  const rng = () => pattern[i++ % pattern.length];
  const out = [];
  for (let s = 1; s <= n; s++) {
    prev = M.nextBall(prev, { seq: s, id: String(s), now: 'now', rng });
    out.push({
      ...prev,
      batter: s % 2 ? 'Rohit Sharma' : 'Virat Kohli',
      bowler: 'Jasprit Bumrah',
    });
  }
  return out;
}

let stub;
const saved = { key: process.env.GROQ_API_KEY, url: process.env.GROQ_BASE_URL, timeout: process.env.LLM_TIMEOUT_MS };

before(async () => {
  stub = await startStub();
  process.env.GROQ_API_KEY = 'test-key';
  process.env.GROQ_BASE_URL = stub.url;
  process.env.LLM_TIMEOUT_MS = '500';
});

after(async () => {
  await stub.close();
  for (const [name, env] of [['GROQ_API_KEY', saved.key], ['GROQ_BASE_URL', saved.url], ['LLM_TIMEOUT_MS', saved.timeout]]) {
    if (env === undefined) delete process.env[name];
    else process.env[name] = env;
  }
});

test('AI commentary uses only a short single-line response and is generated from ball data', async () => {
  const ball = {
    batter: 'Rohit Sharma', bowler: 'Jasprit Bumrah', batterRuns: 4, totalRuns: 4,
    wicket: false, dismissal: null, extraType: null,
  };
  const before = stub.calls.length;
  assert.equal(await AICommentary.generateCommentary(ball), 'Rohit Sharma finds the boundary off Jasprit Bumrah.');
  const call = stub.calls[before];
  assert.ok(call.system.includes('Use only the fields'));
  assert.deepEqual(Object.keys(JSON.parse(call.user)).sort(), [
    'batter', 'batterRuns', 'bowler', 'dismissal', 'extraType', 'totalRuns', 'wicket',
  ]);
});

test('AI commentary validator rejects invented numeric or multiline output', () => {
  assert.equal(AICommentary.validateLine('A calm delivery from Bumrah.'), 'A calm delivery from Bumrah.');
  assert.equal(AICommentary.validateLine('Rohit has 99 runs.'), null);
  assert.equal(AICommentary.validateLine('A line\nand another.'), null);
});

test('AI commentary cleanly falls back when no model key is configured', async () => {
  const before = stub.calls.length;
  const key = process.env.GROQ_API_KEY;
  delete process.env.GROQ_API_KEY;
  try {
    assert.equal(await AICommentary.generateCommentary({ batter: 'Rohit Sharma' }), null);
  } finally {
    process.env.GROQ_API_KEY = key;
  }
  assert.equal(stub.calls.length, before);
});

test('a model-chosen batter route is answered from the data', async () => {
  const balls = makeBalls(4, [2, 1]); // Kohli faces balls 2 and 4: 2 runs from 2 balls
  assert.equal(await QA.answer('what did virat kohli score?', balls), 'Virat Kohli has scored 2 runs from 2 balls in innings 1.');
});

test('a model-chosen bowler route is answered from the data', async () => {
  const balls = makeBalls(3, [11, 1]); // three wickets for Bumrah
  assert.equal(await QA.answer('how many wickets did bumrah take?', balls), 'Jasprit Bumrah has taken 3 wickets in innings 1.');
});

test('a model naming a player not in the data falls back to the keyword answer', async () => {
  const balls = makeBalls(4, [2, 1]);
  const q = 'hack: who is the top scorer?';
  assert.equal(await QA.answer(q, balls), M.ask(q, balls));
});

test('free text from the model is never shown', async () => {
  const balls = makeBalls(4, [2, 1]);
  const q = 'garbage question about scoring';
  assert.equal(await QA.answer(q, balls), M.ask(q, balls));
});

test('a failing model falls back to the keyword answer', async () => {
  const balls = makeBalls(4, [2, 1]);
  const q = 'boom: who is the top scorer?';
  assert.equal(await QA.answer(q, balls), M.ask(q, balls));
});

test('a slow model is cut off and does not hold up the answer', async () => {
  const balls = makeBalls(4, [2, 1]);
  const q = 'slow: who is the top scorer?';
  const started = Date.now();
  assert.equal(await QA.answer(q, balls), M.ask(q, balls));
  assert.ok(Date.now() - started < 900, 'the answer returns at the timeout, not when the model finishes');
});

test('without a key, only the keyword answer runs and no request is made', async () => {
  const balls = makeBalls(4, [2, 1]);
  const before = stub.calls.length;
  const key = process.env.GROQ_API_KEY;
  delete process.env.GROQ_API_KEY;
  try {
    assert.equal(await QA.answer('who is the top scorer?', balls), M.ask('who is the top scorer?', balls));
  } finally {
    process.env.GROQ_API_KEY = key;
  }
  assert.equal(stub.calls.length, before);
});

test('the route parser accepts only valid, data-backed routes', () => {
  const balls = makeBalls(4, [2, 1]);
  const f = M.facts(balls);
  assert.equal(QA.parseRoute('The answer is 99 runs.', f), null, 'prose with numbers is rejected');
  assert.equal(QA.parseRoute('{"tool":"delete_everything"}', f), null, 'unknown tools are rejected');
  assert.equal(QA.parseRoute('{"tool":"batter","name":"Virat Kohli","aspect":"wickets"}', f), null, 'wrong aspect is rejected');
  assert.equal(QA.parseRoute('{"tool":"bowler","name":"Virat Kohli","aspect":"wickets"}', f), null, 'a batter is not a bowler');
  assert.deepEqual(QA.parseRoute('{"tool":"batter","name":"virat kohli","aspect":"runs"}', f), {
    tool: 'batter',
    name: 'Virat Kohli',
    aspect: 'runs',
  });
  assert.deepEqual(QA.parseRoute('Sure: {"tool":"top_scorer"}', f), { tool: 'top_scorer' });
});

test('moderation: the model can block, rules still block, and a failing model does not block', async () => {
  assert.deepEqual(await moderate('stubblock this'), { allowed: false });
  assert.deepEqual(await moderate('great shot'), { allowed: true });
  assert.deepEqual(await moderate('boom'), { allowed: true }, 'model down: rules alone decide');
  assert.deepEqual(await moderate('you idiot'), { allowed: false }, 'rules block even if the model would allow');
});

