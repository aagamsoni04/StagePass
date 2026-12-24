const EVENT_ID = 'EVT-COLDPLAY-2026';
const MAX_SEATS = 6;
const FEE_RATE = 0.08;
const GST_RATE = 0.18;

const state = {
  userId: 'fan-arjun',
  zoneFilter: 'ALL',
  serverOffsetMs: 0,
  eventData: null,
  seats: [],
  zones: [],
  counts: { total: 0, available: 0, held: 0, booked: 0 },
  selectedSeatIds: new Set(),
  activeHold: null, // { holdId, seatIds, seatLabels, pricing, expiresAt, ttlMs }
  lastIdempotencyKey: null,
  auditEntries: [],
  sse: null,
  countdownTimer: null,
  queueTimer: null,
};

const $ = (id) => document.getElementById(id);
const fmtINR = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;
const fmtTime = (ts) => new Date(ts).toLocaleTimeString('en-IN', { hour12: false });

function toast(message, kind = 'ok') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  $('toastContainer').appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

function nowServer() {
  return Date.now() + state.serverOffsetMs;
}

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function buildQrSvg(seed) {
  // Deterministic mock QR matrix SVG for M-Ticket visual
  const size = 11;
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const rects = [];
  const drawFinder = (ox, oy) => {
    for (let y = 0; y < 3; y++) {
      for (let x = 0; x < 3; x++) {
        rects.push(`<rect x="${ox + x}" y="${oy + y}" width="1" height="1" fill="#0b0d14"/>`);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(size - 3, 0);
  drawFinder(0, size - 3);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const inFinder = (x < 4 && y < 4) || (x > size - 5 && y < 4) || (x < 4 && y > size - 5);
      if (inFinder) continue;
      hash ^= (x * 37 + y * 91);
      hash = Math.imul(hash, 16777619);
      if ((hash >>> 0) % 2 === 0) {
        rects.push(`<rect x="${x}" y="${y}" width="1" height="1" fill="#0b0d14"/>`);
      }
    }
  }
  return `<svg viewBox="0 0 ${size} ${size}" xmlns="http://www.w3.org/2000/svg" shape-rendering="crispEdges">${rects.join('')}</svg>`;
}

// ---------------------------------------------------------------------------
// API Helpers
// ---------------------------------------------------------------------------
async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    // ignore empty body
  }
  return { ok: res.ok, status: res.status, data };
}

async function fetchSeatMap() {
  const { ok, data } = await api(`/api/events/${EVENT_ID}/seats`);
  if (!ok) return;

  state.serverOffsetMs = data.serverTime - Date.now();
  state.eventData = data.event;
  state.zones = data.zones;
  state.seats = data.seats;
  state.counts = data.counts;

  // Deselect any seat that is no longer available
  for (const id of [...state.selectedSeatIds]) {
    const s = state.seats.find((x) => x.id === id);
    if (!s || s.status !== 'AVAILABLE') {
      state.selectedSeatIds.delete(id);
    }
  }

  // Reconcile activeHold if server released/converted it
  if (state.activeHold) {
    const stillHeldByMe = state.activeHold.seatIds.every((id) => {
      const s = state.seats.find((x) => x.id === id);
      return s && s.status === 'HELD' && s.holdId === state.activeHold.holdId;
    });
    if (!stillHeldByMe) {
      clearActiveHold();
    }
  } else {
    // Recover an existing hold belonging to the currently selected user
    const myHeldSeat = state.seats.find((s) => s.status === 'HELD' && s.heldBy === state.userId);
    if (myHeldSeat) {
      const mySeats = state.seats.filter((s) => s.holdId === myHeldSeat.holdId);
      const subtotal = mySeats.reduce((sum, s) => sum + s.price, 0);
      const convenienceFee = Math.round(subtotal * FEE_RATE);
      const gst = Math.round(convenienceFee * GST_RATE);
      state.activeHold = {
        holdId: myHeldSeat.holdId,
        seatIds: mySeats.map((s) => s.id),
        seatLabels: mySeats.map((s) => s.label),
        pricing: { subtotal, convenienceFee, gst, payableAmount: subtotal + convenienceFee + gst },
        expiresAt: myHeldSeat.holdExpiresAt,
        ttlMs: Math.max(15000, myHeldSeat.holdExpiresAt - nowServer()),
      };
      state.lastIdempotencyKey = null;
      startCountdownLoop();
    }
  }

  renderHero();
  renderZoneFilters();
  renderSeatMap();
  renderCheckout();
  populateRaceSeatOptions();
}

