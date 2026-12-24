import crypto from 'node:crypto';
import {
  DEFAULT_EVENT,
  HOLD_TTL_DEFAULT_MS,
  HOLD_TTL_MAX_MS,
  HOLD_TTL_MIN_MS,
  MAX_SEATS_PER_HOLD,
  SEAT_ZONES,
  calculatePricing,
} from './config.js';
import { withImmediateTransaction } from './db.js';

export class BookingError extends Error {
  constructor(statusCode, code, message, extra = {}) {
    super(message);
    this.name = 'BookingError';
    this.statusCode = statusCode;
    this.code = code;
    this.extra = extra;
  }
}

export class BookingEngine {
  constructor(db, sseHub = null, clock = () => Date.now()) {
    this.db = db;
    this.sseHub = sseHub;
    this.clock = clock;
    this.fencingSeq = Math.floor(Date.now() / 1000);
  }

  nextFencingToken() {
    this.fencingSeq += 1;
    return this.fencingSeq;
  }

  writeAudit(eventId, type, actor, detail, meta = null, now = this.clock()) {
    this.db
      .prepare(
        `INSERT INTO audit_log (event_id, type, actor, detail, meta_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(eventId, type, actor, detail, meta ? JSON.stringify(meta) : null, now);

    if (this.sseHub) {
      this.sseHub.broadcast(
        'audit',
        {
          type,
          actor,
          detail,
          meta,
          createdAt: now,
        },
        eventId
      );
    }
  }

  /**
   * Release all expired holds atomically.
   * Called BOTH lazily before every read/write AND periodically by the background sweeper.
   */
  expireStaleHolds(eventId = DEFAULT_EVENT.id, now = this.clock()) {
    let expiredEvents = [];

    withImmediateTransaction(this.db, () => {
      const staleHolds = this.db
        .prepare(
          `SELECT id, event_id, user_id, seat_ids_json, seat_labels_json, expires_at
           FROM holds
           WHERE status = 'ACTIVE' AND expires_at <= ?
           ${eventId ? 'AND event_id = ?' : ''}`
        )
        .all(...(eventId ? [now, eventId] : [now]));

      if (staleHolds.length === 0) return;

      const releaseSeatStmt = this.db.prepare(
        `UPDATE seats
         SET status = 'AVAILABLE',
             hold_id = NULL,
             held_by = NULL,
             hold_expires_at = NULL,
             version = version + 1
         WHERE id = ? AND status = 'HELD' AND hold_id = ?`
      );
      const expireHoldStmt = this.db.prepare(
        `UPDATE holds SET status = 'EXPIRED' WHERE id = ? AND status = 'ACTIVE'`
      );

      for (const hold of staleHolds) {
        const seatIds = JSON.parse(hold.seat_ids_json);
        const seatLabels = JSON.parse(hold.seat_labels_json);
        const releasedSeatIds = [];

        for (const seatId of seatIds) {
          const info = releaseSeatStmt.run(seatId, hold.id);
          if (info.changes > 0) releasedSeatIds.push(seatId);
        }

        const holdInfo = expireHoldStmt.run(hold.id);
        if (holdInfo.changes > 0) {
          expiredEvents.push({
            eventId: hold.event_id,
            holdId: hold.id,
            userId: hold.user_id,
            seatIds: releasedSeatIds,
            seatLabels,
            expiredAt: now,
          });
          this.writeAudit(
            hold.event_id,
            'HOLD_EXPIRED',
            hold.user_id,
            `Hold ${hold.id.slice(0, 8)} expired — released ${seatLabels.join(', ')}`,
            { holdId: hold.id, seatLabels },
            now
          );
        }
      }
    });

    if (this.sseHub && expiredEvents.length > 0) {
      for (const ev of expiredEvents) {
        this.sseHub.broadcast('seats.released', ev, ev.eventId);
      }
    }

    return expiredEvents;
  }

  getEvent(eventId = DEFAULT_EVENT.id) {
    const ev = this.db.prepare('SELECT * FROM events WHERE id = ?').get(eventId);
    if (!ev) {
      throw new BookingError(404, 'EVENT_NOT_FOUND', `Event ${eventId} not found`);
    }
    return ev;
  }

  getSeatMap(eventId = DEFAULT_EVENT.id) {
    const now = this.clock();
    this.expireStaleHolds(eventId, now);
    const event = this.getEvent(eventId);

    const seats = this.db
      .prepare(
        `SELECT id, zone, row_label AS rowLabel, seat_number AS seatNumber, label,
                price, gate, status, hold_id AS holdId, held_by AS heldBy,
                hold_expires_at AS holdExpiresAt, version
         FROM seats
         WHERE event_id = ?
         ORDER BY price DESC, row_label ASC, seat_number ASC`
      )
      .all(eventId);

    const counts = { total: seats.length, available: 0, held: 0, booked: 0 };
    const zoneStats = {};

    for (const z of SEAT_ZONES) {
      zoneStats[z.zone] = {
        zone: z.zone,
        displayName: z.displayName,
        price: z.price,
        gate: z.gate,
        color: z.color,
        description: z.description,
        total: 0,
        available: 0,
        held: 0,
        booked: 0,
      };
    }

    for (const s of seats) {
      if (s.status === 'AVAILABLE') counts.available++;
      else if (s.status === 'HELD') counts.held++;
      else if (s.status === 'BOOKED') counts.booked++;

      const zs = zoneStats[s.zone];
      if (zs) {
        zs.total++;
        if (s.status === 'AVAILABLE') zs.available++;
        else if (s.status === 'HELD') zs.held++;
        else if (s.status === 'BOOKED') zs.booked++;
      }
    }

    return {
      serverTime: now,
      event: {
        id: event.id,
        title: event.title,
        subtitle: event.subtitle,
        venue: event.venue,
        city: event.city,
        eventDate: event.event_date,
        gatesOpen: event.gates_open,
        category: event.category,
        language: event.language,
        duration: event.duration,
        ageLimit: event.age_limit,
        badge: event.badge,
        totalSeats: event.total_seats,
      },
      counts,
      zones: Object.values(zoneStats),
      seats,
      connectedClients: this.sseHub ? this.sseHub.getClientCount() : 0,
    };
  }

  /**
   * Atomically hold one or more seats (all-or-nothing).
   * Sorts seatIds deterministically to avoid lock-ordering deadlocks.
   */
  createHold({ eventId = DEFAULT_EVENT.id, userId, seatIds, ttlMs = HOLD_TTL_DEFAULT_MS }) {
    if (!userId || typeof userId !== 'string') {
      throw new BookingError(400, 'INVALID_USER', 'userId is required');
    }
    if (!Array.isArray(seatIds) || seatIds.length === 0) {
      throw new BookingError(400, 'EMPTY_SELECTION', 'Select at least one seat to hold');
    }

    // Deduplicate & sort deterministically (deadlock-free lock order)
    const uniqueSeatIds = [...new Set(seatIds)].sort();
    if (uniqueSeatIds.length > MAX_SEATS_PER_HOLD) {
      throw new BookingError(
        400,
        'MAX_SEATS_EXCEEDED',
        `You can hold at most ${MAX_SEATS_PER_HOLD} seats per booking`
      );
    }

    const clampedTtl = Math.min(Math.max(Number(ttlMs) || HOLD_TTL_DEFAULT_MS, HOLD_TTL_MIN_MS), HOLD_TTL_MAX_MS);
    const now = this.clock();

    // First clean up any expired holds
    this.expireStaleHolds(eventId, now);

    const hold = withImmediateTransaction(this.db, () => {
      this.getEvent(eventId);

      const getSeatStmt = this.db.prepare(
        `SELECT id, label, zone, price, gate, status, hold_id, held_by, hold_expires_at, version
         FROM seats
         WHERE id = ? AND event_id = ?`
      );

      const seats = [];
      const conflicts = [];

      for (const seatId of uniqueSeatIds) {
        const seat = getSeatStmt.get(seatId, eventId);
        if (!seat) {
          throw new BookingError(404, 'SEAT_NOT_FOUND', `Seat ${seatId} does not exist for this event`);
        }
        if (seat.status !== 'AVAILABLE') {
          conflicts.push({ seatId: seat.id, label: seat.label, status: seat.status });
        } else {
          seats.push(seat);
        }
      }

      if (conflicts.length > 0) {
        const labels = conflicts.map((c) => c.label).join(', ');
        throw new BookingError(
          409,
          'SEAT_UNAVAILABLE',
          `Seat(s) already held or booked: ${labels}`,
          { conflicts }
        );
      }

      const holdId = `HOLD-${crypto.randomUUID()}`;
      const fencingToken = this.nextFencingToken();
      const expiresAt = now + clampedTtl;

      // Conditional compare-and-swap update on every seat
      const holdSeatStmt = this.db.prepare(
        `UPDATE seats
         SET status = 'HELD',
             hold_id = ?,
             held_by = ?,
             hold_expires_at = ?,
             version = version + 1
         WHERE id = ? AND event_id = ? AND status = 'AVAILABLE' AND version = ?`
      );

      for (const seat of seats) {
        const info = holdSeatStmt.run(holdId, userId, expiresAt, seat.id, eventId, seat.version);
        if (info.changes !== 1) {
          throw new BookingError(
            409,
            'CONCURRENT_CONFLICT',
            `Seat ${seat.label} was just claimed by another fan. Please pick another seat.`,
            { conflicts: [{ seatId: seat.id, label: seat.label, status: 'HELD' }] }
          );
        }
      }

      const subtotal = seats.reduce((sum, s) => sum + s.price, 0);
      const pricing = calculatePricing(subtotal);
      const seatLabels = seats.map((s) => s.label);

      this.db
        .prepare(
          `INSERT INTO holds (
             id, event_id, user_id, seat_ids_json, seat_labels_json,
             subtotal, convenience_fee, gst, payable_amount, fencing_token,
             status, created_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`
        )
        .run(
          holdId,
          eventId,
          userId,
          JSON.stringify(uniqueSeatIds),
          JSON.stringify(seatLabels),
          pricing.subtotal,
          pricing.convenienceFee,
          pricing.gst,
          pricing.payableAmount,
          fencingToken,
          now,
          expiresAt
        );

      this.writeAudit(
        eventId,
        'HOLD_CREATED',
        userId,
        `Locked ${seatLabels.join(', ')} for ${Math.round(clampedTtl / 1000)}s`,
        { holdId, seatLabels, fencingToken, expiresAt },
        now
      );

      return {
        holdId,
        eventId,
        userId,
        seatIds: uniqueSeatIds,
        seatLabels,
        gate: seats[0].gate,
        pricing,
        fencingToken,
        status: 'ACTIVE',
        createdAt: now,
        expiresAt,
        ttlMs: clampedTtl,
      };
    });

    if (this.sseHub) {
      this.sseHub.broadcast(
        'seats.held',
        {
          eventId,
          holdId: hold.holdId,
          userId,
          seatIds: hold.seatIds,
          seatLabels: hold.seatLabels,
          expiresAt: hold.expiresAt,
        },
        eventId
      );
    }

    return hold;
  }

  releaseHold({ holdId, userId }) {
    if (!holdId) {
      throw new BookingError(400, 'MISSING_HOLD_ID', 'holdId is required');
    }
    const now = this.clock();

    const released = withImmediateTransaction(this.db, () => {
      const hold = this.db.prepare('SELECT * FROM holds WHERE id = ?').get(holdId);
      if (!hold) {
        throw new BookingError(404, 'HOLD_NOT_FOUND', 'Hold not found');
      }
      if (userId && hold.user_id !== userId) {
        throw new BookingError(403, 'FORBIDDEN', 'You cannot release another user\'s hold');
      }
      if (hold.status !== 'ACTIVE') {
        return { holdId, eventId: hold.event_id, status: hold.status, seatIds: [], seatLabels: [] };
      }

      const seatIds = JSON.parse(hold.seat_ids_json);
      const seatLabels = JSON.parse(hold.seat_labels_json);
      const releaseSeatStmt = this.db.prepare(
        `UPDATE seats
         SET status = 'AVAILABLE', hold_id = NULL, held_by = NULL, hold_expires_at = NULL, version = version + 1
         WHERE id = ? AND status = 'HELD' AND hold_id = ?`
      );
      for (const seatId of seatIds) {
        releaseSeatStmt.run(seatId, holdId);
      }

      this.db.prepare(`UPDATE holds SET status = 'RELEASED' WHERE id = ?`).run(holdId);
      this.writeAudit(
        hold.event_id,
        'HOLD_RELEASED',
        hold.user_id,
        `Released ${seatLabels.join(', ')} back to inventory`,
        { holdId, seatLabels },
        now
      );

      return { holdId, eventId: hold.event_id, status: 'RELEASED', seatIds, seatLabels };
    });

    if (this.sseHub && released.seatIds.length > 0) {
      this.sseHub.broadcast(
        'seats.released',
        {
          eventId: released.eventId,
          holdId: released.holdId,
          seatIds: released.seatIds,
          seatLabels: released.seatLabels,
          reason: 'USER_RELEASED',
        },
        released.eventId
      );
    }

    return released;
  }

  /**
   * Idempotent two-phase payment confirmation.
   * Guarantees:
   *  - Duplicate clicks / network retries return the exact cached result (never double-charge)
   *  - Payment cannot confirm an expired or stolen hold
   *  - Late payment arriving after expiry triggers automatic REFUND_LATE_PAYMENT (never double-sells!)
   */
  confirmPayment({
    holdId,
    userId,
    idempotencyKey,
    paymentMethod = 'UPI',
    simulate = 'SUCCESS', // 'SUCCESS' | 'DECLINED' | 'LATE_AFTER_EXPIRY'
  }) {
    if (!holdId) {
      throw new BookingError(400, 'MISSING_HOLD_ID', 'holdId is required');
    }
    if (!idempotencyKey || typeof idempotencyKey !== 'string') {
      throw new BookingError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
    }

    const now = this.clock();

    // 1. Check idempotency ledger BEFORE doing any work
    const priorPayment = this.db
      .prepare('SELECT * FROM payments WHERE idempotency_key = ?')
      .get(idempotencyKey);

    if (priorPayment) {
      const cached = JSON.parse(priorPayment.response_json);
      const hold = this.db.prepare('SELECT event_id FROM holds WHERE id = ?').get(priorPayment.hold_id);
      if (hold) {
        this.writeAudit(
          hold.event_id,
          'IDEMPOTENT_REPLAY',
          priorPayment.user_id,
          `Replayed cached ${priorPayment.status} response for idempotency key ${idempotencyKey.slice(0, 12)}…`,
          { idempotencyKey, paymentId: priorPayment.id, originalStatus: priorPayment.status },
          now
        );
      }
      return {
        httpStatus: cached.httpStatus || 200,
        body: { ...cached.body, idempotentReplay: true },
      };
    }

    // First sweep any expired holds
    this.expireStaleHolds(null, now);

    // 2. Run atomic confirmation transaction
    const outcome = withImmediateTransaction(this.db, () => {
      const hold = this.db.prepare('SELECT * FROM holds WHERE id = ?').get(holdId);
      if (!hold) {
        throw new BookingError(404, 'HOLD_NOT_FOUND', 'Hold not found');
      }
      if (userId && hold.user_id !== userId) {
        throw new BookingError(403, 'FORBIDDEN', 'Hold belongs to another user');
      }

      const seatIds = JSON.parse(hold.seat_ids_json);
      const seatLabels = JSON.parse(hold.seat_labels_json);
      const paymentId = `PAY-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

      // If hold already converted to booking, prevent double charge
      if (hold.status === 'CONVERTED') {
        throw new BookingError(409, 'HOLD_ALREADY_PAID', 'This hold has already been confirmed and paid.');
      }

      // Simulated bank decline — keep hold ACTIVE so user can retry!
      if (simulate === 'DECLINED' && hold.status === 'ACTIVE' && hold.expires_at > now) {
        const body = {
          ok: false,
          status: 'DECLINED',
          paymentId,
          holdId,
          message: 'Payment declined by bank (insufficient balance / risk check). Your seats remain held until the timer expires — please retry.',
        };
        this.db
          .prepare(
            `INSERT INTO payments (id, idempotency_key, hold_id, user_id, amount, method, status, failure_reason, response_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 'DECLINED', 'SIMULATED_BANK_DECLINE', ?, ?)`
          )
          .run(paymentId, idempotencyKey, holdId, hold.user_id, hold.payable_amount, paymentMethod, JSON.stringify({ httpStatus: 402, body }), now);

        this.writeAudit(
          hold.event_id,
          'PAYMENT_DECLINED',
          hold.user_id,
          `Payment ${paymentId} declined — hold ${holdId.slice(0, 8)} remains active for retry`,
          { paymentId, holdId },
          now
        );
        return { httpStatus: 402, body };
      }

      // Hold expired, released, or simulated late webhook arriving AFTER hold expiry
      if (hold.status !== 'ACTIVE' || hold.expires_at <= now || simulate === 'LATE_AFTER_EXPIRY') {
        if (hold.status === 'ACTIVE') {
          const releaseSeatStmt = this.db.prepare(
            `UPDATE seats SET status = 'AVAILABLE', hold_id = NULL, held_by = NULL, hold_expires_at = NULL, version = version + 1
             WHERE id = ? AND status = 'HELD' AND hold_id = ?`
          );
          for (const seatId of seatIds) {
            releaseSeatStmt.run(seatId, holdId);
          }
          this.db.prepare(`UPDATE holds SET status = 'EXPIRED' WHERE id = ?`).run(holdId);
        }

        const reason =
          simulate === 'LATE_AFTER_EXPIRY'
            ? 'Payment webhook settled after hold expiry — automatic full refund issued. Seats released; zero double-sale.'
            : 'Hold expired before payment completed — automatic full refund initiated so you are not charged for unavailable seats.';

        const body = {
          ok: false,
          status: 'REFUNDED_LATE_PAYMENT',
          paymentId,
          holdId,
          amountRefunded: hold.payable_amount,
          seatLabels,
          message: reason,
        };

        this.db
          .prepare(
            `INSERT INTO payments (id, idempotency_key, hold_id, user_id, amount, method, status, failure_reason, response_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 'REFUNDED_LATE_PAYMENT', 'HOLD_EXPIRED', ?, ?)`
          )
          .run(paymentId, idempotencyKey, holdId, hold.user_id, hold.payable_amount, paymentMethod, JSON.stringify({ httpStatus: 409, body }), now);

        this.writeAudit(
          hold.event_id,
          'PAYMENT_REFUNDED_LATE',
          hold.user_id,
          `Late payment ${paymentId} auto-refunded (₹${hold.payable_amount.toLocaleString('en-IN')}) — ${seatLabels.join(', ')} NOT sold`,
          { paymentId, holdId, seatLabels, amountRefunded: hold.payable_amount },
          now
        );

        return {
          httpStatus: 409,
          body,
          broadcastRelease: simulate === 'LATE_AFTER_EXPIRY' ? { eventId: hold.event_id, holdId, seatIds, seatLabels } : null,
        };
      }

      // Verify every seat is STILL locked by THIS exact hold (fencing check)
      const seats = [];
      const getSeatStmt = this.db.prepare(`SELECT * FROM seats WHERE id = ? AND event_id = ?`);
      for (const seatId of seatIds) {
        const seat = getSeatStmt.get(seatId, hold.event_id);
        if (!seat || seat.status !== 'HELD' || seat.hold_id !== holdId) {
          throw new BookingError(
            409,
            'HOLD_LOST',
            'Hold ownership changed before payment confirmation. No charge was finalized.'
          );
        }
        seats.push(seat);
      }

      // Finalize booking atomically
      const bookingId = `BMS-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      const gate = seats[0].gate;

      this.db
        .prepare(
          `INSERT INTO bookings (
             id, event_id, hold_id, user_id, amount_paid, payment_method, payment_id,
             seat_ids_json, seat_labels_json, gate, status, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CONFIRMED', ?)`
        )
        .run(
          bookingId,
          hold.event_id,
          holdId,
          hold.user_id,
          hold.payable_amount,
          paymentMethod,
          paymentId,
          hold.seat_ids_json,
          hold.seat_labels_json,
          gate,
          now
        );

      // Hard DB uniqueness guard via booking_seats PRIMARY KEY (event_id, seat_id)
      const insertBookingSeat = this.db.prepare(
        `INSERT INTO booking_seats (event_id, seat_id, booking_id, created_at) VALUES (?, ?, ?, ?)`
      );
      const markSeatBooked = this.db.prepare(
        `UPDATE seats
         SET status = 'BOOKED', hold_expires_at = NULL, version = version + 1
         WHERE id = ? AND status = 'HELD' AND hold_id = ?`
      );

      for (const seat of seats) {
        insertBookingSeat.run(hold.event_id, seat.id, bookingId, now);
        const info = markSeatBooked.run(seat.id, holdId);
        if (info.changes !== 1) {
          throw new BookingError(409, 'SEAT_STATE_CHANGED', `Failed to finalize seat ${seat.label}`);
        }
      }

      this.db.prepare(`UPDATE holds SET status = 'CONVERTED' WHERE id = ?`).run(holdId);

      const booking = {
        bookingId,
        eventId: hold.event_id,
        holdId,
        userId: hold.user_id,
        paymentId,
        paymentMethod,
        seatIds,
        seatLabels,
        gate,
        subtotal: hold.subtotal,
        convenienceFee: hold.convenience_fee,
        gst: hold.gst,
        amountPaid: hold.payable_amount,
        status: 'CONFIRMED',
        createdAt: now,
        qrPayload: `BOOKING:${bookingId}|SEATS:${seatLabels.join(',')}|GATE:${gate}`,
      };

      const body = {
        ok: true,
        status: 'CONFIRMED',
        paymentId,
        booking,
        idempotentReplay: false,
      };

      this.db
        .prepare(
          `INSERT INTO payments (id, idempotency_key, hold_id, user_id, amount, method, status, booking_id, response_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'CHARGED', ?, ?, ?)`
        )
        .run(paymentId, idempotencyKey, holdId, hold.user_id, hold.payable_amount, paymentMethod, bookingId, JSON.stringify({ httpStatus: 201, body }), now);

      this.writeAudit(
        hold.event_id,
        'PAYMENT_CONFIRMED',
        hold.user_id,
        `Confirmed ${bookingId} for ${seatLabels.join(', ')} (₹${hold.payable_amount.toLocaleString('en-IN')}) via ${paymentMethod}`,
        { bookingId, paymentId, seatLabels },
        now
      );

      return {
        httpStatus: 201,
        body,
        broadcastBooked: { eventId: hold.event_id, bookingId, seatIds, seatLabels, userId: hold.user_id },
      };
    });

    if (this.sseHub && outcome.broadcastBooked) {
      this.sseHub.broadcast('seats.booked', outcome.broadcastBooked, outcome.broadcastBooked.eventId);
    }
    if (this.sseHub && outcome.broadcastRelease) {
      this.sseHub.broadcast(
        'seats.released',
        { ...outcome.broadcastRelease, reason: 'LATE_PAYMENT_REFUNDED' },
        outcome.broadcastRelease.eventId
      );
    }

    return { httpStatus: outcome.httpStatus, body: outcome.body };
  }

