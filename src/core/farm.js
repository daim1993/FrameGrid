'use strict';
// Decides what this PC is (manager, node, or both) and wires the pieces together.

const EventEmitter = require('events');
const { Manager } = require('./manager');
const { RenderNode } = require('./node');
const { Listener, discoverOnce } = require('./discovery');
const { Encoder } = require('./encoder');
const { hostname, primaryIp, localNetworks } = require('./util');
const { PeerServer } = require('../sync/peer');

class Farm extends EventEmitter {
  constructor({ settings, dataDir, version, registry, log }) {
    super();
    this.settings = settings;
    this.dataDir = dataDir;
    this.version = version;
    this.registry = registry;
    this.log = log || (() => {});
    this.manager = null;
    this.node = null;
    this.listener = null;
    this.phase = 'idle';
    this.role = null;
    this.port = null;
    this.error = null;
    this.otherManagers = [];
    this.currentManagerId = null;
    this.conflictTimer = null;
    this.encoder = new Encoder({ getFfmpegPath: () => this.settings.value('ffmpegPath'), log: this.log });
    // File sharing for Farm Sync runs for the whole life of the app (not restarted with the farm).
    this.peer = new PeerServer({ dataDir, getToken: () => this.settings.value('token'), log: this.log, getCacheRoot: () => this.settings.value('cacheDir'),
      getLocate: () => ({ enabled: this.settings.value('shareOnRequest') !== false, searchDirs: this.settings.value('searchDirs') || [], pathMaps: this.settings.value('pathMaps') || [] }),
    });
    this.peerReady = null;
    this.queue = Promise.resolve(); // start, stop and restart run one after the other
  }

  serial(fn) {
    const next = this.queue.then(fn);
    this.queue = next.catch(() => {});
    return next;
  }

  ensurePeer() {
    if (!this.peerReady) {
      this.peerReady = this.peer.start().then((port) => {
        if (!port) this.peerReady = null; // try again next time
        return port;
      });
    }
    return this.peerReady;
  }

  setPhase(phase) {
    this.phase = phase;
    this.emit('change');
  }

  start(options) {
    return this.serial(() => this.doStart(options));
  }

  async doStart({ forceRole = null } = {}) {
    await this.ensurePeer();
    const s = this.settings.get();
    this.error = null;
    let role = forceRole || s.role;
    if (s.managerUrl) role = 'node';
    else if (role === 'auto') {
      this.setPhase('discovering');
      const found = await discoverOnce({ farmName: s.farmName, timeoutMs: 3500 });
      role = found ? 'node' : 'manager';
      if (found) this.log('info', `Found manager ${found.name || ''} at ${found.url}`);
      else this.log('info', 'No manager found on the network, this PC becomes the manager');
    }

    if (role === 'manager') {
      try {
        await this.startManager(s);
      } catch (err) {
        this.error = `Could not start the manager: ${err.message}`;
        this.log('error', this.error);
        role = 'node';
      }
    }
    this.role = role;
    if (role === 'node' && !s.managerUrl) await this.startListener(s);
    if (s.role === 'auto' && !forceRole && role === 'manager') await this.startConflictWatch(s);

    this.node = new RenderNode({
      settings: this.settings,
      registry: this.registry,
      dataDir: this.dataDir,
      version: this.version,
      log: this.log,
      resolveManager: async () => this.managerUrl(),
      peer: this.peer,
      encoder: this.encoder,
      canRender: () => role !== 'manager' || this.settings.value('renderLocally') !== false,
    });
    this.node.on('change', () => this.emit('change'));
    this.node.on('task-start', (e) => this.emit('task-start', e));
    this.node.on('task-end', (e) => this.emit('task-end', e));
    this.node.start(); // a manager-only PC still reports in, to share files and make MP4s
    this.setPhase('running');
  }

  async startManager(s) {
    let lastErr;
    for (let i = 0; i < 6; i += 1) {
      const port = s.port + i;
      const manager = new Manager({ dataDir: this.dataDir, version: this.version, log: this.log, encoder: this.encoder });
      try {
        await manager.start({ port, token: s.token, farmName: s.farmName });
        this.manager = manager;
        this.port = port;
        manager.on('change', () => this.emit('farm-change'));
        manager.on('job-finished', (job) => this.emit('job-finished', job));
        manager.on('job-failed', (job) => this.emit('job-failed', job));
        manager.on('encode-finished', (job) => this.emit('encode-finished', job));
        if (i > 0) this.log('warn', `Port ${s.port} was busy, using ${port}`);
        return;
      } catch (err) {
        lastErr = err;
        manager.stop();
        if (err.code !== 'EADDRINUSE' && err.code !== 'EACCES') break;
      }
    }
    throw lastErr;
  }