async function fetchAuditAndIntegrity() {
  const [auditRes, integrityRes, paymentsRes] = await Promise.all([
    api(`/api/events/${EVENT_ID}/audit`),
    api(`/api/events/${EVENT_ID}/integrity`),
    api(`/api/payments`),
  ]);

  if (auditRes.ok) {
    state.auditEntries = auditRes.data.entries || [];
    renderAuditFeed();
  }
  if (integrityRes.ok) {
    renderIntegrity(integrityRes.data);
  }
  if (paymentsRes.ok) {
    renderPayments(paymentsRes.data.payments || []);
  }
}

async function fetchTickets() {
  const { ok, data } = await api(`/api/events/${EVENT_ID}/bookings`);
  if (!ok) return;
  const list = (data.bookings || []).filter((b) => b.userId !== 'seed-fan');
  const badge = $('ticketCountBadge');
  badge.textContent = String(list.length);
  badge.classList.toggle('hidden', list.length === 0);
  renderTickets(list);
}

// ---------------------------------------------------------------------------
// SSE Real-time Sync
// ---------------------------------------------------------------------------
function connectSSE() {
  if (state.sse) state.sse.close();
  const es = new EventSource(`/api/events/${EVENT_ID}/stream`);
  state.sse = es;

  es.addEventListener('connected', () => {
    $('liveBadge').className = 'live-badge online';
    $('liveBadgeText').textContent = 'Live Sync';
  });

  es.addEventListener('seats.held', () => {
    fetchSeatMap();
    fetchAuditAndIntegrity();
  });

  es.addEventListener('seats.released', (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      if (state.activeHold && state.activeHold.holdId === payload.holdId) {
        clearActiveHold();
        toast(`Hold expired — ${payload.seatLabels.join(', ')} returned to sale.`, 'warn');
      }
    } catch {
      // ignore
    }
    fetchSeatMap();
    fetchAuditAndIntegrity();
  });

  es.addEventListener('seats.booked', () => {
    fetchSeatMap();
    fetchTickets();
    fetchAuditAndIntegrity();
  });

  es.addEventListener('map.reset', () => {
    state.selectedSeatIds.clear();
    clearActiveHold();
    fetchSeatMap();
    fetchTickets();
    fetchAuditAndIntegrity();
    toast('Demo reset — initial stadium seats restored.', 'ok');
  });

  es.addEventListener('audit', (ev) => {
    try {
      const entry = JSON.parse(ev.data);
      state.auditEntries.unshift(entry);
      if (state.auditEntries.length > 50) state.auditEntries.pop();
      renderAuditFeed();
    } catch {
      // ignore
    }
  });

  es.onerror = () => {
    $('liveBadge').className = 'live-badge offline';
    $('liveBadgeText').textContent = 'Reconnecting…';
  };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function renderHero() {
  if (!state.eventData) return;
  $('eventTitle').textContent = state.eventData.title;
  $('eventBadge').textContent = state.eventData.badge;
  $('eventCategory').textContent = state.eventData.category;
  $('eventLang').textContent = `${state.eventData.language} · ${state.eventData.duration}`;
  $('eventVenueLine').textContent = `${state.eventData.venue}, ${state.eventData.city} · ${state.eventData.eventDate}`;
  $('kpiAvailable').textContent = state.counts.available;
  $('kpiHeld').textContent = state.counts.held;
  $('kpiBooked').textContent = state.counts.booked;
}

