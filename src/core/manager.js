'use strict';
// The farm manager: owns the job queue, hands out chunks, tracks nodes.
// Plain Node (http + JSON file), no database, no Python.

const http = require('http');
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { URL } = require('url');
const { uid, nowIso, readJsonSafe, writeJsonAtomic, hostname, clamp, toInt } = require('./util');
const { Broadcaster } = require('./discovery');
const { finalFramePath, PREVIEW_EXT } = require('./frames');

const API_VERSION = 2;
const ENGINE_IDS = ['aftereffects', 'blender', 'max', 'unreal'];
const OFFLINE_AFTER_MS = Number(process.env.FRAMEGRID_OFFLINE_MS) || 20000;
const MAX_FRAMES = 1000000; // a typo in the frame range must not eat all memory
const MAX_CHUNKS = 5000;
const BODY_LIMIT = 4 * 1024 * 1024;
const JOB_BODY_LIMIT = 256 * 1024 * 1024; // the file list of a big Unreal project is tens of MB
const ACTIVE = ['queued', 'rendering', 'paused', 'encoding'];
const MIN_CHUNK = { aftereffects: 10, blender: 1, max: 2, unreal: 20 };

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function cleanAddr(a) {
  return String(a || '').replace(/^::ffff:/, '');
}
function isLoopback(a) {
  return !a || a === '::1' || a.startsWith('127.');
}
function withHost(url, host) {
  try {
    const u = new URL(url);
    u.hostname = host;
    return u.toString().replace(/\/$/, '');
  } catch {
    return url;
  }
}

