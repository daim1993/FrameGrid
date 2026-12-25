'use strict';
// Finds every file a project needs, on the PC that submits it.
//  After Effects: footage paths read from the .aep
//  Blender:       bpy.utils.blend_paths() from the inspection run (+ image sequences, UDIM tiles)
//  3ds Max:       asset paths found inside the .max file
//  Unreal:        the project folder without caches (Saved, Intermediate, DerivedDataCache)

const fs = require('fs');
const path = require('path');
const { statEntry, fileId } = require('./paths');
const { Locator, baseName, sibling, child, patternRe } = require('./locate');
const { readProject } = require('../engines/aep-parser');

const MAX_FILES = 200000;
const MAX_BLOCK = 16 * 1024 * 1024;
const MAX_OVERLAP = 4096;
const SEQ_EXT = new Set(['.png', '.jpg', '.jpeg', '.exr', '.tif', '.tiff', '.tga', '.dpx', '.psd', '.bmp', '.cin', '.hdr', '.webp', '.iff', '.sgi', '.jp2', '.vdb', '.abc', '.bgeo', '.obj', '.ply']);
const MAX_ASSET_EXT = /\.(png|jpe?g|exr|tiff?|tga|bmp|hdr|hdri|psd|dds|ies|vdb|abc|fbx|obj|max|mat|vrmesh|vrscene|vrmap|vrlmap|vrst|xmesh|prt|osl|mov|mp4|avi|gif|cube|3dl|csv|txt|ptx|tx|mtlx|rs|cxr)$/i;

function listDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** frame_0001.exr -> every frame_####.exr next to it */
function sequenceSiblings(file) {
  const ext = path.extname(file).toLowerCase();
  if (!SEQ_EXT.has(ext)) return [file];
  const base = path.basename(file);
  const m = base.match(/^(.*?)(\d+)(\.[^.]+)$/);
  if (!m) return [file];
  const re = new RegExp(`^${escapeRe(m[1])}\\d{${m[2].length},}${escapeRe(m[3])}$`, 'i');
  const dir = path.dirname(file);
  const found = listDir(dir).filter((e) => e.isFile() && re.test(e.name)).map((e) => path.join(dir, e.name));
  return found.length > 1 ? found : [file];
}

function filesInFolder(dir, recursive = false, limit = 50000) {
  const out = [];
  const stack = [dir];
  while (stack.length && out.length < limit) {
    const d = stack.pop();
    for (const e of listDir(d)) {
      const full = path.join(d, e.name);
      if (e.isFile()) out.push(full);
      else if (recursive && e.isDirectory()) stack.push(full);
    }
  }
  return out;
}

/** The files behind one wanted path, read from `actual` but named as the project names them. */
function expand(original, kind, actual) {
  if (kind === 'dir') return filesInFolder(actual, false).map((src) => ({ path: child(original, path.basename(src)), src }));
  if (kind === 'tree') return filesInFolder(actual, true, MAX_FILES).map((src) => ({ path: src, src }));
  if (kind === 'pattern') {
    const re = patternRe(baseName(actual));
    const dir = path.dirname(actual);
    return listDir(dir).filter((e) => e.isFile() && re.test(e.name)).map((e) => ({ path: sibling(original, e.name), src: path.join(dir, e.name) }));
  }
  const list = kind === 'seq' || kind === 'file' ? sequenceSiblings(actual) : [actual];
  return list.map((src) => ({ path: list.length === 1 ? original : sibling(original, path.basename(src)), src }));
}

