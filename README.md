# SeatRush: Concert Seat Booking

A small booking service for one concert, with a live seat-map website.
- You can see which seats are free, hold up to 6 seats for a few minutes (or let the server pick the best seats together), and pay for them (payment is simulated).
- If you don't pay in time, the hold expires and the seats go back on sale.
- A seat is never sold to two people, and nobody pays for a seat they don't get.

**Stack:** Node.js + Express 5, in-memory storage, Server-Sent Events for live updates, Vitest + Supertest for tests, and a plain HTML/CSS/JS front end (no build step).

## Highlights

| Feature | Why it matters for a ticket rush |
|---|---|
| All-or-nothing holds, checked and set in one synchronous step | A seat can never be held or sold twice |
| Holds expire on their own (lazy expiry plus a sweeper) | Unpaid seats go back on sale on time |
| One active hold per user, max 6 seats | One person can't block lots of seats |
| **Best available** (`count` + optional `tier`) | Adjacent seats chosen by the server, so fewer people fight over the same seat |
| **Idempotency keys** on hold and pay | A retry after a timeout never charges twice |
| **Rate limiting** (token bucket, `429` + `Retry-After`) | Bots can't hammer the API |
| **`GET /stats`** metrics and a box-office panel | Revenue, conflicts, expiries and rate-limit hits are visible |
| Live updates over SSE | Every browser sees seat changes immediately, with no polling |
| **Self-check of the rules** plus a randomized test with 16,000 operations | Shows that no sequence of actions breaks the rules |
| **Load test**: thousands of users over real HTTP | Shows that no double booking happens under real concurrency |
| Dockerfile and GitHub Actions CI | Easy to run and checked automatically |

## Setup and run

Requires Node.js 18 or newer.

```bash
npm install
npm start                    # open http://localhost:3000
npm test                     # 55 automated tests
npm run loadtest             # 5000 virtual users race for 200 seats, then verify
```

Configuration (environment variables, all optional):

| Variable        | Default | Meaning                                  |
|-----------------|---------|------------------------------------------|
| `PORT`          | `3000`  | HTTP port                                |
| `HOLD_SECONDS`  | `60`    | How long a hold lasts before it expires  |
| `ROWS`          | `8`     | Number of rows (A–Z, max 26)             |
| `SEATS_PER_ROW` | `14`    | Seats in each row                        |

```bash
HOLD_SECONDS=15 npm start                          # very short hold for a demo
docker build -t seatrush . && docker run -p 3000:3000 -e HOLD_SECONDS=30 seatrush
```

## The website

Open `http://localhost:3000`.
- **Seat map.** Seats are coloured by price tier: VIP $150, Premium $90, Standard $50. Seats held by others are striped, sold seats are dark, and your own hold glows blue.
- **Two ways to choose.** Click seats on the map, or use **Best available**: pick how many seats and, optionally, a tier.
- **Checkout.** A countdown bar shows the time left. Pay with a simulated card (one approves, one declines) or release the seats.
- **Live updates.** When anyone holds, buys or releases a seat, or a hold expires, every open browser updates within a moment. The "● Live" badge shows whether the connection is up. If someone takes a seat you had selected, you get a notification.
- **My tickets.** Lists your paid seats. Your name is saved in the browser, so reloading restores your hold and tickets. Change the name to act as another user, for example in a second window.
- **Box office.** Live revenue, holds, payments, conflicts (409), expired holds, declined cards and rate-limited requests.
- **Concurrency demo.** "Simulate rush" sends 25 holds at once from 25 bots for one seat, and shows that exactly one wins.
- **Idempotency keys.** Every hold or payment the page sends carries a fresh `Idempotency-Key`.

## Project structure

```
src/booking.js            booking rules: seats, tiers, holds, best available, expiry,
                          payment, metrics, self-check of the rules (no Express)
src/middleware.js         rate limiting (token bucket) and idempotency keys
src/app.js                Express routes, input validation, live updates, error → HTTP status
src/server.js             reads env config, starts the server and the sweeper
public/                   website (index.html, styles.css, app.js)
tests/booking.test.js     core rules: races, expiry, payment, validation
tests/features.test.js    best available, idempotency, rate limiting, stats
tests/invariants.test.js  randomized test: 8 seeds x 2000 random operations
scripts/load-test.js      HTTP load test that verifies no double booking
Dockerfile, .github/workflows/ci.yml
```

## API

All request and response bodies are JSON. Errors always look like this:

```json
{ "error": { "code": "SEAT_UNAVAILABLE", "message": "Seat(s) not available: A2.", "seatIds": ["A2"] } }
```

