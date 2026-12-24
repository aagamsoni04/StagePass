import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_EVENT } from '../src/config.js';
import { createBookingServer } from '../src/server.js';

async function startTestServer(opts = {}) {
  const ctx = createBookingServer({ dbPath: ':memory:', startSweeper: false, ...opts });
  await new Promise((resolve) => ctx.server.listen(0, '127.0.0.1', resolve));
  const { port } = ctx.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return { ...ctx, baseUrl };
}

async function reqJson(baseUrl, path, { method = 'GET', body = null, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, data };
}

test('200 concurrent fans racing for the SAME seat -> exactly 1 winner, 199 conflicts, 0 double-sales', async () => {
  const { baseUrl, close } = await startTestServer();
  try {
    const mapRes = await reqJson(baseUrl, `/api/events/${DEFAULT_EVENT.id}/seats`);
    assert.equal(mapRes.status, 200);
    const targetSeat = mapRes.data.seats.find((s) => s.status === 'AVAILABLE');
    assert.ok(targetSeat, 'expected at least one available seat');

    const attempts = Array.from({ length: 200 }, (_, i) =>
      reqJson(baseUrl, `/api/events/${DEFAULT_EVENT.id}/holds`, {
        method: 'POST',
        body: { userId: `racer-${i}`, seatIds: [targetSeat.id], ttlMs: 30000 },
      })
    );

    const results = await Promise.all(attempts);
    const winners = results.filter((r) => r.status === 201);
    const conflicts = results.filter((r) => r.status === 409);

    assert.equal(winners.length, 1, `expected 1 winner, got ${winners.length}`);
    assert.equal(conflicts.length, 199, `expected 199 conflicts, got ${conflicts.length}`);

    // Now have the winner confirm payment + 20 simultaneous duplicate payment retries with SAME idempotency key
    const winningHold = winners[0].data.hold;
    const idemKey = 'idem-same-seat-winner';
    const payAttempts = Array.from({ length: 20 }, () =>
      reqJson(baseUrl, `/api/holds/${winningHold.holdId}/pay`, {
        method: 'POST',
        headers: { 'Idempotency-Key': idemKey },
        body: { userId: winningHold.userId, paymentMethod: 'UPI', simulate: 'SUCCESS' },
      })
    );
    const payResults = await Promise.all(payAttempts);
    const bookingIds = new Set(payResults.map((r) => r.data.booking?.bookingId));
    assert.equal(bookingIds.size, 1, 'all idempotent retries must return the exact same bookingId');
    assert.equal(payResults.filter((r) => r.data.idempotentReplay === false).length, 1);

    // Check DB invariants
    const integrity = await reqJson(baseUrl, `/api/events/${DEFAULT_EVENT.id}/integrity`);
    assert.equal(integrity.data.healthy, true);
    assert.equal(integrity.data.invariants.duplicateSoldSeats, 0);
    assert.equal(integrity.data.invariants.chargedWithoutBooking, 0);
    assert.equal(integrity.data.invariants.seatBookingMismatch, 0);
  } finally {
    await close();
  }
});

test('Multi-seat hold is atomic (all-or-nothing) on overlapping seat selection', async () => {
  const { baseUrl, close } = await startTestServer();
  try {
    const mapRes = await reqJson(baseUrl, `/api/events/${DEFAULT_EVENT.id}/seats`);
    const avail = mapRes.data.seats.filter((s) => s.status === 'AVAILABLE').slice(0, 3);
    const [s1, s2, s3] = avail;

    // Fan A holds [s1, s2]
    const holdA = await reqJson(baseUrl, `/api/events/${DEFAULT_EVENT.id}/holds`, {
      method: 'POST',
      body: { userId: 'fan-a', seatIds: [s1.id, s2.id], ttlMs: 30000 },
    });
    assert.equal(holdA.status, 201);

    // Fan B tries [s2, s3] -> MUST fail atomically, leaving s3 AVAILABLE!
    const holdB = await reqJson(baseUrl, `/api/events/${DEFAULT_EVENT.id}/holds`, {
      method: 'POST',
      body: { userId: 'fan-b', seatIds: [s2.id, s3.id], ttlMs: 30000 },
    });
    assert.equal(holdB.status, 409);

    const afterMap = await reqJson(baseUrl, `/api/events/${DEFAULT_EVENT.id}/seats`);
    const s3After = afterMap.data.seats.find((s) => s.id === s3.id);
    assert.equal(s3After.status, 'AVAILABLE', 's3 must NOT be partially locked when hold fails');
  } finally {
    await close();
  }
});

