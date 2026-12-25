'use strict';
// A render node: talks to the manager, picks up chunks it has the software for, renders them.

const os = require('os');
const EventEmitter = require('events');
const { sleep, primaryIp, hostname, run, uid, IS_WIN } = require('./util');
const { runTask } = require('./runner');

class RenderNode extends EventEmitter {
  constructor({ settings, registry, dataDir, version, log, resolveManager, peer = null, encoder = null, canRender = () => true }) {
    super();
    this.peer = peer;
    this.encoder = encoder;
    this.canRender = canRender;
    this.synced = [];
    this.encoding = new Set();
    this.manifests = new Map();
    this.settings = settings;
    this.registry = registry;
    this.dataDir = dataDir;
    this.version = version;
    this.log = log || (() => {});
    this.resolveManager = resolveManager;
    this.instance = uid('n'); // tells two PCs with the same name apart
    this.running = false;
    this.current = null;
    this.paused = false;
    this.draining = false; // an update waits: finish the current chunk, take no new one
    this.status = 'starting';
    this.managerUrl = null;
    this.remoteEnabled = true;
    this.failures = 0;
    this.lastError = null;
    this.gpu = null;
    this.cpuSample = os.cpus();
    this.cpuPct = 0;
    this.wakeResolve = null;
  }

  get name() {
    return (this.settings.value('workerName') || '').trim() || hostname();
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.detectGpu();
    this.loop();
  }

  async stop() {
    this.running = false;
    this.wake();
    if (this.current) await this.cancelCurrent('FrameGrid closed on this PC', true);
  }

  wake() {
    if (this.wakeResolve) this.wakeResolve();
  }

  setPaused(paused) {
    this.paused = !!paused;
    this.emit('change');
    this.wake();
  }

  setDraining(draining) {
    if (this.draining === !!draining) return;
    this.draining = !!draining;
    this.emit('change');
    this.wake();
  }

  async detectGpu() {
    if (!IS_WIN) return;
    const res = await run('powershell.exe', ['-NoProfile', '-Command', '(Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name) -join " + "'], { timeoutMs: 15000 });
    if (res.code === 0 && res.stdout.trim()) this.gpu = res.stdout.trim().slice(0, 160);
  }

  sampleCpu() {
    const now = os.cpus();
    let idle = 0;
    let total = 0;
    now.forEach((c, i) => {
      const prev = this.cpuSample[i];
      if (!prev) return;
      const sum = (t) => t.user + t.nice + t.sys + t.idle + t.irq;
      total += sum(c.times) - sum(prev.times);
      idle += c.times.idle - prev.times.idle;
    });
    this.cpuSample = now;
    if (total > 0) this.cpuPct = Math.round(100 * (1 - idle / total));
    return this.cpuPct;
  }

  sys() {
    const cpus = os.cpus();
    return {
      cpu: (cpus[0] && cpus[0].model.replace(/\s+/g, ' ').trim()) || os.arch(),
      cores: cpus.length,
      ramGB: Math.round((os.totalmem() / 1073741824) * 10) / 10,
      freeGB: Math.round((os.freemem() / 1073741824) * 10) / 10,
      cpuPct: this.sampleCpu(),
      gpu: this.gpu,
      os: `${os.type()} ${os.release()}`,
    };
  }

