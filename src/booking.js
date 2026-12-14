// Booking logic for one show. No Express in here, so it is easy to read and test.
//
// WHY THIS IS SAFE UNDER CONCURRENCY (in-memory version):
// Node runs our JavaScript on a single thread. A function that has no `await`
// inside it runs from start to finish before any other request is handled.
// holdSeats() and pay() are fully synchronous, so "check the seat is free" and
// "mark the seat as held" can never be interleaved with another request.

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

// An error that carries the HTTP status we want the API to return.
export class BookingError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;   // e.g. 409
    this.code = code;       // e.g. "SEAT_UNAVAILABLE" (machine-readable)
    this.details = details; // optional extra info, e.g. which seats were taken
  }
}

export const MAX_SEATS_PER_HOLD = 6;

// Price tiers, front rows first. The rows are split evenly between tiers.
export const TIERS = [
  { name: 'VIP', price: 150 },
  { name: 'Premium', price: 90 },
  { name: 'Standard', price: 50 },
];

export function createBookingStore({ rows = 8, seatsPerRow = 14, holdMs = 60_000, now = Date.now } = {}) {
  // seatId -> { id, row, number, tier, price, status: 'available'|'held'|'sold', holdId, buyerId }
  const seats = new Map();
  // holdId -> { id, userId, seatIds, total, expiresAt, status: 'active'|'paid'|'released'|'expired', paidAt }
  const holds = new Map();
  // userId -> holdId of their ONE active hold (fairness: one hold per person at a time)
  const activeHoldByUser = new Map();
  // Emits 'change' whenever any seat changes status (used for live updates).
  const events = new EventEmitter();
  // Simple counters for GET /stats (what an ops dashboard would graph).
  const metrics = {
    holdsCreated: 0, holdConflicts: 0, holdsExpired: 0, holdsReleased: 0,
    paymentsSucceeded: 0, paymentsDeclined: 0, revenue: 0,
  };
  // Seats grouped by row, front row first (used by "best available").
  const seatRows = [];

  // Build the seat grid: rows A, B, C... and seats 1..N  ->  "A1", "A2", ...
  for (let r = 0; r < rows; r++) {
    const row = String.fromCharCode(65 + r);
    const tier = TIERS[Math.floor((r * TIERS.length) / rows)];
    const rowSeats = [];
    for (let n = 1; n <= seatsPerRow; n++) {
      const seat = { id: `${row}${n}`, row, number: n, tier: tier.name, price: tier.price, status: 'available', holdId: null, buyerId: null };
      seats.set(seat.id, seat);
      rowSeats.push(seat);
    }
    seatRows.push(rowSeats);
  }

  // ---------- internal helpers ----------

  // Give a hold's seats back to the public (only seats this hold still owns).
  function releaseSeats(hold) {
    for (const seatId of hold.seatIds) {
      const seat = seats.get(seatId);
      if (seat.status === 'held' && seat.holdId === hold.id) {
        seat.status = 'available';
        seat.holdId = null;
      }
    }
    events.emit('change');
  }

  // Move a hold out of 'active' and forget it as the user's active hold.
  function endHold(hold, status) {
    hold.status = status;
    if (activeHoldByUser.get(hold.userId) === hold.id) activeHoldByUser.delete(hold.userId);
  }

  // LAZY EXPIRY: before we trust a hold, check its clock. If time is up,
  // free its seats right now. This is what makes expiry correct even if the
  // background sweeper has not run yet.
  function expireIfDue(hold) {
    if (hold.status === 'active' && hold.expiresAt <= now()) {
      releaseSeats(hold);
      endHold(hold, 'expired');
      metrics.holdsExpired++;
    }
  }

  // Make sure a seat's status is up to date (its hold may have just expired).
  function refreshSeat(seat) {
    if (seat.status === 'held') expireIfDue(holds.get(seat.holdId));
  }

  function findHold(holdId) {
    const hold = holds.get(holdId);
    if (!hold) throw new BookingError(404, 'HOLD_NOT_FOUND', `Hold ${holdId} does not exist.`);
    return hold;
  }

  function checkOwner(hold, userId) {
    if (hold.userId !== userId) throw new BookingError(403, 'NOT_YOUR_HOLD', 'This hold belongs to another user.');
  }

  // Public shapes: never leak who holds/bought a seat.
  const seatView = (s) => ({ id: s.id, row: s.row, number: s.number, tier: s.tier, price: s.price, status: s.status });
  const holdView = (h) => ({
    id: h.id,
    userId: h.userId,
    seatIds: h.seatIds,
    total: h.total,
    status: h.status,
    expiresAt: new Date(h.expiresAt).toISOString(),
    secondsLeft: h.status === 'active' ? Math.max(0, Math.ceil((h.expiresAt - now()) / 1000)) : 0,
    ...(h.paidAt && { paidAt: new Date(h.paidAt).toISOString() }),
  });

  // ---------- public operations ----------

  function listSeats() {
    return [...seats.values()].map((seat) => {
      refreshSeat(seat);
      return seatView(seat);
    });
  }

  // Fairness rule: one active hold per user. Pay for it or release it first.
  function assertNoActiveHold(userId) {
    const existingId = activeHoldByUser.get(userId);
    if (existingId) {
      const existing = holds.get(existingId);
      expireIfDue(existing);
      if (existing.status === 'active') {
        throw new BookingError(409, 'ACTIVE_HOLD_EXISTS',
          `You already hold ${existing.seatIds.join(', ')}. Pay for it or release it first.`, { holdId: existing.id });
      }
    }
  }

  // Hold several seats for one user: ALL of them or NONE of them.
  function holdSeats(userId, seatIds) {
    assertNoActiveHold(userId);

    // Step 1: check every seat first, change nothing yet.
    const taken = [];
    for (const seatId of seatIds) {
      const seat = seats.get(seatId);
      if (!seat) throw new BookingError(404, 'SEAT_NOT_FOUND', `Seat ${seatId} does not exist.`);
      refreshSeat(seat);
      if (seat.status !== 'available') taken.push(seatId);
    }
    if (taken.length > 0) {
      metrics.holdConflicts++;
      throw new BookingError(409, 'SEAT_UNAVAILABLE', `Seat(s) not available: ${taken.join(', ')}.`, { seatIds: taken });
    }

    // Step 2: every seat is free, so claim them all. (Still no `await`, so
    // nobody else can have grabbed one since step 1.)
    const total = seatIds.reduce((sum, id) => sum + seats.get(id).price, 0);
    const hold = { id: randomUUID(), userId, seatIds, total, expiresAt: now() + holdMs, status: 'active', paidAt: null };
    holds.set(hold.id, hold);
    activeHoldByUser.set(userId, hold.id);
    for (const seatId of seatIds) {
      const seat = seats.get(seatId);
      seat.status = 'held';
      seat.holdId = hold.id;
    }
    metrics.holdsCreated++;
    events.emit('change');
    return holdView(hold);
  }

  // "Best available": find `count` seats next to each other, closest to the
  // stage first, then closest to the middle of the row. Returns ids or null.
  function findBestSeats(count, tier) {
    for (const rowSeats of seatRows) {
      if (tier && rowSeats[0].tier !== tier) continue;
      const rowMiddle = (rowSeats.length + 1) / 2;
      let best = null;
      // Slide a window of `count` seats along the row.
      for (let start = 0; start + count <= rowSeats.length; start++) {
        const block = rowSeats.slice(start, start + count);
        const allFree = block.every((seat) => { refreshSeat(seat); return seat.status === 'available'; });
        if (!allFree) continue;
        const distance = Math.abs((block[0].number + block[count - 1].number) / 2 - rowMiddle);
        if (!best || distance < best.distance) best = { seatIds: block.map((s) => s.id), distance };
      }
      if (best) return best.seatIds; // first (front-most) row with room wins
    }
    return null;
  }

  // Find AND hold in one synchronous call, so nobody can take the seats
  // between "found them" and "held them".
  function holdBestSeats(userId, count, tier) {
    assertNoActiveHold(userId);
    const seatIds = findBestSeats(count, tier);
    if (!seatIds) {
      metrics.holdConflicts++;
      throw new BookingError(409, 'NO_SEATS_AVAILABLE', `No ${count} seats together are available${tier ? ` in ${tier}` : ''}.`);
    }
    return holdSeats(userId, seatIds);
  }

  function getHold(holdId) {
    const hold = findHold(holdId);
    expireIfDue(hold);
    return holdView(hold);
  }

  // All holds of one user, newest first (active hold + tickets + history).
  // Scans every hold: fine for a demo; a real DB would index by userId.
  function listUserHolds(userId) {
    return [...holds.values()]
      .filter((h) => h.userId === userId)
      .map((h) => { expireIfDue(h); return holdView(h); })
      .reverse(); // Map keeps insertion order, so reverse = newest first
  }

  // Pay for a hold. All checks happen BEFORE we "charge", so nobody pays
  // for seats they will not get.
  function pay(holdId, userId, paymentToken) {
    const hold = findHold(holdId);
    checkOwner(hold, userId);
    expireIfDue(hold);
    if (hold.status === 'expired') throw new BookingError(410, 'HOLD_EXPIRED', 'This hold has expired. The seats are back on sale.');
    if (hold.status === 'paid') throw new BookingError(409, 'ALREADY_PAID', 'This hold has already been paid for.');
    if (hold.status === 'released') throw new BookingError(409, 'HOLD_RELEASED', 'This hold was released.');

    // Simulated payment gateway. "tok_fail" lets you demo a declined card;
    // the hold stays active so the user can retry before it expires.
    if (paymentToken === 'tok_fail') {
      metrics.paymentsDeclined++;
      throw new BookingError(402, 'PAYMENT_DECLINED', 'Payment was declined. You can retry before the hold expires.');
    }

    // Payment succeeded: the seats become sold, permanently.
    endHold(hold, 'paid');
    hold.paidAt = now();
    for (const seatId of hold.seatIds) {
      const seat = seats.get(seatId);
      seat.status = 'sold';
      seat.buyerId = userId;
    }
    metrics.paymentsSucceeded++;
    metrics.revenue += hold.total;
    events.emit('change');
    return holdView(hold);
  }

  // Let a user give seats back early.
  function release(holdId, userId) {
    const hold = findHold(holdId);
    checkOwner(hold, userId);
    expireIfDue(hold);
    if (hold.status !== 'active') throw new BookingError(409, 'HOLD_NOT_ACTIVE', `This hold is already ${hold.status}.`);
    releaseSeats(hold);
    endHold(hold, 'released');
    metrics.holdsReleased++;
    return holdView(hold);
  }

  // Background cleanup: expire every overdue hold. Correctness does NOT depend
  // on this (lazy expiry handles that); it makes live updates show expiry promptly.
  function sweep() {
    for (const hold of holds.values()) expireIfDue(hold);
  }

  const getStats = () => ({ ...metrics });

  // SELF-CHECK of the rules. Tests and the load test call this; it throws
  // if the data is ever inconsistent (e.g. a seat sold to two people).
  function checkInvariants() {
    const fail = (msg) => { throw new Error(`Invariant broken: ${msg}`); };
    const soldBy = new Map(); // seatId -> paid holdId
    const activePerUser = new Map();

    for (const hold of holds.values()) {
      if (hold.status === 'active') activePerUser.set(hold.userId, (activePerUser.get(hold.userId) || 0) + 1);
      for (const seatId of hold.seatIds) {
        const seat = seats.get(seatId);
        if (hold.status === 'active' && (seat.status !== 'held' || seat.holdId !== hold.id)) fail(`active hold ${hold.id} does not own seat ${seatId}`);
        if (hold.status === 'paid') {
          if (soldBy.has(seatId)) fail(`seat ${seatId} sold twice`);
          soldBy.set(seatId, hold.id);
          if (seat.status !== 'sold' || seat.buyerId !== hold.userId) fail(`paid seat ${seatId} is not sold to ${hold.userId}`);
        }
      }
    }
    for (const seat of seats.values()) {
      const hold = holds.get(seat.holdId);
      if (seat.status === 'held' && (!hold || hold.status !== 'active' || !hold.seatIds.includes(seat.id))) fail(`seat ${seat.id} held by a non-active hold`);
      if (seat.status === 'sold' && !soldBy.has(seat.id)) fail(`seat ${seat.id} sold without a paid hold`);
    }
    for (const [userId, n] of activePerUser) if (n > 1) fail(`user ${userId} has ${n} active holds`);
  }

  return { listSeats, holdSeats, holdBestSeats, getHold, listUserHolds, pay, release, sweep, getStats, checkInvariants, events };
}