test('Expired hold automatically releases seat and allows next fan to claim & buy it', async () => {
  const { baseUrl, engine, close } = await startTestServer();
  try {
    let fakeNow = Date.now();
    engine.clock = () => fakeNow;

    const mapRes = await reqJson(baseUrl, `/api/events/${DEFAULT_EVENT.id}/seats`);
    const seat = mapRes.data.seats.find((s) => s.status === 'AVAILABLE');

    // Fan A holds seat for 5 seconds
    const holdA = await reqJson(baseUrl, `/api/events/${DEFAULT_EVENT.id}/holds`, {
      method: 'POST',
      body: { userId: 'fan-slow', seatIds: [seat.id], ttlMs: 5000 },
    });
    assert.equal(holdA.status, 201);

    // Advance clock past expiry (+6s)
    fakeNow += 6000;

    // Fan B claims the exact same seat immediately (lazy expiry handles it)
    const holdB = await reqJson(baseUrl, `/api/events/${DEFAULT_EVENT.id}/holds`, {
      method: 'POST',
      body: { userId: 'fan-fast', seatIds: [seat.id], ttlMs: 30000 },
    });
    assert.equal(holdB.status, 201);

    // Fan A's late payment arrives -> MUST be auto-refunded and NOT sell the seat to Fan A
    const latePayA = await reqJson(baseUrl, `/api/holds/${holdA.data.hold.holdId}/pay`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'idem-late-a' },
      body: { userId: 'fan-slow', paymentMethod: 'CARD', simulate: 'SUCCESS' },
    });
    assert.equal(latePayA.status, 409);
    assert.equal(latePayA.data.status, 'REFUNDED_LATE_PAYMENT');

    // Fan B pays and succeeds!
    const payB = await reqJson(baseUrl, `/api/holds/${holdB.data.hold.holdId}/pay`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'idem-fast-b' },
      body: { userId: 'fan-fast', paymentMethod: 'UPI', simulate: 'SUCCESS' },
    });
    assert.equal(payB.status, 201);
    assert.equal(payB.data.status, 'CONFIRMED');
    assert.equal(payB.data.booking.userId, 'fan-fast');

    const integrity = await reqJson(baseUrl, `/api/events/${DEFAULT_EVENT.id}/integrity`);
    assert.equal(integrity.data.healthy, true);
    assert.equal(integrity.data.invariants.duplicateSoldSeats, 0);
  } finally {
    await close();
  }
});

test('Declined payment keeps hold ACTIVE so user can retry and succeed', async () => {
  const { baseUrl, close } = await startTestServer();
  try {
    const mapRes = await reqJson(baseUrl, `/api/events/${DEFAULT_EVENT.id}/seats`);
    const seat = mapRes.data.seats.find((s) => s.status === 'AVAILABLE');

    const hold = await reqJson(baseUrl, `/api/events/${DEFAULT_EVENT.id}/holds`, {
      method: 'POST',
      body: { userId: 'fan-retry', seatIds: [seat.id], ttlMs: 30000 },
    });
    assert.equal(hold.status, 201);

    // Attempt 1: Declined
    const decline = await reqJson(baseUrl, `/api/holds/${hold.data.hold.holdId}/pay`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'idem-attempt-1' },
      body: { userId: 'fan-retry', paymentMethod: 'CARD', simulate: 'DECLINED' },
    });
    assert.equal(decline.status, 402);
    assert.equal(decline.data.status, 'DECLINED');

    // Attempt 2: Retry with NEW idempotency key -> Succeeds!
    const success = await reqJson(baseUrl, `/api/holds/${hold.data.hold.holdId}/pay`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'idem-attempt-2' },
      body: { userId: 'fan-retry', paymentMethod: 'UPI', simulate: 'SUCCESS' },
    });
    assert.equal(success.status, 201);
    assert.equal(success.data.status, 'CONFIRMED');
  } finally {
    await close();
  }
});

test('Simulated late webhook after expiry auto-refunds and releases seats cleanly', async () => {
  const { baseUrl, close } = await startTestServer();
  try {
    const mapRes = await reqJson(baseUrl, `/api/events/${DEFAULT_EVENT.id}/seats`);
    const seat = mapRes.data.seats.find((s) => s.status === 'AVAILABLE');

    const hold = await reqJson(baseUrl, `/api/events/${DEFAULT_EVENT.id}/holds`, {
      method: 'POST',
      body: { userId: 'fan-webhook', seatIds: [seat.id], ttlMs: 30000 },
    });
    assert.equal(hold.status, 201);

    const late = await reqJson(baseUrl, `/api/holds/${hold.data.hold.holdId}/pay`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'idem-webhook-late' },
      body: { userId: 'fan-webhook', paymentMethod: 'UPI', simulate: 'LATE_AFTER_EXPIRY' },
    });
    assert.equal(late.status, 409);
    assert.equal(late.data.status, 'REFUNDED_LATE_PAYMENT');

    const afterMap = await reqJson(baseUrl, `/api/events/${DEFAULT_EVENT.id}/seats`);
    const seatAfter = afterMap.data.seats.find((s) => s.id === seat.id);
    assert.equal(seatAfter.status, 'AVAILABLE', 'seat must be back on sale after late payment refund');

    const integrity = await reqJson(baseUrl, `/api/events/${DEFAULT_EVENT.id}/integrity`);
    assert.equal(integrity.data.healthy, true);
  } finally {
    await close();
  }
});
