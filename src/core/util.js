'use strict';
// Small shared helpers. No Electron imports here so the core can run under plain Node.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const IS_WIN = process.platform === 'win32';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function uid(prefix = '') {
  const stamp = Date.now().toString(36);
  const rand = crypto.randomBytes(3).toString('hex');
  return `${prefix}${stamp}${rand}`;
}

function nowIso() {
  return new Date().toISOString();
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * Write the whole file or nothing: temp file, flushed to disk, then renamed over the old one.
 * With `backup`, the previous good version stays next to it as <file>.bak (see readJsonSafe).
 */
function writeJsonAtomic(file, data, { backup = false, compact = false } = {}) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, JSON.stringify(data, null, compact ? 0 : 2));
      try { fs.fsyncSync(fd); } catch { /* some network drives cannot flush */ }
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    fs.rmSync(tmp, { force: true }); // disk full: leave the old file alone
    throw err;
  }
  if (backup) {
    try { if (fs.statSync(file).size > 2) fs.copyFileSync(file, `${file}.bak`); } catch { /* first save */ }
  }
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    // Windows can refuse a rename while an antivirus scanner holds the target. Fall back to copy.
    fs.copyFileSync(tmp, file);
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Read a file written with { backup: true }. A damaged file (power cut, full disk) is set aside
 * as <file>.damaged and the last good version is used instead of silently starting empty.
 * @returns {{ data: any, recovered: boolean, damaged: boolean }}
 */
function readJsonSafe(file, fallback = null) {
  const parse = (f) => {
    const data = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    if (!data || typeof data !== 'object') throw new Error('not an object');
    return data;
  };
  let exists = false;
  try {
    exists = fs.existsSync(file);
    return { data: parse(file), recovered: false, damaged: false };
  } catch { /* missing or damaged */ }
  if (exists) try { fs.copyFileSync(file, `${file}.damaged`); } catch { /* read-only folder */ }
  try {
    const data = parse(`${file}.bak`);
    // the backup must not be replaced by the damaged file on the next save
    if (exists) fs.rmSync(file, { force: true });
    return { data, recovered: true, damaged: exists };
  } catch {
    return { data: fallback, recovered: false, damaged: exists };
  }
}

function hostname() {
  return os.hostname().replace(/\s+/g, '-');
}

/** All private, non-internal IPv4 addresses with their broadcast address. */
function localNetworks() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const [name, list] of Object.entries(ifaces)) {
    for (const addr of list || []) {
      if (addr.family !== 'IPv4' && addr.family !== 4) continue;
      if (addr.internal) continue;
      if (addr.address.startsWith('169.254.')) continue; // link-local / no DHCP
      out.push({ name, address: addr.address, netmask: addr.netmask, broadcast: broadcastAddress(addr.address, addr.netmask) });
    }
  }
  return out;
}

function broadcastAddress(ip, mask) {
  try {
    const a = ip.split('.').map(Number);
    const m = mask.split('.').map(Number);
    return a.map((octet, i) => (octet | (~m[i] & 255)) & 255).join('.');
  } catch {
    return '255.255.255.255';
  }
}

function primaryIp() {
  const nets = localNetworks();
  const isPrivate = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
  // Hyper-V, WSL, VirtualBox and VPN adapters have private addresses too, but other PCs cannot reach them.
  const real = nets.filter((n) => !/vethernet|virtual|vmware|vbox|docker|wsl|hyper-v|tailscale|zerotier|hamachi|loopback|^(veth|br-|tun|tap)/i.test(n.name));
  return (real.find((n) => isPrivate(n.address)) || nets.find((n) => isPrivate(n.address)) || nets[0] || { address: '127.0.0.1' }).address;
}

function naturalCompare(a, b) {
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

function pad(num, width) {
  const s = String(Math.abs(num));
  return (num < 0 ? '-' : '') + (s.length >= width ? s : '0'.repeat(width - s.length) + s);
}

/** Kill a process and all of its children (aerender/AfterFX, Blender, 3dsmax, UnrealEditor spawn children). */
function killTree(pid) {
  if (!pid) return Promise.resolve();
  return new Promise((resolve) => {
    if (IS_WIN) {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
      resolve();
    }
  });
}

/** Run a command, collect output. Used for short helper calls (detection, inspection, ffmpeg). */
function run(exe, args, { timeoutMs = 60000, cwd, env, verbatim = false } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let finished = false;
    let child;
    try {
      child = spawn(exe, args, {
        cwd,
        env: env ? { ...process.env, ...env } : process.env,
        windowsHide: true,
        windowsVerbatimArguments: verbatim,
        detached: !IS_WIN,
      });
    } catch (err) {
      resolve({ code: -1, stdout, stderr: String(err.message || err), timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      if (finished) return;
      killTree(child.pid);
      finished = true;
      resolve({ code: -1, stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.stdout && child.stdout.on('data', (d) => { stdout += d.toString(); if (stdout.length > 4e6) stdout = stdout.slice(-2e6); });
    child.stderr && child.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 4e6) stderr = stderr.slice(-2e6); });
    child.on('error', (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + String(err.message || err), timedOut: false });
    });
    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ code: code == null ? -1 : code, stdout, stderr, timedOut: false });
    });
  });
}

function existsSync(p) {
  try {
    return !!p && fs.existsSync(p);
  } catch {
    return false;
  }
}

function listDirNames(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
}

function programFilesRoots() {
  const roots = [process.env.ProgramW6432, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], 'C:\\Program Files', 'C:\\Program Files (x86)'];
  const seen = new Set();
  return roots.filter((r) => {
    if (!r) return false;
    const key = r.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Rotating ring buffer of log lines. */
class LineBuffer {
  constructor(max = 200) {
    this.max = max;
    this.lines = [];
    this.partial = '';
  }
  push(chunk, onLine) {
    const text = this.partial + chunk.toString().replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const parts = text.split('\n');
    this.partial = parts.pop();
    for (const line of parts) {
      if (!line.trim()) continue;
      this.lines.push(line);
      if (this.lines.length > this.max) this.lines.shift();
      if (onLine) onLine(line);
    }
  }
  flush(onLine) {
    if (this.partial.trim()) {
      this.lines.push(this.partial);
      if (onLine) onLine(this.partial);
    }
    this.partial = '';
  }
  tail(n = 40) {
    return this.lines.slice(-n);
  }
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function toInt(v, fallback = null) {
  if (v === '' || v === null || v === undefined) return fallback;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

module.exports = {
  IS_WIN,
  sleep,
  uid,
  nowIso,
  ensureDir,
  readJson,
  readJsonSafe,
  writeJsonAtomic,
  hostname,
  localNetworks,
  primaryIp,
  naturalCompare,
  pad,
  killTree,
  run,
  existsSync,
  listDirNames,
  programFilesRoots,
  LineBuffer,
  clamp,
  toInt,
};
