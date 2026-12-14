import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';

const HOLD_MS = 2000;

// A fake clock: tests move time forward by changing `currentTime`,
// so we can test expiry instantly without sleeping.
let currentTime;
let app;

beforeEach(() => {
  currentTime = 1_000_000;
  app = createApp({ rows: 2, seatsPerRow: 5, holdMs: HOLD_MS, now: () => currentTime });
});

const hold = (userId, seatIds) => request(app).post('/holds').send({ userId, seatIds });
const pay = (holdId, userId) => request(app).post(`/holds/${holdId}/pay`).send({ userId });
const seatStatus = async (seatId) => {
  const res = await request(app).get('/seats');
  return res.body.seats.find((s) => s.id === seatId).status;
};

describe('concurrent holds', () => {
  it('two people holding the same seat at the same moment: only one succeeds', async () => {
    const [a, b] = await Promise.all([hold('alice', ['A1']), hold('bob', ['A1'])]);

    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([201, 409]);
    const loser = a.status === 409 ? a : b;
    expect(loser.body.error.code).toBe('SEAT_UNAVAILABLE');
    expect(await seatStatus('A1')).toBe('held');
  });

  it('50 people racing for one seat: exactly one wins', async () => {
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) => hold(`user${i}`, ['B3'])),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(49);
  });

  it('overlapping multi-seat holds are all-or-nothing', async () => {
    const [a, b] = await Promise.all([hold('alice', ['A1', 'A2']), hold('bob', ['A2', 'A3'])]);

    expect([a.status, b.status].sort()).toEqual([201, 409]);
    // The loser must not keep a partial hold on its non-overlapping seat.
    const loserOnlySeat = a.status === 409 ? 'A1' : 'A3';
    expect(await seatStatus(loserOnlySeat)).toBe('available');
  });
});

describe('hold expiry', () => {
  it('an expired hold puts the seat back on sale', async () => {
    const first = await hold('alice', ['A1']);
    expect(first.status).toBe(201);
    expect(await seatStatus('A1')).toBe('held');

    currentTime += HOLD_MS; // time runs out

    expect(await seatStatus('A1')).toBe('available');
    const second = await hold('bob', ['A1']);
    expect(second.status).toBe(201);
  });

  it('a hold is still valid just before it expires', async () => {
    const res = await hold('alice', ['A1']);
    currentTime += HOLD_MS - 1;
    expect((await pay(res.body.hold.id, 'alice')).status).toBe(200);
  });
});

describe('payment', () => {
  it('paying for your own active hold marks the seats sold', async () => {
    const res = await hold('alice', ['A1', 'A2']);
    const paid = await pay(res.body.hold.id, 'alice');

    expect(paid.status).toBe(200);
    expect(paid.body.hold.status).toBe('paid');
    expect(await seatStatus('A1')).toBe('sold');
    expect(await seatStatus('A2')).toBe('sold');

    // A sold seat never expires and cannot be held again.
    currentTime += HOLD_MS * 10;
    expect((await hold('bob', ['A1'])).status).toBe(409);
  });

  it('paying for an expired hold fails with 410', async () => {
    const res = await hold('alice', ['A1']);
    currentTime += HOLD_MS;

    const paid = await pay(res.body.hold.id, 'alice');
    expect(paid.status).toBe(410);
    expect(paid.body.error.code).toBe('HOLD_EXPIRED');
    expect(await seatStatus('A1')).toBe('available');
  });

  it("paying for someone else's hold fails with 403", async () => {
    const res = await hold('alice', ['A1']);

    const paid = await pay(res.body.hold.id, 'mallory');
    expect(paid.status).toBe(403);
    expect(paid.body.error.code).toBe('NOT_YOUR_HOLD');
    expect(await seatStatus('A1')).toBe('held'); // Alice still has it
  });

  it('paying twice fails with 409', async () => {
    const res = await hold('alice', ['A1']);
    await pay(res.body.hold.id, 'alice');
    const again = await pay(res.body.hold.id, 'alice');
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ALREADY_PAID');
  });

  it('after an expired hold is re-held by someone else, the old holder cannot pay', async () => {
    const old = await hold('alice', ['A1']);
    currentTime += HOLD_MS;
    await hold('bob', ['A1']);

    expect((await pay(old.body.hold.id, 'alice')).status).toBe(410);
    expect(await seatStatus('A1')).toBe('held'); // still Bob's
  });

  it('a declined payment keeps the hold so the user can retry', async () => {
    const res = await hold('alice', ['A1']);
    const declined = await request(app)
      .post(`/holds/${res.body.hold.id}/pay`)
      .send({ userId: 'alice', paymentToken: 'tok_fail' });
    expect(declined.status).toBe(402);
    expect(await seatStatus('A1')).toBe('held');
    expect((await pay(res.body.hold.id, 'alice')).status).toBe(200);
  });
});

