// Load test: thousands of virtual users race for a few hundred seats over
// real HTTP, then we VERIFY that no seat was sold twice.
//
//   npm run loadtest                 # 5000 users, 200 requests in flight
//   npm run loadtest -- 20000 500    # custom: users, concurrency
//
// By default it starts its own server on a free port, so nothing else needs
// to run. To test a separately running server instead (more realistic: the
// load generator then doesn't share a CPU thread with the server), start it
// fresh with `ROWS=10 SEATS_PER_ROW=20 npm start` and run:
//   TARGET=http://localhost:3000 npm run loadtest

import { once } from 'node:events';
import { createApp } from '../src/app.js';

const USERS = Number(process.argv[2]) || 5000;
const CONCURRENCY = Number(process.argv[3]) || 200;
const ROWS = 10;
const SEATS_PER_ROW = 20; // 200 seats in total, so most users will lose

let app = null;
let server = null;
let base = process.env.TARGET;
if (!base) {
  // Rate limiting is per user and every virtual user is different, so leave it on.
  app = createApp({ rows: ROWS, seatsPerRow: SEATS_PER_ROW, holdMs: 60_000 });
  server = app.listen(0);
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
}

const latencies = [];
const outcomes = {}; // "POST /holds 201" -> count
const soldSeats = []; // every seat id a user successfully paid for

async function call(method, path, label, body) {
  const start = performance.now();
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json();
  latencies.push(performance.now() - start);
  const key = `${label} ${res.status}`;
  outcomes[key] = (outcomes[key] || 0) + 1;
  return { status: res.status, data };
}

// One virtual user: try to hold seats near the front, then usually pay.
async function virtualUser(i) {
  const userId = `user-${i}`;
  const count = 1 + Math.floor(Math.random() * 4);
  let body;
  if (i % 2 === 0) {
    body = { userId, count }; // half ask for "best available"
  } else {
    // the other half pick exact adjacent seats in the first 3 rows
    const row = 'ABC'[Math.floor(Math.random() * 3)];
    const first = 1 + Math.floor(Math.random() * (SEATS_PER_ROW - count + 1));
    body = { userId, seatIds: Array.from({ length: count }, (_, k) => `${row}${first + k}`) };
  }

  const hold = await call('POST', '/holds', 'POST /holds', body);
  if (hold.status !== 201) return;
  if (Math.random() < 0.2) return; // 20% walk away without paying

  const paid = await call('POST', `/holds/${hold.data.hold.id}/pay`, 'POST /holds/:id/pay', { userId });
  if (paid.status === 200) soldSeats.push(...paid.data.hold.seatIds);
}

// Run all users, keeping CONCURRENCY of them in flight at the same time.
console.log(`Load test: ${USERS} users, ${CONCURRENCY} concurrent, ${ROWS * SEATS_PER_ROW} seats\n`);
let nextUser = 0;
const t0 = performance.now();
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  while (nextUser < USERS) await virtualUser(nextUser++);
}));
const seconds = (performance.now() - t0) / 1000;

// ---------- verify ----------
const seatsRes = await fetch(`${base}/seats`).then((r) => r.json());
const soldOnServer = seatsRes.summary.sold;
const uniqueSold = new Set(soldSeats).size;
let invariantsOk = true;
if (app) {
  // In-process run: we can also ask the store to self-check every rule.
  try {
    app.locals.store.checkInvariants();
  } catch (err) {
    invariantsOk = false;
    console.error(err.message);
  }
}

// ---------- report ----------
latencies.sort((a, b) => a - b);
const pct = (p) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))].toFixed(1);

console.log('Responses:');
for (const [key, n] of Object.entries(outcomes).sort()) console.log(`  ${key.padEnd(26)} ${n}`);
console.log(`\nRequests: ${latencies.length} in ${seconds.toFixed(2)}s  (${Math.round(latencies.length / seconds)} req/s)`);
console.log(`Latency:  p50 ${pct(50)} ms   p95 ${pct(95)} ms   p99 ${pct(99)} ms`);
console.log(`\nSeats paid for by clients: ${soldSeats.length}  (unique: ${uniqueSold})`);
console.log(`Seats sold on server:      ${soldOnServer}`);

const ok = invariantsOk && soldSeats.length === uniqueSold && uniqueSold === soldOnServer;
console.log(ok ? '\n✅ PASS: no seat was sold twice, and every paid seat is sold on the server.'
  : '\n❌ FAIL: double booking or mismatch detected!');

server?.close();
process.exit(ok ? 0 : 1);