/** A file that is read from `src` but belongs at `original` in the project. */
function movedEntry(original, src) {
  try {
    const st = fs.statSync(src);
    if (!st.isFile()) return null;
    const entry = { id: fileId(original, st.size, st.mtimeMs), path: original, size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
    if (src !== original) entry.src = src;
    return entry;
  } catch {
    return null;
  }
}

function exists(p, kind) {
  if (kind === 'tree') return true;
  if (kind === 'pattern') {
    const re = patternRe(baseName(p));
    return listDir(path.dirname(p)).some((e) => e.isFile() && re.test(e.name));
  }
  return fs.existsSync(p);
}

/**
 * Turn a list of wanted paths into file entries.
 * Paths that do not exist are looked for with the locator; what stays unfound ends up in `missing`.
 * @returns {{ files: object[], missing: Array<{p,kind}>, relinked: Array<{path,at}> }}
 */
function resolve(wanted, locator) {
  const files = new Map();
  const missing = new Map();
  const relinked = [];
  const todo = [];
  const add = (p, kind, actual) => {
    for (const item of expand(p, kind, actual)) {
      const key = item.path.toLowerCase();
      if (files.has(key)) continue;
      const entry = movedEntry(item.path, item.src);
      if (entry) files.set(key, entry);
    }
  };
  for (const w of wanted) {
    if (files.size >= MAX_FILES) break;
    const { p, kind } = typeof w === 'string' ? { p: w, kind: 'file' } : w;
    if (!p) continue;
    if (exists(p, kind)) add(p, kind, p);
    else todo.push({ p, kind });
  }
  // second pass, so files that are where they should be are never shadowed by a look-alike
  for (const { p, kind } of todo) {
    const key = p.toLowerCase();
    if (missing.has(key) || files.has(key)) continue;
    const actual = locator ? locator.locate(p, kind) : null;
    if (actual) {
      add(p, kind, actual);
      relinked.push({ path: p, at: actual });
    } else {
      missing.set(key, { p, kind });
    }
  }
  return { files: [...files.values()], missing: [...missing.values()], relinked };
}

function aeWanted(file) {
  const { footage } = readProject(file);
  return footage.map((f) => ({ p: f.path, kind: f.folder ? 'dir' : 'file' }));
}

function blenderWanted(info) {
  const out = [];
  for (const d of (info && info.deps) || []) {
    if (!d || !d.path) continue;
    if (/<UDIM>|<UVTILE>|#/i.test(d.path)) out.push({ p: d.path, kind: 'pattern' });
    else if (d.kind === 'dir') out.push({ p: d.path, kind: 'dir' });
    else out.push({ p: d.path, kind: d.seq ? 'seq' : 'one' });
  }
  return out;
}

/** UTF-16LE and ANSI strings in a .max file that look like asset paths. */
function maxWanted(file) {
  const out = new Set();
  const re = /(?:[A-Za-z]:\\|\\\\[^\\\0]+\\)[^\0<>:"|?*\r\n]{1,400}/g;
  // Read in overlapping blocks: scenes can be larger than the longest text Node can hold.
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(MAX_BLOCK);
    for (let pos = 0; ; pos += MAX_BLOCK - MAX_OVERLAP) {
      const n = fs.readSync(fd, buf, 0, MAX_BLOCK, pos);
      const block = buf.subarray(0, n);
      // UTF-16 text can start at an even or an odd byte
      for (const t of [block.toString('utf16le'), block.subarray(1).toString('utf16le'), block.toString('latin1')]) {
        let m;
        re.lastIndex = 0;
        while ((m = re.exec(t)) !== null) {
          let candidate = m[0].replace(/[\x00-\x1f].*$/, '').trim();
          const extMatch = candidate.match(/^(.*?\.[A-Za-z0-9]{2,6})(?![A-Za-z0-9])/);
          if (!extMatch) continue;
          candidate = extMatch[1];
          if (MAX_ASSET_EXT.test(candidate)) out.add(candidate);
        }
      }
      if (n < MAX_BLOCK) break;
    }
  } finally {
    fs.closeSync(fd);
  }
  return [...out].map((p) => ({ p, kind: 'file' }));
}

const UE_SKIP = new Set(['saved', 'intermediate', 'deriveddatacache', '.git', '.vs', '.idea', 'build', '.svn']);
function unrealWanted(file) {
  const root = path.dirname(file);
  const out = [];
  const stack = [root];
  while (stack.length && out.length < MAX_FILES) {
    const d = stack.pop();
    for (const e of listDir(d)) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (d === root && UE_SKIP.has(e.name.toLowerCase())) continue;
        if (/^(intermediate|saved|deriveddatacache)$/i.test(e.name)) continue; // plugin build/cache folders
        stack.push(full);
      } else if (e.isFile()) {
        out.push({ p: full, kind: 'one' });
      }
    }
  }
  return out;
}

/**
 * @param {string} engine
 * @param {string} projectFile
 * @param {object} info result of the engine inspection (Blender needs it)
 * @param {{ searchDirs?: string[], pathMaps?: object[] }} options where to look for files that moved
 * @returns {{ files: Array<{id,path,size,mtimeMs,src?,from?,host?}>, missing: string[], wanted: Array<{p,kind}>, relinked: Array<{path,at,host?}>, bytes: number, project: object }}
 */
function collectDependencies(engine, projectFile, info, options = {}) {
  let wanted = [];
  let problem = null; // shown to the user: the list below may be incomplete
  try {
    if (engine === 'aftereffects') wanted = aeWanted(projectFile);
    else if (engine === 'blender') wanted = blenderWanted(info);
    else if (engine === 'max') wanted = maxWanted(projectFile);
    else if (engine === 'unreal') wanted = unrealWanted(projectFile);
  } catch (err) {
    wanted = [];
    problem = err.message || String(err);
  }
  const project = statEntry(projectFile);
  const locator = new Locator({ projectFile, searchDirs: options.searchDirs, pathMaps: options.pathMaps });
  const own = String(projectFile).toLowerCase();
  const { files, missing, relinked } = resolve(wanted.filter((w) => String(w.p || w).toLowerCase() !== own), locator);
  const all = project ? [project, ...files.filter((f) => f.id !== project.id)] : files;
  return {
    project,
    files: all,
    missing: missing.map((m) => m.p),
    wanted: missing, // still not found, with their kind, for asking the other farm PCs
    relinked,
    problem,
    bytes: all.reduce((a, f) => a + f.size, 0),
  };
}

/** Add files another farm PC has (answer of /fg/locate) to a collected set. */
function addRemote(deps, answer) {
  const have = new Set(deps.files.map((f) => f.path.toLowerCase()));
  const gone = new Set();
  for (const hit of answer.found || []) {
    let added = 0;
    for (const f of hit.files || []) {
      if (!f || !/^[a-f0-9]{24}$/.test(f.id) || !f.path || !Number.isFinite(f.size) || have.has(f.path.toLowerCase())) continue;
      have.add(f.path.toLowerCase());
      deps.files.push({ id: f.id, path: f.path, size: f.size, mtimeMs: f.mtimeMs, from: answer.urls, host: answer.name });
      deps.bytes += f.size;
      added += 1;
    }
    if (added) {
      gone.add(String(hit.p).toLowerCase());
      deps.relinked.push({ path: hit.p, at: hit.at, host: answer.name });
    }
  }
  deps.wanted = deps.wanted.filter((w) => !gone.has(w.p.toLowerCase()));
  deps.missing = deps.wanted.map((w) => w.p);
  return gone.size;
}

module.exports = { collectDependencies, addRemote, sequenceSiblings, maxWanted, expand, movedEntry };