| Method | Path | Purpose |
|---|---|---|
| GET | `/config` | Hold time, max seats per hold, price tiers |
| GET | `/seats` | Every seat plus status counts |
| GET | `/events` | Live seat updates (Server-Sent Events) |
| GET | `/stats` | Business and operational counters |
| POST | `/holds` | Hold exact seats, or the best available ones |
| GET | `/holds/:holdId` | One hold, with its status and time left |
| POST | `/holds/:holdId/pay` | Simulated payment |
| DELETE | `/holds/:holdId` | Release a hold early |
| GET | `/users/:userId/holds` | A user's holds and tickets, newest first |

### `GET /seats`
```json
{ "seats": [ { "id": "A1", "row": "A", "number": 1, "tier": "VIP", "price": 150, "status": "available" } ],
  "summary": { "available": 110, "held": 2, "sold": 0 },
  "stats": { "...": "same counters as GET /stats" } }
```
`GET /events` sends this same body straight away, and again whenever any seat changes.

### `POST /holds`
Each user can have only **one active hold**. Send **either** exact seats **or** a count:
```json
{ "userId": "alice", "seatIds": ["A1", "A2"] }          // exact seats, all or nothing
{ "userId": "alice", "count": 2, "tier": "VIP" }        // best available (tier is optional)
```
"Best available" means the front-most row that has `count` free seats next to each other, choosing the block closest to the centre of that row. Finding the seats and holding them happen in one synchronous step, so nobody can take them in between.
```json
// 201 response
{ "hold": { "id": "b6e1…", "userId": "alice", "seatIds": ["A7","A8"], "total": 300, "status": "active",
            "expiresAt": "2026-12-14T10:01:00.000Z", "secondsLeft": 60 } }
```
| Status | When |
|---|---|
| 201 | Seats held |
| 400 `VALIDATION_ERROR` | Bad `userId`; bad `seatIds` (empty, duplicate, not strings, more than 6); bad `count` (not 1–6) or an unknown `tier`; both `seatIds` and `count` sent |
| 404 `SEAT_NOT_FOUND` | A seat id doesn't exist |
| 409 `SEAT_UNAVAILABLE` | At least one seat is already held or sold (the response lists which ones) |
| 409 `NO_SEATS_AVAILABLE` | No block of `count` adjacent free seats (in that tier) |
| 409 `ACTIVE_HOLD_EXISTS` | This user already has an active hold (the response includes its `holdId`) |
| 422 `IDEMPOTENCY_KEY_REUSED` | The same `Idempotency-Key` was sent with a different body |
| 429 `RATE_LIMITED` | Too many requests from this user; wait `Retry-After` seconds |

### `POST /holds/:holdId/pay`
```json
{ "userId": "alice" }                              // normal payment
{ "userId": "alice", "paymentToken": "tok_fail" }  // simulate a declined card
```
| Status | When |
|---|---|
| 200 | Paid; the hold's `status` is `paid` and its seats are `sold` |
| 400 `VALIDATION_ERROR` | `userId` is missing |
| 402 `PAYMENT_DECLINED` | Simulated decline. The hold stays active, so you can retry |
| 403 `NOT_YOUR_HOLD` | The hold belongs to another user |
| 404 `HOLD_NOT_FOUND` | The hold doesn't exist |
| 409 `ALREADY_PAID` / `HOLD_RELEASED` | The hold is already paid for, or was released |
| 410 `HOLD_EXPIRED` | The hold ran out of time; its seats are back on sale |
| 422 / 429 | As for `POST /holds` |

### `DELETE /holds/:holdId`
Body `{ "userId": "alice" }`. Gives the seats back early. Returns 200, or 403, 404, 409 if the hold isn't active, or 429.

### `GET /stats`
```json
{ "seats": { "available": 104, "held": 2, "sold": 6 },
  "holdsCreated": 9, "holdConflicts": 24, "holdsExpired": 2, "holdsReleased": 1,
  "paymentsSucceeded": 3, "paymentsDeclined": 1, "revenue": 780, "rateLimited": 0, "uptimeSeconds": 312 }
```

### Idempotency keys (optional header on `POST /holds` and `POST /holds/:id/pay`)
Send `Idempotency-Key: <unique id, e.g. a UUID>`.
- If the same request is sent again with the same key (for example a retry after a timeout), the server **replays the first response** and does not run the action again. The response carries `Idempotent-Replayed: true`.
- So a retried payment can never charge twice.
- Keys are remembered for 10 minutes.
- Server errors (5xx) are not remembered, so a retry after a server error really does retry.

### Rate limiting
Holds, payments and releases are limited per user with a **token bucket**: a burst of 10 requests is allowed, then the bucket refills at 1 request per second. Requests without a `userId` are limited per IP address. Going over the limit returns `429` with a `Retry-After` header.

