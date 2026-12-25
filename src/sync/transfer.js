'use strict';
// Node side of Farm Sync: download a job's files into the local cache, lay them out in a
// workspace that mirrors the original folders, and send rendered frames back to the submitting PC.
// Files come from the submitting PC and from other nodes that already have them, in parallel.

const fs = require('fs');
const http = require('http');
const path = require('path');
const { pipeline } = require('stream/promises');
const { ensureDir, sleep } = require('../core/util');
const { storeDir, workDir, mirrorPath, cacheRoot } = require('./paths');

const PARALLEL = 4;

/** Wait, but notice a cancel within a moment. */
async function pause(ms, control) {
  const until = Date.now() + ms;
  while (Date.now() < until && !(control && control.cancelled)) await sleep(Math.min(250, until - Date.now()));
}

async function checkSpace(dir, needed) {
  let free;
  try {
    const s = await fs.promises.statfs(dir);
    free = s.bavail * s.bsize;
  } catch {
    return; // not every drive can tell
  }
  if (free < needed + 200e6) throw new Error(`not enough disk space in ${dir}: ${(needed / 1e9).toFixed(1)} GB needed, ${(free / 1e9).toFixed(1)} GB free`);
}

function fileSize(p) {
  try {
    return fs.statSync(p).size;
  } catch {
    return -1;
  }
}

function getToStream(url, headers, file, onBytes, control) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers, timeout: 30000 }, (res) => {
      if (res.statusCode !== 200 && res.statusCode !== 206) {
        let body = '';
        res.on('error', reject);
        res.on('data', (d) => { body += d; });
        res.on('end', () => {
          let msg = `HTTP ${res.statusCode}`;
          try { msg = JSON.parse(body).error || msg; } catch { /* plain */ }
          const err = new Error(msg);
          err.status = res.statusCode;
          reject(err);
        });
        return;
      }
      res.on('data', (d) => {
        if (control && control.cancelled) {
          req.destroy(new Error('cancelled'));
          return;
        }
        onBytes(d.length);
      });
      const out = fs.createWriteStream(file, { flags: res.statusCode === 206 ? 'a' : 'w' });
      pipeline(res, out).then(resolve, reject);
    });
    req.on('timeout', () => req.destroy(new Error('Connection timed out')));
    req.on('error', reject);
  });
}

async function downloadOne(root, file, order, token, onBytes, control) {
  const dest = path.join(storeDir(root), file.id);
  if (fileSize(dest) === file.size) return;
  const part = `${dest}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.part`;
  let lastErr = null;
  for (let attempt = 0; attempt < Math.max(3, order.length * 2); attempt += 1) {
    if (control && control.cancelled) {
      fs.rmSync(part, { force: true });
      throw new Error('cancelled');
    }
    const src = order[attempt % order.length];
    let have = Math.max(0, fileSize(part));
    if (have > file.size) {
      fs.rmSync(part, { force: true });
      have = 0;
    }
    const headers = token ? { 'x-framegrid-token': token } : {};
    if (have > 0) headers.Range = `bytes=${have}-`;
    try {
      await getToStream(`${src}/fg/file/${file.id}`, headers, part, onBytes, control);
      const size = fileSize(part);
      if (size === file.size) {
        try {
          fs.renameSync(part, dest);
        } catch (err) {
          if (fileSize(dest) !== file.size) throw err; // someone else finished the same file first
          fs.rmSync(part, { force: true });
        }
        return;
      }
      throw new Error(`incomplete download (${size} of ${file.size} bytes)`);
    } catch (err) {
      lastErr = err;
      if (err.status === 409 || err.status === 410 || (control && control.cancelled)) {
        fs.rmSync(part, { force: true });
        throw err;
      }
      if (err.status !== 404) await pause(500 + attempt * 400, control); // 404: that PC does not have it, try the next one
    }
  }
  fs.rmSync(part, { force: true });
  if (fileSize(dest) === file.size) return;
  const where = file.host ? ` from ${file.host} (is FrameGrid running there?)` : '';
  throw new Error(`Could not get ${String(file.path).split(/[\\/]/).pop()}${where}: ${lastErr ? lastErr.message : 'no source'}`);
}

