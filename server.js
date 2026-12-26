'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const M = require('./lib/match');
const { moderate } = require('./lib/moderation');
const QA = require('./lib/qa');
const { generateCommentary } = require('./lib/ai-commentary');

const isProd = process.env.NODE_ENV === 'production';
const PORT = Number(process.env.PORT || 3000);
const TICK_MS = Number(process.env.TICK_MS || 2500);
const FILE = process.env.KRIKBUZZ_DATA || path.join(__dirname, 'data', 'store.json');
// Balls live in an append-only log so every delivery is kept and nothing is rewritten per ball.
const BALLS_FILE = path.join(path.dirname(FILE), `${path.basename(FILE, path.extname(FILE))}-balls.jsonl`);
const COMMENTARY_FILE = path.join(path.dirname(FILE), `${path.basename(FILE, path.extname(FILE))}-commentary.jsonl`);
const PUBLIC_GET = /^\/api\/matches(?:\/demo\/(?:balls|leaderboard|chat))?$/;
const MAX_INBOUND = 64 * 1024;
const MAX_SOCKET_BACKLOG = 4 * 1024 * 1024;

if (!process.env.KRIKBUZZ_SECRET) {
  if (isProd) {
    console.error('KRIKBUZZ_SECRET must be set when NODE_ENV=production.');
    process.exit(1);
  }
  console.warn('KRIKBUZZ_SECRET is not set; using an insecure development secret.');
}
const secret = process.env.KRIKBUZZ_SECRET || 'insecure-dev-secret';
// Production never grants admin by default; set KRIKBUZZ_ADMIN_EMAIL explicitly.
const ADMIN_EMAIL = (process.env.KRIKBUZZ_ADMIN_EMAIL || (isProd ? '' : 'admin@krikbuzz.live')).trim().toLowerCase();

const users = new Map(); // email -> user
const clients = new Set(); // live WebSocket clients
const chatLimits = new Map(); // userId -> timestamps
const loginLimits = new Map(); // email -> timestamps
const askLimits = new Map(); // userId -> timestamps
let db = { chat: [], predictions: [], startedAt: new Date().toISOString() };
let balls = []; // index === seq - 1
const aiCommentary = new Map(); // seq -> persisted AI line
let score = M.emptyScore();
let previousOver = -1;

function load() {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  try {
    db = { ...db, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) };
  } catch {
    /* first run */
  }
  // Older versions stored balls inside the store file; move them to the log once.
  const legacy = Array.isArray(db.balls) ? db.balls : null;
  delete db.balls;
  for (const u of db.users || []) users.set(u.email, u);

  if (fs.existsSync(COMMENTARY_FILE)) {
    for (const line of fs.readFileSync(COMMENTARY_FILE, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const item = JSON.parse(line);
        if (Number.isInteger(item.seq) && typeof item.commentary === 'string') {
          aiCommentary.set(item.seq, item.commentary);
        }
      } catch {
        break; // ignore a torn final write after a crash
      }
    }
  }

  if (fs.existsSync(BALLS_FILE)) {
    for (const line of fs.readFileSync(BALLS_FILE, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        balls.push(JSON.parse(line));
      } catch {
        break; // torn final write after a crash
      }
    }
  } else if (legacy?.length) {
    balls = legacy;
    fs.writeFileSync(BALLS_FILE, balls.map(b => `${JSON.stringify(b)}\n`).join(''));
  }
  for (const b of balls) {
    if (aiCommentary.has(b.seq)) b.commentary = aiCommentary.get(b.seq);
    M.addBall(score, b);
    b.inningsWickets = score.wickets;
  }
  previousOver = balls.at(-1)?.over ?? -1;
}

function persist() {
  db.users = [...users.values()];
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, FILE);
}

const json = (res, status, data) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
};