function renderZoneFilters() {
  const wrap = $('zoneFilters');
  const allBtn = `<button class="zone-chip ${state.zoneFilter === 'ALL' ? 'active' : ''}" data-zone="ALL">All Zones (${state.counts.available})</button>`;
  const zoneBtns = state.zones
    .map(
      (z) => `<button class="zone-chip ${state.zoneFilter === z.zone ? 'active' : ''}" data-zone="${z.zone}">
        ${escapeHtml(z.displayName)} · ${fmtINR(z.price)} (${z.available})
      </button>`
    )
    .join('');
  wrap.innerHTML = allBtn + zoneBtns;
  wrap.querySelectorAll('.zone-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.zoneFilter = btn.dataset.zone;
      renderZoneFilters();
      renderSeatMap();
    });
  });
}

function renderSeatMap() {
  const container = $('seatMapContainer');
  const zonesToShow =
    state.zoneFilter === 'ALL'
      ? state.zones
      : state.zones.filter((z) => z.zone === state.zoneFilter);

  const html = zonesToShow
    .map((zone) => {
      const zoneSeats = state.seats.filter((s) => s.zone === zone.zone);
      const rowsMap = new Map();
      for (const s of zoneSeats) {
        if (!rowsMap.has(s.rowLabel)) rowsMap.set(s.rowLabel, []);
        rowsMap.get(s.rowLabel).push(s);
      }

      const rowsHtml = [...rowsMap.entries()]
        .map(([rowLabel, rowSeats]) => {
          const mid = Math.ceil(rowSeats.length / 2);
          const left = rowSeats.slice(0, mid);
          const right = rowSeats.slice(mid);

          const renderBtn = (s) => {
            let cls = `seat-btn zone-${s.zone}`;
            let disabled = false;
            const isMine = s.status === 'HELD' && s.heldBy === state.userId;

            if (s.status === 'BOOKED') {
              cls += ' booked';
              disabled = true;
            } else if (isMine) {
              cls += ' my-hold';
              disabled = true;
            } else if (s.status === 'HELD') {
              cls += ' held';
              disabled = true;
            } else if (state.selectedSeatIds.has(s.id)) {
              cls += ' selected';
            }

            const title = `${s.label} · ${zone.displayName} · ${fmtINR(s.price)} · ${s.status} (v${s.version})${
              s.heldBy && s.status === 'HELD' ? ` · held by ${s.heldBy}` : ''
            }`;
            return `<button class="${cls}" data-seat-id="${s.id}" ${disabled ? 'disabled' : ''} title="${escapeHtml(title)}">${String(
              s.seatNumber
            ).padStart(2, '0')}</button>`;
          };

          return `<div class="seat-row">
            <span class="row-label">${rowLabel}</span>
            <div class="seat-cluster">${left.map(renderBtn).join('')}</div>
            <div class="aisle-gap"></div>
            <div class="seat-cluster">${right.map(renderBtn).join('')}</div>
            <span class="row-label">${rowLabel}</span>
          </div>`;
        })
        .join('');

      return `<div class="zone-block">
        <div class="zone-header">
          <div class="zone-title">
            <span class="zone-swatch" style="background:${zone.color}"></span>
            <span>${escapeHtml(zone.displayName)}</span>
          </div>
          <div class="zone-meta">${fmtINR(zone.price)} · ${zone.available}/${zone.total} left · ${escapeHtml(zone.gate)}</div>
        </div>
        ${rowsHtml}
      </div>`;
    })
    .join('');

  container.innerHTML = html;
  container.querySelectorAll('.seat-btn:not(:disabled)').forEach((btn) => {
    btn.addEventListener('click', () => onSeatToggle(btn.dataset.seatId));
  });
}

function onSeatToggle(seatId) {
  if (state.activeHold) {
    toast('You already have an active hold. Pay or release it before selecting new seats.', 'warn');
    return;
  }
  if (state.selectedSeatIds.has(seatId)) {
    state.selectedSeatIds.delete(seatId);
  } else {
    if (state.selectedSeatIds.size >= MAX_SEATS) {
      toast(`Maximum ${MAX_SEATS} seats per booking.`, 'warn');
      return;
    }
    state.selectedSeatIds.add(seatId);
  }
  renderSeatMap();
  renderCheckout();
}

