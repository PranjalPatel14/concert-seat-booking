// Entry point: read config from environment variables and start the HTTP server.

import { createApp } from './app.js';

// Read a positive integer from an env var, or fall back to a default.
function intFromEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

const PORT = intFromEnv('PORT', 3000);
const HOLD_SECONDS = intFromEnv('HOLD_SECONDS', 60); // short for the demo
const ROWS = Math.min(intFromEnv('ROWS', 8), 26);    // rows are letters A-Z
const SEATS_PER_ROW = intFromEnv('SEATS_PER_ROW', 14);

const app = createApp({ rows: ROWS, seatsPerRow: SEATS_PER_ROW, holdMs: HOLD_SECONDS * 1000 });

// Background sweeper: every second, free seats whose hold has expired and
// drop old rate-limit / idempotency data. (Requests also check expiry
// themselves, so this is only cleanup.)
setInterval(() => app.locals.sweep(), 1000).unref();

app.listen(PORT, () => {
  console.log(`Seat booking running on http://localhost:${PORT}`);
  console.log(`${ROWS} rows x ${SEATS_PER_ROW} seats, holds last ${HOLD_SECONDS}s`);
});
