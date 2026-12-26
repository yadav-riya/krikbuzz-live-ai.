'use strict';

// Starts the real server with a 200 ms ball clock and checks the HTTP and WebSocket contract.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { REFUSAL } = require('../lib/match');

const ROOT = path.join(__dirname, '..');
const PORT = 4100 + Math.floor(Math.random() * 800);
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-test-'));
const env = {
  ...process.env,
  PORT: String(PORT),
  KRIKBUZZ_DATA: path.join(dataDir, 'store.json'),
  KRIKBUZZ_SECRET: 'test-secret',
  KRIKBUZZ_ADMIN_EMAIL: 'boss@test.dev',
  TICK_MS: '200',
};
delete env.NODE_ENV;

let child;
let fanToken;
let bossToken;

function startServer() {
  return new Promise((resolve, reject) => {
    let log = '';
    child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', d => {
      log += d;
      if (log.includes('running')) resolve();
    });
    child.stderr.on('data', d => {
      log += d;
    });
    child.on('exit', code => {
      if (!log.includes('running')) reject(new Error(`server exited with ${code}: ${log}`));
    });
  });
}

function stopServer() {
  return new Promise(resolve => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', resolve);
    child.kill('SIGTERM');
  });
}

async function call(method, p, { body, token } = {}) {
  const r = await fetch(BASE + p, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await r.json();
  } catch {
    /* no body */
  }
  return { status: r.status, data };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const allBalls = async () => (await call('GET', '/api/matches/demo/balls?since=0')).data.balls;

// Reads one unmasked server frame. Returns null until the whole frame has arrived.
function readServerFrame(buf) {
  if (buf.length < 2) return null;
  let len = buf[1] & 0x7f;
  let off = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    off = 10;
  }
  if (buf.length < off + len) return null;
  return { text: buf.subarray(off, off + len).toString('utf8'), rest: buf.subarray(off + len) };
}

function openSocket(query) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.get({
      host: '127.0.0.1',
      port: PORT,
      path: `/ws?${query}`,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key },
    });
    req.on('upgrade', (res, socket, head) => {
      const messages = [];
      let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      const drain = () => {
        for (let f = readServerFrame(buf); f; f = readServerFrame(buf)) {
          buf = f.rest;
          messages.push({ ...JSON.parse(f.text), arrived: Date.now() });
        }
      };
      socket.on('data', chunk => {
        buf = Buffer.concat([buf, chunk]);
        drain();
      });
      drain();
      resolve({ messages, close: () => socket.destroy() });
    });
    req.on('response', res => reject(new Error(`upgrade refused with ${res.statusCode}`)));
    req.on('error', reject);
  });
}

before(async () => {
  await startServer();
});