### Try it with curl
```bash
curl localhost:3000/seats
curl -X POST localhost:3000/holds -H 'Content-Type: application/json' \
     -d '{"userId":"alice","count":2,"tier":"VIP"}'
curl -X POST localhost:3000/holds/<holdId>/pay -H 'Content-Type: application/json' \
     -H 'Idempotency-Key: pay-1' -d '{"userId":"alice"}'      # run it twice: charged once
curl localhost:3000/stats
curl -N localhost:3000/events                                  # watch live updates
```

## How correctness is guaranteed (in this version)

- **No double booking.** Node runs JavaScript on one thread. `holdSeats()`, `holdBestSeats()` and `pay()` contain no `await`, so each one runs from start to finish without another request running partway through. `holdSeats()` first checks that **every** seat is free. Only then does it mark them all held. If any seat is taken, nothing changes.
- **Expiry is checked on every access ("lazy expiry").** Before a seat or hold is used, its `expiresAt` is compared with the current time. If the time is up, the seats are freed right then. So an expired hold can never block a seat or be paid for, even if no timer has run. A sweeper also runs every second. It isn't needed for correctness: it makes expiry show up straight away in the live updates.
- **No paying for seats you don't get.** `pay()` checks ownership, expiry and status **before** the simulated charge, and marks the seats `sold` in the same synchronous step. Idempotency keys mean retries don't pay twice.
- **The rules check themselves.** `checkInvariants()` checks that:
  - no seat belongs to two paid holds,
  - every sold seat belongs to exactly one paid hold for the same buyer,
  - every held seat belongs to an active hold,
  - no user has more than one active hold.

  The randomized test runs 2,000 random operations (holds, best-available, payments by owners and by strangers, declined cards, releases, time passing) for each of 8 seeds, and calls this check **after every step**. It also checks that a sold seat never becomes unsold. The seeds are fixed, so any failure can be reproduced.
- **The tests can fail.** As a check, the availability test was deliberately broken. 12 tests failed, including every randomized run.
- **The server decides, the browser only shows.** The website's countdown is for display only. When it reaches zero, the page asks the server whether the hold really expired.
- **Testable time.** The store and middleware take a `now()` function. Tests pass a fake clock and move it forward, so expiry and rate-limit tests run instantly.

### Load test results

`npm run loadtest` starts the server and sends 5,000 virtual users at 200 seats, with 200 requests in flight at once.
- Half the users ask for best available. The other half pick exact seats in the front 3 rows.
- 80% of users who get a hold then pay.
- At the end it checks three things: no seat id was paid for twice, the seats clients paid for match the server's sold count, and `checkInvariants()` passes.

Example run on a laptop, with the server in its own process (`TARGET=http://localhost:3000 npm run loadtest` against `ROWS=10 SEATS_PER_ROW=20 npm start`):

```
Requests: 5069 in 2.63s  (1927 req/s)
Latency:  p50 90 ms   p95 250 ms   p99 314 ms      (200 in flight)
Seats paid for by clients: 157  (unique: 157)
✅ PASS: no seat was sold twice, and every paid seat is sold on the server.
```

When run in a single process (the default), the load generator and the server share one CPU thread. That roughly halves throughput and inflates tail latency, so use `TARGET` for performance numbers. The correctness checks are the same either way.

