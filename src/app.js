// Express layer: input validation, routes, live updates, and turning errors
// into JSON + status codes. All the booking rules live in booking.js.

import express from 'express';
import { fileURLToPath } from 'node:url';
import { createBookingStore, BookingError, MAX_SEATS_PER_HOLD, TIERS } from './booking.js';
import { rateLimit, idempotency } from './middleware.js';

const publicDir = fileURLToPath(new URL('../public', import.meta.url));

// ---------- validation helpers (throw 400 on bad input) ----------

function badRequest(message) {
  return new BookingError(400, 'VALIDATION_ERROR', message);
}

function requireUserId(value) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 64) {
    throw badRequest('userId is required and must be a non-empty string (max 64 characters).');
  }
  return value.trim();
}

function requireSeatIds(seatIds) {
  if (!Array.isArray(seatIds) || seatIds.length === 0) {
    throw badRequest('Send seatIds (a non-empty array, e.g. ["A1", "A2"]) or count (for best available seats).');
  }
  if (seatIds.length > MAX_SEATS_PER_HOLD) {
    throw badRequest(`You can hold at most ${MAX_SEATS_PER_HOLD} seats at once.`);
  }
  if (!seatIds.every((id) => typeof id === 'string' && id.trim() !== '')) {
    throw badRequest('Every seatId must be a non-empty string.');
  }
  const normalized = seatIds.map((id) => id.trim().toUpperCase()); // "a1" -> "A1"
  if (new Set(normalized).size !== normalized.length) {
    throw badRequest('seatIds must not contain duplicates.');
  }
  return normalized;
}

function requireCount(count) {
  if (!Number.isInteger(count) || count < 1 || count > MAX_SEATS_PER_HOLD) {
    throw badRequest(`count must be a whole number from 1 to ${MAX_SEATS_PER_HOLD}.`);
  }
  return count;
}

// tier is optional; if given it must be one of the known tiers.
function optionalTier(tier) {
  if (tier === undefined || tier === null || tier === '') return undefined;
  const names = TIERS.map((t) => t.name);
  if (!names.includes(tier)) throw badRequest(`tier must be one of: ${names.join(', ')}.`);
  return tier;
}

// ---------- the app ----------

// Options: { rows, seatsPerRow, holdMs, now, rateLimit }.
// Tests pass a fake `now` so they can "fast-forward" time.
// rateLimit: { capacity, refillPerSecond }, or false to turn it off.
export function createApp(options = {}) {
  const holdMs = options.holdMs ?? 60_000;
  const now = options.now ?? Date.now;
  const store = createBookingStore({ ...options, holdMs, now });
  const app = express();
  const startedAt = now();

  // Protection for the write endpoints (see middleware.js).
  let rateLimited = 0;
  const limiter = options.rateLimit === false
    ? Object.assign((req, res, next) => next(), { sweep() {} })
    : rateLimit({
      ...options.rateLimit,
      now,
      // Limit per user; requests without a userId are limited per IP address.
      keyOf: (req) => (typeof req.body?.userId === 'string' ? `user:${req.body.userId}` : `ip:${req.ip}`),
      onLimit: () => rateLimited++,
    });
  const idempotent = idempotency({ now });

  app.use(express.json({ limit: '10kb' }));
  app.use(express.static(publicDir)); // the seat-map website at "/"

  // Seats plus a count of each status, used by GET /seats and live updates.
  function seatsPayload() {
    const seats = store.listSeats();
    const summary = { available: 0, held: 0, sold: 0 };
    for (const seat of seats) summary[seat.status]++;
    return { seats, summary, stats: statsPayload() };
  }

  // Business + operational counters.
  function statsPayload() {
    return { ...store.getStats(), rateLimited, uptimeSeconds: Math.round((now() - startedAt) / 1000) };
  }

  // Static settings the website needs.
  app.get('/config', (req, res) => {
    res.json({ holdSeconds: holdMs / 1000, maxSeatsPerHold: MAX_SEATS_PER_HOLD, tiers: TIERS });
  });

  // See all seats and their status.
  app.get('/seats', (req, res) => {
    res.json(seatsPayload());
  });

  // Counters: revenue, conflicts, expiries, rate-limited requests...
  app.get('/stats', (req, res) => {
    const { summary } = seatsPayload();
    res.json({ seats: summary, ...statsPayload() });
  });

  // Hold seats: either exact { seatIds } or best available { count, tier? }.
  app.post('/holds', limiter, idempotent, (req, res) => {
    const userId = requireUserId(req.body?.userId);
    const { seatIds, count, tier } = req.body;
    let hold;
    if (count !== undefined) {
      if (seatIds !== undefined) throw badRequest('Send either seatIds or count, not both.');
      hold = store.holdBestSeats(userId, requireCount(count), optionalTier(tier));
    } else {
      hold = store.holdSeats(userId, requireSeatIds(seatIds));
    }
    res.status(201).json({ hold });
  });

  // Look at a hold (status, seconds left).
  app.get('/holds/:holdId', (req, res) => {
    res.json({ hold: store.getHold(req.params.holdId) });
  });

  // Pay for a hold (simulated payment).
  app.post('/holds/:holdId/pay', limiter, idempotent, (req, res) => {
    const userId = requireUserId(req.body?.userId);
    res.json({ hold: store.pay(req.params.holdId, userId, req.body.paymentToken) });
  });

  // Release a hold early.
  app.delete('/holds/:holdId', limiter, (req, res) => {
    const userId = requireUserId(req.body?.userId);
    res.json({ hold: store.release(req.params.holdId, userId) });
  });

  // A user's holds and tickets, newest first.
  app.get('/users/:userId/holds', (req, res) => {
    res.json({ holds: store.listUserHolds(requireUserId(req.params.userId)) });
  });

  // ---------- live updates (Server-Sent Events) ----------
  // The browser keeps one connection open to GET /events. Whenever a seat
  // changes, we push the new seat list to every connected browser, so
  // nobody has to poll.
  const clients = new Set();
  const send = (res, data) => res.write(`data: ${JSON.stringify(data)}\n\n`);

  app.get('/events', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    clients.add(res);
    send(res, seatsPayload()); // current state straight away
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000); // keeps proxies from closing it
    req.on('close', () => {
      clearInterval(ping);
      clients.delete(res);
    });
  });

  // Many changes can happen in one moment (e.g. 25 people racing for a seat).
  // Batch them: send at most one update per turn of the event loop.
  let broadcastQueued = false;
  store.events.on('change', () => {
    if (broadcastQueued || clients.size === 0) return;
    broadcastQueued = true;
    setImmediate(() => {
      broadcastQueued = false;
      const payload = seatsPayload();
      for (const client of clients) send(client, payload);
    });
  });

  // ---------- errors ----------

  // Unknown route.
  app.use((req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.path}.` } });
  });

  // Error handler: every error becomes { error: { code, message } } with the right status.
  // (Express needs all 4 arguments here to recognise this as an error handler.)
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof BookingError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.details } });
    }
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: { code: 'INVALID_JSON', message: 'Request body is not valid JSON.' } });
    }
    console.error(err);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong.' } });
  });

  app.locals.store = store;
  // Called every second by server.js: expire holds, forget old rate-limit
  // buckets and old idempotency keys.
  app.locals.sweep = () => {
    store.sweep();
    limiter.sweep();
    idempotent.sweep();
  };
  return app;
}