after(async () => {
  await stopServer();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('health and public reads work without a token', async () => {
  assert.deepEqual((await call('GET', '/api/health')).data, { status: 'ok' });
  assert.equal((await call('GET', '/api/matches')).data.matches[0].id, 'demo');
  assert.equal((await call('GET', '/api/matches/demo/balls?since=0')).status, 200);
  assert.equal((await call('GET', '/api/matches/demo/leaderboard')).status, 200);
  assert.equal((await call('GET', '/api/matches/demo/chat')).status, 200);
});

test('protected routes need a valid token', async () => {
  assert.equal((await call('POST', '/api/matches/demo/ask', { body: { question: 'who is the top scorer?' } })).status, 401);
  assert.equal((await call('POST', '/api/matches/demo/predictions', { body: { innings: 1, over: 0, bucket: 0 } })).status, 401);
});

test('auth: signup, login, duplicates, bad password and server-side roles', async () => {
  const fan = await call('POST', '/api/auth/signup', { body: { email: 'fan@test.dev', password: 'password123', name: 'Fan' } });
  assert.equal(fan.status, 200);
  assert.equal(fan.data.user.role, 'fan');
  fanToken = fan.data.token;

  assert.equal((await call('POST', '/api/auth/signup', { body: { email: 'fan@test.dev', password: 'password123', name: 'x' } })).status, 409);
  assert.equal((await call('POST', '/api/auth/login', { body: { email: 'fan@test.dev', password: 'wrong-password' } })).status, 401);
  assert.equal((await call('POST', '/api/auth/login', { body: { email: 'fan@test.dev', password: 'password123' } })).status, 200);

  const boss = await call('POST', '/api/auth/signup', { body: { email: 'boss@test.dev', password: 'password123', name: 'Boss' } });
  assert.equal(boss.data.user.role, 'admin');
  bossToken = boss.data.token;

  // The built-in demo address must not become admin when KRIKBUZZ_ADMIN_EMAIL is configured.
  const impostor = await call('POST', '/api/auth/signup', { body: { email: 'admin@krikbuzz.live', password: 'password123', name: 'Mallory' } });
  assert.equal(impostor.data.user.role, 'fan');
});

test('forged bearer tokens are rejected', async () => {
  const body = Buffer.from(JSON.stringify({ email: 'boss@test.dev', exp: Date.now() + 60000 })).toString('base64url');
  const forged = `${body}.${crypto.randomBytes(32).toString('base64url')}`;
  assert.equal((await call('POST', '/api/matches/demo/simulate', { token: forged })).status, 401);
});

test('simulate is admin-only', async () => {
  assert.equal((await call('POST', '/api/matches/demo/simulate', { token: fanToken })).status, 403);
  const admin = await call('POST', '/api/matches/demo/simulate', { token: bossToken });
  assert.equal(admin.status, 200);
  assert.ok(admin.data.ball.seq >= 1);
});

test('every delivery has a sequence number with no gaps, and the scoreboard matches the balls', async () => {
  await sleep(900);
  const { data } = await call('GET', '/api/matches/demo/balls?since=0');
  assert.ok(data.balls.length >= 4, 'the demo match is producing balls');
  data.balls.forEach((b, i) => assert.equal(b.seq, i + 1));
  data.balls.forEach(b => assert.ok(b.commentary && b.commentary.length > 0, 'every ball has commentary'));

  const legal = data.balls.filter(b => !b.extraType).length;
  const runs = data.balls.reduce((n, b) => n + b.totalRuns, 0);
  const wickets = data.balls.filter(b => b.wicket).length;
  assert.equal(data.score.legalBalls, legal);
  assert.equal(data.score.runs, runs);
  assert.equal(data.score.wickets, wickets);
  assert.equal(data.score.overs, `${Math.floor(legal / 6)}.${legal % 6}`);
});

test('since returns only the balls after that sequence, in order', async () => {
  const all = await allBalls();
  const since = Math.max(0, all.length - 3);
  const { data } = await call('GET', `/api/matches/demo/balls?since=${since}`);
  assert.ok(data.balls.length >= 3);
  assert.equal(data.balls[0].seq, since + 1);
  data.balls.forEach((b, i) => {
    if (i > 0) assert.equal(b.seq, data.balls[i - 1].seq + 1);
  });
});

test('a reconnecting socket gets missed balls in order before live ones, within one second', async () => {
  const all = await allBalls();
  const since = Math.max(0, all.length - 3);
  const socket = await openSocket(`matchId=demo&since=${since}`);
  await sleep(900);
  socket.close();

  const firstScore = socket.messages.findIndex(m => m.type === 'score');
  assert.ok(firstScore > 0, 'replay is followed by a score');
  const replay = socket.messages.slice(0, firstScore);
  assert.equal(replay[0].type, 'ball');
  assert.equal(replay[0].seq, since + 1, 'replay starts right after the last seq the client holds');
  replay.forEach((m, i) => {
    assert.equal(m.type, 'ball');
    assert.equal(m.seq, since + 1 + i, 'replay is gapless and in order');
  });
  assert.ok(replay.length >= all.length - since, 'every missed ball is replayed');

  const live = socket.messages.slice(firstScore).filter(m => m.type === 'ball');
  assert.ok(live.length >= 1, 'live balls keep arriving');
  assert.equal(live[0].seq, replay.at(-1).seq + 1, 'live balls continue the sequence');
  for (const m of live) {
    assert.ok(m.arrived - Date.parse(m.timestamp) < 1000, 'each live ball reaches the socket within one second');
  }
});

test('predictions: next over only, one per over, locked once the over starts, and scored', async () => {
  assert.equal((await call('POST', '/api/matches/demo/predictions', { body: { innings: 1, over: 0, bucket: 0 } })).status, 401);
  assert.equal((await call('POST', '/api/matches/demo/predictions', { token: fanToken, body: { innings: 1, over: 0, bucket: 7 } })).status, 400);
  // Far ahead, or the over already under way, can never be accepted.
  assert.equal((await call('POST', '/api/matches/demo/predictions', { token: fanToken, body: { innings: 1, over: 999, bucket: 0 } })).status, 400);
  const last = (await allBalls()).at(-1);
  assert.equal((await call('POST', '/api/matches/demo/predictions', { token: fanToken, body: { innings: 1, over: last.over, bucket: 0 } })).status, 409);

  // Retry until the post lands before the next over starts.
  let placed = null;
  let overPredicted = null;
  for (let i = 0; i < 30 && !placed; i++) {
    const cur = (await allBalls()).at(-1);
    const r = await call('POST', '/api/matches/demo/predictions', { token: fanToken, body: { innings: 1, over: cur.over + 1, bucket: 1 } });
    if (r.status === 201) {
      placed = r.data.prediction;
      overPredicted = cur.over + 1;
    } else {
      await sleep(50);
    }
  }
  assert.ok(placed, 'a prediction for the next over is accepted');

  const dup = await call('POST', '/api/matches/demo/predictions', { token: fanToken, body: { innings: 1, over: overPredicted, bucket: 2 } });
  assert.equal(dup.status, 409, 'a second prediction for the same over is refused');

  // Wait for that over to finish, then check it has been scored.
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const latest = (await allBalls()).at(-1);
    if (latest.over > overPredicted) break;
    await sleep(100);
  }
  const board = (await call('GET', '/api/matches/demo/leaderboard')).data.leaderboard;
  const mine = board.find(r => r.userId === placed.userId);
  assert.ok(mine, 'the fan appears on the leaderboard once the over is scored');
  assert.ok([0, 3, 10].includes(mine.points), 'points are 0, 3 or 10');
});

test('chat: five messages per ten seconds, and moderation returns 422', async () => {
  const chatter = (await call('POST', '/api/auth/signup', { body: { email: 'chatter@test.dev', password: 'password123', name: 'Chatter' } })).data.token;
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await call('POST', '/api/matches/demo/chat', { token: chatter, body: { text: `hello ${i}` } })).status);
  assert.deepEqual(codes, [201, 201, 201, 201, 201, 429]);

  const other = (await call('POST', '/api/auth/signup', { body: { email: 'other@test.dev', password: 'password123', name: 'Other' } })).data.token;
  assert.equal((await call('POST', '/api/matches/demo/chat', { token: other, body: { text: 'you idiot' } })).status, 422);
  assert.equal((await call('POST', '/api/matches/demo/chat', { token: other, body: { text: 'this is fucking awful' } })).status, 422);
  assert.equal((await call('POST', '/api/matches/demo/chat', { token: other, body: { text: 'Great over, lads' } })).status, 201);
});

test('ask: answers from recorded data and refuses what it cannot know', async () => {
  const ask = async question => (await call('POST', '/api/matches/demo/ask', { token: fanToken, body: { question } })).data.answer;
  assert.match(await ask('who is the top scorer?'), /top scorer|No runs/);
  assert.match(await ask('what is the current score?'), /current score is \d+\/\d+ after \d+\.\d+ overs/);
  assert.equal(await ask('what is the weather in Ahmedabad?'), REFUSAL);
  assert.equal(await ask('what did Dhoni score?'), REFUSAL);
  assert.equal((await call('POST', '/api/matches/demo/ask', { token: fanToken, body: { question: '' } })).status, 400);
});

test('a restart keeps every ball and the sequence continues', async () => {
  const before = await allBalls();
  await stopServer();
  await startServer();
  const after = await allBalls();
  assert.ok(after.length >= before.length, 'no balls are lost');
  after.forEach((b, i) => assert.equal(b.seq, i + 1));
  assert.equal((await call('POST', '/api/auth/login', { body: { email: 'fan@test.dev', password: 'password123' } })).status, 200);
});
