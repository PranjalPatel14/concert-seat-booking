// SeatRush front end: plain JavaScript, no framework, no build step.
// The server is the source of truth; this page only shows its state and
// sends requests. Live seat updates arrive over Server-Sent Events (/events).

const $ = (id) => document.getElementById(id);

// Everything the page knows, in one place.
const state = {
  config: { holdSeconds: 60, maxSeatsPerHold: 6, tiers: [] },
  seats: [],              // latest seat list from the server
  summary: null,          // { available, held, sold }
  stats: null,            // counters from the server (revenue, conflicts...)
  selected: new Set(),    // seat ids the user clicked (not held yet)
  requesting: new Set(),  // seat ids in a hold request that is in flight
  hold: null,             // the user's active hold, if any
  deadline: 0,            // browser time (ms) when that hold expires
  tickets: [],            // paid holds
};

// ---------- small helpers ----------

const money = (n) => `$${n}`;
const userId = () => $('userId').value.trim();
const seatById = (id) => state.seats.find((s) => s.id === id);

// Create an element safely (textContent, never innerHTML with user data).
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function toast(message, kind = 'info') {
  const node = el('div', `toast ${kind}`, message);
  $('toasts').append(node);
  setTimeout(() => node.remove(), 4500);
}

// Send JSON to the API and return { ok, status, body }.
async function api(method, path, body, headers = {}) {
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body && JSON.stringify(body),
  });
  if (method !== 'GET') refreshStatsSoon();
  return { ok: res.ok, status: res.status, body: await res.json() };
}

// ---------- rendering ----------

