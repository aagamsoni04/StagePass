import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_EVENT, EXPIRY_SWEEP_INTERVAL_MS, HOST, PORT } from './config.js';
import { createDatabase } from './db.js';
import { BookingEngine, BookingError } from './bookingEngine.js';
import { SSEHub } from './sse.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 1_000_000) {
        req.destroy();
        reject(new BookingError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new BookingError(400, 'INVALID_JSON', 'Request body must be valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(reqPath, res) {
  let cleanPath = reqPath === '/' ? '/index.html' : reqPath;
  cleanPath = path.normalize(cleanPath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, cleanPath);

  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(fullPath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(fullPath);
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

export function createBookingServer({ dbPath = null, startSweeper = true } = {}) {
  const db = createDatabase(dbPath);
  const sseHub = new SSEHub();
  const engine = new BookingEngine(db, sseHub);

  let sweeperTimer = null;
  if (startSweeper) {
    sweeperTimer = setInterval(() => {
      try {
        engine.expireStaleHolds(DEFAULT_EVENT.id);
      } catch (err) {
        console.error('[expiry-sweeper] error:', err);
      }
    }, EXPIRY_SWEEP_INTERVAL_MS);
    if (typeof sweeperTimer.unref === 'function') {
      sweeperTimer.unref();
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const method = req.method || 'GET';

    // Basic CORS for local tooling/testing
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Idempotency-Key');
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      // Health check
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          service: 'concert-seat-booking',
          connectedClients: sseHub.getClientCount(),
          integrity: engine.verifyIntegrity(DEFAULT_EVENT.id),
        });
      }

      // Real-time Server-Sent Events stream
      const sseMatch = pathname.match(/^\/api\/events\/([^/]+)\/stream$/);
      if (method === 'GET' && sseMatch) {
        sseHub.addClient(res, decodeURIComponent(sseMatch[1]));
        return;
      }

      // GET /api/events/:eventId/seats
      const seatsMatch = pathname.match(/^\/api\/events\/([^/]+)\/seats$/);
      if (method === 'GET' && seatsMatch) {
        const eventId = decodeURIComponent(seatsMatch[1]);
        return sendJson(res, 200, engine.getSeatMap(eventId));
      }

      // POST /api/events/:eventId/holds
      const holdsMatch = pathname.match(/^\/api\/events\/([^/]+)\/holds$/);
      if (method === 'POST' && holdsMatch) {
        const eventId = decodeURIComponent(holdsMatch[1]);
        const body = await readJsonBody(req);
        const hold = engine.createHold({
          eventId,
          userId: body.userId,
          seatIds: body.seatIds,
          ttlMs: body.ttlMs,
        });
        return sendJson(res, 201, { ok: true, hold });
      }

      // DELETE /api/holds/:holdId
      const releaseMatch = pathname.match(/^\/api\/holds\/([^/]+)$/);
      if (method === 'DELETE' && releaseMatch) {
        const holdId = decodeURIComponent(releaseMatch[1]);
        const userId = url.searchParams.get('userId') || undefined;
        const result = engine.releaseHold({ holdId, userId });
        return sendJson(res, 200, { ok: true, ...result });
      }

      // POST /api/holds/:holdId/pay
      const payMatch = pathname.match(/^\/api\/holds\/([^/]+)\/pay$/);
      if (method === 'POST' && payMatch) {
        const holdId = decodeURIComponent(payMatch[1]);
        const body = await readJsonBody(req);
        const idempotencyKey =
          req.headers['idempotency-key'] || body.idempotencyKey;
        const { httpStatus, body: respBody } = engine.confirmPayment({
          holdId,
          userId: body.userId,
          idempotencyKey: typeof idempotencyKey === 'string' ? idempotencyKey : '',
          paymentMethod: body.paymentMethod || 'UPI',
          simulate: body.simulate || 'SUCCESS',
        });
        return sendJson(res, httpStatus, respBody);
      }

      // GET /api/events/:eventId/bookings
      const bookingsMatch = pathname.match(/^\/api\/events\/([^/]+)\/bookings$/);
      if (method === 'GET' && bookingsMatch) {
        const eventId = decodeURIComponent(bookingsMatch[1]);
        const userId = url.searchParams.get('userId');
        return sendJson(res, 200, {
          ok: true,
          bookings: engine.getBookings(eventId, userId),
        });
      }

      // GET /api/payments
      if (method === 'GET' && pathname === '/api/payments') {
        return sendJson(res, 200, { ok: true, payments: engine.getPayments(50) });
      }

      // GET /api/events/:eventId/audit
      const auditMatch = pathname.match(/^\/api\/events\/([^/]+)\/audit$/);
      if (method === 'GET' && auditMatch) {
        const eventId = decodeURIComponent(auditMatch[1]);
        return sendJson(res, 200, { ok: true, entries: engine.getAuditLog(eventId, 50) });
      }

      // GET /api/events/:eventId/integrity
      const integrityMatch = pathname.match(/^\/api\/events\/([^/]+)\/integrity$/);
      if (method === 'GET' && integrityMatch) {
        const eventId = decodeURIComponent(integrityMatch[1]);
        return sendJson(res, 200, engine.verifyIntegrity(eventId));
      }

      // POST /api/events/:eventId/reset
      const resetMatch = pathname.match(/^\/api\/events\/([^/]+)\/reset$/);
      if (method === 'POST' && resetMatch) {
        const eventId = decodeURIComponent(resetMatch[1]);
        return sendJson(res, 200, { ok: true, ...engine.resetDemo(eventId) });
      }

      // Static frontend assets
      if (method === 'GET' && !pathname.startsWith('/api/')) {
        return serveStatic(pathname, res);
      }

      return sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: `No route for ${method} ${pathname}` });
    } catch (err) {
      if (err instanceof BookingError) {
        return sendJson(res, err.statusCode, {
          ok: false,
          error: err.code,
          message: err.message,
          ...err.extra,
        });
      }
      console.error('[server] unhandled error:', err);
      return sendJson(res, 500, {
        ok: false,
        error: 'INTERNAL_ERROR',
        message: 'Unexpected server error',
      });
    }
  });

  const close = () =>
    new Promise((resolve) => {
      if (sweeperTimer) clearInterval(sweeperTimer);
      sseHub.closeAll();
      server.close(() => {
        try {
          db.close();
        } catch {
          // ignore
        }
        resolve();
      });
    });

  return { server, db, engine, sseHub, close };
}

// Start directly when executed via `node src/server.js`
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { server } = createBookingServer();
  server.listen(PORT, HOST, () => {
    console.log(`\n  Concert Seat Booking Engine running at http://${HOST}:${PORT}`);
    console.log(`  Event: ${DEFAULT_EVENT.title} (${DEFAULT_EVENT.venue}, ${DEFAULT_EVENT.city})`);
    console.log(`  DB: SQLite WAL mode with hard UNIQUE(event_id, seat_id) guard\n`);
  });
}
