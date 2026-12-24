import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_EVENT, SEAT_ZONES } from './config.js';

function normalizeDbPath(rawPath) {
  if (rawPath === ':memory:') return ':memory:';
  // Handle Windows URL pathname like /C:/Users/...
  let resolved = rawPath;
  if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(resolved)) {
    resolved = resolved.slice(1);
  }
  return decodeURIComponent(resolved);
}

export function createDatabase(rawDbPath = null) {
  const defaultPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'booking.db');
  const dbPath = rawDbPath ? normalizeDbPath(rawDbPath) : defaultPath;

  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);

  // Production-grade SQLite durability & concurrency configuration
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  initSchema(db);
  seedEventAndSeats(db);

  return db;
}

function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      subtitle TEXT NOT NULL,
      venue TEXT NOT NULL,
      city TEXT NOT NULL,
      event_date TEXT NOT NULL,
      gates_open TEXT NOT NULL,
      category TEXT NOT NULL,
      language TEXT NOT NULL,
      duration TEXT NOT NULL,
      age_limit TEXT NOT NULL,
      badge TEXT NOT NULL,
      total_seats INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS seats (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL,
      zone TEXT NOT NULL,
      row_label TEXT NOT NULL,
      seat_number INTEGER NOT NULL,
      label TEXT NOT NULL,
      price INTEGER NOT NULL,
      gate TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'AVAILABLE' CHECK (status IN ('AVAILABLE', 'HELD', 'BOOKED')),
      hold_id TEXT,
      held_by TEXT,
      hold_expires_at INTEGER,
      version INTEGER NOT NULL DEFAULT 0,
      UNIQUE (event_id, label),
      FOREIGN KEY (event_id) REFERENCES events(id)
    );

    CREATE INDEX IF NOT EXISTS idx_seats_event_status ON seats (event_id, status);
    CREATE INDEX IF NOT EXISTS idx_seats_hold_expiry ON seats (status, hold_expires_at);

    CREATE TABLE IF NOT EXISTS holds (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      seat_ids_json TEXT NOT NULL,
      seat_labels_json TEXT NOT NULL,
      subtotal INTEGER NOT NULL,
      convenience_fee INTEGER NOT NULL,
      gst INTEGER NOT NULL,
      payable_amount INTEGER NOT NULL,
      fencing_token INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'CONVERTED', 'RELEASED', 'EXPIRED')),
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      FOREIGN KEY (event_id) REFERENCES events(id)
    );

    CREATE INDEX IF NOT EXISTS idx_holds_status_expiry ON holds (status, expires_at);
    CREATE INDEX IF NOT EXISTS idx_holds_user ON holds (event_id, user_id);

    CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL,
      hold_id TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL,
      amount_paid INTEGER NOT NULL,
      payment_method TEXT NOT NULL,
      payment_id TEXT NOT NULL,
      seat_ids_json TEXT NOT NULL,
      seat_labels_json TEXT NOT NULL,
      gate TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'CONFIRMED',
      created_at INTEGER NOT NULL,
      FOREIGN KEY (event_id) REFERENCES events(id),
      FOREIGN KEY (hold_id) REFERENCES holds(id)
    );

    -- Hard database-level guarantee: a seat can NEVER be sold twice!
    CREATE TABLE IF NOT EXISTS booking_seats (
      event_id TEXT NOT NULL,
      seat_id TEXT NOT NULL,
      booking_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (event_id, seat_id),
      FOREIGN KEY (booking_id) REFERENCES bookings(id),
      FOREIGN KEY (seat_id) REFERENCES seats(id)
    );

    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      hold_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      amount INTEGER NOT NULL,
      method TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('CHARGED', 'DECLINED', 'REFUNDED_LATE_PAYMENT', 'FAILED')),
      booking_id TEXT,
      failure_reason TEXT,
      response_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (hold_id) REFERENCES holds(id)
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL,
      type TEXT NOT NULL,
      actor TEXT NOT NULL,
      detail TEXT NOT NULL,
      meta_json TEXT,
      created_at INTEGER NOT NULL
    );
  `);
}

function seedEventAndSeats(db) {
  const existing = db.prepare('SELECT id FROM events WHERE id = ?').get(DEFAULT_EVENT.id);
  if (existing) return;

  const totalSeats = SEAT_ZONES.reduce((sum, z) => sum + z.rows.length * z.seatsPerRow, 0);

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`
      INSERT INTO events (id, title, subtitle, venue, city, event_date, gates_open, category, language, duration, age_limit, badge, total_seats)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      DEFAULT_EVENT.id,
      DEFAULT_EVENT.title,
      DEFAULT_EVENT.subtitle,
      DEFAULT_EVENT.venue,
      DEFAULT_EVENT.city,
      DEFAULT_EVENT.eventDate,
      DEFAULT_EVENT.gatesOpen,
      DEFAULT_EVENT.category,
      DEFAULT_EVENT.language,
      DEFAULT_EVENT.duration,
      DEFAULT_EVENT.ageLimit,
      DEFAULT_EVENT.badge,
      totalSeats
    );

    const insertSeat = db.prepare(`
      INSERT INTO seats (id, event_id, zone, row_label, seat_number, label, price, gate, status, version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'AVAILABLE', 0)
    `);

    // Pre-book a small cluster of realistic "already sold" seats for visual authenticity
    const preBooked = new Set(['VIP-A-05', 'VIP-A-06', 'PLAT-C-06', 'PLAT-C-07', 'GOLD-F-07', 'GOLD-F-08']);
    const insertPreBooking = db.prepare(`
      INSERT INTO holds (id, event_id, user_id, seat_ids_json, seat_labels_json, subtotal, convenience_fee, gst, payable_amount, fencing_token, status, created_at, expires_at)
      VALUES (?, ?, 'seed-fan', ?, ?, ?, 0, 0, ?, 1, 'CONVERTED', ?, ?)
    `);
    const insertBookingRow = db.prepare(`
      INSERT INTO bookings (id, event_id, hold_id, user_id, amount_paid, payment_method, payment_id, seat_ids_json, seat_labels_json, gate, status, created_at)
      VALUES (?, ?, ?, 'seed-fan', ?, 'UPI', ?, ?, ?, ?, 'CONFIRMED', ?)
    `);
    const insertBookingSeat = db.prepare(`
      INSERT INTO booking_seats (event_id, seat_id, booking_id, created_at)
      VALUES (?, ?, ?, ?)
    `);

    const now = Date.now();
    const bookedByLabel = [];

    for (const zoneCfg of SEAT_ZONES) {
      const prefix = zoneCfg.zone === 'PLATINUM' ? 'PLAT' : zoneCfg.zone;
      for (const row of zoneCfg.rows) {
        for (let num = 1; num <= zoneCfg.seatsPerRow; num++) {
          const padded = String(num).padStart(2, '0');
          const label = `${prefix}-${row}-${padded}`;
          const seatId = `${DEFAULT_EVENT.id}:${label}`;
          insertSeat.run(seatId, DEFAULT_EVENT.id, zoneCfg.zone, row, num, label, zoneCfg.price, zoneCfg.gate);
          if (preBooked.has(label)) {
            bookedByLabel.push({ seatId, label, price: zoneCfg.price, gate: zoneCfg.gate });
          }
        }
      }
    }

    // Create real DB records for the pre-booked seats so invariant audits stay 100% consistent
    bookedByLabel.forEach((s, idx) => {
      const holdId = `HOLD-SEED-${idx + 1}`;
      const bookingId = `BMS-SEED0${idx + 1}`;
      const payId = `PAY-SEED0${idx + 1}`;
      insertPreBooking.run(holdId, DEFAULT_EVENT.id, JSON.stringify([s.seatId]), JSON.stringify([s.label]), s.price, s.price, now - 600000, now - 300000);
      insertBookingRow.run(bookingId, DEFAULT_EVENT.id, holdId, s.price, payId, JSON.stringify([s.seatId]), JSON.stringify([s.label]), s.gate, now - 580000);
      insertBookingSeat.run(DEFAULT_EVENT.id, s.seatId, bookingId, now - 580000);
      db.prepare(`UPDATE seats SET status = 'BOOKED', hold_id = ?, held_by = 'seed-fan', hold_expires_at = NULL, version = 2 WHERE id = ?`).run(holdId, s.seatId);
    });

    db.prepare(`
      INSERT INTO audit_log (event_id, type, actor, detail, meta_json, created_at)
      VALUES (?, 'SYSTEM_READY', 'system', ?, ?, ?)
    `).run(
      DEFAULT_EVENT.id,
      `Seeded ${totalSeats} stadium seats (${bookedByLabel.length} pre-booked, ${totalSeats - bookedByLabel.length} available)`,
      JSON.stringify({ totalSeats, preBooked: bookedByLabel.length }),
      now
    );

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function withImmediateTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // transaction already rolled back
    }
    throw err;
  }
}
