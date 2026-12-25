'use strict';
// Keeps FrameGrid up to date from the releases of its GitHub repository.
//
//   look for a newer release -> download it (resumes, checksum verified) -> wait until this PC is not
//   needed -> run the installer silently -> FrameGrid starts again as the new version
//
// Nothing here knows about Electron: main.js says when the PC is free and how to start the installer.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');
const { ensureDir, sleep, writeJsonAtomic, readJson } = require('./util');

const HOUR = 3600 * 1000;
const CHECK_EVERY = 4 * HOUR;
const RETRY_AFTER = HOUR / 2;
const MAX_TRIES = 2; // automatic installs of one version, so a broken one cannot restart the PC's farm forever
const ASSET = /^FrameGrid-Setup-(\d+\.\d+\.\d+)\.exe$/;

function parseVersion(v) {
  const m = String(v || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  return m ? m.slice(1).map(Number) : null;
}

/** > 0 when a is newer than b. Anything that is not x.y.z is never newer. */
function compareVersions(a, b) {
  const A = parseVersion(a);
  const B = parseVersion(b);
  if (!A || !B) return A ? 1 : B ? -1 : 0;
  for (let i = 0; i < 3; i += 1) if (A[i] !== B[i]) return A[i] - B[i];
  return 0;
}

async function sha256(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

class Updater extends EventEmitter {
  /**
   * @param {{ dataDir: string, version: string, repo: string, supported: boolean, log?: Function,
   *   getToken?: () => string, automatic?: () => boolean, apiBase?: string,
   *   canInstall?: () => { ok: boolean, why?: string }, launch?: (file: string) => Promise<void> }} o
   */
  constructor({ dataDir, version, repo, supported, log, getToken, automatic, apiBase, canInstall, launch }) {
    super();
    this.dir = path.join(dataDir, 'updates');
    this.stateFile = path.join(dataDir, 'update-state.json');
    this.version = version;
    this.repo = /^[\w.-]+\/[\w.-]+$/.test(repo || '') ? repo : null;
    this.supported = !!supported && !!this.repo;
    this.log = log || (() => {});
    this.getToken = getToken || (() => '');
    this.automatic = automatic || (() => true);
    this.apiBase = apiBase || 'https://api.github.com';
    this.canInstall = canInstall || (() => ({ ok: true }));
    this.launch = launch || (async () => {});
    this.phase = 'idle'; // idle | checking | downloading | ready | installing
    this.problem = null; // { code: 'no-access' | 'no-release' | 'offline' | 'failed', message }
    this.release = null; // { version, notes, size, sha256, url }
    this.progress = 0;
    this.waitingFor = null;
    this.checkedAt = null;
    this.file = null;
    this.running = null;
    this.timer = null;
    this.installTimer = null;
  }

  status() {
    return {
      supported: this.supported,
      repo: this.repo,
      phase: this.phase,
      problem: this.problem,
      version: this.release ? this.release.version : null,
      notes: this.release ? this.release.notes : '',
      progress: Math.round(this.progress * 100),
      waitingFor: this.phase === 'ready' ? this.waitingFor : null,
      checkedAt: this.checkedAt,
      givenUp: this.phase === 'ready' && this.tries() >= MAX_TRIES,
      hasToken: !!this.getToken(),
    };
  }

  change(patch) {
    const before = JSON.stringify(this.status());
    Object.assign(this, patch);
    if (JSON.stringify(this.status()) !== before) this.emit('change');
  }

  /** What happened to the last update? Returns { version, notes } once after a successful one. */
  settle() {
    const last = readJson(this.stateFile, null);
    try {
      for (const f of fs.readdirSync(this.dir)) {
        const m = f.replace(/\.part$/, '').match(ASSET);
        if (!m || compareVersions(m[1], this.version) <= 0) fs.rmSync(path.join(this.dir, f), { force: true });
      }
    } catch { /* no downloads yet */ }
    if (!last || !last.version) return null;
    if (compareVersions(last.version, this.version) > 0) {
      this.log('warn', `The update to ${last.version} was not installed (try ${last.tries} of ${MAX_TRIES}), still on ${this.version}`);
      return null;
    }
    fs.rmSync(this.stateFile, { force: true });
    if (last.version !== this.version) return null;
    this.log('info', `Updated from ${last.from} to ${this.version}`);
    return { version: this.version, notes: last.notes || '' };
  }

  tries() {
    const last = readJson(this.stateFile, null);
    return last && this.release && last.version === this.release.version ? last.tries || 0 : 0;
  }

  start({ firstCheckMs = 40000 + Math.random() * 50000, installEveryMs = 15000 } = {}) {
    if (!this.supported) return;
    this.schedule(firstCheckMs);
    this.installTimer = setInterval(() => this.maybeInstall().catch((err) => this.log('warn', `Update: ${err.message}`)), installEveryMs);
  }

  stop() {
    clearTimeout(this.timer);
    clearInterval(this.installTimer);
    this.stopped = true;
  }

  schedule(ms) {
    clearTimeout(this.timer);
    if (this.stopped) return;
    this.timer = setTimeout(async () => {
      if (this.automatic()) await this.check();
      // a little random, so a whole farm does not ask in the same second
      this.schedule((this.problem && this.problem.code !== 'no-release' ? RETRY_AFTER : CHECK_EVERY) * (0.9 + Math.random() * 0.2));
    }, ms);
  }

  /** Look for a new version and download it. Several calls at once share one run. */
  check() {
    if (!this.supported || this.phase === 'installing') return Promise.resolve(this.status());
    if (!this.running) {
      this.running = this.doCheck()
        .catch((err) => {
          const code = err.code2 || 'failed';
          if (!this.problem || this.problem.message !== err.message) this.log('warn', `Update check: ${err.message}`);
          this.change({ phase: this.file ? 'ready' : 'idle', problem: { code, message: err.message } });
        })
        .then(() => {
          this.running = null;
          return this.status();
        });
    }
    return this.running;
  }

  async request(url, headers = {}) {
    const token = this.getToken();
    // fetch drops the Authorization header by itself when GitHub sends us on to its file storage
    const res = await fetch(url, {
      headers: { 'User-Agent': 'FrameGrid', 'X-GitHub-Api-Version': '2022-11-28', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
      signal: AbortSignal.timeout(6 * HOUR),
    }).catch((err) => { throw problem('offline', `GitHub cannot be reached (${(err.cause && err.cause.code) || err.message})`); });
    return res;
  }

  async doCheck() {
    if (this.phase !== 'ready') this.change({ phase: 'checking' });
    const api = `${this.apiBase}/repos/${this.repo}`;
    const res = await this.request(`${api}/releases/latest`, { Accept: 'application/vnd.github+json' });
    this.checkedAt = Date.now();
    if (res.status === 401) throw problem('no-access', 'GitHub does not accept the access token. It may have expired.');
    if (res.status === 404) {
      await res.body?.cancel();
      const repo = await this.request(api, { Accept: 'application/vnd.github+json' });
      await repo.body?.cancel();
      if (repo.status === 404) throw problem('no-access', `This PC cannot open ${this.repo} on GitHub, because the repository is private.`);
      throw problem('no-release', 'No version has been published on GitHub yet.');
    }
    if (res.status === 403 || res.status === 429) throw problem('offline', 'GitHub is limiting requests right now. FrameGrid tries again later.');
    if (!res.ok) throw problem('offline', `GitHub answered with an error (${res.status})`);
    const latest = await res.json();
    const asset = (latest.assets || []).find((a) => ASSET.test(a.name) && a.state !== 'starter');
    const version = asset && asset.name.match(ASSET)[1];
    if (!version || compareVersions(version, this.version) <= 0) {
      this.drop();
      this.change({ phase: 'idle', problem: null, release: null });
      return;
    }
    if (this.file && this.release && this.release.version === version) {
      this.change({ phase: 'ready', problem: null });
      return;
    }
    const digest = await this.digestOf(latest, asset);
    this.drop();
    this.change({ phase: 'downloading', progress: 0, problem: null, release: { version, notes: String(latest.body || '').slice(0, 4000), size: asset.size, sha256: digest, url: asset.url } });
    this.log('info', `FrameGrid ${version} is available, downloading`);
    const file = await this.download(this.release);
    this.file = file;
    this.log('info', `FrameGrid ${version} is downloaded and is installed when this PC is not needed`);
    this.change({ phase: 'ready', progress: 1 });
  }

  /** GitHub states the SHA-256 of every file; older servers do not, then our own .sha256 file is used. */
  async digestOf(latest, asset) {
    let m = String(asset.digest || '').match(/^sha256:([0-9a-f]{64})$/i);
    if (!m) {
      const sum = (latest.assets || []).find((a) => a.name === `${asset.name}.sha256`);
      const res = sum && await this.request(sum.url, { Accept: 'application/octet-stream' });
      m = res && res.ok && (await res.text()).match(/\b([0-9a-f]{64})\b/i);
    }
    if (!m) throw problem('failed', `Version ${asset.name} has no checksum, so it is not installed.`);
    return m[1].toLowerCase();
  }

  drop() {
    if (this.file) fs.rmSync(this.file, { force: true });
    this.file = null;
  }

  async download(release) {
    ensureDir(this.dir);
    const target = path.join(this.dir, `FrameGrid-Setup-${release.version}.exe`);
    if (fs.existsSync(target)) {
      if (await sha256(target) === release.sha256) return target;
      fs.rmSync(target, { force: true });
    }
    const part = `${target}.part`;
    let lastError = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (this.stopped) throw problem('failed', 'FrameGrid is closing');
      if (attempt) await sleep(Math.min(20000, 1000 * 2 ** attempt) * (this.speedUp || 1));
      try {
        await this.fetchPart(release, part);
        if (await sha256(part) !== release.sha256) {
          fs.rmSync(part, { force: true });
          throw problem('failed', 'The downloaded update was damaged.');
        }
        fs.renameSync(part, target);
        return target;
      } catch (err) {
        lastError = err;
        if (err.code === 'ENOSPC') throw problem('failed', 'Not enough disk space to download the update.');
        if (err.fatal) throw err;
      }
    }
    throw lastError;
  }

  async fetchPart(release, part) {
    let have = 0;
    try { have = fs.statSync(part).size; } catch { /* new download */ }
    if (have > release.size) {
      fs.rmSync(part, { force: true });
      have = 0;
    }
    if (have === release.size) return;
    const res = await this.request(release.url, { Accept: 'application/octet-stream', ...(have ? { Range: `bytes=${have}-` } : {}) });
    if (!res.ok) {
      await res.body?.cancel();
      if (res.status === 416) fs.rmSync(part, { force: true });
      const err = problem(res.status === 401 || res.status === 404 ? 'no-access' : 'offline', `The update could not be downloaded (${res.status})`);
      err.fatal = res.status === 401 || res.status === 404;
      throw err;
    }
    if (res.status !== 206) have = 0; // the server starts from the beginning again
    const out = await fs.promises.open(part, have ? 'a' : 'w');
    const reader = res.body.getReader();
    try {
      for (;;) {
        // a connection that went silent (sleep, unplugged cable) must not wait for hours
        let timer;
        const quiet = new Promise((_r, reject) => { timer = setTimeout(() => reject(problem('offline', 'The download stopped')), 60000); });
        const { done, value } = await Promise.race([reader.read(), quiet]).finally(() => clearTimeout(timer));
        if (done) break;
        await out.write(value);
        have += value.length;
        if (have > release.size) throw problem('failed', 'The update is larger than announced.');
        this.change({ progress: Math.floor((have / release.size) * 100) / 100 });
      }
    } finally {
      reader.cancel().catch(() => {});
      await out.close();
    }
    if (have !== release.size) throw problem('offline', 'The download was cut off');
  }

  /** Called every few seconds: install as soon as nobody needs this PC. */
  async maybeInstall() {
    if (this.phase !== 'ready' || !this.file || !this.automatic() || this.tries() >= MAX_TRIES) {
      this.canInstall({ wanted: false });
      if (this.phase === 'ready') this.change({ waitingFor: null });
      return false;
    }
    const { ok, why } = this.canInstall({ wanted: true });
    this.change({ waitingFor: ok ? null : why || null });
    return ok ? this.install() : false;
  }

  async install() {
    if (this.phase !== 'ready' || !this.file) throw new Error('There is no update to install.');
    const { release, file } = this;
    this.change({ phase: 'installing', waitingFor: null });
    try {
      // checked again right before it runs: the file may have been waiting for days
      const intact = await sha256(file).catch(() => null);
      if (intact !== release.sha256) {
        this.drop();
        throw new Error('The downloaded update was changed or removed. It is downloaded again.');
      }
      writeJsonAtomic(this.stateFile, { version: release.version, from: this.version, notes: release.notes, tries: this.tries() + 1, at: new Date().toISOString() });
      this.log('info', `Installing FrameGrid ${release.version}`);
      await this.launch(file, release);
      return true;
    } catch (err) {
      this.log('error', `Update: ${err.message}`);
      this.change({ phase: this.file ? 'ready' : 'idle', problem: { code: 'failed', message: err.message } });
      if (!this.file) this.schedule(5000);
      throw err;
    }
  }
}

function problem(code, message) {
  const err = new Error(message);
  err.code2 = code;
  return err;
}

module.exports = { Updater, compareVersions, sha256 };
