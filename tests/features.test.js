// Tests for the "production-ready" extras: best available seats,
// idempotency keys, rate limiting and stats.
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';

let currentTime;
let app;
const now = () => currentTime;

beforeEach(() => {
  currentTime = 1_000_000;
  // 3 rows (A = VIP, B = Premium, C = Standard) of 6 seats.
  app = createApp({ rows: 3, seatsPerRow: 6, holdMs: 2000, now });
});

const post = (path, body, headers = {}) => request(app).post(path).set(headers).send(body);

describe('best available seats', () => {
  it('picks adjacent seats in the front row, as central as possible', async () => {
    const res = await post('/holds', { userId: 'alice', count: 2 });
    expect(res.status).toBe(201);
    expect(res.body.hold.seatIds).toEqual(['A3', 'A4']); // middle of a 6-seat row
  });

  it('skips taken seats and moves back a row when the front row has no room', async () => {
    await post('/holds', { userId: 'x', seatIds: ['A2', 'A5'] }); // row A now: 1 _ 3 4 _ 6
    const res = await post('/holds', { userId: 'alice', count: 3 });
    expect(res.body.hold.seatIds).toEqual(['B2', 'B3', 'B4']);
  });

  it('can be limited to one price tier', async () => {
    const res = await post('/holds', { userId: 'alice', count: 2, tier: 'Standard' });
    expect(res.body.hold.seatIds).toEqual(['C3', 'C4']);
    expect(res.body.hold.total).toBe(100);
  });

  it('returns 409 when no block of that size is free', async () => {
    await post('/holds', { userId: 'x', seatIds: ['C3'] });
    const res = await post('/holds', { userId: 'alice', count: 6, tier: 'Standard' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('NO_SEATS_AVAILABLE');
  });

  it('many people asking for best available at once never get the same seat', async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => post('/holds', { userId: `u${i}`, count: 2 })),
    );
    const won = results.filter((r) => r.status === 201).flatMap((r) => r.body.hold.seatIds);
    expect(won).toHaveLength(18);                // 3 rows x 6 seats = 9 pairs = 9 winners
    expect(new Set(won).size).toBe(won.length);  // no seat given twice
    expect(results.filter((r) => r.status === 409)).toHaveLength(3);
  });

  it.each([
    [{ userId: 'a', count: 0 }],
    [{ userId: 'a', count: 7 }],
    [{ userId: 'a', count: 1.5 }],
    [{ userId: 'a', count: 2, tier: 'Balcony' }],
    [{ userId: 'a', count: 2, seatIds: ['A1'] }],
  ])('rejects bad best-available input %o with 400', async (body) => {
    expect((await post('/holds', body)).status).toBe(400);
  });
});

describe('idempotency keys', () => {
  it('a retried pay with the same key is replayed, not charged twice', async () => {
    const hold = await post('/holds', { userId: 'alice', seatIds: ['A1'] });
    const pay = () => post(`/holds/${hold.body.hold.id}/pay`, { userId: 'alice' }, { 'Idempotency-Key': 'pay-123' });

    const first = await pay();
    const retry = await pay();
    expect(first.status).toBe(200);
    expect(retry.status).toBe(200);                       // not "409 already paid"
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body).toEqual(first.body);

    const stats = await request(app).get('/stats');
    expect(stats.body.paymentsSucceeded).toBe(1);         // charged once
    expect(stats.body.revenue).toBe(150);
  });

  it('a retried hold with the same key returns the same hold', async () => {
    const key = { 'Idempotency-Key': 'hold-abc' };
    const first = await post('/holds', { userId: 'alice', seatIds: ['A1'] }, key);
    const retry = await post('/holds', { userId: 'alice', seatIds: ['A1'] }, key);
    expect(retry.status).toBe(201);
    expect(retry.body.hold.id).toBe(first.body.hold.id);
  });

  it('reusing a key with a different body is rejected with 422', async () => {
    const key = { 'Idempotency-Key': 'same-key' };
    await post('/holds', { userId: 'alice', seatIds: ['A1'] }, key);
    const res = await post('/holds', { userId: 'alice', seatIds: ['A2'] }, key);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('rejects a malformed key with 400', async () => {
    const res = await post('/holds', { userId: 'alice', seatIds: ['A1'] }, { 'Idempotency-Key': 'has spaces!' });
    expect(res.status).toBe(400);
  });
});

describe('rate limiting', () => {
  it('returns 429 with Retry-After when a user sends too many requests, then recovers', async () => {
    app = createApp({ rows: 3, seatsPerRow: 6, now, rateLimit: { capacity: 3, refillPerSecond: 1 } });
    const attempt = () => post('/holds', { userId: 'bot', seatIds: ['Z9'] }); // 404s, but still counted

    for (let i = 0; i < 3; i++) expect((await attempt()).status).toBe(404);
    const limited = await attempt();
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(limited.headers['retry-after']).toBe('1');

    // Other users are not affected.
    expect((await post('/holds', { userId: 'alice', seatIds: ['A1'] })).status).toBe(201);

    currentTime += 1000; // one token refills
    expect((await attempt()).status).toBe(404);
    expect((await request(app).get('/stats')).body.rateLimited).toBe(1);
  });

  it('can be turned off', async () => {
    app = createApp({ rows: 1, seatsPerRow: 1, now, rateLimit: false });
    const results = await Promise.all(Array.from({ length: 30 }, () => post('/holds', { userId: 'bot', seatIds: ['Z9'] })));
    expect(results.every((r) => r.status === 404)).toBe(true);
  });
});

describe('stats', () => {
  it('counts holds, conflicts, expiries, payments and revenue', async () => {
    const a = await post('/holds', { userId: 'alice', seatIds: ['A1', 'B1'] });
    await post('/holds', { userId: 'bob', seatIds: ['A1'] });            // conflict
    await post(`/holds/${a.body.hold.id}/pay`, { userId: 'alice', paymentToken: 'tok_fail' }); // declined
    await post(`/holds/${a.body.hold.id}/pay`, { userId: 'alice' });     // paid 150 + 90
    await post('/holds', { userId: 'carol', seatIds: ['C1'] });
    currentTime += 2000;                                                  // carol's hold expires

    const res = await request(app).get('/stats');
    expect(res.body).toMatchObject({
      seats: { available: 16, held: 0, sold: 2 },
      holdsCreated: 2, holdConflicts: 1, holdsExpired: 1,
      paymentsSucceeded: 1, paymentsDeclined: 1, revenue: 240,
    });
  });
});