function renderCheckout() {
  const hasHold = Boolean(state.activeHold);
  const badge = $('checkoutStateBadge');

  $('holdTimerBox').classList.toggle('hidden', !hasHold);
  $('preHoldControls').classList.toggle('hidden', hasHold);
  $('paymentControls').classList.toggle('hidden', !hasHold);

  if (hasHold) {
    badge.textContent = 'Seats Locked';
    badge.className = 'status-chip chip-active';
    $('holdIdLabel').textContent = `Hold: ${state.activeHold.holdId.slice(0, 22)}…`;

    const seatsHtml = state.activeHold.seatIds
      .map((id) => {
        const s = state.seats.find((x) => x.id === id);
        if (!s) return '';
        return `<div class="seat-pill">
          <div><strong>${escapeHtml(s.label)}</strong><span>${escapeHtml(s.zone)} · ${escapeHtml(s.gate)}</span></div>
          <div class="seat-pill-price">${fmtINR(s.price)}</div>
        </div>`;
      })
      .join('');
    $('selectedSeatsArea').innerHTML = `<div class="seat-pill-list">${seatsHtml}</div>`;

    const p = state.activeHold.pricing;
    $('pricingBox').classList.remove('hidden');
    $('priceSubtotal').textContent = fmtINR(p.subtotal);
    $('priceFee').textContent = fmtINR(p.convenienceFee);
    $('priceGst').textContent = fmtINR(p.gst);
    $('priceTotal').textContent = fmtINR(p.payableAmount);
    $('btnPayNow').textContent = `Pay ${fmtINR(p.payableAmount)}`;
    $('btnDuplicatePay').disabled = !state.lastIdempotencyKey;
    return;
  }

  // Pre-hold selection state
  const selected = [...state.selectedSeatIds]
    .map((id) => state.seats.find((s) => s.id === id))
    .filter(Boolean);

  if (selected.length === 0) {
    badge.textContent = 'Select Seats';
    badge.className = 'status-chip chip-idle';
    $('selectedSeatsArea').innerHTML = `<div class="empty-selection">
      <div class="empty-icon">🎟️</div>
      <p>Pick up to <strong>6 seats</strong> from the stadium map to lock them atomically.</p>
    </div>`;
    $('pricingBox').classList.add('hidden');
    $('btnHoldSeats').disabled = true;
    $('btnHoldSeats').textContent = 'Hold Selected Seats';
  } else {
    badge.textContent = `${selected.length} Selected`;
    badge.className = 'status-chip chip-warn';
    const subtotal = selected.reduce((sum, s) => sum + s.price, 0);
    const fee = Math.round(subtotal * FEE_RATE);
    const gst = Math.round(fee * GST_RATE);
    const total = subtotal + fee + gst;

    $('selectedSeatsArea').innerHTML = `<div class="seat-pill-list">${selected
      .map(
        (s) => `<div class="seat-pill">
        <div><strong>${escapeHtml(s.label)}</strong><span>${escapeHtml(s.zone)} · ${escapeHtml(s.gate)}</span></div>
        <div class="seat-pill-price">${fmtINR(s.price)}</div>
      </div>`
      )
      .join('')}</div>`;
    $('pricingBox').classList.remove('hidden');
    $('priceSubtotal').textContent = fmtINR(subtotal);
    $('priceFee').textContent = fmtINR(fee);
    $('priceGst').textContent = fmtINR(gst);
    $('priceTotal').textContent = fmtINR(total);
    $('btnHoldSeats').disabled = false;
    $('btnHoldSeats').textContent = `Hold ${selected.length} Seat${selected.length > 1 ? 's' : ''} (${fmtINR(total)})`;
  }
}

