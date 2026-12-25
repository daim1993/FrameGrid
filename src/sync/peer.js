'use strict';
// Small file server that runs on every FrameGrid PC.
//  - serves the files of projects this PC submitted (and files it has in its cache, for other nodes)
//  - receives the rendered frames of jobs this PC submitted and writes them to the chosen output folder
//  - tells another farm PC whether a project file it is missing is on this PC, and shares it if so
// Only files listed in a submitted job (or asked for by path, media and scene assets only) can be read,
// only frames of this PC's jobs can be written.

const fs = require('fs');
const http = require('http');
const path = require('path');
const { URL } = require('url');
const { pipeline } = require('stream');
const { readJson, writeJsonAtomic, ensureDir, primaryIp, localNetworks, hostname, uid } = require('../core/util');
const { storeDir } = require('./paths');
const { Locator, isAsset } = require('./locate');
const { expand, movedEntry } = require('./deps');

const PEER_PORT = 47802;
const PREVIEW = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif']);
const KEEP_DAYS = 45;
const LOCATE_MAX = 2000; // paths per question
const LOCATE_FILES = 20000; // files per answer

/** Is the caller on this PC's own network? Private ranges, VPN ranges, or the same subnet as one of this PC's adapters. */
function isLocalAddress(ip) {
  const a = String(ip || '').replace(/^::ffff:/, '');
  if (a === '::1' || /^127\./.test(a) || /^10\./.test(a) || /^192\.168\./.test(a) || /^172\.(1[6-9]|2\d|3[01])\./.test(a)) return true;
  if (/^169\.254\./.test(a) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a) || /^f[cd]/i.test(a) || /^fe80:/i.test(a)) return true;
  const want = a.split('.').map(Number);
  if (want.length !== 4 || want.some((n) => !Number.isInteger(n))) return false;
  return localNetworks().some((n) => {
    const own = n.address.split('.').map(Number);
    const mask = String(n.netmask || '').split('.').map(Number);
    return mask.length === 4 && own.every((octet, i) => (octet & mask[i]) === (want[i] & mask[i]));
  });
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (d) => {
      size += d.length;
      if (size > limit) {
        chunks.length = 0;
        reject(new Error('Request too large'));
        return;
      }
      chunks.push(d);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new Error('Bad request')); }
    });
    req.on('error', reject);
  });
}

class PeerServer {
  constructor({ dataDir, getToken, log, getCacheRoot, getLocate }) {
    this.getCacheRoot = getCacheRoot || (() => '');
    // () => ({ enabled, searchDirs, pathMaps }): may other farm PCs ask this PC for files, and where to look
    this.getLocate = getLocate || (() => ({ enabled: true, searchDirs: [], pathMaps: [] }));
    this.file = path.join(dataDir, 'peer-shares.json');
    this.getToken = getToken || (() => '');
    this.log = log || (() => {});
    const saved = readJson(this.file, {}) || {};
    this.shares = new Map(Object.entries(saved.shares || {}));
    this.homeJobs = new Map(Object.entries(saved.homeJobs || {}));
    this.prune();
    this.server = null;
    this.port = null;
    this.saveTimer = null;
    this.lastUsed = 0; // last file sent or frame received
  }

