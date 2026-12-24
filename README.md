# StagePass
# StagePass — Concert Seat Booking Engine

A production-minded, **BookMyShow / District-style** concert seat booking system built with **zero external runtime dependencies** (Node.js 22 + built-in `node:sqlite` in WAL mode + Server-Sent Events + modern dark-mode UI).

> **Core Guarantees**
> - **At most one buyer per seat** — enforced both by atomic compare-and-swap holds and a hard SQLite `PRIMARY KEY (event_id, seat_id)` constraint on `booking_seats`.
> - **Nobody pays for a seat they do not get** — idempotent payment ledger, strict hold/fencing checks before charge, and automatic `REFUNDED_LATE_PAYMENT` handling if a payment settles after hold expiry.
> - **Self-expiring holds** — dual-layer expiry combining lazy deadline checks on every read/write and a 1-second background sweeper broadcasting `seats.released` via SSE.

---

## Design Note: 50,000 Seats & 500,000 Fans in the First 10 Minutes

How big ticketing platforms (BookMyShow, District, Ticketmaster) survive flash-sale stampedes without double-selling or charging fans for unavailable seats:

1. **Virtual Waiting Room & Edge Admission Control** — Never let 500,000 concurrent fans hit the booking database at `T+0`. Terminate traffic at a CDN/edge layer and place users in a FIFO virtual waiting room (Redis sorted set / edge queue), issuing signed short-lived admission tokens at a controlled rate (e.g., 2,000–5,000 buyers/sec) so the core booking cluster stays comfortably below saturation.
2. **Read/Write Separation & Push-Based Live Seat Map** — Over 95% of flash-sale traffic is browsing seats. Cache static venue geometry at the CDN and serve live availability deltas from Redis bitmaps/hashes (50,000 seats = ~6 KB bitmap per show). Push updates over horizontally scaled SSE/WebSocket gateways fanned out via Redis Pub/Sub or Kafka instead of clients polling Postgres.
3. **Atomic Multi-Seat Holds with Fencing Tokens** — On hold requests, sort `seatIds` deterministically to eliminate lock-ordering deadlocks and claim them atomically via a Redis Lua script (`SET seat:{id} {holdId} NX EX 300`, rolling back all if any seat conflicts), backed by a Postgres conditional update (`WHERE status = 'AVAILABLE' AND version = ?`) with a monotonically increasing fencing token so a stalled worker can never overwrite a newer reservation.
4. **Dual-Layer Hold Expiry & Reconciler** — Never depend on a single timer. Combine Redis TTL keys (instant eviction), lazy deadline validation on every read/write (`expires_at <= NOW()`), and a partitioned background sweeper / delayed queue (Kafka/SQS) that batch-releases expired holds in Postgres and broadcasts `seats.released` so abandoned carts return to sale within seconds.
5. **Two-Phase Idempotent Payments & Late-Webhook Auto-Refund** — Require an `Idempotency-Key` on every payment request so double-clicks and retries replay the exact cached result instead of double-charging. Persist payment intent before calling the PSP, re-verify hold ownership + fencing token + deadline inside a DB transaction guarded by a hard `UNIQUE(event_id, seat_id)` constraint, and if a slow webhook confirms *after* expiry, immediately mark `REFUNDED_LATE_PAYMENT` and trigger an automatic refund.
6. **Event/Zone Partitioning, Backpressure & Continuous Invariant Audits** — Shard booking writes by `event_id` (and ultra-hot stadium shows by section/zone) to isolate hot keys. Apply per-user/device rate limits, bot detection, and payment circuit breakers at the gateway, and run continuous reconciliation jobs asserting zero duplicate sold seats, zero charged-without-booking payments, and exact seat-to-ledger parity.

---

## High-Level Architecture

```mermaid
flowchart LR
  Users["Fans (Browser Tabs)"] -->|"Read / Hold / Pay"| API["Node.js HTTP Server"]
  API -->|"Real-time Push (SSE)"| Users
  API --> Engine["BookingEngine<br/>(CAS + Fencing + Idempotency)"]
  Engine -->|"BEGIN IMMEDIATE (WAL)"| DB["SQLite (node:sqlite)<br/>seats · holds · bookings<br/>booking_seats PK · payments · audit_log"]
  Sweeper["Expiry Sweeper (1s)<br/>+ Lazy Read/Write Check"] --> Engine
```

---

## Key Features Built