async function placeInWorkspace(root, file, work) {
  const target = mirrorPath(work, file.path);
  if (!target) return null;
  if (fileSize(target) === file.size) return target;
  ensureDir(path.dirname(target));
  fs.rmSync(target, { force: true });
  const src = path.join(storeDir(root), file.id);
  try {
    fs.linkSync(src, target); // instant, no extra disk space
  } catch {
    await fs.promises.copyFile(src, target); // other file systems: a real copy, without blocking the app
  }
  return target;
}

/**
 * Make every file of the manifest available locally.
 * @returns {Promise<{ work: string, project: string, dirs: string[], bytes: number, downloaded: number }>}
 */
async function syncJob({ job, manifest, sources, extraSources = [], token, onProgress, control, log, root }) {
  ensureDir(storeDir(root));
  const work = workDir(root, job.id);
  ensureDir(work);
  const files = manifest.files || [];
  const total = files.reduce((a, f) => a + f.size, 0);
  let done = files.reduce((a, f) => a + (fileSize(path.join(storeDir(root), f.id)) === f.size ? f.size : 0), 0);
  const startDone = done;
  const report = () => onProgress && onProgress(done, total);
  report();
  const todo = files.filter((f) => fileSize(path.join(storeDir(root), f.id)) !== f.size);
  if (todo.length && log) log('info', `Getting ${todo.length} project file(s) for "${job.name}" (${(total - done) / 1e6 | 0} MB)`);
  if (todo.length) await checkSpace(storeDir(root), total - done);
  let index = 0;
  let lastReport = 0;
  const onBytes = (n) => {
    done += n;
    const now = Date.now();
    if (now - lastReport > 500) {
      lastReport = now;
      report();
    }
  };
  let failed = false;
  const ctl = { get cancelled() { return failed || !!(control && control.cancelled); } };
  const worker = async () => {
    while (index < todo.length && !ctl.cancelled) {
      const f = todo[index];
      const k = index;
      index += 1;
      let received = 0;
      // spread files over every PC that has them, fall back to the rest
      // a file that lives on another farm PC is asked from that PC first
      const order = [...new Set([...(f.from || []), ...sources.slice(k % sources.length), ...sources.slice(0, k % sources.length), ...extraSources])];
      try {
        await downloadOne(root, f, order, token, (n) => { received += n; onBytes(n); }, ctl);
      } catch (err) {
        failed = true;
        done -= received;
        throw err;
      }
      done += f.size - received; // includes the part of a resumed download
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, todo.length || 1) }, worker));
  done = total;
  report();

  const dirs = new Set();
  const now = new Date();
  for (const f of files) {
    if (control && control.cancelled) throw new Error('cancelled');
    const target = await placeInWorkspace(root, f, work);
    if (target) dirs.add(path.dirname(target));
    try { fs.utimesSync(path.join(storeDir(root), f.id), now, now); } catch { /* not important */ }
  }
  try { fs.utimesSync(work, now, now); } catch { /* keeps the clean-up away from a job in progress */ }
  const projectEntry = files.find((f) => f.id === manifest.project) || files[0];
  return { work, project: mirrorPath(work, projectEntry.path), dirs: [...dirs], bytes: total, downloaded: total - startDone };
}

function putFile(url, file, token) {
  return new Promise((resolve, reject) => {
    const size = fs.statSync(file).size;
    const req = http.request(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': size, ...(token ? { 'x-framegrid-token': token } : {}) },
      timeout: 60000,
    }, (res) => {
      let body = '';
      res.on('error', reject);
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        if (res.statusCode === 200) return resolve();
        let msg = `HTTP ${res.statusCode}`;
        try { msg = JSON.parse(body).error || msg; } catch { /* plain */ }
        const err = new Error(msg);
        err.status = res.statusCode;
        return reject(err);
      });
    });
    req.on('timeout', () => req.destroy(new Error('Upload timed out')));
    req.on('error', reject);
    const input = fs.createReadStream(file);
    req.on('close', () => input.destroy());
    input.on('error', (err) => req.destroy(err)).pipe(req);
  });
}