  prune() {
    const cutoff = Date.now() - KEEP_DAYS * 86400000;
    for (const [k, v] of this.shares) if ((v.at || 0) < cutoff) this.shares.delete(k);
    for (const [k, v] of this.homeJobs) if ((v.at || 0) < cutoff) this.homeJobs.delete(k);
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      try {
        writeJsonAtomic(this.file, { shares: Object.fromEntries(this.shares), homeJobs: Object.fromEntries(this.homeJobs) });
      } catch (err) {
        this.log('warn', `Could not save shared file list: ${err.message}`);
      }
    }, 300);
  }

  url() {
    return this.port ? `http://${primaryIp()}:${this.port}` : null;
  }

  /** Every address of this PC; the manager puts the one other PCs can reach first. */
  urls() {
    if (!this.port) return [];
    const ips = [primaryIp(), ...localNetworks().map((n) => n.address)];
    return [...new Set(ips)].map((ip) => `http://${ip}:${this.port}`);
  }

  /** Make the files of a manifest downloadable by the farm. */
  share(files) {
    const at = Date.now();
    for (const f of files) {
      if (f.from && !f.src) continue; // lives on another PC, which shares it itself
      this.shares.set(f.id, { path: f.src || f.path, size: f.size, mtimeMs: f.mtimeMs, at });
    }
    this.save();
  }

  /** Accept frames for this job and write them to its output folder. */
  /** Call before the job is queued: fails when the output folder cannot be used. */
  checkOutput(dir) {
    try {
      ensureDir(dir);
      fs.accessSync(dir, fs.constants.W_OK);
    } catch (err) {
      throw new Error(`Cannot write to the output folder ${dir} (${err.code || err.message})`);
    }
  }

  addHomeJob(jobId, output) {
    ensureDir(output.dir);
    this.homeJobs.set(jobId, { dir: output.dir, prefix: output.prefix || '', at: Date.now() });
    this.save();
  }

  start(port = PEER_PORT) {
    return new Promise((resolve) => {
      const tryPort = (p, left) => {
        const server = http.createServer((req, res) => this.handle(req, res));
        server.once('error', (err) => {
          if (left > 0 && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) tryPort(p + 1, left - 1);
          else {
            this.log('warn', `File sharing server could not start: ${err.message}`);
            resolve(null);
          }
        });
        server.listen(p, '0.0.0.0', () => {
          this.server = server;
          this.port = p;
          server.on('error', (err) => this.log('warn', `File sharing server: ${err.message}`));
          resolve(p);
        });
      };
      tryPort(port, 6);
    });
  }

  stop() {
    if (this.server) {
      try { this.server.close(); } catch { /* ignore */ }
      if (this.server.closeAllConnections) this.server.closeAllConnections();
    }
    this.server = null;
    this.port = null;
  }

  async handle(req, res) {
    const fail = (status, message) => {
      if (res.headersSent) return res.destroy();
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: message }));
      if (!req.complete) req.resume(); // let the sender finish, so it gets this answer and not a reset
      return undefined;
    };
    try {
      const url = new URL(req.url, 'http://x');
      const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
      if (parts[0] !== 'fg') return fail(404, 'Not found');
      if (parts[1] === 'ping') return fail(200, 'ok');
      const token = this.getToken();
      if (token && (req.headers['x-framegrid-token'] || url.searchParams.get('token')) !== token) return fail(401, 'Wrong farm password');

      if (req.method === 'GET' && parts[1] === 'file' && parts[2]) return this.sendFile(req, res, parts[2], fail);
      if (req.method === 'PUT' && parts[1] === 'frame' && parts[2] && parts[3]) return this.receiveFrame(req, res, parts[2], parts[3], fail);
      if (req.method === 'GET' && parts[1] === 'preview' && parts[2]) return this.sendPreview(res, parts[2], url.searchParams, fail);
      if (req.method === 'POST' && parts[1] === 'locate') return this.locate(req, res, fail);
      return fail(404, 'Not found');
    } catch (err) {
      return fail(500, err.message);
    }
  }

  /**
   * Another farm PC is missing project files and asks whether they are here.
   * Body: { want: [{ p, kind }] }  Answer: { name, found: [{ p, at, files: [{id,path,size,mtimeMs}] }] }
   * Whatever is found gets shared, so the render PCs can download it from this PC.
   */
  async locate(req, res, fail) {
    const opt = this.getLocate() || {};
    if (opt.enabled === false) return fail(403, 'This PC does not hand out files on request');
    if (!isLocalAddress(req.socket.remoteAddress)) return fail(403, 'Only PCs on the local network can ask');
    const body = await readBody(req);
    const want = (Array.isArray(body.want) ? body.want : []).slice(0, LOCATE_MAX);
    const locator = new Locator({ searchDirs: opt.searchDirs || [], pathMaps: opt.pathMaps || [] });
    const found = [];
    const toShare = [];
    let count = 0;
    for (const w of want) {
      if (!w || typeof w.p !== 'string' || !w.p || count >= LOCATE_FILES) continue;
      const kind = ['file', 'seq', 'one', 'dir', 'pattern'].includes(w.kind) ? w.kind : 'file';
      if (kind !== 'dir' && !isAsset(w.p)) continue;
      let actual = null;
      try { actual = locator.locate(w.p, kind, { self: true }); } catch { actual = null; }
      if (!actual) continue;
      const files = [];
      for (const item of expand(w.p, kind, actual)) {
        if (!isAsset(item.src)) continue;
        const entry = movedEntry(item.path, item.src);
        if (!entry) continue;
        toShare.push({ ...entry, src: item.src });
        files.push({ id: entry.id, path: entry.path, size: entry.size, mtimeMs: entry.mtimeMs });
      }
      if (!files.length) continue;
      count += files.length;
      found.push({ p: w.p, at: actual, files });
    }
    if (toShare.length) {
      this.share(toShare);
      this.log('info', `Sharing ${toShare.length} file(s) another farm PC needs for a render`);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ name: hostname(), found }));
    return undefined;
  }

  sendFile(req, res, fid, fail) {
    if (!/^[a-f0-9]{24}$/.test(fid)) return fail(400, 'Bad file id');
    let file = null;
    let size = 0;
    const share = this.shares.get(fid);
    if (share) {
      try {
        const st = fs.statSync(share.path);
        if (st.size !== share.size || Math.floor(st.mtimeMs) !== share.mtimeMs) return fail(409, `${path.basename(share.path)} changed after the render was submitted. Submit it again.`);
        file = share.path;
        size = st.size;
      } catch {
        return fail(410, `${share.path} is no longer on the submitting PC`);
      }
    } else {
      const cached = path.join(storeDir(this.getCacheRoot()), fid);
      try {
        size = fs.statSync(cached).size;
        file = cached;
      } catch {
        return fail(404, 'File not available here');
      }
    }
    let start = 0;
    const range = /bytes=(\d+)-/.exec(req.headers.range || '');
    if (range) start = Math.min(Number(range[1]), size);
    res.writeHead(range ? 206 : 200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': size - start,
      ...(range ? { 'Content-Range': `bytes ${start}-${Math.max(start, size - 1)}/${size}` } : {}),
      'X-Size': String(size),
    });
    if (size - start <= 0) return res.end();
    this.lastUsed = Date.now();
    pipeline(fs.createReadStream(file, { start }), res, () => {}); // closes the file too when the other PC hangs up
    return undefined;
  }

  receiveFrame(req, res, jobId, name, fail) {
    const job = this.homeJobs.get(jobId);
    if (!job) return fail(404, 'This PC did not submit that job');
    if (!name || name.length > 200 || /[<>:"/\\|?*\x00-\x1f]/.test(name) || name.startsWith('.') || /[. ]$/.test(name)) return fail(400, 'Bad file name');
    ensureDir(job.dir);
    const target = path.join(job.dir, name);
    const tmp = path.join(job.dir, `.${name}.${uid()}.part`);
    const out = fs.createWriteStream(tmp);
    let failed = false;
    const abort = (err) => {
      if (failed) return;
      failed = true;
      out.destroy();
      fs.rm(tmp, { force: true }, () => {});
      fail(500, err.message || 'Upload failed');
    };
    req.on('error', abort);
    req.on('close', () => {
      if (!req.complete) abort(new Error('Upload was cut off'));
    });
    out.on('error', abort);
    out.on('finish', () => {
      if (failed) return;
      const expected = Number(req.headers['content-length']);
      try {
        if (Number.isFinite(expected) && fs.statSync(tmp).size !== expected) throw new Error('Upload was cut off');
        fs.renameSync(tmp, target);
      } catch (err) {
        fs.rm(tmp, { force: true }, () => {});
        return fail(500, err.message);
      }
      job.at = Date.now();
      this.lastUsed = job.at;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return undefined;
    });
    req.pipe(out);
    return undefined;
  }

  sendPreview(res, jobId, query, fail) {
    const job = this.homeJobs.get(jobId);
    if (!job) return fail(404, 'Unknown job');
    const start = query.has('start') ? Number(query.get('start')) : -Infinity;
    const end = query.has('end') ? Number(query.get('end')) : Infinity;
    const num = (f) => Number((f.match(/(\d+)(?=\.[^.]+$)/) || [])[1] || -1);
    let files;
    try {
      files = fs.readdirSync(job.dir).filter((f) => f.startsWith(job.prefix) && PREVIEW.has(path.extname(f).toLowerCase()) &&
        !f.startsWith('.') && num(f) >= start && num(f) <= end);
    } catch {
      return fail(404, 'No frames yet');
    }
    if (!files.length) return fail(404, 'No frames yet');
    files.sort((a, b) => num(a) - num(b));
    const frame = query.get('frame');
    const pick = frame != null ? files.find((f) => num(f) === Number(frame)) || files[files.length - 1] : files[files.length - 1];
    const current = String(num(pick));
    if (query.get('lastFrame') === current) return res.writeHead(204).end();
    const file = path.join(job.dir, pick);
    const { size } = fs.statSync(file);
    const ext = path.extname(pick).slice(1).toLowerCase();
    res.writeHead(200, { 'Content-Type': ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}`, 'Content-Length': size, 'X-Frame': current });
    const stream = fs.createReadStream(file);
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    return stream.pipe(res);
  }
}

module.exports = { PeerServer, PEER_PORT };