  async startListener(s) {
    this.listener = new Listener({ farmName: s.farmName });
    this.listener.on('error', (err) => this.log('warn', `Manager discovery on UDP 47801: ${err.message}`));
    this.listener.on('manager', (m) => {
      if (!this.seenManagers) this.seenManagers = new Set();
      if (this.seenManagers.has(m.url)) return; // it calls every 2 seconds, only news matters here
      this.seenManagers.add(m.url);
      this.emit('change');
    });
    await this.listener.start({ keepTrying: true });
  }

  /** In auto mode two PCs can both decide to be manager. The newer, empty one steps down. */
  async startConflictWatch(s) {
    await this.startListener(s);
    this.conflictTimer = setInterval(() => {
      if (!this.manager || !this.listener) return;
      const others = this.listener.managers().filter((m) => m.id !== this.manager.instanceId);
      this.otherManagers = others;
      const mine = { jobs: this.manager.jobs.length, startedAt: this.manager.startedAt };
      const better = others.find((o) => (o.jobs > 0 && mine.jobs === 0) || (o.jobs === 0 && mine.jobs === 0 && String(o.startedAt) < String(mine.startedAt)));
      if (better) {
        this.log('info', `Another manager (${better.name}) is already running, this PC joins it as a render node`);
        this.restart({ forceRole: 'node' }).catch((err) => this.log('error', `Could not join the other manager: ${err.message}`));
      }
    }, 5000);
  }

  managerUrl() {
    const fixed = this.settings.value('managerUrl');
    if (fixed) return fixed;
    if (this.manager) return `http://127.0.0.1:${this.port}`;
    if (!this.listener) return null;
    const list = this.listener.managers(10000);
    if (!list.length) return null;
    const same = list.find((m) => m.id === this.currentManagerId);
    const pick = same || list.sort((a, b) => (b.jobs || 0) - (a.jobs || 0) || String(a.startedAt).localeCompare(String(b.startedAt)))[0];
    this.currentManagerId = pick.id;
    this.otherManagers = list.filter((m) => m.id !== pick.id);
    return pick.url;
  }

  stop() {
    return this.serial(() => this.doStop());
  }

  async doStop() {
    clearInterval(this.conflictTimer);
    this.conflictTimer = null;
    if (this.node) await this.node.stop();
    this.node = null;
    if (this.manager) this.manager.stop();
    this.manager = null;
    if (this.listener) this.listener.stop();
    this.listener = null;
    this.role = null;
  }

  /** Several changes in a row lead to one restart with the newest settings, never to a lost one. */
  restart({ forceRole } = {}) {
    if (this.pendingRestart) {
      this.pendingRestart.forceRole = forceRole;
      return this.pendingRestart.promise;
    }
    const pending = { forceRole };
    this.pendingRestart = pending;
    pending.promise = this.serial(async () => {
      this.pendingRestart = null;
      try {
        await this.doStop();
        await this.doStart({ forceRole: pending.forceRole });
      } finally {
        this.emit('change');
      }
    });
    return pending.promise;
  }

  /** Is this PC needed right now (renders, runs the queue, or sends and receives files for a render)? */
  busy() {
    return !!(this.node && this.node.current) || !!(this.manager && this.manager.jobs.some((j) => ['rendering', 'encoding'].includes(j.status))) ||
      Date.now() - this.peer.lastUsed < 15 * 60 * 1000;
  }

  async api(method, route, body, timeoutMs = 8000) {
    const url = this.managerUrl();
    if (!url) {
      const err = new Error('Not connected to a farm manager yet');
      err.status = 503;
      throw err;
    }
    const headers = { 'Content-Type': 'application/json' };
    const token = this.settings.value('token');
    if (token) headers['x-framegrid-token'] = token;
    const res = await fetch(url + route, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 204) return null;
    const type = res.headers.get('content-type') || '';
    if (type.startsWith('image/')) {
      if (!res.ok) return null;
      return { bytes: Buffer.from(await res.arrayBuffer()), type, frame: res.headers.get('x-frame') };
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  status() {
    const s = this.settings.get();
    return {
      phase: this.phase,
      role: this.role,
      configuredRole: s.role,
      isManager: !!this.manager,
      managerUrl: this.managerUrl(),
      port: this.port,
      farmName: s.farmName,
      error: this.error,
      hostname: hostname(),
      ip: primaryIp(),
      ips: localNetworks().map((n) => n.address),
      version: this.version,
      node: this.node ? this.node.state() : null,
      nodeRunning: !!(this.node && this.node.running && this.node.canRender()),
      otherManagers: (this.otherManagers || []).map((m) => ({ name: m.name, url: m.url, jobs: m.jobs })),
      ffmpeg: this.encoder.available(),
      peerUrl: this.peer.url(),
    };
  }
}

module.exports = { Farm };