function ping(url, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get(`${url}/fg/ping`, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

/**
 * Ask every other farm PC whether it has the files this PC is missing.
 * @param {Array<{name, urls: string[]}>} peers
 * @param {Array<{p, kind}>} want
 * @returns {Promise<Array<{name, urls: string[], found: object[]}>>} one answer per PC that has something
 */
async function askFarm(peers, want, token, timeoutMs = 6000) {
  if (!want.length) return [];
  const ask = async (peer) => {
    const urls = await reachable(peer.urls, 1200);
    for (const url of urls) {
      try {
        const res = await fetch(`${url}/fg/locate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(token ? { 'x-framegrid-token': token } : {}) },
          body: JSON.stringify({ want }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return null;
        const data = await res.json();
        if (!data || !Array.isArray(data.found) || !data.found.length) return null;
        // the address that answered goes first: it is the one that works on this network
        return { name: peer.name || data.name, urls: [url, ...peer.urls.filter((u) => u !== url)], found: data.found };
      } catch { /* next address */ }
    }
    return null;
  };
  return (await Promise.all(peers.filter((p) => p && p.urls && p.urls.length).map(ask))).filter(Boolean);
}

/** The addresses (in order) that answer within a moment. Falls back to the full list if none do. */
async function reachable(urls, timeoutMs = 2500) {
  const list = [...new Set((urls || []).filter(Boolean))];
  if (list.length <= 1) return list;
  const ok = await Promise.all(list.map((u) => ping(u, timeoutMs)));
  const good = list.filter((u, i) => ok[i]);
  return good.length ? good : list;
}

/** Send one rendered file to the submitting PC, retrying for a while if it is busy or offline. */
async function uploadToHome(homeUrl, jobId, name, file, token, control) {
  let lastErr;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (control && control.cancelled) throw new Error('cancelled');
    try {
      await putFile(`${homeUrl}/fg/frame/${encodeURIComponent(jobId)}/${encodeURIComponent(name)}`, file, token);
      return;
    } catch (err) {
      lastErr = err;
      if (err.code === 'ENOENT') break;
      if (err.status && err.status < 500 && err.status !== 408) break;
      await pause(Math.min(15000, 1000 * (attempt + 1)), control);
    }
  }
  throw new Error(`Could not send ${name} back to the submitting PC: ${lastErr ? lastErr.message : 'unknown error'}`);
}

/** Remove workspaces not used for a few days and cached files not used for two weeks. */
function cleanCache({ root, workDays = 3, storeDays = 14 } = {}) {
  const now = Date.now();
  const rmOld = (dir, days, recursive) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs > days * 86400000) fs.rmSync(full, { recursive, force: true });
      } catch { /* in use */ }
    }
  };
  rmOld(path.join(cacheRoot(root), 'work'), workDays, true);
  rmOld(storeDir(root), storeDays, false);
}

function cacheSize(root) {
  let bytes = 0;
  let files = 0;
  try {
    for (const e of fs.readdirSync(storeDir(root), { withFileTypes: true })) {
      if (!e.isFile()) continue;
      try { bytes += fs.statSync(path.join(storeDir(root), e.name)).size; files += 1; } catch { /* gone */ }
    }
  } catch { /* no cache yet */ }
  return { bytes, files, path: cacheRoot(root) };
}

function clearCache(root) {
  fs.rmSync(path.join(cacheRoot(root), 'work'), { recursive: true, force: true });
  fs.rmSync(storeDir(root), { recursive: true, force: true });
}

module.exports = { syncJob, uploadToHome, cleanCache, cacheSize, clearCache, reachable, askFarm };