function startCountdownLoop() {
  if (state.countdownTimer) clearInterval(state.countdownTimer);
  const tick = () => {
    if (!state.activeHold) return;
    const remaining = Math.max(0, state.activeHold.expiresAt - nowServer());
    const secs = Math.ceil(remaining / 1000);
    const m = String(Math.floor(secs / 60)).padStart(2, '0');
    const s = String(secs % 60).padStart(2, '0');
    $('holdCountdown').textContent = `${m}:${s}`;
    const pct = Math.max(0, Math.min(100, (remaining / state.activeHold.ttlMs) * 100));
    $('holdProgressBar').style.width = `${pct}%`;
    $('holdTimerBox').classList.toggle('urgent', secs <= 30);

    if (remaining <= 0) {
      clearInterval(state.countdownTimer);
      fetchSeatMap();
    }
  };
  tick();
  state.countdownTimer = setInterval(tick, 250);
}

function clearActiveHold() {
  state.activeHold = null;
  state.lastIdempotencyKey = null;
  if (state.countdownTimer) {
    clearInterval(state.countdownTimer);
    state.countdownTimer = null;
  }
  renderCheckout();
}

// ---------------------------------------------------------------------------
// Actions: Hold, Pay, Idempotency Replay, Release
// ---------------------------------------------------------------------------
async function handleHoldSeats() {
  const seatIds = [...state.selectedSeatIds];
  if (seatIds.length === 0) return;

  const ttlMs = Number($('holdTtlSelect').value || 300000);
  $('btnHoldSeats').disabled = true;

  const { ok, data } = await api(`/api/events/${EVENT_ID}/holds`, {
    method: 'POST',
    body: JSON.stringify({ userId: state.userId, seatIds, ttlMs }),
  });

  if (!ok) {
    toast(data.message || 'Could not hold selected seats.', 'err');
    await fetchSeatMap();
    return;
  }

  state.selectedSeatIds.clear();
  state.activeHold = data.hold;
  state.lastIdempotencyKey = null;
  startCountdownLoop();
  toast(`Locked ${data.hold.seatLabels.join(', ')} for ${Math.round(ttlMs / 1000)}s.`, 'ok');
  await fetchSeatMap();
  fetchAuditAndIntegrity();
}

async function handlePay({ reuseIdempotencyKey = false } = {}) {
  if (!state.activeHold) return;
  const paymentMethod = $('paymentMethodSelect').value;
  const simulate = $('simulateOutcomeSelect').value;

  const idempotencyKey =
    reuseIdempotencyKey && state.lastIdempotencyKey
      ? state.lastIdempotencyKey
      : `idem-${crypto.randomUUID()}`;
  state.lastIdempotencyKey = idempotencyKey;

  const { ok, data } = await api(`/api/holds/${state.activeHold.holdId}/pay`, {
    method: 'POST',
    headers: { 'Idempotency-Key': idempotencyKey },
    body: JSON.stringify({
      userId: state.userId,
      paymentMethod,
      simulate,
    }),
  });

  if (ok && data.status === 'CONFIRMED') {
    const replayTag = data.idempotentReplay ? ' (Idempotent Replay — NOT double-charged!)' : '';
    toast(`Booking ${data.booking.bookingId} confirmed${replayTag}`, 'ok');
    showTicketModal(data.booking, data.idempotentReplay);
    clearActiveHold();
    await Promise.all([fetchSeatMap(), fetchTickets(), fetchAuditAndIntegrity()]);
    return;
  }

  if (data.status === 'DECLINED') {
    toast(data.message || 'Payment declined — hold remains active.', 'warn');
    $('btnDuplicatePay').disabled = false;
    fetchAuditAndIntegrity();
    return;
  }

  if (data.status === 'REFUNDED_LATE_PAYMENT') {
    toast(data.message || 'Late payment auto-refunded. Zero double-sale.', 'err');
    clearActiveHold();
    await Promise.all([fetchSeatMap(), fetchAuditAndIntegrity()]);
    return;
  }

  toast(data.message || 'Payment failed.', 'err');
  await fetchSeatMap();
}

async function handleReleaseHold() {
  if (!state.activeHold) return;
  const { ok } = await api(`/api/holds/${state.activeHold.holdId}?userId=${encodeURIComponent(state.userId)}`, {
    method: 'DELETE',
  });
  if (ok) {
    toast('Hold released — seats are back on sale.', 'ok');
    clearActiveHold();
    await Promise.all([fetchSeatMap(), fetchAuditAndIntegrity()]);
  }
}

