'use strict';

// Load check for the realtime requirement. Starts the server, connects N fans to the demo
// match over WebSocket, and checks that every client receives every delivery, gap-free and in
// order, and measures how long each delivery takes to arrive.
//
// Usage: node scripts/load.js [clients=50] [seconds=12] [tickMs=2500]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { openSocket } = require('../test/support/ws');

const CLIENTS = Number(process.argv[2] || 50);
const SECONDS = Number(process.argv[3] || 12);
const TICK_MS = Number(process.argv[4] || 2500);
const PORT = 5100 + Math.floor(Math.random() * 800);
const ROOT = path.join(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-load-'));

const sleep = ms => new Promise(r => setTimeout(r, ms));

function startServer() {
  return new Promise((resolve, reject) => {
    let log = '';
    const child = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(PORT),
        KRIKBUZZ_DATA: path.join(dataDir, 'store.json'),
        KRIKBUZZ_SECRET: 'load-test',
        TICK_MS: String(TICK_MS),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', d => {
      log += d;
      if (log.includes('running')) resolve(child);
    });
    child.stderr.on('data', d => (log += d));
    child.on('exit', code => reject(new Error(`server exited with ${code}: ${log}`)));
  });
}

function percentile(sorted, p) {
  if (!sorted.length) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

async function main() {
  const server = await startServer();
  let failed = false;
  try {
    // Connect every fan before the first delivery of the window, so each one should see the same stream.
    const sockets = await Promise.all(Array.from({ length: CLIENTS }, () => openSocket(PORT, 'matchId=demo&since=0')));
    const connectedAt = Date.now();
    await sleep(SECONDS * 1000);
    sockets.forEach(s => s.close());

    const streams = sockets.map(s => s.messages.filter(m => m.type === 'ball'));
    const reference = streams[0].map(m => m.seq);
    const gaps = streams.filter(st => {
      const seqs = st.map(m => m.seq);
      return seqs.length !== reference.length || seqs.some((s, i) => s !== reference[i]);
    }).length;
    const contiguous = reference.every((s, i) => i === 0 || s === reference[i - 1] + 1);

    // Latency: from the moment the server created a delivery to its arrival at each client.
    const latencies = [];
    let missedDeadline = 0;
    for (const st of streams) {
      for (const m of st) {
        if (Date.parse(m.timestamp) < connectedAt) continue; // replayed from before connecting
        const ms = m.arrived - Date.parse(m.timestamp);
        latencies.push(ms);
        if (ms > 1000) missedDeadline += 1;
      }
    }
    latencies.sort((a, b) => a - b);

    // Spread: how far apart the first and last client got the same delivery.
    const spreads = [];
    for (const seq of reference.slice(-20)) {
      const arrivals = streams.map(st => st.find(m => m.seq === seq)?.arrived).filter(Boolean);
      if (arrivals.length) spreads.push(Math.max(...arrivals) - Math.min(...arrivals));
    }

    const report = {
      clients: CLIENTS,
      windowSeconds: SECONDS,
      tickMs: TICK_MS,
      deliveriesPerClient: reference.length,
      clientsWithGapOrDifferentOrder: gaps,
      sequenceContiguous: contiguous,
      latencyMs: {
        samples: latencies.length,
        p50: percentile(latencies, 50),
        p95: percentile(latencies, 95),
        p99: percentile(latencies, 99),
        max: latencies.at(-1),
      },
      deliveriesOver1s: missedDeadline,
      worstFanOutSpreadMs: spreads.length ? Math.max(...spreads) : NaN,
    };
    console.log(JSON.stringify(report, null, 2));

    failed = gaps > 0 || !contiguous || reference.length === 0 || missedDeadline > 0;
    console.log(failed ? 'LOAD CHECK FAILED' : 'LOAD CHECK PASSED: every delivery reached every fan within 1 s');
  } finally {
    server.kill('SIGTERM');
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  process.exit(failed ? 1 : 0);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
