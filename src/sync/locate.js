'use strict';
// Finds project files that are not where the project says they are.
// A project that was moved, copied from another PC or made on a drive that is not plugged in
// still names the old paths. Before giving up, FrameGrid looks in the places files usually end up:
//   1. folders where other files of the same project were just found (a moved folder moves together)
//   2. the path maps from Settings
//   3. next to the project and a few folders above it, keeping as much of the old folder layout as fits
//   4. the same path on another drive
//   5. folders the user pointed at before ("Find files…")
//   6. by file name, anywhere under the project folder and the remembered folders
// Other farm PCs answer the same question for their own disks (see PeerServer /fg/locate).

const fs = require('fs');
const path = require('path');

const COMMON_SUBDIRS = ['(Footage)', 'Footage', 'footage', 'Assets', 'assets', 'Textures', 'textures', 'tex', 'maps', 'Maps', 'images', 'Images', 'media', 'Media', 'sourceimages', 'video', 'Video', 'audio', 'Audio'];
const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '$recycle.bin', 'system volume information', 'windows', 'appdata', 'program files', 'program files (x86)', 'programdata', 'renders', 'intermediate', 'deriveddatacache', 'saved']);
const INDEX_LIMIT = 60000;
const INDEX_DEPTH = 6;
const INDEX_MS = 2500;

// What one PC may hand to another on request: pictures, video, sound, 3D and project files, fonts.
// No documents or data files (txt, pdf, json, csv…): those only travel from the PC that submits the render.
const ASSET_EXT = new Set(('png jpg jpeg exr tif tiff tga bmp hdr hdri psd psb dds dpx cin webp gif iff sgi jp2 svg ai eps heic '
  + 'mov mp4 m4v avi mkv mxf mpg mpeg wmv webm r3d braw prores mts m2ts '
  + 'wav mp3 aac aif aiff flac ogg m4a '
  + 'aep aepx aet blend max mat fbx obj abc usd usda usdc usdz gltf glb ply stl dae 3ds c4d ma mb '
  + 'vdb bgeo ies cube 3dl lut mtlx osl tx ptx vrmesh vrscene vrmap vrlmap vrst xmesh prt rs cxr '
  + 'ttf otf ttc mogrt srt').split(' ').map((e) => `.${e}`));

function segs(p) {
  return String(p).split(/[\\/]+/).filter(Boolean);
}

function baseName(p) {
  const s = segs(p);
  return s[s.length - 1] || '';
}

function lastSep(p) {
  const s = String(p);
  return Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
}

function dirOf(p) {
  const i = lastSep(p);
  return i < 0 ? '' : String(p).slice(0, i);
}

/** Same folder as `original`, other file name, keeping the original's separators. */
function sibling(original, name) {
  return String(original).slice(0, lastSep(original) + 1) + name;
}

function child(originalDir, name) {
  const s = String(originalDir);
  const sep = s.includes('\\') || /^[A-Za-z]:/.test(s) ? '\\' : '/';
  return s.replace(/[\\/]+$/, '') + sep + name;
}

/** Folder names of a path without the drive or the \\server\share part. */
function folderSegs(p) {
  const s = String(p);
  let parts = segs(dirOf(s));
  if (/^(\\\\|\/\/)/.test(s)) parts = parts.slice(2);
  else if (parts.length && /^[A-Za-z]:$/.test(parts[0])) parts = parts.slice(1);
  return parts;
}

function extOf(p) {
  const m = baseName(p).match(/\.[A-Za-z0-9]{1,8}$/);
  return m ? m[0].toLowerCase() : '';
}