// ---------------------------------------------------------------------------
// Lab: Concurrency Stampede Simulator
// ---------------------------------------------------------------------------
function populateRaceSeatOptions() {
  const select = $('raceSeatSelect');
  const prev = select.value;
  const avail = state.seats.filter((s) => s.status === 'AVAILABLE').slice(0, 40);
  if (avail.length === 0) {
    select.innerHTML = `<option value="">No available seats</option>`;
    return;
  }
  select.innerHTML = avail
    .map((s) => `<option value="${s.id}">${s.label} (${s.zone} · ${fmtINR(s.price)})</option>`)
    .join('');
  if (prev && avail.some((s) => s.id === prev)) select.value = prev;
}

async function runConcurrencyRace() {
  const seatId = $('raceSeatSelect').value;
  const count = Number($('raceUsersSelect').value || 50);
  if (!seatId) return toast('No available seat selected for the race.', 'warn');

  const btn = $('btnRunRace');
  btn.disabled = true;
  btn.textContent = `Racing ${count} fans…`;

  const started = performance.now();
  const requests = Array.from({ length: count }, (_, i) =>
    api(`/api/events/${EVENT_ID}/holds`, {
      method: 'POST',
      body: JSON.stringify({
        userId: `load-fan-${i + 1}`,
        seatIds: [seatId],
        ttlMs: 25000,
      }),
    })
  );

  const results = await Promise.all(requests);
  const elapsed = Math.round(performance.now() - started);

  const winners = results.filter((r) => r.status === 201);
  const conflicts = results.filter((r) => r.status === 409);
  const others = results.filter((r) => r.status !== 201 && r.status !== 409);

  const winnerName = winners[0]?.data?.hold?.userId || 'None';
  const box = $('raceResultBox');
  box.classList.remove('hidden');
  box.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;font-size:13px;">
      <strong>Result for ${escapeHtml(seatId.split(':')[1] || seatId)} (${elapsed} ms)</strong>
      <span class="badge ${winners.length === 1 ? 'badge-muted' : 'badge-crimson'}">${
        winners.length === 1 ? 'PASS: EXACTLY 1 WINNER' : 'CHECK INVARIANT'
      }</span>
    </div>
    <div class="race-kpis">
      <div class="race-kpi"><strong class="text-emerald">${winners.length}</strong><span>Winner (201)</span></div>
      <div class="race-kpi"><strong class="text-amber">${conflicts.length}</strong><span>Conflicts (409)</span></div>
      <div class="race-kpi"><strong>${others.length}</strong><span>Other Errors</span></div>
      <div class="race-kpi"><strong style="font-size:14px">${escapeHtml(winnerName)}</strong><span>Lock Owner</span></div>
    </div>
    <p class="muted" style="font-size:11.5px;margin:10px 0 0;">This hold expires automatically in 25 seconds (or click <strong>Reset Demo</strong>).</p>
  `;

  btn.disabled = false;
  btn.textContent = 'Launch Stampede Test';
  await Promise.all([fetchSeatMap(), fetchAuditAndIntegrity()]);
}

function renderIntegrity(data) {
  const healthy = Boolean(data.healthy);
  $('kpiIntegrity').textContent = healthy ? 'PASS' : 'FAIL';
  $('kpiIntegrity').className = healthy ? 'text-emerald' : '';

  const inv = data.invariants || {};
  const items = [
    ['Duplicate Sold Seats', inv.duplicateSoldSeats ?? 0, inv.duplicateSoldSeats === 0],
    ['Charged Without Booking', inv.chargedWithoutBooking ?? 0, inv.chargedWithoutBooking === 0],
    ['Seat / Ledger Mismatch', inv.seatBookingMismatch ?? 0, inv.seatBookingMismatch === 0],
    ['Active Expired Holds', inv.activeExpiredHolds ?? 0, inv.activeExpiredHolds === 0],
    ['Seats Marked Booked', inv.bookedSeatCount ?? 0, true],
    ['Ledger Booked Seats', inv.ledgerSeatCount ?? 0, true],
  ];

  $('integrityGrid').innerHTML = items
    .map(
      ([label, val, ok]) => `<div class="inv-item">
        <span>${escapeHtml(label)}</span>
        <strong class="${ok ? 'inv-ok' : 'inv-bad'}">${val}</strong>
      </div>`
    )
    .join('');
}

function renderAuditFeed() {
  $('auditCount').textContent = `${state.auditEntries.length} events`;
  $('auditFeed').innerHTML = state.auditEntries
    .map(
      (e) => `<div class="audit-item t-${escapeHtml(e.type)}">
        <div class="audit-top">
          <span class="audit-type">${escapeHtml(e.type)}</span>
          <span>${escapeHtml(e.actor)} · ${fmtTime(e.createdAt)}</span>
        </div>
        <div>${escapeHtml(e.detail)}</div>
      </div>`
    )
    .join('');
}

function renderPayments(payments) {
  const tbody = $('paymentLedgerBody');
  if (payments.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="muted center">No payments yet.</td></tr>`;
    return;
  }
  tbody.innerHTML = payments
    .map((p) => {
      const color =
        p.status === 'CHARGED'
          ? 'text-emerald'
          : p.status === 'REFUNDED_LATE_PAYMENT'
          ? 'text-amber'
          : 'text-muted';
      return `<tr>
        <td><code>${escapeHtml(p.id)}</code></td>
        <td>${escapeHtml(p.userId)}</td>
        <td>${escapeHtml(p.method)}</td>
        <td>${fmtINR(p.amount)}</td>
        <td class="${color}"><strong>${escapeHtml(p.status)}</strong></td>
        <td>${p.bookingId ? `<code>${escapeHtml(p.bookingId)}</code>` : '—'}</td>
        <td><code>${escapeHtml(p.idempotencyKey.slice(0, 14))}…</code></td>
        <td>${fmtTime(p.createdAt)}</td>
      </tr>`;
    })
    .join('');
}