// A fresh Idempotency-Key per user action: if the browser retries the same
// request, the server replays the first answer instead of doing it twice.
// (crypto.randomUUID needs localhost or HTTPS; fall back to a random string.)
const idempotencyKey = () => ({
  'Idempotency-Key': crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`,
});

// Declined cards and lost races don't change any seat, so no live update is
// pushed for them. Re-read the counters shortly after any action instead
// (debounced: 25 requests at once cause one refresh, not 25).
let statsTimer;
function refreshStatsSoon() {
  clearTimeout(statsTimer);
  statsTimer = setTimeout(async () => {
    state.stats = (await api('GET', '/stats')).body;
    renderBoxOffice();
  }, 300);
}

function render() {
  renderStats();
  renderBoxOffice();
  renderMap();
  renderSelection();
  renderHold();
  renderTickets();
}

function renderStats() {
  const stats = $('stats');
  stats.replaceChildren();
  if (!state.summary) return;
  for (const [label, key] of [['Available', 'available'], ['Held', 'held'], ['Sold', 'sold']]) {
    const chip = el('span', 'chip', `${label} `);
    chip.append(el('b', '', state.summary[key]));
    stats.append(chip);
  }
}

function renderBoxOffice() {
  const box = $('boxOffice');
  box.replaceChildren();
  if (!state.stats) return;
  const s = state.stats;
  const items = [
    ['Revenue', money(s.revenue), 'wide'],
    ['Holds', s.holdsCreated], ['Payments', s.paymentsSucceeded],
    ['Conflicts (409)', s.holdConflicts], ['Expired holds', s.holdsExpired],
    ['Declined cards', s.paymentsDeclined], ['Rate limited', s.rateLimited],
  ];
  for (const [label, value, cls] of items) {
    const item = el('div', cls);
    item.append(el('dt', '', label), el('dd', '', value));
    box.append(item);
  }
}

function renderMap() {
  const heldByMe = new Set(state.hold ? state.hold.seatIds : []);
  const boughtByMe = new Set(state.tickets.flatMap((t) => t.seatIds));

  // Group seats into rows: { A: [...], B: [...] }
  const rows = {};
  for (const seat of state.seats) (rows[seat.row] ||= []).push(seat);

  const map = $('seatMap');
  map.replaceChildren();
  for (const [row, seats] of Object.entries(rows)) {
    const rowEl = el('div', 'row');
    rowEl.append(el('span', 'row-label', row));
    seats.forEach((seat, i) => {
      if (i === Math.floor(seats.length / 2)) rowEl.append(el('span', 'aisle')); // centre aisle

      const btn = el('button', `seat ${seat.status} tier-${seat.tier}`, seat.number);
      if (state.selected.has(seat.id)) btn.classList.add('selected');
      if (seat.status === 'held' && heldByMe.has(seat.id)) btn.classList.add('mine');
      if (seat.status === 'sold' && boughtByMe.has(seat.id)) btn.classList.add('mine-sold');
      btn.title = `${seat.id} · ${seat.tier} · ${money(seat.price)} · ${seat.status}`;
      btn.disabled = seat.status !== 'available';
      btn.onclick = () => toggleSeat(seat.id);
      rowEl.append(btn);
    });
    rowEl.append(el('span', 'row-label', row));
    map.append(rowEl);
  }
}

function renderLegend() {
  const legend = $('legend');
  legend.replaceChildren();
  const items = [
    ...state.config.tiers.map((t) => [`${t.name} ${money(t.price)}`, `var(--${t.name.toLowerCase()})`]),
    ['Selected', '#fff'], ['Your hold', 'var(--mine)'], ['Held by others', '#3a3f5c'], ['Sold', '#23263a'],
  ];
  for (const [label, color] of items) {
    const item = el('span');
    const swatch = el('i');
    swatch.style.background = color;
    item.append(swatch, label);
    legend.append(item);
  }
}

// A list of seats with tier tag and price.
function fillSeatList(list, seatIds) {
  list.replaceChildren();
  for (const id of seatIds) {
    const seat = seatById(id);
    const li = el('li');
    const name = el('span', '', `Row ${seat.row}, Seat ${seat.number}`);
    name.append(el('span', `tag tier-${seat.tier}`, seat.tier));
    li.append(name, el('span', '', money(seat.price)));
    list.append(li);
  }
}

function renderSelection() {
  const ids = [...state.selected];
  fillSeatList($('selectionList'), ids);
  $('selectionEmpty').classList.toggle('hidden', ids.length > 0);
  $('selectionTotal').textContent = money(ids.reduce((sum, id) => sum + seatById(id).price, 0));
  $('holdBtn').disabled = ids.length === 0 || !!state.hold;
  $('holdBtn').textContent = ids.length ? `Hold ${ids.length} seat${ids.length > 1 ? 's' : ''}` : 'Hold seats';
  $('holdHint').textContent = state.hold
    ? 'You already have seats on hold. Pay or release them first.'
    : `Up to ${state.config.maxSeatsPerHold} seats. They are held for ${state.config.holdSeconds}s while you pay.`;
}

function renderHold() {
  $('payCard').classList.toggle('hidden', !state.hold);
  if (!state.hold) return;
  fillSeatList($('holdList'), state.hold.seatIds);
  $('holdTotal').textContent = money(state.hold.total);
  renderTimer();
}

// Called often: only updates the countdown bar and text.
function renderTimer() {
  if (!state.hold) return;
  const msLeft = Math.max(0, state.deadline - Date.now());
  const fraction = msLeft / (state.config.holdSeconds * 1000);
  const bar = $('timerBar');
  bar.style.width = `${fraction * 100}%`;
  bar.className = `timer-bar ${fraction < 0.2 ? 'danger' : fraction < 0.5 ? 'warn' : ''}`;
  const s = Math.ceil(msLeft / 1000);
  $('timerText').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function renderTickets() {
  const list = $('tickets');
  list.replaceChildren();
  $('ticketsEmpty').classList.toggle('hidden', state.tickets.length > 0);
  for (const t of state.tickets) {
    const li = el('li', 'ticket');
    li.append(el('strong', '', t.seatIds.join(', ')), el('span', 'muted', `Paid ${money(t.total)} · ${new Date(t.paidAt).toLocaleTimeString()}`));
    list.append(li);
  }
}

// ---------- user actions ----------

function toggleSeat(id) {
  if (state.hold) return toast('Pay for or release your current hold first.', 'error');
  if (state.selected.has(id)) state.selected.delete(id);
  else if (state.selected.size >= state.config.maxSeatsPerHold) return toast(`You can pick at most ${state.config.maxSeatsPerHold} seats.`, 'error');
  else state.selected.add(id);
  render();
}

function setHold(hold) {
  state.hold = hold;
  state.deadline = hold ? Date.now() + hold.secondsLeft * 1000 : 0;
}

$('holdBtn').onclick = async () => {
  await requestHold({ userId: userId(), seatIds: [...state.selected] });
};

// "Best available": the server picks adjacent seats for us.
$('bestBtn').onclick = async () => {
  if (state.hold) return toast('Pay for or release your current hold first.', 'error');
  const tier = $('bestTier').value || undefined;
  await requestHold({ userId: userId(), count: Number($('bestCount').value), tier });
};

// Shared by both ways of holding seats.
async function requestHold(body) {
  // The live update for our own hold can arrive before this response does;
  // remember which seats we asked for so we don't call them "taken by someone else".
  state.requesting = new Set(body.seatIds || []);
  const { ok, body: res } = await api('POST', '/holds', body, idempotencyKey());
  state.requesting.clear();
  if (ok) {
    setHold(res.hold);
    state.selected.clear();
    toast(`Seats ${res.hold.seatIds.join(', ')} are held for you. Pay within ${res.hold.secondsLeft}s.`, 'success');
  } else {
    // Someone beat us to a seat: drop it from the selection and say which.
    for (const id of res.error.seatIds || []) state.selected.delete(id);
    toast(res.error.message, 'error');
  }
  render();
}

$('payBtn').onclick = async () => {
  const { ok, status, body } = await api('POST', `/holds/${state.hold.id}/pay`,
    { userId: userId(), paymentToken: $('card').value }, idempotencyKey());
  if (ok) {
    toast(`Payment successful! Seats ${body.hold.seatIds.join(', ')} are yours.`, 'success');
    setHold(null);
    await loadMyHolds();
  } else {
    toast(body.error.message, 'error');
    if (status !== 402) setHold(null); // 402 = declined: hold is still valid, user can retry
  }
  render();
};

$('releaseBtn').onclick = async () => {
  const { ok, body } = await api('DELETE', `/holds/${state.hold.id}`, { userId: userId() });
  toast(ok ? 'Seats released.' : body.error.message, ok ? 'info' : 'error');
  setHold(null);
  render();
};

// Concurrency demo: 25 bots try to hold the same seat at the same moment.
$('rushBtn').onclick = async () => {
  const free = state.seats.filter((s) => s.status === 'available');
  const seatId = [...state.selected][0] || free[Math.floor(Math.random() * free.length)]?.id;
  if (!seatId) return toast('No free seats left to race for.', 'error');
  state.selected.delete(seatId);

  const bots = Array.from({ length: 25 }, (_, i) => `bot-${i + 1}`);
  const results = await Promise.all(bots.map((bot) => api('POST', '/holds', { userId: bot, seatIds: [seatId] })));
  const winners = results.filter((r) => r.status === 201);
  const rejected = results.filter((r) => r.status === 409).length;

  $('rushResult').textContent = `Seat ${seatId}: ${winners.length} bot got it (${winners[0]?.body.hold.userId ?? 'none'}), `
    + `${rejected} got 409 Conflict. The bot will not pay, so the seat comes back in ${state.config.holdSeconds}s.`;
};

// Switching user: forget the old user's hold and load the new user's.
$('userId').onchange = async () => {
  if (!userId()) $('userId').value = randomGuest();
  localStorage.setItem('userId', userId());
  state.selected.clear();
  await loadMyHolds();
  render();
};

// ---------- loading data ----------

const randomGuest = () => `guest-${Math.random().toString(36).slice(2, 6)}`;

// Restore this user's active hold and tickets (e.g. after a page reload).
async function loadMyHolds() {
  const { ok, body } = await api('GET', `/users/${encodeURIComponent(userId())}/holds`);
  if (!ok) return;
  setHold(body.holds.find((h) => h.status === 'active') || null);
  state.tickets = body.holds.filter((h) => h.status === 'paid');
}

// Apply a new seat list from the server (live update or first load).
function applySeats({ seats, summary, stats }) {
  state.seats = seats;
  state.summary = summary;
  state.stats = stats;
  // A seat we selected was just taken by someone else.
  for (const id of state.selected) {
    if (seatById(id)?.status !== 'available' && !state.requesting.has(id)) {
      state.selected.delete(id);
      toast(`Seat ${id} was just taken by someone else.`, 'error');
    }
  }
  render();
}

function connectLive() {
  const source = new EventSource('/events'); // the browser reconnects on its own
  source.onopen = () => $('live').classList.remove('off');
  source.onerror = () => $('live').classList.add('off');
  source.onmessage = (e) => applySeats(JSON.parse(e.data));
}

// Every 250 ms: move the countdown. When it hits zero, ask the server
// (the server decides expiry, the browser clock only shows it).
setInterval(async () => {
  if (!state.hold) return;
  renderTimer();
  if (Date.now() >= state.deadline) {
    const { body } = await api('GET', `/holds/${state.hold.id}`);
    if (body.hold?.status !== 'active') {
      toast('Your hold expired. The seats are back on sale.', 'error');
      setHold(null);
      render();
    }
  }
}, 250);

async function start() {
  $('userId').value = localStorage.getItem('userId') || randomGuest();
  localStorage.setItem('userId', userId());
  state.config = (await api('GET', '/config')).body;
  renderLegend();
  // Fill the best-available dropdowns from the server's settings.
  for (let n = 1; n <= state.config.maxSeatsPerHold; n++) $('bestCount').append(new Option(`${n} seat${n > 1 ? 's' : ''}`, n));
  $('bestCount').value = '2';
  for (const t of state.config.tiers) $('bestTier').append(new Option(`${t.name} (${money(t.price)})`, t.name));
  await loadMyHolds();
  applySeats((await api('GET', '/seats')).body);
  connectLive();
}

start();