- **Interactive Stadium Seat Map** (`VIP Floor Pit`, `Platinum Lower`, `Gold Mid Bowl`, `Silver Upper Deck`) with aisle gaps, zone filters, live availability counts, and hover tooltips showing tier, gate, status, and fencing version.
- **Real-Time Multi-Tab Sync (SSE)** — Hold, book, or expire a seat in one tab and watch it update instantaneously in every other open tab.
- **Atomic All-or-Nothing Multi-Seat Holds** — Select up to 6 seats; if even 1 seat is claimed concurrently by someone else, the entire hold rolls back cleanly (`409 Conflict`).
- **Auto-Expiring Hold Timer** — Live `MM:SS` countdown bar with a selectable TTL (`5 min` production default, `60s`, or `15s` demo auto-expiry).
- **Idempotent Checkout & Failure Simulation** — Test *Instant Success*, *Bank Decline (keeps hold active for retry)*, *Duplicate Click / Idempotency Replay*, and *Late Payment After Expiry (automatic refund, zero double-sale)*.
- **Digital M-Ticket** — Confirmed bookings generate a BookMyShow/District-style digital pass with Booking ID, Gate, Seats, and deterministic QR code SVG.
- **Concurrency Lab** — Launch 25, 50, or 100 simultaneous HTTP hold requests against the exact same seat right from the browser and verify `1 winner (201)`, `N-1 conflicts (409)`, and live SQL invariant checks (`0` violations).
- **Virtual Waiting Room Preview** — Interactive preview of a BookMyShow/District-style admission queue modal.

---

## Quick Start

**Prerequisites:** Node.js **v22.0.0+** (no `npm install` required — zero external dependencies!).

```bash
cd concert-seat-booking
npm start
```

Open **[http://127.0.0.1:3000](http://127.0.0.1:3000)** in your browser.
*(Tip: open two tabs side-by-side or use the "Acting as" fan switcher in the header to experience real-time multi-user contention.)*

### Run the Automated Concurrency & Invariant Tests

```bash
npm test
```

The test suite spins up an isolated in-memory server + SQLite database and asserts:
1. **200 concurrent fans racing for the exact same seat** → exactly `1` winner (`201`), `199` conflicts (`409`), plus `20` simultaneous idempotent payment retries producing **1** booking ID.
2. **Multi-seat atomic rollback** → overlapping `[s2, s3]` fails cleanly without partially locking `s3`.
3. **Expired hold reclaim & late-payment refund** → after TTL expires, Fan B claims and buys the seat; Fan A's late payment is auto-refunded (`REFUNDED_LATE_PAYMENT`).
4. **Payment decline keeps hold active** → user retries with a new idempotency key and succeeds.
5. **Simulated late webhook** → auto-refunds and returns the seat to `AVAILABLE`.

---

## API Reference

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/health` | Health check + live SSE client count + DB integrity summary |
| `GET` | `/api/events/:eventId/seats` | Live seat map, zone stats, counts & server clock |
| `GET` | `/api/events/:eventId/stream` | Server-Sent Events stream (`seats.held`, `seats.released`, `seats.booked`, `audit`) |
| `POST` | `/api/events/:eventId/holds` | Atomically hold 1–6 seats (`{ userId, seatIds, ttlMs? }`) |
| `DELETE` | `/api/holds/:holdId?userId=...` | Manually release an active hold |
| `POST` | `/api/holds/:holdId/pay` | Idempotent payment (`Idempotency-Key` header required; supports `simulate`: `SUCCESS`, `DECLINED`, `LATE_AFTER_EXPIRY`) |
| `GET` | `/api/events/:eventId/bookings` | Confirmed bookings / M-Tickets |
| `GET` | `/api/payments` | Payment & refund ledger |
| `GET` | `/api/events/:eventId/audit` | Append-only audit log |
| `GET` | `/api/events/:eventId/integrity` | Real-time SQL invariant verification |
| `POST` | `/api/events/:eventId/reset` | Reset demo state back to initial seeded inventory |

---

## Project Structure

```text
concert-seat-booking/
├── package.json
├── README.md
├── src/
│   ├── config.js          # Event metadata, 4 stadium zones, TTL & fee config
│   ├── db.js              # SQLite WAL schema, unique constraints & seed data
│   ├── bookingEngine.js   # Core transactional hold, expiry, payment & audit engine
│   ├── sse.js             # Real-time Server-Sent Events fan-out hub
│   └── server.js          # HTTP server, REST router & static file server
├── public/
│   ├── index.html         # StagePass single-page UI
│   ├── styles.css         # Cinematic dark BookMyShow / District aesthetic
│   └── app.js             # Live seat map, SSE client, countdown, lab & M-Ticket
└── tests/
    └── concurrency.test.js # Automated concurrency & invariant test suite
```