  getBookings(eventId = DEFAULT_EVENT.id, userId = null) {
    const rows = userId
      ? this.db
          .prepare(`SELECT * FROM bookings WHERE event_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 50`)
          .all(eventId, userId)
      : this.db
          .prepare(`SELECT * FROM bookings WHERE event_id = ? ORDER BY created_at DESC LIMIT 50`)
          .all(eventId);

    return rows.map((r) => ({
      bookingId: r.id,
      eventId: r.event_id,
      holdId: r.hold_id,
      userId: r.user_id,
      amountPaid: r.amount_paid,
      paymentMethod: r.payment_method,
      paymentId: r.payment_id,
      seatIds: JSON.parse(r.seat_ids_json),
      seatLabels: JSON.parse(r.seat_labels_json),
      gate: r.gate,
      status: r.status,
      createdAt: r.created_at,
      qrPayload: `BOOKING:${r.id}|SEATS:${JSON.parse(r.seat_labels_json).join(',')}|GATE:${r.gate}`,
    }));
  }

  getPayments(limit = 40) {
    return this.db
      .prepare(
        `SELECT id, idempotency_key AS idempotencyKey, hold_id AS holdId, user_id AS userId,
                amount, method, status, booking_id AS bookingId, failure_reason AS failureReason, created_at AS createdAt
         FROM payments ORDER BY created_at DESC LIMIT ?`
      )
      .all(limit);
  }