function renderTickets(bookings) {
  const wrap = $('ticketsList');
  if (bookings.length === 0) {
    wrap.innerHTML = `<div class="empty-selection" style="grid-column:1/-1;">No tickets booked yet. Pick seats on the <strong>Book Seats</strong> tab to generate an M-Ticket!</div>`;
    return;
  }
  wrap.innerHTML = bookings
    .map(
      (b) => `<div class="m-ticket">
        <div class="mt-top">
          <div>
            <h3>Coldplay: Music of the Spheres</h3>
            <div style="font-size:11px;color:#e9d5ff;">DY Patil Stadium, Navi Mumbai</div>
          </div>
          <span class="badge badge-crimson">${escapeHtml(b.status)}</span>
        </div>
        <div class="mt-body">
          <div class="mt-meta">
            <span>Booking ID: <strong>${escapeHtml(b.bookingId)}</strong></span>
            <span>Seats: <strong>${escapeHtml(b.seatLabels.join(', '))}</strong></span>
            <span>Gate: <strong>${escapeHtml(b.gate)}</strong></span>
            <span>Fan: <strong>${escapeHtml(b.userId)}</strong> · Paid <strong>${fmtINR(b.amountPaid)}</strong></span>
          </div>
          <div class="qr-box">${buildQrSvg(b.qrPayload)}</div>
        </div>
      </div>`
    )
    .join('');
}

function showTicketModal(booking, isReplay = false) {
  $('ticketModalBody').innerHTML = `
    <span class="badge badge-crimson">${isReplay ? 'IDEMPOTENT REPLAY · NOT DOUBLE-CHARGED' : 'BOOKING CONFIRMED'}</span>
    <h2 style="margin:10px 0 4px;">You're going to Coldplay!</h2>
    <p class="muted" style="font-size:13px;margin:0 0 16px;">Your digital M-Ticket is ready. Present this QR code at entry.</p>
    <div class="m-ticket">
      <div class="mt-top">
        <div>
          <h3>${escapeHtml(booking.bookingId)}</h3>
          <div style="font-size:11px;color:#e9d5ff;">${escapeHtml(booking.paymentMethod)} · ${escapeHtml(booking.paymentId)}</div>
        </div>
        <span class="badge badge-muted">M-TICKET</span>
      </div>
      <div class="mt-body">
        <div class="mt-meta">
          <span>Seats: <strong>${escapeHtml(booking.seatLabels.join(', '))}</strong></span>
          <span>Gate: <strong>${escapeHtml(booking.gate)}</strong></span>
          <span>Total Paid: <strong>${fmtINR(booking.amountPaid)}</strong></span>
        </div>
        <div class="qr-box">${buildQrSvg(booking.qrPayload)}</div>
      </div>
    </div>
  `;
  $('ticketModal').classList.remove('hidden');
}