### Limits of this demo
- Data is lost on restart.
- It runs as a single process for a single show.
- `userId` is trusted from the request body (there's no real login). That means anyone can read anyone's hold list, and the rate limit could be dodged by changing `userId`.
- The box-office panel is shown to everyone; in a real system it would be an admin page.

## Design note: 50,000 seats, 500,000 people in the first 10 minutes

- **Start from the numbers: the crowd is the problem, not the bookings.** 50,000 seats at about 3 tickets per order is about 17,000 orders. Selling out in 10 minutes means about 30 orders a second. Even with 10 failed attempts per order, that's only about 300 hold writes a second, which one database handles easily. But 500,000 people refreshing every few seconds is about 100,000 requests a second. So put a **virtual waiting room** at the CDN/edge. When sales open, everyone already waiting gets a random queue position, so refreshing gives no advantage. About 10,000 shoppers are let in at a time, each with a signed, 10-minute entry token. The website and the stadium map are static files served from the CDN, so the booking servers only ever see admitted shoppers.
- **Holds are one atomic, all-or-nothing write in a shared store.** Run many stateless API servers behind a load balancer, started *before* the sale (automatic scaling is too slow for a spike that comes in seconds). A hold is one atomic operation that checks every requested seat is free and marks them all held. In Redis that's a Lua script per section. In PostgreSQL it's `UPDATE seats SET status='held', hold_id=$1, expires_at=now()+'8 min' WHERE seat_id = ANY($2) AND (status='available' OR expires_at < now()) RETURNING seat_id`, rolled back if fewer rows come back than were requested. A unique constraint on `(show_id, seat_id)` in the tickets table is the last safety net: the database itself refuses a second sale.
- **Expire holds with a timestamp, not a timer.** Each hold stores `expires_at` (or uses a Redis TTL), and the claim query itself treats an expired hold as free, as in the `WHERE` above. So unpaid seats come back on time even if a background job is slow or crashes. A cleanup job only tidies up and publishes "seat freed" events.
- **Split by section to cut conflicts and data.** Divide the venue into sections of about 500 seats and spread them across database or Redis shards, so busy sections don't slow down quiet ones. The first screen shows only counts per section ("North Upper, ₹2,500: 320 left"), cached for 1–2 seconds at the CDN. Opening a section loads only its seats, and live updates send only the seats that changed, never the whole venue. At peak, default to **best available**: the user picks a section and a quantity and the server picks adjacent seats, so most people never fight over one exact seat.
- **Payment must be safe, idempotent and never charge for a lost seat.** When the user clicks Pay, the hold moves to `payment_pending` and its expiry is extended, because UPI and card payments can take a minute or two. Every payment request carries an idempotency key, stored in Redis, so double clicks and retries charge only once. Seats become `sold` only when the gateway's webhook confirms *and* the hold still owns them. Otherwise the payment is refunded automatically. A reconciliation job compares payments with tickets afterwards. Ticket QR codes, SMS and email are sent from a queue, after the sale is committed.
- **Stop bots, test before sale day, and watch it live.** Require login with a phone OTP, allow at most 4–6 tickets per account, rate-limit per account and per IP at the gateway, and put a CAPTCHA at the waiting room. Load-test at 2–3× the expected peak beforehand (`scripts/load-test.js` is the small version of this). On the day, watch hold success rate, 409 rate, payment failures, p99 latency and how fast the queue empties. The main safety valve is simple: **let fewer people in from the waiting room**, so the site gets slower but never falls over.

### The design note in simple words

**1. Count first: the crowd is the problem, not the booking.**
50,000 seats, and most people buy about 3 tickets, so only about 17,000 people actually buy. That's about 30 bookings a second, which a computer finds easy. But 5 lakh people pressing refresh again and again is what crashes websites. So the real job is controlling the crowd.
*Like a cinema hall with 500 seats and 5,000 people outside: selling 500 tickets is easy; stopping 5,000 people from pushing through the door at once is the hard part.*

**2. Waiting room: let people in a few at a time.**
Everyone waits on a simple "please wait, you are #45,000" page, which is very cheap to show to lakhs of people. When the sale starts, everyone gets a random number in the queue, so pressing refresh again and again doesn't help. Only about 10,000 people are let inside at a time, each with a 10-minute entry pass.
*Like a security guard at the mall door letting in 50 people at a time.*

**3. Hold seats in one step, so two people never get the same seat.**
Many servers work together and share one central record of seats (Redis or a database). Holding seats is one single step: "Are all these seats free? Then mark them mine." Nobody can squeeze in between the check and the marking. The database also has a final rule, one seat, one ticket, so even if there's a bug somewhere, it refuses to sell a seat twice.
*Like a shopkeeper who checks the shelf and hands you the item in one move, so nobody can grab it in between.*

**4. Each hold has a deadline written on it.**
Every hold says "valid until 12:08". Whenever anyone looks at a seat, the system first checks whether that time has passed, and if it has, the seat is free. So seats come back on time even if some cleanup program stops working.
*Like a parking ticket with an expiry time printed on it: once the time has passed, the space is free again, whether or not anyone comes to check.*

**5. Split the stadium into sections.**
Don't show all 50,000 seats at once; that's too heavy to send. First show only a summary ("North Stand: 320 seats left, ₹2,500"). When someone opens a section, load only that section's seats. At the busiest time, use "best available": the user just says "3 seats in North Stand" and the system picks them, so fewer people fight over the same exact seat.
*Like a restaurant where the waiter assigns your table instead of 100 people running for the window seat.*

**6. Payment safety and protection.**
- **Payment:** when you click Pay, your seats are kept for a bit longer, because UPI payments take time. If you click Pay twice by mistake, you're charged only once. If money is taken but the seat was lost (very rare), you get an automatic refund.
- **Protection:** login with an OTP, a maximum of 4–6 tickets per person, blocking people who send too many requests, and a CAPTCHA to stop bots.
- **Testing and monitoring:** test the system with fake heavy traffic before sale day. On sale day, watch the dashboards, and if the system gets overloaded, let fewer people in from the waiting room: it gets slower, but it doesn't crash.

**In one line:** control the crowd with a waiting room, hold seats in one safe step, give every hold a deadline, split the stadium into sections, and make payment safe so nobody is charged for a seat they didn't get.
