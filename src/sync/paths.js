'use strict';
// Farm Sync path rules shared by the submitting PC and the render nodes.
// A file is identified by its path + size + modified time, so unchanged files are never sent twice.
// On a node every file is placed at <work>\<drive letter>\<original path>, which keeps the
// project's folder layout (relative paths keep working) and makes absolute paths easy to remap.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

function cacheRoot(custom) {
  if (custom) return custom;
  if (process.env.FRAMEGRID_CACHE) return process.env.FRAMEGRID_CACHE;
  if (process.env.LOCALAPPDATA) return path.join(process.env.LOCALAPPDATA, 'FrameGrid', 'cache');
  return path.join(os.homedir(), '.framegrid', 'cache');
}

function storeDir(root) {
  return path.join(cacheRoot(root), 'store');
}

function workDir(root, jobId) {
  return path.join(cacheRoot(root), 'work', String(jobId).replace(/[^\w.-]/g, '_'));
}

function fileId(absPath, size, mtimeMs) {
  return crypto.createHash('sha1').update(`${String(absPath).toLowerCase()}|${size}|${Math.floor(mtimeMs)}`).digest('hex').slice(0, 24);
}

/** Where an original path of the submitting PC lives inside a node's workspace. */
function mirrorPath(work, original) {
  if (!original) return null;
  const s = String(original);
  if (/^(\\\\|\/\/)[^\\/]/.test(s)) {
    const parts = s.replace(/^[\\/]+/, '').split(/[\\/]+/).filter(Boolean);
    return path.join(work, 'UNC', ...parts);
  }
  const m = s.match(/^([A-Za-z]):[\\/]*(.*)$/);
  if (m) return path.join(work, m[1].toUpperCase(), ...m[2].split(/[\\/]+/).filter(Boolean));
  if (s.startsWith('/')) return path.join(work, 'ROOT', ...s.split('/').filter(Boolean));
  return null;
}

function statEntry(absPath) {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile()) return null;
    return { id: fileId(absPath, st.size, st.mtimeMs), path: absPath, size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
  } catch {
    return null;
  }
}

module.exports = { cacheRoot, storeDir, workDir, fileId, mirrorPath, statEntry };