// ---------------------------------------------------------------------------
// Waiting Room Preview Modal
// ---------------------------------------------------------------------------
function openQueuePreview() {
  $('queueModal').classList.remove('hidden');
  let pos = 1428;
  let pct = 32;
  if (state.queueTimer) clearInterval(state.queueTimer);
  state.queueTimer = setInterval(() => {
    pos = Math.max(0, pos - Math.floor(Math.random() * 240 + 180));
    pct = Math.min(100, pct + 14);
    $('queuePosition').textContent = pos.toLocaleString('en-IN');
    $('queueWait').textContent = pos === 0 ? 'Entering now!' : `~${Math.max(1, Math.ceil(pos / 150))} sec`;
    $('queueProgressBar').style.width = `${pct}%`;
    if (pos === 0) {
      clearInterval(state.queueTimer);
      setTimeout(() => {
        $('queueModal').classList.add('hidden');
        toast('Admission token verified — welcome to the arena!', 'ok');
      }, 650);
    }
  }, 600);
}

// ---------------------------------------------------------------------------
// Wire UI Events
// ---------------------------------------------------------------------------
function bindEvents() {
  document.querySelectorAll('.nav-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.nav-tab').forEach((t) => t.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      tab.classList.add('active');
      $(`tab-${tab.dataset.tab}`).classList.add('active');
      if (tab.dataset.tab === 'lab') fetchAuditAndIntegrity();
      if (tab.dataset.tab === 'tickets') fetchTickets();
    });
  });

  $('userSelect').addEventListener('change', (e) => {
    state.userId = e.target.value;
    state.selectedSeatIds.clear();
    clearActiveHold();
    fetchSeatMap();
    toast(`Now acting as ${e.target.options[e.target.selectedIndex].text}`, 'ok');
  });

  $('btnHoldSeats').addEventListener('click', handleHoldSeats);
  $('btnPayNow').addEventListener('click', () => handlePay({ reuseIdempotencyKey: false }));
  $('btnDuplicatePay').addEventListener('click', () => handlePay({ reuseIdempotencyKey: true }));
  $('btnReleaseHold').addEventListener('click', handleReleaseHold);
  $('btnRunRace').addEventListener('click', runConcurrencyRace);
  $('btnRefreshIntegrity').addEventListener('click', fetchAuditAndIntegrity);
  $('btnRefreshTickets').addEventListener('click', fetchTickets);

  $('btnResetDemo').addEventListener('click', async () => {
    const { ok } = await api(`/api/events/${EVENT_ID}/reset`, { method: 'POST' });
    if (ok) {
      state.selectedSeatIds.clear();
      clearActiveHold();
      await Promise.all([fetchSeatMap(), fetchTickets(), fetchAuditAndIntegrity()]);
    }
  });

  $('btnQueuePreview').addEventListener('click', openQueuePreview);
  $('btnCloseQueue').addEventListener('click', () => {
    if (state.queueTimer) clearInterval(state.queueTimer);
    $('queueModal').classList.add('hidden');
  });
  $('btnCloseTicketModal').addEventListener('click', () => $('ticketModal').classList.add('hidden'));
  $('ticketModal').addEventListener('click', (e) => {
    if (e.target === $('ticketModal')) $('ticketModal').classList.add('hidden');
  });
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------
async function init() {
  bindEvents();
  await Promise.all([fetchSeatMap(), fetchTickets(), fetchAuditAndIntegrity()]);
  connectSSE();
}

init();
