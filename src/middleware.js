// Two small pieces of Express middleware that protect the write endpoints.

import { BookingError } from './booking.js';

// ---------- rate limiting (token bucket) ----------
// Each client has a bucket of `capacity` tokens. Every request costs one
// token; tokens refill at `refillPerSecond`. An empty bucket means 429.
// This allows short bursts (clicking quickly) but stops bots hammering us.
export function rateLimit({ capacity = 10, refillPerSecond = 1, keyOf, now = Date.now, onLimit = () => {} }) {
  const buckets = new Map(); // clientKey -> { tokens, updatedAt }

  // Tokens a bucket has right now, after refilling for the time that passed.
  const tokensNow = (bucket, t) => Math.min(capacity, bucket.tokens + ((t - bucket.updatedAt) / 1000) * refillPerSecond);

  function middleware(req, res, next) {
    const t = now();
    const key = keyOf(req);
    const bucket = buckets.get(key) ?? { tokens: capacity, updatedAt: t };
    bucket.tokens = tokensNow(bucket, t);
    bucket.updatedAt = t;
    buckets.set(key, bucket);

    if (bucket.tokens < 1) {
      onLimit();
      const retryAfter = Math.ceil((1 - bucket.tokens) / refillPerSecond);
      res.set('Retry-After', String(retryAfter)); // standard header: seconds to wait
      return next(new BookingError(429, 'RATE_LIMITED', `Too many requests. Try again in ${retryAfter}s.`));
    }
    bucket.tokens -= 1;
    next();
  }

  // Forget clients whose bucket is full again (they have been quiet), so memory stays small.
  middleware.sweep = () => {
    const t = now();
    for (const [key, bucket] of buckets) if (tokensNow(bucket, t) >= capacity) buckets.delete(key);
  };
  return middleware;
}

// ---------- idempotency keys ----------
// Under heavy load, clients time out and retry. A retried "pay" must not
// charge twice, and a retried "hold" must not fail with "you already have
// a hold". The client sends a unique `Idempotency-Key` header; we remember
// the response for that key and replay it for any retry.
export function idempotency({ ttlMs = 10 * 60_000, now = Date.now } = {}) {
  const saved = new Map(); // "METHOD url key" -> { fingerprint, status, body, savedAt }

  function middleware(req, res, next) {
    const key = req.get('Idempotency-Key');
    if (key === undefined) return next(); // header is optional

    if (!/^[\w-]{1,100}$/.test(key)) {
      return next(new BookingError(400, 'VALIDATION_ERROR', 'Idempotency-Key must be 1-100 letters, digits, "-" or "_".'));
    }

    const cacheKey = `${req.method} ${req.originalUrl} ${key}`;
    const fingerprint = JSON.stringify(req.body ?? {});
    const hit = saved.get(cacheKey);

    if (hit && now() - hit.savedAt < ttlMs) {
      // Same key but a different request: almost certainly a client bug.
      if (hit.fingerprint !== fingerprint) {
        return next(new BookingError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body.'));
      }
      res.set('Idempotent-Replayed', 'true');
      return res.status(hit.status).json(hit.body); // replay; the handler does NOT run again
    }

    // First time: let the handler run, and save whatever it answers.
    // (5xx is not saved, so a retry after a server error really retries.)
    const originalJson = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode < 500) saved.set(cacheKey, { fingerprint, status: res.statusCode, body, savedAt: now() });
      return originalJson(body);
    };
    next();
  }

  middleware.sweep = () => {
    const t = now();
    for (const [key, entry] of saved) if (t - entry.savedAt >= ttlMs) saved.delete(key);
  };
  return middleware;
}