function isAsset(p) {
  return ASSET_EXT.has(extOf(p));
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function patternRe(name) {
  return new RegExp(`^${escapeRe(name).replace(/<UDIM>|<UVTILE>/gi, '\\d+').replace(/#+/g, '\\d+')}$`, 'i');
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

let driveCache = null;
/** Drive letters that exist on this PC (checked once a minute at most: an unplugged network drive is slow to answer). */
function drives() {
  if (process.platform !== 'win32') return [];
  if (driveCache && Date.now() - driveCache.at < 60000) return driveCache.list;
  const list = [];
  for (let c = 67; c <= 90; c += 1) { // C..Z
    const letter = String.fromCharCode(c);
    if (fs.existsSync(`${letter}:\\`)) list.push(letter);
  }
  driveCache = { at: Date.now(), list };
  return list;
}

function otherDrives(original) {
  const m = String(original).match(/^([A-Za-z]):[\\/]*(.*)$/);
  if (!m) return [];
  return drives().filter((letter) => letter !== m[1].toUpperCase()).map((letter) => `${letter}:\\${m[2]}`);
}

function applyMaps(p, maps) {
  const norm = (s) => String(s).replace(/\//g, '\\').replace(/\\+$/, '');
  const value = norm(p);
  const out = [];
  for (const m of maps || []) {
    if (!m || !m.from || !m.to) continue;
    for (const [a, b] of [[m.from, m.to], [m.to, m.from]]) {
      const from = norm(a);
      if (value.toLowerCase().startsWith(`${from.toLowerCase()}\\`)) out.push(norm(b) + value.slice(from.length));
    }
  }
  return out;
}

class Locator {
  /**
   * @param {{ projectFile?: string, searchDirs?: string[], pathMaps?: Array<{from,to}> }} options
   */
  constructor({ projectFile, searchDirs = [], pathMaps = [] } = {}) {
    this.searchDirs = [...new Set((searchDirs || []).filter(Boolean))];
    this.pathMaps = pathMaps || [];
    this.bases = [];
    this.indexRoots = [...this.searchDirs];
    if (projectFile) {
      let dir = path.dirname(path.resolve(projectFile));
      this.indexRoots.unshift(dir);
      for (let i = 0; i < 3; i += 1) {
        this.bases.push(dir);
        const up = path.dirname(dir);
        if (up === dir) break;
        dir = up;
      }
    }
    this.bases.push(...this.searchDirs);
    this.learned = []; // [{ from: original folder (lower case), to: where it really is }]
    this.index = null;
  }

  ok(candidate, kind) {
    if (!candidate) return false;
    if (kind === 'dir') return isDir(candidate);
    if (kind === 'pattern') {
      const re = patternRe(baseName(candidate));
      return listDir(path.dirname(candidate)).some((e) => e.isFile() && re.test(e.name));
    }
    return isFile(candidate);
  }

  learn(original, actual, kind) {
    let a = segs(kind === 'dir' ? original : dirOf(original));
    let b = segs(kind === 'dir' ? actual : path.dirname(actual));
    // `from` is compared against the original with every separator turned into a backslash
    const lead = /^(\\\\|\/\/)/.test(String(original)) ? '\\\\' : String(original).startsWith('/') ? '\\' : '';
    const leadB = String(actual).startsWith('/') ? '/' : /^(\\\\|\/\/)/.test(String(actual)) ? '\\\\' : '';
    // drop the folders both paths end with: what is left is "this folder moved to that folder"
    while (a.length > 1 && b.length > 1 && a[a.length - 1].toLowerCase() === b[b.length - 1].toLowerCase()) {
      a = a.slice(0, -1);
      b = b.slice(0, -1);
    }
    const from = (lead + a.join('\\')).toLowerCase();
    let to = leadB + b.join(path.sep);
    if (/^[A-Za-z]:$/.test(to)) to += '\\'; // "D:" alone would mean "current folder on D:"
    if (!from || this.learned.some((l) => l.from === from)) return;
    this.learned.push({ from, to });
    this.learned.sort((x, y) => y.from.length - x.from.length);
  }

  fromLearned(original) {
    const norm = String(original).replace(/\//g, '\\');
    const lower = norm.toLowerCase();
    const out = [];
    for (const l of this.learned) {
      if (lower.startsWith(`${l.from}\\`)) out.push(path.join(l.to, ...segs(norm.slice(l.from.length))));
    }
    return out;
  }

  buildIndex() {
    this.index = { files: new Map(), dirs: new Map() };
    const started = Date.now();
    let count = 0;
    const seen = new Set();
    const queue = this.indexRoots.map((d) => ({ d, depth: 0 }));
    while (queue.length && count < INDEX_LIMIT && Date.now() - started < INDEX_MS) {
      const { d, depth } = queue.shift();
      const key = d.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      for (const e of listDir(d)) {
        const full = path.join(d, e.name);
        const lower = e.name.toLowerCase();
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(lower) || lower.startsWith('.')) continue;
          if (!this.index.dirs.has(lower)) this.index.dirs.set(lower, []);
          this.index.dirs.get(lower).push(full);
          if (depth < INDEX_DEPTH) queue.push({ d: full, depth: depth + 1 });
        } else if (e.isFile()) {
          if (!this.index.files.has(lower)) this.index.files.set(lower, []);
          this.index.files.get(lower).push(full);
          count += 1;
        }
      }
    }
  }

  /** The candidate whose folders match the end of the original path best. */
  best(original, list) {
    if (!list || !list.length) return null;
    const want = folderSegs(original).map((s) => s.toLowerCase()).reverse();
    let pick = list[0];
    let score = -1;
    for (const c of list) {
      const have = segs(path.dirname(c)).map((s) => s.toLowerCase()).reverse();
      let n = 0;
      while (n < want.length && n < have.length && want[n] === have[n]) n += 1;
      if (n > score) { score = n; pick = c; }
    }
    return pick;
  }

  fromIndex(original, kind) {
    if (!this.indexRoots.length) return null;
    if (!this.index) this.buildIndex();
    const name = baseName(original).toLowerCase();
    if (kind === 'dir') return this.best(original, this.index.dirs.get(name));
    if (kind === 'pattern') {
      const re = patternRe(baseName(original));
      const hits = [];
      for (const [n, paths] of this.index.files) if (re.test(n)) hits.push(...paths.map((p) => path.join(path.dirname(p), baseName(original))));
      return this.best(original, [...new Set(hits)]);
    }
    return this.best(original, this.index.files.get(name));
  }

  /**
   * @param {string} original path as written in the project
   * @param {'file'|'seq'|'one'|'dir'|'pattern'} kind
   * @param {{ self?: boolean }} options self: also accept the original path itself (used by other PCs)
   * @returns {string|null} where it really is on this PC
   */
  locate(original, kind = 'file', { self = false } = {}) {
    if (!original) return null;
    const name = baseName(original);
    if (!name) return null;
    const tried = new Set();
    const check = (c) => {
      if (!c) return false;
      const k = c.toLowerCase();
      if (tried.has(k)) return false;
      tried.add(k);
      return this.ok(c, kind);
    };
    const found = (c) => {
      this.learn(original, c, kind);
      return c;
    };
    if (self && check(String(original))) return String(original);
    for (const c of this.fromLearned(original)) if (check(c)) return found(c);
    for (const c of applyMaps(original, this.pathMaps)) if (check(c)) return found(c);
    const folders = folderSegs(original);
    for (const base of this.bases) {
      for (let k = Math.min(folders.length, 4); k >= 0; k -= 1) {
        const c = path.join(base, ...folders.slice(folders.length - k), name);
        if (check(c)) return found(c);
      }
      for (const sub of COMMON_SUBDIRS) {
        const c = path.join(base, sub, name);
        if (check(c)) return found(c);
      }
    }
    for (const c of otherDrives(original)) if (check(c)) return found(c);
    const hit = this.fromIndex(original, kind);
    if (hit && check(hit)) return found(hit);
    return null;
  }
}

module.exports = { Locator, ASSET_EXT, isAsset, baseName, dirOf, sibling, child, patternRe, extOf };