  async api(method, route, body, timeoutMs = 8000) {
    const headers = { 'Content-Type': 'application/json' };
    const token = this.settings.value('token');
    if (token) headers['x-framegrid-token'] = token;
    const res = await fetch(this.managerUrl + route, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  setStatus(status, message = null) {
    if (this.status !== status || this.lastError !== message) {
      this.status = status;
      this.lastError = message;
      this.emit('change');
    }
  }

  async loop() {
    while (this.running) {
      try {
        await this.tick();
      } catch (err) {
        this.log('warn', `Node loop: ${err.message}`);
      }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, this.current ? 2000 : 2500);
        this.wakeResolve = () => { clearTimeout(timer); resolve(); };
      });
      this.wakeResolve = null;
    }
  }

  async tick() {
    const url = await this.resolveManager();
    if (!url) {
      this.managerUrl = null;
      this.setStatus('searching');
      return;
    }
    this.managerUrl = url;
    const engines = this.registry.available();
    const hasEngines = Object.keys(engines).length > 0;
    const enabled = this.settings.value('nodeEnabled') !== false;
    let hb;
    try {
      hb = await this.api('POST', '/api/nodes/heartbeat', {
        name: this.name,
        instance: this.instance,
        ip: primaryIp(),
        version: this.version,
        engines,
        status: this.current ? 'rendering' : (!enabled ? 'disabled' : this.paused ? 'paused' : hasEngines ? 'idle' : 'no-engines'),
        paused: this.paused || !enabled,
        taskId: this.current ? this.current.task.id : null,
        attempt: this.current ? this.current.task.attempt : undefined,
        framesDone: this.current ? this.current.framesDone : 0,
        log: this.current ? this.current.log : null,
        sync: this.current && this.current.sync ? this.current.sync : null,
        peerUrl: this.peer ? this.peer.url() : null,
        peerUrls: this.peer ? this.peer.urls() : [],
        synced: this.synced,
        sys: this.sys(),
        message: this.lastError && this.status !== 'offline' ? this.lastError : null,
      });
      this.failures = 0;
    } catch (err) {
      this.failures += 1;
      if (err.status === 409) {
        this.setStatus('name-taken', err.message);
        return;
      }
      this.setStatus(err.status === 401 ? 'denied' : 'offline', err.status === 401 ? 'Wrong farm password' : `Manager not reachable (${err.message})`);
      return;
    }

    this.remoteEnabled = hb.enabled !== false;
    if (Array.isArray(hb.encode)) for (const job of hb.encode) this.encodeForFarm(job);
    if (hb.cancel && this.current) {
      this.cancelCurrent('Cancelled from the manager');
    }
    if (this.current) {
      this.setStatus('rendering');
      return;
    }
    if (!this.canRender()) return this.setStatus('manager-only');
    if (!enabled) return this.setStatus('disabled');
    if (!this.remoteEnabled) return this.setStatus('disabled', 'Disabled on the manager');
    if (this.paused) return this.setStatus('paused');
    if (this.draining) return this.setStatus('updating');
    if (!hasEngines) return this.setStatus('no-engines', 'No render software found on this PC');

    const res = await this.api('POST', '/api/tasks/claim', { name: this.name, engines: Object.keys(engines) });
    if (res.task) {
      this.startTask(res.job, res.task);
    } else {
      this.setStatus('idle');
    }
  }

  startTask(job, task) {
    const control = { cancelled: false, reason: null };
    this.current = { job, task, framesDone: 0, total: task.start == null ? null : task.end - task.start + 1, log: [], startedAt: Date.now(), control };
    this.setStatus('rendering');
    this.emit('task-start', { job, task });
    runTask({
      job,
      task,
      registry: this.registry,
      settings: this.settings,
      dataDir: this.dataDir,
      log: this.log,
      control,
      sync: {
        getManifest: (jobId) => this.getManifest(jobId),
        onProgress: (done, total) => {
          if (!this.current || this.current.task.id !== task.id) return;
          this.current.sync = done >= total ? null : { done, total };
          this.emit('change');
        },
        onSynced: (jobId) => {
          this.synced = [...this.synced.filter((id) => id !== jobId), jobId].slice(-50);
        },
      },
      onProgress: (count, tail) => {
        if (!this.current || this.current.task.id !== task.id) return;
        const changed = count !== this.current.framesDone;
        this.current.framesDone = count;
        this.current.log = tail;
        if (changed) this.emit('change');
      },
    }).then(async (result) => {
      if (result.status === 'failed') this.log('warn', `Chunk failed: ${result.error}`);
      this.emit('task-end', { job, task, result });
      if (result.status !== 'cancelled' || !control.silent) await this.report(task, result);
    }).catch((err) => {
      this.log('error', `Chunk crashed: ${err.stack || err.message}`);
      return this.report(task, { status: 'failed', error: err.message, frames: 0, log: [] });
    }).finally(() => {
      this.current = null;
      this.setStatus('idle');
      this.wake();
    });
  }

  async getManifest(jobId) {
    if (this.manifests.has(jobId)) return this.manifests.get(jobId);
    const manifest = await this.api('GET', `/api/jobs/${encodeURIComponent(jobId)}/manifest`, null, 30000);
    this.manifests.set(jobId, manifest);
    if (this.manifests.size > 20) this.manifests.delete(this.manifests.keys().next().value);
    return manifest;
  }

  /** Farm Sync jobs that this PC submitted: their frames are here, so the MP4 is made here. */
  async encodeForFarm(job) {
    if (!this.encoder || this.encoding.has(job.id)) return;
    this.encoding.add(job.id);
    try {
      const result = await this.encoder.encode(job);
      await this.api('POST', `/api/jobs/${encodeURIComponent(job.id)}/encode-result`, { name: this.name, ok: true, file: result.file });
    } catch (err) {
      await this.api('POST', `/api/jobs/${encodeURIComponent(job.id)}/encode-result`, { name: this.name, ok: false, error: err.message }).catch(() => {});
    } finally {
      setTimeout(() => this.encoding.delete(job.id), 60000);
    }
  }

  async report(task, result) {
    const body = { name: this.name, attempt: task.attempt, ...result };
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        if (!this.managerUrl) throw new Error('no manager');
        await this.api('POST', `/api/tasks/${encodeURIComponent(task.id)}/finish`, body, 15000);
        return;
      } catch (err) {
        if (err.status && err.status < 500) return;
        if (!this.running) return;
        await sleep(Math.min(10000, 1000 * (attempt + 1)));
      }
    }
  }

  cancelCurrent(reason, silent = false) {
    if (!this.current) return Promise.resolve();
    this.current.control.cancelled = true;
    this.current.control.reason = reason;
    this.current.control.silent = silent;
    this.log('info', `Stopping current chunk: ${reason}`);
    return new Promise((resolve) => {
      const check = setInterval(() => {
        if (!this.current) {
          clearInterval(check);
          resolve();
        }
      }, 200);
      setTimeout(() => { clearInterval(check); resolve(); }, 15000);
    });
  }

  state() {
    const c = this.current;
    return {
      name: this.name,
      status: this.status,
      message: this.lastError,
      paused: this.paused,
      managerUrl: this.managerUrl,
      engines: this.registry.available(),
      task: c ? {
        id: c.task.id, jobId: c.job.id, jobName: c.job.name, engine: c.job.engine,
        start: c.task.start, end: c.task.end, framesDone: c.framesDone, total: c.total, startedAt: c.startedAt, sync: c.sync || null,
      } : null,
    };
  }
}

module.exports = { RenderNode };
