'use strict';
// Reads an After Effects .aep (RIFX container) without After Effects:
//  - compositions with frame rate, duration, start frame and work area (cdta chunk)
//  - every footage file the project uses (alas chunks hold JSON with "fullpath")
// and can rewrite footage paths, so a render node opens the project from its local copy.
// Layout follows the open py-aep project's description of AE 2018–2026 files.

const fs = require('fs');

const TYPE_COMP = 4;
const TYPE_FOOTAGE = 7;
const MAX_BYTES = 800 * 1024 * 1024;
const WORK_AREA_TO_END = 0xffffffff;

function parseChunks(buf, start, end, depth = 0) {
  const out = [];
  let p = start;
  while (p + 8 <= end) {
    const id = buf.toString('latin1', p, p + 4);
    const size = buf.readUInt32BE(p + 4);
    const ds = p + 8;
    const de = ds + size;
    if (de > end || depth > 64) {
      out.push({ raw: buf.subarray(p, end) });
      return out;
    }
    let node;
    if (id === 'LIST' && size >= 4) {
      node = { id, listType: buf.toString('latin1', ds, ds + 4), children: parseChunks(buf, ds + 4, de, depth + 1) };
    } else {
      node = { id, data: buf.subarray(ds, de) };
    }
    if (size % 2 && de < end) node.pad = buf[de];
    out.push(node);
    p = de + (size % 2 && de < end ? 1 : 0);
  }
  if (p < end) out.push({ raw: buf.subarray(p, end) });
  return out;
}

function parseTree(buf) {
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'RIFX') throw new Error('Not an After Effects binary project (.aep)');
  const rootEnd = Math.min(buf.length, 8 + buf.readUInt32BE(4));
  return {
    form: buf.toString('latin1', 8, 12),
    children: parseChunks(buf, 12, rootEnd),
    tail: buf.subarray(rootEnd), // AE appends XMP metadata after the RIFX data
  };
}

function serializeChunks(nodes) {
  const parts = [];
  for (const n of nodes) {
    if (n.raw) {
      parts.push(n.raw);
      continue;
    }
    const body = n.children ? Buffer.concat([Buffer.from(n.listType, 'latin1'), ...serializeChunks(n.children)]) : n.data;
    const head = Buffer.alloc(8);
    head.write(n.id, 0, 'latin1');
    head.writeUInt32BE(body.length, 4);
    parts.push(head, body);
    if (body.length % 2) parts.push(Buffer.from([n.pad || 0]));
  }
  return parts;
}

function serializeTree(tree) {
  const body = Buffer.concat([Buffer.from(tree.form, 'latin1'), ...serializeChunks(tree.children)]);
  const head = Buffer.alloc(8);
  head.write('RIFX', 0, 'latin1');
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body, tree.tail]);
}

function walk(nodes, fn, parent = null) {
  for (const n of nodes) {
    fn(n, parent);
    if (n.children) walk(n.children, fn, n);
  }
}

function readCdta(d) {
  if (!d || d.length < 172) return null;
  const fps = d.readUInt16BE(156) + d.readUInt16BE(158) / 65536;
  const ratio = (num, den) => (den ? num / den : 0);
  const duration = ratio(d.readUInt32BE(44), d.readUInt32BE(48));
  const displayStart = ratio(d.readInt32BE(164), d.readUInt32BE(168));
  const waStart = ratio(d.readInt32BE(28), d.readUInt32BE(32));
  const waEndRaw = d.readUInt32BE(36);
  const waEnd = waEndRaw === WORK_AREA_TO_END ? duration : ratio(waEndRaw, d.readUInt32BE(40));
  if (!(fps > 0 && fps < 1000) || !(duration > 0)) return null;
  const frames = Math.max(1, Math.round(duration * fps));
  const startFrame = Math.round(displayStart * fps);
  let waFirst = startFrame + Math.round(waStart * fps);
  let waLast = startFrame + Math.round(waEnd * fps) - 1;
  if (waLast < waFirst || waFirst < startFrame || waLast > startFrame + frames - 1) {
    waFirst = startFrame;
    waLast = startFrame + frames - 1;
  }
  return {
    fps: Math.round(fps * 1000) / 1000,
    duration,
    width: d.readUInt16BE(140),
    height: d.readUInt16BE(142),
    frames,
    start: startFrame,
    end: startFrame + frames - 1,
    workStart: waFirst,
    workEnd: waLast,
  };
}