const readBody = req =>
  new Promise((resolve, reject) => {
    let body = '';
    req.on('data', c => {
      body += c;
      if (body.length > 1e6) {
        reject(new Error('Request too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });

const parseSince = v => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? n : 0;
};

// Sliding-window limiter. Returns true when the caller is over the limit.
function throttled(map, key, limit, windowMs) {
  const now = Date.now();
  const stamps = (map.get(key) || []).filter(t => now - t < windowMs);
  if (stamps.length >= limit) {
    map.set(key, stamps);
    return true;
  }
  stamps.push(now);
  map.set(key, stamps);
  return false;
}

const sign = payload => {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${crypto.createHmac('sha256', secret).update(Buffer.from(body, 'base64url').toString()).digest('base64url')}`;
};

function auth(req) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const want = crypto.createHmac('sha256', secret).update(Buffer.from(body, 'base64url').toString()).digest();
  const got = Buffer.from(sig, 'base64url');
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    return p.exp > Date.now() ? users.get(p.email) || null : null;
  } catch {
    return null;
  }
}

const publicUser = u => ({ id: u.id, email: u.email, name: u.name, role: u.role });

function scorePredictions(innings, over) {
  const runs = balls.reduce((n, b) => (b.innings === innings && b.over === over ? n + b.totalRuns : n), 0);
  let changed = false;
  for (const p of db.predictions) {
    if (p.innings === innings && p.over === over && p.points == null) {
      p.points = M.scorePrediction(p.bucket, runs);
      changed = true;
    }
  }
  if (changed) {
    persist();
    broadcast({ type: 'leaderboard', leaderboard: M.leaderboard(db.predictions) });
  }
}

async function generateAndPublishCommentary(ball) {
  try {
    const line = await generateCommentary(ball);
    if (!line || !balls.includes(ball)) return;
    // Append-only persistence avoids rewriting the full match history for every AI response.
    fs.appendFileSync(COMMENTARY_FILE, `${JSON.stringify({ seq: ball.seq, commentary: line })}\n`);
    aiCommentary.set(ball.seq, line);
    ball.commentary = line;
    broadcast({ type: 'commentary', seq: ball.seq, commentary: line });
  } catch (e) {
    // The deterministic line already attached to the ball remains the safe fallback.
    console.error('AI commentary failed', e);
  }
}

function tick() {
  try {
    const prev = balls.at(-1);
    const b = M.nextBall(prev, { seq: balls.length + 1, id: crypto.randomUUID(), now: new Date().toISOString() });
    if (b.over !== previousOver || (prev && b.innings !== prev.innings)) {
      if (prev) scorePredictions(prev.innings, prev.over);
      previousOver = b.over;
    }
    balls.push(b);
    M.addBall(score, b);
    b.inningsWickets = score.wickets;
    fs.appendFileSync(BALLS_FILE, `${JSON.stringify(b)}\n`);
    broadcast({ type: 'ball', ...b });
    broadcast({ type: 'score', score: M.summarize(score) });
    // Do not await the model: the ball is stored and delivered before this work starts.
    void generateAndPublishCommentary(b);
    return b;
  } catch (e) {
    console.error('tick failed', e);
    return null;
  }
}

// Server-to-client frames are unmasked. Encode once and reuse for every client.
function frameBytes(payload, opcode = 0x1) {
  const n = payload.length;
  let header;
  if (n < 126) {
    header = Buffer.from([0x80 | opcode, n]);
  } else if (n < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(n, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(n), 2);
  }
  return Buffer.concat([header, payload]);
}

function broadcast(data) {
  const f = frameBytes(Buffer.from(JSON.stringify(data)));
  for (const client of clients) {
    if (client.socket.writableLength > MAX_SOCKET_BACKLOG) {
      // A client that cannot keep up is dropped; it reconnects and replays from its last seq.
      clients.delete(client);
      client.socket.destroy();
      continue;
    }
    client.socket.write(f);
  }
}

// Parses one client-to-server frame. Returns null until the whole frame has arrived.
function readFrame(buf) {
  if (buf.length < 2) return null;
  const op = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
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
  const maskLen = masked ? 4 : 0;
  if (buf.length < off + maskLen + len) return null;
  let payload = buf.subarray(off + maskLen, off + maskLen + len);
  if (masked) {
    const mask = buf.subarray(off, off + 4);
    payload = Buffer.from(payload.map((x, i) => x ^ mask[i % 4]));
  }
  return { op, payload, rest: buf.subarray(off + maskLen + len) };
}

async function route(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const parts = url.pathname.split('/').filter(Boolean);

  if (url.pathname === '/api/health') return json(res, 200, { status: 'ok' });

  if (req.method === 'POST' && (url.pathname === '/api/auth/signup' || url.pathname === '/api/auth/login')) {
    let body;
    try {
      body = await readBody(req);
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
    const email = String(body.email || '').trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email) || typeof body.password !== 'string' || body.password.length < 8) {
      return json(res, 400, { error: 'Enter a valid email and a password of at least 8 characters.' });
    }
    if (throttled(loginLimits, email, 10, 60000)) {
      return json(res, 429, { error: 'Too many attempts. Please wait a minute and try again.' });
    }
    let u = users.get(email);
    if (url.pathname.endsWith('signup')) {
      if (u) return json(res, 409, { error: 'An account with this email already exists.' });
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = crypto.scryptSync(body.password, salt, 64).toString('hex');
      u = {
        id: crypto.randomUUID(),
        email,
        name: String(body.name || email.split('@')[0]).slice(0, 60),
        role: email === ADMIN_EMAIL ? 'admin' : 'fan',
        salt,
        hash,
      };
      users.set(email, u);
      persist();
    } else if (!u || !crypto.timingSafeEqual(Buffer.from(u.hash, 'hex'), crypto.scryptSync(body.password, u.salt, 64))) {
      return json(res, 401, { error: 'Email or password is incorrect.' });
    }
    return json(res, 200, { token: sign({ email, exp: Date.now() + 30 * 86400000 }), user: publicUser(u) });
  }

  if (req.method === 'GET' && url.pathname === '/api/matches') {
    return json(res, 200, {
      matches: [
        {
          id: 'demo',
          status: 'live',
          team1: 'India',
          team2: 'Australia',
          team1Short: 'IND',
          team2Short: 'AUS',
          venue: 'Narendra Modi Stadium Â· Ahmedabad',
          format: 'ICC CHAMPIONS TROPHY Â· GROUP A',
          startTime: db.startedAt,
          score: M.summarize(score),
        },
      ],
    });
  }

  const u = auth(req);
  if (url.pathname.startsWith('/api/') && !u && !(req.method === 'GET' && PUBLIC_GET.test(url.pathname))) {
    return json(res, 401, { error: 'Sign in to continue.' });
  }

  if (parts[0] === 'api' && parts[1] === 'matches' && parts[2] === 'demo') {
    if (parts[3] === 'balls' && req.method === 'GET') {
      const since = parseSince(url.searchParams.get('since'));
      return json(res, 200, {
        balls: balls.slice(since).map(b => ({ ...b, commentary: aiCommentary.get(b.seq) || b.commentary })),
        score: M.summarize(score),
      });
    }
    if (parts[3] === 'leaderboard' && req.method === 'GET') {
      return json(res, 200, { leaderboard: M.leaderboard(db.predictions) });
    }
    if (parts[3] === 'chat' && req.method === 'GET') {
      return json(res, 200, { messages: db.chat.slice(-100) });
    }

    if (parts[3] === 'predictions' && req.method === 'POST') {
      let body;
      try {
        body = await readBody(req);
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
      if (typeof body.bucket === 'string') {
        body.bucket = ['0-5', '6-10', '11+'].indexOf(body.bucket);
      }
      if (!Number.isInteger(body.innings) || !Number.isInteger(body.over) || ![0, 1, 2].includes(body.bucket)) {
        return json(res, 400, { error: 'Provide innings, over and a valid bucket: 0â€“5, 6â€“10 or 11+.' });
      }
      const last = balls.at(-1);
      if (last && (body.innings < last.innings || (body.innings === last.innings && body.over <= last.over))) {
        return json(res, 409, { error: 'Predictions lock when an over starts.' });
      }
      const next = M.nextOverAfter(last);
      if (body.innings !== next.innings || body.over !== next.over) {
        return json(res, 400, { error: `Predict the next over only (over ${next.over + 1}).` });
      }
      if (db.predictions.some(p => p.userId === u.id && p.innings === body.innings && p.over === body.over)) {
        return json(res, 409, { error: 'You have already predicted this over.' });
      }
      const p = {
        id: crypto.randomUUID(),
        userId: u.id,
        name: u.name,
        innings: body.innings,
        over: body.over,
        bucket: body.bucket,
        points: null,
        timestamp: new Date().toISOString(),
      };
      db.predictions.push(p);
      persist();
      return json(res, 201, { prediction: p });
    }

    if (parts[3] === 'chat' && req.method === 'POST') {
      let body;
      try {
        body = await readBody(req);
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
      const text = String(body.text || '').trim();
      if (!text || text.length > 300) return json(res, 400, { error: 'Chat messages must contain 1â€“300 characters.' });
      if (throttled(chatLimits, u.id, 5, 10000)) {
        return json(res, 429, { error: 'Please wait a moment before sending another message.' });
      }
      const verdict = await moderate(text);
      if (!verdict.allowed) return json(res, 422, { error: 'Please keep the chat respectful.' });
      const item = { id: crypto.randomUUID(), userId: u.id, name: u.name, text, timestamp: new Date().toISOString() };
      db.chat.push(item);
      db.chat = db.chat.slice(-2000);
      persist();
      broadcast({ type: 'chat', message: item });
      return json(res, 201, { message: item });
    }

    if (parts[3] === 'ask' && req.method === 'POST') {
      let body;
      try {
        body = await readBody(req);
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
      if (throttled(askLimits, u.id, 10, 60000)) return json(res, 429, { error: 'You can ask 10 questions a minute.' });
      const answer = await QA.answer(body.question, balls);
      if (answer === null) return json(res, 400, { error: 'Enter a question about this match.' });
      return json(res, 200, { answer });
    }

    if (parts[3] === 'simulate' && req.method === 'POST') {
      if (u.role !== 'admin') return json(res, 403, { error: 'Admin role required.' });
      const ball = tick();
      return ball ? json(res, 200, { ball }) : json(res, 500, { error: 'Simulator failed.' });
    }
  }

  if (!parts[0] && req.method === 'GET') {
    res.writeHead(302, { location: '/index.html' });
    return res.end();
  }

  const publicDir = path.join(__dirname, 'public');
  let file;
  try {
    file = path.resolve(publicDir, `.${decodeURIComponent(url.pathname)}`);
  } catch {
    return json(res, 400, { error: 'Bad request.' });
  }
  if (!file.startsWith(publicDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return json(res, 404, { error: 'Not found.' });
  }
  const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml' };
  res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer((req, res) => {
  route(req, res).catch(e => {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: 'Server error.' });
  });
});

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://localhost');
  const key = req.headers['sec-websocket-key'];
  if (url.pathname !== '/ws' || !key) return socket.destroy();
  if ((url.searchParams.get('matchId') || 'demo') !== 'demo') {
    return socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
  }
  const since = parseSince(url.searchParams.get('since'));

  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')}\r\n\r\n`
  );
  socket.setNoDelay(true);

  // Replay every missed ball, then the current score, in one write. Node is single-threaded, so
  // no live tick can interleave with this replay: missed balls always arrive before live ones.
  const replay = balls.slice(since).map(b =>
    frameBytes(Buffer.from(JSON.stringify({ type: 'ball', ...b, commentary: aiCommentary.get(b.seq) || b.commentary })))
  );
  replay.push(frameBytes(Buffer.from(JSON.stringify({ type: 'score', score: M.summarize(score) }))));
  socket.write(Buffer.concat(replay));

  const client = { socket };
  clients.add(client);
  const drop = () => clients.delete(client);
  socket.on('close', drop);
  socket.on('end', drop);
  socket.on('error', drop);

  let inbound = Buffer.alloc(0);
  socket.on('data', chunk => {
    inbound = Buffer.concat([inbound, chunk]);
    if (inbound.length > MAX_INBOUND) return socket.destroy();
    for (let f = readFrame(inbound); f; f = readFrame(inbound)) {
      inbound = f.rest;
      if (f.op === 0x8) return socket.end();
      if (f.op === 0x9) socket.write(frameBytes(f.payload, 0xa));
    }
  });
});

load();
setInterval(tick, TICK_MS);
setInterval(() => {
  // Drop idle limiter entries so the maps cannot grow without bound.
  for (const map of [chatLimits, loginLimits, askLimits]) {
    for (const [k, stamps] of map) {
      if (!stamps.some(t => Date.now() - t < 60000)) map.delete(k);
    }
  }
}, 60000).unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Krikbuzz Live running at http://localhost:${PORT} (ball every ${TICK_MS} ms)`);
});