class Manager extends EventEmitter {
  constructor({ dataDir, version, log, encoder }) {
    super();
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'farm-state.json');
    this.version = version;
    this.log = log || (() => {});
    this.encoder = encoder || null;
    this.instanceId = uid('m');
    this.startedAt = nowIso();
    this.server = null;
    this.broadcaster = null;
    this.watchdog = null;
    this.saveTimer = null;
    this.speed = []; // [{t, n, job}] recent frame completions for live speed/ETA
    this.lanAddress = null; // this PC's address as other PCs reach it
    this.seq = 0;
    this.load();
  }

  // ---------- persistence ----------
  load() {
    const { data: saved, recovered, damaged } = readJsonSafe(this.file, {});
    const data = saved || {};
    if (recovered) this.log('warn', 'The saved render queue was damaged. The last good copy was restored.');
    else if (damaged) this.log('error', `The saved render queue was damaged and could not be restored. A copy is in ${this.file}.damaged`);
    this.jobs = (Array.isArray(data.jobs) ? data.jobs : []).filter((j) => j && j.id && j.output && Array.isArray(j.tasks) && ENGINE_IDS.includes(j.engine));
    this.workers = data.workers && typeof data.workers === 'object' ? data.workers : {};
    this.seq = data.seq || 0;
    const now = Date.now();
    for (const w of Object.values(this.workers)) {
      // give nodes that were rendering when the manager stopped a short grace period to report back
      w.lastSeenMs = now;
      w.online = false;
    }
    for (const job of this.jobs) {
      if (!Array.isArray(job.assigned)) job.assigned = [];
      job.createdAt = String(job.createdAt || '');
      if (job.status === 'encoding' && !(job.encode && job.encode.status === 'home')) {
        job.status = 'done';
        if (job.encode && job.encode.status === 'running') job.encode.status = 'interrupted'; // made again in start()
      }
      for (const t of job.tasks || []) if (t.seq > this.seq) this.seq = t.seq;
    }
  }

  save(immediate = false) {
    const write = () => {
      this.saveTimer = null;
      try {
        writeJsonAtomic(this.file, { version: API_VERSION, seq: this.seq, jobs: this.jobs, workers: this.workers }, { backup: true, compact: true });
      } catch (err) {
        this.log('warn', `Could not save farm state: ${err.message}`);
      }
    };
    if (immediate) {
      clearTimeout(this.saveTimer);
      write();
      return;
    }
    if (!this.saveTimer) this.saveTimer = setTimeout(write, 700);
  }

  // ---------- lifecycle ----------
  start({ port, token, farmName }) {
    this.port = port;
    this.token = token || '';
    this.farmName = farmName;
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        this.handle(req, res).catch((err) => {
          this.log('error', `API error: ${err.message}`);
          res.destroy();
        });
      });
      this.server.requestTimeout = 10 * 60 * 1000;
      this.server.on('error', (err) => reject(err));
      this.server.listen(port, '0.0.0.0', () => {
        this.server.removeAllListeners('error');
        this.server.on('error', (err) => this.log('error', `Manager server error: ${err.message}`));
        this.broadcaster = new Broadcaster({
          farmName,
          httpPort: port,
          instanceId: this.instanceId,
          getInfo: () => ({ name: hostname(), startedAt: this.startedAt, jobs: this.jobs.length, secure: !!this.token, version: this.version }),
        });
        this.broadcaster.start();
        this.watchdog = setInterval(() => {
          try { this.tick(); } catch (err) { this.log('error', `Farm check failed: ${err.stack || err.message}`); }
        }, 3000);
        for (const job of this.jobs) if (job.encode && job.encode.status === 'interrupted') this.startEncode(job);
        this.log('info', `Manager listening on port ${port} (farm "${farmName}")`);
        resolve();
      });
    });
  }

  stop() {
    clearInterval(this.watchdog);
    this.watchdog = null;
    if (this.broadcaster) this.broadcaster.stop();
    this.broadcaster = null;
    const wasRunning = !!this.server && this.server.listening;
    if (this.server) {
      try { this.server.close(); } catch { /* ignore */ }
      if (this.server.closeAllConnections) this.server.closeAllConnections();
    }
    this.server = null;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (wasRunning || this.jobs.length) this.save(true);
  }

  // ---------- helpers ----------
  manifestPath(jobId) {
    return path.join(this.dataDir, 'manifests', `${String(jobId).replace(/[^\w.-]/g, '_')}.json`);
  }

  findJob(id) {
    return this.jobs.find((j) => j.id === id) || null;
  }

  findTask(taskId) {
    for (const job of this.jobs) {
      const task = (job.tasks || []).find((t) => t.id === taskId);
      if (task) return { job, task };
    }
    return { job: null, task: null };
  }

  onlineWorkers() {
    return Object.values(this.workers).filter((w) => w.online);
  }

  capableWorkers(job, { exclude = null } = {}) {
    return this.onlineWorkers().filter((w) =>
      w.name !== exclude &&
      w.enabled !== false &&
      !w.paused &&
      w.engines && w.engines[job.engine] &&
      (!job.assigned || !job.assigned.length || job.assigned.includes(w.name)));
  }

  nextSeq() {
    this.seq += 1;
    return this.seq;
  }

  makeTask(job, start, end, extra = {}) {
    return {
      id: `${job.id}-${this.nextSeq().toString(36)}`,
      seq: this.seq,
      start,
      end,
      status: 'queued',
      worker: null,
      attempts: 0,
      failedOn: [],
      framesDone: 0,
      frames: 0,
      startedAt: null,
      finishedAt: null,
      error: null,
      log: [],
      ...extra,
    };
  }

  // ---------- jobs ----------
  /** The address another PC should use for a PC that talks to us from `remote`. */
  reachableHost(remote) {
    const r = cleanAddr(remote);
    if (!isLoopback(r)) return r;
    return this.lanAddress;
  }

  createJob(body, conn = {}) {
    const engine = String(body.engine || '');
    if (!ENGINE_IDS.includes(engine)) throw new HttpError(400, `Unknown engine "${engine}"`);
    const project = String(body.project || '').trim();
    if (!project) throw new HttpError(400, 'Choose a project file first.');
    const output = body.output || {};
    if (!output.dir) throw new HttpError(400, 'Choose an output folder.');

    let start = toInt(body.start);
    let end = toInt(body.end);
    if ((start == null) !== (end == null)) throw new HttpError(400, 'Enter both the first and the last frame, or leave both empty.');
    if (start != null && start > end) throw new HttpError(400, 'The first frame must be before the last frame.');
    if (start != null && end - start + 1 > MAX_FRAMES) throw new HttpError(400, `That is ${(end - start + 1).toLocaleString('en-US')} frames. Check the frame range (the limit is ${MAX_FRAMES.toLocaleString('en-US')}).`);
    const badChar = String(output.prefix ?? '').match(/[<>:"/\\|?*\x00-\x1f]/);
    if (badChar) throw new HttpError(400, `File names cannot contain ${badChar[0] < ' ' ? 'control characters' : badChar[0]}. Change "File names start with".`);
    if (String(output.prefix ?? '').startsWith('.')) throw new HttpError(400, 'File names cannot start with a dot.');
    const kind = body.kind === 'movie' ? 'movie' : 'sequence';
    const assigned = Array.isArray(body.assigned) ? body.assigned.filter(Boolean).map(String) : [];

    const job = {
      id: uid('j'),
      name: String(body.name || path.basename(project)).slice(0, 200),
      engine,
      project,
      params: body.params && typeof body.params === 'object' ? body.params : {},
      start,
      end,
      kind,
      format: String(body.format || ''),
      output: { dir: String(output.dir), prefix: String(output.prefix ?? ''), pad: clamp(toInt(output.pad, 5), 1, 8) },
      outputExt: body.ext || null,
      priority: clamp(toInt(body.priority, 0), -1, 2),
      maxRetries: clamp(toInt(body.maxRetries, 2), 0, 10),
      assigned,
      submittedBy: String(body.submittedBy || ''),
      createdAt: nowIso(),
      startedAt: null,
      finishedAt: null,
      status: 'queued',
      encode: body.encode && body.encode.enabled ? { enabled: true, fps: Number(body.encode.fps) || 30, status: 'waiting' } : { enabled: false },
      notes: Array.isArray(body.notes) ? body.notes.slice(0, 5).map(String) : [],
      tasks: [],
      chunk: 0,
      transfer: body.transfer === 'sync' ? 'sync' : 'direct',
      home: null,
      syncedNodes: [],
    };
    if (job.transfer === 'sync' && body.home && (body.home.url || (body.home.urls || []).length)) {
      const offered = [...(Array.isArray(body.home.urls) ? body.home.urls : []), body.home.url].filter(Boolean).map(String);
      const host = this.reachableHost(conn.remote);
      const best = host && offered[0] ? withHost(offered[0], host) : offered[0];
      const urls = [...new Set([best, ...offered])];
      job.home = { name: String(body.home.name || ''), url: urls[0], urls };
    }
    if (job.transfer === 'sync') {
      const manifest = body.manifest || {};
      const files = Array.isArray(manifest.files) ? manifest.files.filter((f) => f && /^[a-f0-9]{24}$/.test(f.id) && f.path && Number.isFinite(f.size)) : [];
      if (!job.home) throw new HttpError(400, 'Farm Sync needs the address of the submitting PC.');
      if (!files.length) throw new HttpError(400, 'No project files to send.');
      job.manifestInfo = { files: files.length, bytes: files.reduce((a, f) => a + f.size, 0), missing: Array.isArray(manifest.missing) ? manifest.missing.length : 0 };
      writeJsonAtomic(this.manifestPath(job.id), { project: manifest.project || files[0].id, files, missing: (manifest.missing || []).slice(0, 500) });
    }

    if (start == null || kind === 'movie') {
      job.chunk = start == null ? 0 : end - start + 1;
      job.tasks.push(this.makeTask(job, start, end));
    } else {
      const total = end - start + 1;
      let chunk = toInt(body.chunk, 0);
      if (!chunk || chunk < 1) {
        const capable = Math.max(1, this.capableWorkers(job).length);
        const perNode = engine === 'blender' ? 4 : 3;
        chunk = clamp(Math.ceil(total / (capable * perNode)), MIN_CHUNK[engine] || 1, 250);
      }
      chunk = Math.min(Math.max(chunk, Math.ceil(total / MAX_CHUNKS)), total);
      job.chunk = chunk;
      for (let s = start; s <= end; s += chunk) {
        job.tasks.push(this.makeTask(job, s, Math.min(s + chunk - 1, end)));
      }
    }
    this.jobs.push(job);
    this.save();
    this.log('info', `Job "${job.name}" queued: ${job.tasks.length} chunk(s) on ${engine}`);
    this.emit('change');
    return this.jobView(job);
  }

  jobAction(id, action, body = {}) {
    if (action === 'clear-finished') {
      const before = this.jobs.length;
      for (const j of this.jobs) if (['done', 'cancelled'].includes(j.status)) fs.rm(this.manifestPath(j.id), { force: true }, () => {});
      this.jobs = this.jobs.filter((j) => !['done', 'cancelled'].includes(j.status));
      this.save();
      return { removed: before - this.jobs.length };
    }
    const job = this.findJob(id);
    if (!job) throw new HttpError(404, 'Job not found');
    const now = nowIso();
    switch (action) {
      case 'pause':
        if (['queued', 'rendering'].includes(job.status)) job.status = 'paused';
        break;
      case 'resume':
        if (job.status === 'paused') {
          job.status = 'queued';
          this.recompute(job);
        }
        break;
      case 'cancel':
        if (!ACTIVE.includes(job.status)) break; // finished in the meantime
        if (job.status === 'encoding') { // every frame is there, only the MP4 is dropped
          job.status = 'done';
          job.encode = { ...job.encode, enabled: false, status: 'cancelled' };
          break;
        }
        job.status = 'cancelled';
        job.finishedAt = now;
        for (const t of job.tasks) {
          if (t.status === 'queued' || t.status === 'running') {
            t.status = 'cancelled';
            t.finishedAt = now;
          }
        }
        break;
      case 'retry': {
        let count = 0;
        for (const t of job.tasks) {
          if (t.status === 'failed' || t.status === 'cancelled') {
            Object.assign(t, { status: 'queued', worker: null, attempts: 0, failedOn: [], error: null, framesDone: 0, finishedAt: null });
            count += 1;
          }
        }
        if (count) {
          job.status = 'queued';
          job.finishedAt = null;
          if (job.encode && job.encode.enabled) job.encode.status = 'waiting';
          this.recompute(job);
        }
        break;
      }
      case 'priority':
        job.priority = clamp(toInt(body.priority, 0), -1, 2);
        break;
      case 'delete':
        this.jobs = this.jobs.filter((j) => j !== job);
        fs.rm(this.manifestPath(job.id), { force: true }, () => {});
        this.save();
        this.emit('change');
        return { deleted: true };
      case 'encode':
        if (job.status === 'done') {
          job.encode = { enabled: true, fps: Number(body.fps) || job.encode.fps || 30, status: 'waiting' };
          this.startEncode(job);
        }
        break;
      default:
        throw new HttpError(400, `Unknown action ${action}`);
    }
    this.save();
    this.emit('change');
    return this.jobView(job);
  }

  recompute(job) {
    if (job.status === 'cancelled') return;
    const c = { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 };
    for (const t of job.tasks) c[t.status] = (c[t.status] || 0) + 1;
    const prev = job.status;
    if (job.status === 'paused' && (c.queued || c.running)) return;
    if (c.running) job.status = 'rendering';
    else if (c.queued) job.status = job.startedAt ? 'rendering' : 'queued';
    else if (c.failed) job.status = 'failed';
    else job.status = 'done';

    if (['done', 'failed'].includes(job.status)) {
      job.finishedAt = job.finishedAt || nowIso();
    } else {
      job.finishedAt = null;
    }
    if (prev !== job.status && job.status === 'done') {
      this.log('info', `Job "${job.name}" finished`);
      this.emit('job-finished', this.jobView(job));
      if (job.encode && job.encode.enabled && job.encode.status === 'waiting') this.startEncode(job);
    }
    if (prev !== job.status && job.status === 'failed') {
      this.emit('job-failed', this.jobView(job));
    }
  }

  async startEncode(job) {
    if (job.kind === 'movie') return;
    if (job.transfer === 'sync') {
      // the frames are on the submitting PC: it makes the MP4 (picked up on its next heartbeat)
      job.encode.status = 'home';
      job.status = 'encoding';
      this.save();
      this.emit('change');
      return;
    }
    if (!this.encoder) return;
    const encode = job.encode;
    job.encode.status = 'running';
    job.status = 'encoding';
    this.emit('change');
    try {
      const result = await this.encoder.encode(job);
      if (job.encode !== encode) return; // cancelled meanwhile
      job.encode.status = 'done';
      job.encode.file = result.file;
      this.log('info', `MP4 ready: ${result.file}`);
      this.emit('encode-finished', this.jobView(job));
    } catch (err) {
      if (job.encode !== encode) return;
      job.encode.status = 'failed';
      job.encode.error = String(err.message || err);
      this.log('warn', `MP4 encode failed for "${job.name}": ${job.encode.error}`);
    }
    if (this.findJob(job.id) && job.status === 'encoding') job.status = 'done';
    this.save();
    this.emit('change');
  }

  // ---------- nodes ----------
  heartbeat(body, conn = {}) {
    const name = String(body.name || '').trim();
    if (!name) throw new HttpError(400, 'Node name missing');
    const now = Date.now();
    const known = this.workers[name];
    if (known && known.online && known.instance && body.instance && known.instance !== body.instance &&
        known.ip && body.ip && known.ip !== body.ip && now - (known.lastSeenMs || 0) < OFFLINE_AFTER_MS) {
      // Two PCs with one name (cloned Windows) would keep taking each other's chunks away.
      throw new HttpError(409, `Another PC (${known.ip}) already uses the name ${name}. Give this PC its own name in Settings → This PC.`);
    }
    const isNew = !known;
    const wasOffline = !isNew && !this.workers[name].online;
    let dirty = isNew || wasOffline;
    const w = this.workers[name] || (this.workers[name] = { name, enabled: true, firstSeen: nowIso(), framesRendered: 0 });
    if (!Number.isInteger(w.color)) w.color = this.freeColor();
    Object.assign(w, {
      instance: body.instance || null,
      ip: body.ip || w.ip,
      version: body.version || w.version,
      engines: body.engines || {},
      sys: body.sys || w.sys,
      status: body.status || 'idle',
      paused: !!body.paused,
      lastSeen: nowIso(),
      lastSeenMs: now,
      online: true,
      message: body.message || null,
      peerUrl: body.peerUrl || w.peerUrl || null,
    });
    const remote = cleanAddr(conn.remote);
    if (!isLoopback(remote) && conn.local) this.lanAddress = cleanAddr(conn.local);
    if (w.peerUrl) {
      const host = this.reachableHost(remote);
      w.peerUrls = [...new Set([host ? withHost(w.peerUrl, host) : null, ...(Array.isArray(body.peerUrls) ? body.peerUrls : []), w.peerUrl].filter(Boolean))];
      w.peerUrl = w.peerUrls[0];
    }
    for (const jobId of Array.isArray(body.synced) ? body.synced.slice(-100) : []) {
      const j = this.findJob(jobId);
      if (j && j.syncedNodes && !j.syncedNodes.includes(name)) j.syncedNodes.push(name);
    }

    let cancel = false;
    if (body.taskId) {
      const { job, task } = this.findTask(body.taskId);
      if (!task || task.status !== 'running' || task.worker !== name || !job || job.status === 'cancelled' ||
          (body.attempt != null && body.attempt !== task.attempts)) {
        cancel = true;
      } else {
        const fd = toInt(body.framesDone, 0);
        if (fd > task.framesDone) {
          this.speed.push({ t: now, n: fd - task.framesDone, job: job.id });
          task.framesDone = fd;
          dirty = true;
        }
        if (Array.isArray(body.log)) task.log = body.log.slice(-80);
        task.sync = body.sync && body.sync.total ? { done: Number(body.sync.done) || 0, total: Number(body.sync.total) } : null;
        task.progressAt = nowIso();
        w.taskId = task.id;
      }
    } else {
      w.taskId = null;
    }

    // Tasks we think this node runs but it no longer reports: it restarted. Put them back in the queue.
    for (const job of this.jobs) {
      for (const t of job.tasks) {
        if (t.status === 'running' && t.worker === name && t.id !== body.taskId) {
          const age = now - Date.parse(t.startedAt || 0);
          if (age > 15000) {
            this.requeue(job, t, 'node restarted');
            dirty = true;
          }
        }
      }
    }
    this.trimSpeed();
    if (dirty) {
      this.save();
      this.emit('change');
    }
    // MP4s of Farm Sync jobs are made by the PC that holds the frames.
    const encode = this.jobs
      .filter((j) => j.transfer === 'sync' && j.encode && j.encode.status === 'home' && j.home && j.home.name === name)
      .map((j) => ({ id: j.id, name: j.name, output: j.output, outputExt: j.outputExt, start: j.start, encode: j.encode }));
    return { ok: true, cancel, enabled: w.enabled !== false, farm: this.farmName, managerId: this.instanceId, encode };
  }

  /** Every PC keeps its colour for good, also when others join or leave. */
  freeColor() {
    const used = new Set(Object.values(this.workers).map((w) => w.color));
    let i = 0;
    while (used.has(i)) i += 1;
    return i;
  }

  requeue(job, task, reason) {
    Object.assign(task, { status: 'queued', worker: null, framesDone: 0, error: reason, startedAt: null });
    this.log('warn', `Chunk ${task.start ?? ''}-${task.end ?? ''} of "${job.name}" re-queued (${reason})`);
    this.recompute(job);
  }

  claim(body) {
    const name = String(body.name || '');
    const w = this.workers[name];
    if (!w || w.enabled === false || body.paused) return { task: null };
    const engines = Array.isArray(body.engines) ? body.engines : Object.keys(w.engines || {});
    const candidates = this.jobs
      .filter((j) => ['queued', 'rendering'].includes(j.status) && engines.includes(j.engine) && (!j.assigned.length || j.assigned.includes(name)))
      .sort((a, b) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt));

    for (const job of candidates) {
      const queued = job.tasks.filter((t) => t.status === 'queued').sort((a, b) => a.seq - b.seq);
      if (!queued.length) continue;
      let task = null;
      for (const t of queued) {
        if (!t.failedOn.includes(name)) { task = t; break; }
        // This node failed it before: only take it again if no other suitable node is around.
        const fresh = this.capableWorkers(job, { exclude: name }).filter((o) => !t.failedOn.includes(o.name));
        if (!fresh.length) { task = t; break; }
      }
      if (!task) continue;
      const now = nowIso();
      Object.assign(task, { status: 'running', worker: name, attempts: task.attempts + 1, startedAt: now, finishedAt: null, framesDone: 0, error: null, log: [], sync: null });
      job.startedAt = job.startedAt || now;
      if (job.status === 'queued') job.status = 'rendering';
      w.status = 'rendering';
      w.taskId = task.id;
      this.save();
      this.emit('change');
      return {
        task: { id: task.id, start: task.start, end: task.end, attempt: task.attempts },
        job: {
          id: job.id, name: job.name, engine: job.engine, project: job.project, params: job.params,
          kind: job.kind, format: job.format, output: job.output, start: job.start, end: job.end,
          transfer: job.transfer || 'direct', home: job.home || null,
          // Farm Sync sources: the submitting PC and nodes that already have this job's files,
          // then any other node (its cache may hold the same textures from an earlier job).
          sources: job.home ? [job.home.url, ...(job.syncedNodes || [])
            .map((n) => this.workers[n])
            .filter((o) => o && o.online && o.peerUrl && o.name !== name)
            .map((o) => o.peerUrl)] : [],
          extraSources: job.home ? Object.values(this.workers)
            .filter((o) => o.online && o.peerUrl && o.name !== name && !(job.syncedNodes || []).includes(o.name) && o.peerUrl !== job.home.url)
            .map((o) => o.peerUrl) : [],
        },
      };
    }
    return { task: null };
  }

  finish(taskId, body) {
    const { job, task } = this.findTask(taskId);
    if (!job || !task) return { ok: true, ignored: true };
    const name = String(body.name || '');
    if (task.worker !== name || task.status !== 'running') return { ok: true, ignored: true };
    if (body.attempt != null && body.attempt !== task.attempts) return { ok: true, ignored: true };
    const now = nowIso();
    task.finishedAt = now;
    task.renderSec = Number(body.renderSec) || null;
    task.sync = null;
    if (Array.isArray(body.log)) task.log = body.log.slice(-80);
    if (body.ext) job.outputExt = body.ext;
    if (body.movieFile) job.movieFile = body.movieFile;
    const published = toInt(body.frames, 0);
    task.frames = published;
    const w = this.workers[name];
    if (w) {
      w.taskId = null;
      w.status = 'idle';
      w.framesRendered = (w.framesRendered || 0) + published;
    }
    if (published > task.framesDone) {
      this.speed.push({ t: Date.now(), n: published - task.framesDone, job: job.id });
    }

    const missing = (Array.isArray(body.missing) ? body.missing : [])
      .map((r) => (Array.isArray(r) ? [Math.max(toInt(r[0], NaN), task.start ?? NaN), Math.min(toInt(r[1], NaN), task.end ?? NaN)] : []))
      .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && s <= e);
    if (job.status === 'cancelled') {
      task.status = 'cancelled';
    } else if (body.status === 'done') {
      task.status = 'done';
      task.log = (task.log || []).slice(-15);
      task.framesDone = task.start == null ? published : task.end - task.start + 1;
      task.error = null;
    } else if (body.status === 'partial' && missing.length) {
      // Keep what rendered, queue only the frames that are missing.
      task.status = 'done';
      task.partial = true;
      task.framesDone = published;
      task.error = body.error || 'Some frames were missing';
      const canRetry = task.attempts <= job.maxRetries;
      for (const [s, e] of missing) {
        const extra = { attempts: task.attempts, failedOn: [...task.failedOn, name], error: task.error };
        const t = this.makeTask(job, s, e, extra);
        if (!canRetry) Object.assign(t, { status: 'failed', finishedAt: now });
        job.tasks.push(t);
      }
      this.log('warn', `"${job.name}": ${published} frames saved, missing ${missing.map((r) => r.join('-')).join(', ')} ${canRetry ? 're-queued' : 'failed'}`);
    } else {
      task.error = String(body.error || 'Render failed');
      if (!task.failedOn.includes(name)) task.failedOn.push(name);
      if (task.attempts <= job.maxRetries) {
        Object.assign(task, { status: 'queued', worker: null, framesDone: 0 });
        this.log('warn', `"${job.name}" chunk ${task.start ?? ''}-${task.end ?? ''} failed on ${name}, retrying: ${task.error}`);
      } else {
        task.status = 'failed';
        this.log('error', `"${job.name}" chunk ${task.start ?? ''}-${task.end ?? ''} failed: ${task.error}`);
      }
    }
    this.recompute(job);
    this.save();
    this.emit('change');
    return { ok: true };
  }

  encodeResult(jobId, body) {
    const job = this.findJob(jobId);
    if (!job || !job.encode || job.encode.status !== 'home') return { ok: true, ignored: true };
    if (body.ok) {
      job.encode.status = 'done';
      job.encode.file = String(body.file || '');
      this.emit('encode-finished', this.jobView(job));
    } else {
      job.encode.status = 'failed';
      job.encode.error = String(body.error || 'MP4 could not be made');
    }
    job.status = 'done';
    this.save();
    this.emit('change');
    return { ok: true };
  }

  workerAction(name, action) {
    const w = this.workers[name];
    if (!w) throw new HttpError(404, 'Node not found');
    if (action === 'enable') w.enabled = true;
    else if (action === 'disable') w.enabled = false;
    else if (action === 'forget') {
      if (w.online) throw new HttpError(400, 'Only offline nodes can be removed');
      delete this.workers[name];
    } else throw new HttpError(400, `Unknown action ${action}`);
    this.save();
    this.emit('change');
    return { ok: true };
  }

  tick() {
    const now = Date.now();
    let changed = false;
    for (const w of Object.values(this.workers)) {
      const online = now - (w.lastSeenMs || 0) < OFFLINE_AFTER_MS;
      if (w.online && !online) {
        w.online = false;
        w.status = 'offline';
        changed = true;
        this.log('warn', `Node ${w.name} went offline`);
      }
      if (!online) {
        for (const job of this.jobs) {
          for (const t of job.tasks) {
            if (t.status === 'running' && t.worker === w.name) {
              this.requeue(job, t, `${w.name} went offline`);
              changed = true;
            }
          }
        }
        w.taskId = null;
      }
    }
    this.trimSpeed();
    if (changed) {
      this.save();
      this.emit('change');
    }
  }

  trimSpeed() {
    const cutoff = Date.now() - 5 * 60 * 1000;
    while (this.speed.length && this.speed[0].t < cutoff) this.speed.shift();
  }

  // ---------- views ----------
  jobView(job) {
    let done = 0;
    let failed = 0;
    let total = 0;
    const known = job.start != null;
    if (known) total = job.end - job.start + 1;
    // Frame status where newer tasks (retries) override older ones.
    const ordered = [...job.tasks].sort((a, b) => a.seq - b.seq);
    if (known) {
      const status = new Uint8Array(total); // 0 queued, 1 running, 2 done, 3 failed, 4 cancelled
      const codes = { queued: 0, running: 1, done: 2, failed: 3, cancelled: 4 };
      for (const t of ordered) {
        if (t.start == null) continue;
        for (let f = t.start; f <= t.end; f += 1) {
          const idx = f - job.start;
          if (idx < 0 || idx >= total) continue;
          if (t.status === 'running') status[idx] = f - t.start < t.framesDone ? 2 : 1;
          else if (t.status === 'done' && t.partial) status[idx] = 2; // missing frames are overridden by the retry tasks
          else status[idx] = codes[t.status] ?? 0;
        }
      }
      for (const s of status) {
        if (s === 2) done += 1;
        else if (s === 3) failed += 1;
      }
    } else {
      for (const t of ordered) done += t.status === 'done' ? t.frames || t.framesDone : t.status === 'running' ? t.framesDone : 0;
    }

    const now = Date.now();
    const recent = this.speed.filter((s) => s.job === job.id && now - s.t < 3 * 60 * 1000);
    let fpm = 0;
    if (recent.length) {
      const span = Math.max(30, (now - recent[0].t) / 1000);
      fpm = (recent.reduce((a, s) => a + s.n, 0) / span) * 60;
    } else if (job.startedAt && done > 0 && job.status === 'rendering') {
      fpm = done / Math.max(1, (now - Date.parse(job.startedAt)) / 60000);
    }
    const remaining = known ? Math.max(0, total - done - failed) : null;
    const etaSec = job.status === 'rendering' && fpm > 0 && remaining != null ? Math.round((remaining / fpm) * 60) : null;

    return {
      id: job.id,
      name: job.name,
      engine: job.engine,
      project: job.project,
      params: job.params,
      start: job.start,
      end: job.end,
      kind: job.kind,
      format: job.format,
      output: job.output,
      outputExt: job.outputExt,
      movieFile: job.movieFile || null,
      priority: job.priority,
      maxRetries: job.maxRetries,
      assigned: job.assigned,
      submittedBy: job.submittedBy,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      status: job.status,
      encode: job.encode,
      transfer: job.transfer || 'direct',
      home: job.home ? { name: job.home.name, url: job.home.url } : null,
      manifestInfo: job.manifestInfo || null,
      syncedNodes: job.syncedNodes || [],
      notes: job.notes,
      chunk: job.chunk,
      total,
      done,
      failed,
      fpm: Math.round(fpm * 10) / 10,
      etaSec,
      tasks: ordered.map((t) => ({
        id: t.id, s: t.start, e: t.end, st: t.status, w: t.worker, fd: t.framesDone, a: t.attempts,
        err: t.error, p: !!t.partial, sec: t.renderSec || null, seq: t.seq, at: t.startedAt,
        sy: t.status === 'running' && t.sync && t.sync.total ? Math.min(1, t.sync.done / t.sync.total) : null,
      })),
    };
  }

  workerView(w) {
    let current = null;
    if (w.taskId) {
      const { job, task } = this.findTask(w.taskId);
      if (job && task) current = { jobId: job.id, jobName: job.name, engine: job.engine, start: task.start, end: task.end, framesDone: task.framesDone, sync: task.sync || null };
    }
    return {
      name: w.name, color: Number.isInteger(w.color) ? w.color : null, ip: w.ip, version: w.version, engines: w.engines || {}, sys: w.sys || null,
      status: w.online ? (w.paused ? 'paused' : w.status) : 'offline', online: !!w.online, enabled: w.enabled !== false,
      lastSeen: w.lastSeen, framesRendered: w.framesRendered || 0, current, message: w.message || null,
      peerUrls: w.online ? (w.peerUrls || (w.peerUrl ? [w.peerUrl] : [])) : [], // file server of that PC (Farm Sync)
    };
  }

  state() {
    const workers = Object.values(this.workers).map((w) => this.workerView(w)).sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name));
    const jobs = [...this.jobs].reverse().map((j) => this.jobView(j));
    const now = Date.now();
    const today = new Date().toDateString();
    let framesToday = 0;
    for (const job of this.jobs) {
      for (const t of job.tasks) {
        if (t.finishedAt && new Date(t.finishedAt).toDateString() === today) framesToday += t.frames || 0;
        else if (t.status === 'running') framesToday += t.framesDone || 0;
      }
    }
    const working = this.jobs.some((j) => j.tasks.some((t) => t.status === 'running'));
    const recent = working ? this.speed.filter((s) => now - s.t < 2 * 60 * 1000) : []; // nothing renders: the speed is 0
    const farmFpm = recent.length ? (recent.reduce((a, s) => a + s.n, 0) / Math.max(30, (now - recent[0].t) / 1000)) * 60 : 0;
    return {
      apiVersion: API_VERSION,
      farm: this.farmName,
      manager: { id: this.instanceId, name: hostname(), version: this.version, startedAt: this.startedAt, port: this.port, secure: !!this.token },
      jobs,
      workers,
      stats: {
        online: workers.filter((w) => w.online).length,
        rendering: workers.filter((w) => w.online && w.status === 'rendering').length,
        activeJobs: jobs.filter((j) => ['queued', 'rendering', 'paused', 'encoding'].includes(j.status)).length,
        framesToday,
        farmFpm: Math.round(farmFpm * 10) / 10,
      },
    };
  }

  previewFile(jobId, frame) {
    const job = this.findJob(jobId);
    if (!job) return null;
    const ext = job.outputExt;
    if (!ext || !PREVIEW_EXT.has(ext)) return null;
    let f = toInt(frame);
    if (f == null) {
      let best = null;
      for (const t of job.tasks) {
        if (t.start == null) continue;
        if (t.status === 'done') best = Math.max(best ?? -Infinity, t.end);
      }
      f = best;
    }
    if (f == null) return null;
    const file = finalFramePath(job.output, f, ext);
    try {
      if (fs.statSync(file).size > 0) return { file, frame: f, ext };
    } catch { /* not there */ }
    return null;
  }

  // ---------- HTTP ----------
  async handle(req, res) {
    const send = (status, payload, headers = {}) => {
      if (res.headersSent || res.destroyed) return res.destroy();
      const body = Buffer.from(JSON.stringify(payload));
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': body.length, 'Cache-Control': 'no-store', ...headers });
      res.end(body);
      if (!req.complete) req.resume(); // read what is still coming, or the other side sees a reset instead of the answer
      return undefined;
    };
    try {
      const url = new URL(req.url, 'http://x');
      let parts;
      try { parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); } catch { return send(400, { error: 'Bad address' }); }
      if (parts[0] !== 'api') return send(404, { error: 'Not found' });

      if (parts[1] === 'ping') {
        return send(200, { ok: true, app: 'framegrid', apiVersion: API_VERSION, farm: this.farmName, id: this.instanceId, secure: !!this.token, name: hostname() });
      }
      if (this.token) {
        const given = req.headers['x-framegrid-token'] || url.searchParams.get('token') || '';
        if (given !== this.token) return send(401, { error: 'Wrong farm password' });
      }

      const [, a, b, c] = parts;
      const body = ['POST', 'PUT', 'DELETE'].includes(req.method) ? await readBody(req, a === 'jobs' && !b ? JOB_BODY_LIMIT : BODY_LIMIT) : {};

      if (req.method === 'GET' && a === 'state') return send(200, this.state());
      const conn = { remote: req.socket.remoteAddress, local: req.socket.localAddress };
      if (req.method === 'POST' && a === 'jobs' && !b) return send(201, this.createJob(body, conn));
      if (req.method === 'POST' && a === 'jobs' && b && c === 'encode-result') return send(200, this.encodeResult(b, body));
      if (req.method === 'POST' && a === 'jobs' && b && c) return send(200, this.jobAction(b, c, body));
      if (req.method === 'DELETE' && a === 'jobs' && b) return send(200, this.jobAction(b, 'delete'));
      if (req.method === 'GET' && a === 'jobs' && b && c === 'preview') {
        const info = this.previewFile(b, url.searchParams.get('frame'));
        if (!info) return send(404, { error: 'No preview yet' });
        if (url.searchParams.get('lastFrame') === String(info.frame)) return res.writeHead(204).end();
        const { size } = await fs.promises.stat(info.file);
        const type = info.ext === 'jpg' || info.ext === 'jpeg' ? 'image/jpeg' : `image/${info.ext}`;
        res.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'X-Frame': String(info.frame), 'Cache-Control': 'no-store' });
        const stream = fs.createReadStream(info.file);
        stream.on('error', () => res.destroy());
        res.on('close', () => stream.destroy());
        return stream.pipe(res);
      }
      if (req.method === 'GET' && a === 'jobs' && b && c === 'manifest') {
        try {
          return send(200, JSON.parse(await fs.promises.readFile(this.manifestPath(b), 'utf8')));
        } catch {
          return send(404, { error: 'No file list for this job' });
        }
      }
      if (req.method === 'GET' && a === 'tasks' && b && c === 'log') {
        const { task } = this.findTask(b);
        if (!task) return send(404, { error: 'Chunk not found' });
        return send(200, { log: task.log || [], error: task.error, worker: task.worker });
      }
      if (req.method === 'POST' && a === 'nodes' && b === 'heartbeat') return send(200, this.heartbeat(body, conn));
      if (req.method === 'POST' && a === 'nodes' && b && c) return send(200, this.workerAction(b, c));
      if (req.method === 'POST' && a === 'tasks' && b === 'claim') return send(200, this.claim(body));
      if (req.method === 'POST' && a === 'tasks' && b && c === 'finish') return send(200, this.finish(b, body));
      return send(404, { error: 'Not found' });
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500) this.log('error', `API error: ${err.stack || err.message}`);
      return send(status, { error: err.message || String(err) });
    }
  }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (d) => {
      size += d.length;
      if (size > limit) {
        chunks.length = 0;
        reject(new HttpError(413, 'Request too large'));
        return;
      }
      chunks.push(d);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

module.exports = { Manager, ENGINE_IDS, API_VERSION };