describe('release', () => {
  it('releasing a hold frees the seats', async () => {
    const res = await hold('alice', ['A1']);
    const rel = await request(app).delete(`/holds/${res.body.hold.id}`).send({ userId: 'alice' });
    expect(rel.status).toBe(200);
    expect(await seatStatus('A1')).toBe('available');
  });
});

describe('one active hold per user', () => {
  it('a user cannot hold more seats while they have an active hold', async () => {
    await hold('alice', ['A1']);
    const second = await hold('alice', ['A2']);
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('ACTIVE_HOLD_EXISTS');
    expect(await seatStatus('A2')).toBe('available');
  });

  it('the same user racing two holds at once only gets one', async () => {
    const results = await Promise.all([hold('alice', ['A1']), hold('alice', ['A2'])]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it('after the hold expires, is paid, or is released, the user can hold again', async () => {
    await hold('alice', ['A1']);
    currentTime += HOLD_MS; // expired
    const second = await hold('alice', ['A2']);
    expect(second.status).toBe(201);
    await pay(second.body.hold.id, 'alice'); // paid
    const third = await hold('alice', ['A3']);
    expect(third.status).toBe(201);
    await request(app).delete(`/holds/${third.body.hold.id}`).send({ userId: 'alice' }); // released
    expect((await hold('alice', ['A4'])).status).toBe(201);
  });
});

describe('prices, summary and user holds', () => {
  it('a hold carries the total price of its seats (row A = VIP, row B = Premium)', async () => {
    const res = await hold('alice', ['A1', 'B1']);
    expect(res.body.hold.total).toBe(150 + 90);
  });

  it('GET /seats includes a summary of seat statuses', async () => {
    const h = await hold('alice', ['A1', 'A2']);
    await pay(h.body.hold.id, 'alice');
    await hold('bob', ['B1']);
    const res = await request(app).get('/seats');
    expect(res.body.summary).toEqual({ available: 7, held: 1, sold: 2 });
  });

  it('GET /users/:userId/holds lists the user’s holds, newest first', async () => {
    const h = await hold('alice', ['A1']);
    await pay(h.body.hold.id, 'alice');
    await hold('alice', ['A2']);
    await hold('bob', ['B1']);

    const res = await request(app).get('/users/alice/holds');
    expect(res.status).toBe(200);
    expect(res.body.holds.map((x) => [x.seatIds[0], x.status])).toEqual([['A2', 'active'], ['A1', 'paid']]);
  });

  it('the store emits a change event when seats change (used for live updates)', async () => {
    let changes = 0;
    app.locals.store.events.on('change', () => changes++);
    await hold('alice', ['A1']);
    expect(changes).toBe(1);
  });
});

describe('validation and errors', () => {
  it.each([
    [{ seatIds: ['A1'] }, 'missing userId'],
    [{ userId: '', seatIds: ['A1'] }, 'empty userId'],
    [{ userId: 'alice' }, 'missing seatIds'],
    [{ userId: 'alice', seatIds: [] }, 'empty seatIds'],
    [{ userId: 'alice', seatIds: 'A1' }, 'seatIds not an array'],
    [{ userId: 'alice', seatIds: ['A1', 'A1'] }, 'duplicate seats'],
    [{ userId: 'alice', seatIds: [1] }, 'non-string seat'],
    [{ userId: 'alice', seatIds: ['A1', 'A2', 'A3', 'A4', 'A5', 'B1', 'B2'] }, 'too many seats'],
  ])('returns 400 for %o (%s)', async (body) => {
    const res = await request(app).post('/holds').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 400 for malformed JSON', async () => {
    const res = await request(app).post('/holds').set('Content-Type', 'application/json').send('{bad json');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_JSON');
  });

  it('returns 404 for an unknown seat', async () => {
    const res = await hold('alice', ['Z99']);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('SEAT_NOT_FOUND');
  });

  it('returns 404 for an unknown hold', async () => {
    expect((await pay('no-such-hold', 'alice')).status).toBe(404);
    expect((await request(app).get('/holds/no-such-hold')).status).toBe(404);
  });
});