  getAuditLog(eventId = DEFAULT_EVENT.id, limit = 40) {
    return this.db
      .prepare(
        `SELECT id, type, actor, detail, meta_json AS metaJson, created_at AS createdAt
         FROM audit_log WHERE event_id = ? ORDER BY id DESC LIMIT ?`
      )
      .all(eventId, limit)
      .map((r) => ({
        id: r.id,
        type: r.type,
        actor: r.actor,
        detail: r.detail,
        meta: r.metaJson ? JSON.parse(r.metaJson) : null,
        createdAt: r.createdAt,
      }));
  }

  /**
   * Real-time SQL invariant verification.
   * All violation counts must ALWAYS be 0.
   */
  verifyIntegrity(eventId = DEFAULT_EVENT.id) {
    const now = this.clock();
    const duplicateSoldSeats = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM (
           SELECT seat_id FROM booking_seats WHERE event_id = ? GROUP BY seat_id HAVING COUNT(*) > 1
         )`
      )
      .get(eventId).cnt;

    const chargedWithoutBooking = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM payments WHERE status = 'CHARGED' AND booking_id IS NULL`)
      .get().cnt;

    const activeExpiredHolds = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM holds WHERE event_id = ? AND status = 'ACTIVE' AND expires_at <= ?`)
      .get(eventId, now).cnt;

    const bookedSeatCount = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM seats WHERE event_id = ? AND status = 'BOOKED'`)
      .get(eventId).cnt;

    const ledgerSeatCount = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM booking_seats WHERE event_id = ?`)
      .get(eventId).cnt;

    const seatBookingMismatch = Math.abs(bookedSeatCount - ledgerSeatCount);

    const healthy =
      duplicateSoldSeats === 0 &&
      chargedWithoutBooking === 0 &&
      seatBookingMismatch === 0;

    return {
      healthy,
      checkedAt: now,
      invariants: {
        duplicateSoldSeats,
        chargedWithoutBooking,
        activeExpiredHolds,
        bookedSeatCount,
        ledgerSeatCount,
        seatBookingMismatch,
      },
    };
  }

  resetDemo(eventId = DEFAULT_EVENT.id) {
    const now = this.clock();
    withImmediateTransaction(this.db, () => {
      this.db.prepare(`DELETE FROM payments WHERE hold_id IN (SELECT id FROM holds WHERE event_id = ? AND user_id != 'seed-fan')`).run(eventId);
      this.db.prepare(`DELETE FROM booking_seats WHERE booking_id IN (SELECT id FROM bookings WHERE event_id = ? AND user_id != 'seed-fan')`).run(eventId);
      this.db.prepare(`DELETE FROM bookings WHERE event_id = ? AND user_id != 'seed-fan'`).run(eventId);
      this.db.prepare(`DELETE FROM holds WHERE event_id = ? AND user_id != 'seed-fan'`).run(eventId);
      this.db
        .prepare(
          `UPDATE seats
           SET status = 'AVAILABLE', hold_id = NULL, held_by = NULL, hold_expires_at = NULL, version = version + 1
           WHERE event_id = ? AND (held_by IS NULL OR held_by != 'seed-fan')`
        )
        .run(eventId);

      this.writeAudit(eventId, 'SYSTEM_RESET', 'admin', 'Demo reset — restored initial stadium inventory', null, now);
    });

    if (this.sseHub) {
      this.sseHub.broadcast('map.reset', { eventId, resetAt: now }, eventId);
    }
    return this.getSeatMap(eventId);
  }
}
