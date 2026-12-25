'use strict';
// LAN discovery over UDP broadcast.
// The manager shouts "I'm here" every 2 seconds on every network card.
// Nodes listen and use the sender's address, so this works without guessing the "right" IP.

const dgram = require('dgram');
const EventEmitter = require('events');
const { localNetworks } = require('./util');

const DISCOVERY_PORT = 47801;
const MAGIC = 'framegrid/2';

class Broadcaster {
  constructor({ farmName, httpPort, instanceId, getInfo }) {
    this.farmName = farmName;
    this.httpPort = httpPort;
    this.instanceId = instanceId;
    this.getInfo = getInfo || (() => ({}));
    this.socket = null;
    this.timer = null;
  }

  start() {
    this.socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.socket.on('error', () => { /* network changes are normal; keep going */ });
    this.socket.bind(0, () => {
      try { this.socket.setBroadcast(true); } catch { /* ignore */ }
      this.send();
      this.timer = setInterval(() => this.send(), 2000);
    });
  }

  send() {
    if (!this.socket) return;
    const payload = Buffer.from(JSON.stringify({
      magic: MAGIC,
      farm: this.farmName,
      port: this.httpPort,
      id: this.instanceId,
      ...this.getInfo(),
    }));
    const targets = new Set(['255.255.255.255']);
    for (const net of localNetworks()) targets.add(net.broadcast);
    for (const target of targets) {
      try {
        this.socket.send(payload, DISCOVERY_PORT, target, () => {});
      } catch { /* interface went away */ }
    }
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    if (this.socket) {
      try { this.socket.close(); } catch { /* ignore */ }
    }
    this.socket = null;
  }
}

/** Listens for manager announcements. Emits 'manager' with { url, farm, id, startedAt, jobs, name }. */
class Listener extends EventEmitter {
  constructor({ farmName }) {
    super();
    this.farmName = farmName;
    this.socket = null;
    this.seen = new Map();
    this.retry = null;
    this.closed = false;
  }

  /** Opens the port; when it is taken (another program, sleep/resume) `keepTrying` opens it again later. */
  start({ keepTrying = false } = {}) {
    return new Promise((resolve) => {
      this.socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      this.socket.on('error', (err) => {
        const closed = this.closed;
        this.stop();
        resolve(false);
        if (keepTrying && !closed) {
          this.closed = false;
          this.retry = setTimeout(() => this.start({ keepTrying }), 5000);
        }
        if (this.listenerCount('error')) this.emit('error', err);
      });
      this.socket.on('message', (msg, rinfo) => {
        let data;
        try {
          data = JSON.parse(msg.toString('utf8'));
        } catch {
          return;
        }
        if (!data || data.magic !== MAGIC || typeof data.farm !== 'string' || typeof data.id !== 'string' ||
            !data.id || !Number.isInteger(data.port) || data.port < 1 || data.port > 65535) return;
        if ((data.farm || '').toLowerCase() !== (this.farmName || '').toLowerCase()) return;
        const info = { ...data, address: rinfo.address, url: `http://${rinfo.address}:${data.port}`, seenAt: Date.now() };
        this.seen.set(data.id, info);
        this.emit('manager', info);
      });
      this.socket.bind(DISCOVERY_PORT, () => resolve(true));
    });
  }

  managers(maxAgeMs = 8000) {
    const now = Date.now();
    return [...this.seen.values()].filter((m) => now - m.seenAt < maxAgeMs);
  }

  stop() {
    this.closed = true;
    clearTimeout(this.retry);
    this.retry = null;
    if (this.socket) {
      try { this.socket.close(); } catch { /* ignore */ }
    }
    this.socket = null;
  }
}

/** Wait up to timeoutMs for a manager of this farm. Resolves with info or null. */
async function discoverOnce({ farmName, timeoutMs = 3500, ignoreId = null }) {
  const listener = new Listener({ farmName });
  const ok = await listener.start();
  if (!ok) {
    listener.stop();
    return null;
  }
  return new Promise((resolve) => {
    const done = (value) => {
      clearTimeout(timer);
      listener.stop();
      resolve(value);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    listener.on('manager', (info) => {
      if (ignoreId && info.id === ignoreId) return;
      done(info);
    });
  });
}

module.exports = { Broadcaster, Listener, discoverOnce, DISCOVERY_PORT, MAGIC };