function readAlas(data) {
  try {
    const obj = JSON.parse(data.toString('utf8').replace(/\0+$/, ''));
    return obj && typeof obj.fullpath === 'string' ? obj : null;
  } catch {
    return null;
  }
}

/** Full read: compositions (with timing) and footage files. */
function readProject(file) {
  const stat = fs.statSync(file);
  if (stat.size > MAX_BYTES) return { comps: [], footage: [] };
  const tree = parseTree(fs.readFileSync(file));
  const comps = [];
  const footage = new Map();
  walk(tree.children, (n) => {
    if (n.id === 'LIST' && n.listType === 'Item') {
      const kids = n.children || [];
      const idta = kids.find((k) => k.id === 'idta');
      if (!idta || idta.data.length < 2 || idta.data.readUInt16BE(0) !== TYPE_COMP) return;
      const nameChunk = kids.find((k) => k.id === 'Utf8');
      const name = nameChunk ? nameChunk.data.toString('utf8').replace(/\0+$/, '') : '';
      if (!name || name.startsWith('__FRAMEGRID')) return;
      const cdta = kids.find((k) => k.id === 'cdta');
      comps.push({ name, ...(readCdta(cdta && cdta.data) || {}) });
    }
  });
  // Footage paths live under footage items (idta type 7). Other alas chunks are e.g. render output folders.
  const collect = (nodes, inFootage) => {
    for (const n of nodes) {
      if (n.id === 'LIST' && n.listType === 'Item') {
        const idta = (n.children || []).find((k) => k.id === 'idta');
        collect(n.children || [], !!idta && idta.data.length >= 2 && idta.data.readUInt16BE(0) === TYPE_FOOTAGE);
      } else if (n.children) {
        collect(n.children, inFootage);
      } else if (inFootage && n.id === 'alas' && n.data) {
        const a = readAlas(n.data);
        if (a && a.fullpath) footage.set(a.fullpath.toLowerCase(), { path: a.fullpath, folder: !!a.target_is_folder });
      }
    }
  };
  collect(tree.children, false);
  const seen = new Set();
  return {
    comps: comps.filter((c) => (seen.has(c.name) ? false : (seen.add(c.name), true))),
    footage: [...footage.values()],
  };
}

function listCompositions(file) {
  return readProject(file).comps.map((c) => c.name);
}

/**
 * Returns { buffer, changed } with footage paths changed by mapPath(oldPath, isFolder) -> newPath,
 * or null when the file could not be rewritten safely (then the original is used as is).
 */
function rewriteFootagePaths(buf, mapPath) {
  let tree;
  try {
    tree = parseTree(buf);
    if (!serializeTree(tree).equals(buf)) return null; // only touch files we can reproduce byte for byte
  } catch {
    return null;
  }
  let changed = 0;
  walk(tree.children, (n) => {
    if (n.id !== 'alas' || !n.data) return;
    const a = readAlas(n.data);
    if (!a) return;
    const next = mapPath(a.fullpath, !!a.target_is_folder);
    if (next && next !== a.fullpath) {
      a.fullpath = next;
      n.data = Buffer.from(JSON.stringify(a), 'utf8');
      delete n.pad;
      changed += 1;
    }
  });
  return { buffer: serializeTree(tree), changed };
}

module.exports = { listCompositions, readProject, rewriteFootagePaths, parseTree, serializeTree };
