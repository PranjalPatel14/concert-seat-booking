// Randomized ("property-based") test: run thousands of random operations
// (hold, best available, pay, pay someone else's hold, release, time passing)
// and check after EVERY step that the booking rules still hold.
// A seeded random generator makes any failure reproducible.
import { describe, it, expect } from 'vitest';
import { createBookingStore, BookingError } from '../src/booking.js';

// Tiny seeded pseudo-random generator (mulberry32): same seed -> same sequence.
function seededRandom(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('booking rules under random operations', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('seed %i: no seat ever sold twice, sold seats stay sold', (seed) => {
    const random = seededRandom(seed);
    const pick = (list) => list[Math.floor(random() * list.length)];

    let time = 0;
    const store = createBookingStore({ rows: 3, seatsPerRow: 6, holdMs: 1000, now: () => time });
    const users = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8'];
    const allSeatIds = store.listSeats().map((s) => s.id);
    const holdIds = [];
    const soldEver = new Set();
    let successfulPayments = 0;

    for (let step = 0; step < 2000; step++) {
      const user = pick(users);
      const action = random();
      try {
        if (action < 0.35) {
          // Hold 1-3 random distinct seats.
          const wanted = new Set(Array.from({ length: 1 + Math.floor(random() * 3) }, () => pick(allSeatIds)));
          holdIds.push(store.holdSeats(user, [...wanted]).id);
        } else if (action < 0.45) {
          holdIds.push(store.holdBestSeats(user, 1 + Math.floor(random() * 3)).id);
        } else if (action < 0.7) {
          // Usually the owner pays; sometimes a stranger tries (must fail).
          const holdId = pick(holdIds);
          const owner = holdId && store.getHold(holdId).userId;
          const paid = store.pay(holdId, random() < 0.8 ? owner : user, random() < 0.1 ? 'tok_fail' : 'tok_ok');
          successfulPayments++;
          for (const id of paid.seatIds) soldEver.add(id);
        } else if (action < 0.8) {
          const holdId = pick(holdIds);
          store.release(holdId, holdId && store.getHold(holdId).userId);
        } else {
          time += Math.floor(random() * 600); // time passes; some holds expire
        }
      } catch (err) {
        if (!(err instanceof BookingError)) throw err; // only expected business errors are OK
      }

      store.checkInvariants(); // throws if any rule is broken
      const seatsNow = store.listSeats();
      for (const id of soldEver) expect(seatsNow.find((s) => s.id === id).status).toBe('sold');
    }

    // The run must actually have exercised the interesting paths.
    expect(successfulPayments).toBeGreaterThan(0);
    expect(store.getStats().holdsExpired).toBeGreaterThan(0);
    expect(store.getStats().holdConflicts).toBeGreaterThan(0);
  });
});
