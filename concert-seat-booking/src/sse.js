/**
 * Lightweight Server-Sent Events (SSE) hub for real-time seat map fan-out.
 * In production at 500k users, this maps to a horizontally scaled WebSocket/SSE
 * edge tier subscribed to Redis Pub/Sub or Kafka seat-state-change topics.
 */
export class SSEHub {
  constructor() {
    this.clients = new Set();
    this.heartbeatTimer = setInterval(() => {
      this.broadcastRaw(': heartbeat\n\n');
    }, 15000);
    if (typeof this.heartbeatTimer.unref === 'function') {
      this.heartbeatTimer.unref();
    }
  }

  addClient(res, eventId) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const client = { res, eventId, connectedAt: Date.now() };
    this.clients.add(client);

    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, connectedClients: this.clients.size, serverTime: Date.now() })}\n\n`);

    res.on('close', () => {
      this.clients.delete(client);
    });
    return client;
  }

  broadcast(eventName, payload, eventId = null) {
    const serialized = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.clients) {
      if (eventId && client.eventId && client.eventId !== eventId) continue;
      try {
        client.res.write(serialized);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  broadcastRaw(chunk) {
    for (const client of this.clients) {
      try {
        client.res.write(chunk);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  getClientCount() {
    return this.clients.size;
  }

  closeAll() {
    clearInterval(this.heartbeatTimer);
    for (const client of this.clients) {
      try {
        client.res.end();
      } catch {
        // ignore close errors
      }
    }
    this.clients.clear();
  }
}
