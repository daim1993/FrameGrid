'use strict';
// Frame bookkeeping shared by every engine:
// engines render into a local stage folder, then frames are renamed into the final output folder.
// This makes every engine produce the same clean "prefix_00001.png" names.

const fs = require('fs');
const path = require('path');
const { pad, sleep, ensureDir, uid } = require('./util');

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'exr', 'tif', 'tiff', 'tga', 'bmp', 'psd', 'dpx', 'hdr', 'webp', 'jp2', 'j2c', 'cin', 'sgi', 'rgb', 'iff']);
const MOVIE_EXT = new Set(['mp4', 'mov', 'avi', 'mkv', 'm4v', 'mxf', 'webm', 'aif', 'aiff', 'wav']);
const PREVIEW_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif']);

function extOf(file) {
  return path.extname(file).slice(1).toLowerCase();
}

function parseFrameNumber(file) {
  const base = path.basename(file);
  const stem = base.includes('.') ? base.slice(0, base.lastIndexOf('.')) : base;
  const m = stem.match(/(\d+)(?!.*\d)/); // last group of digits in the name
  return m ? Number.parseInt(m[1], 10) : null;
}

function walkFiles(dir, depth = 2) {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth > 0) out.push(...walkFiles(full, depth - 1));
    } else if (e.isFile()) {
      out.push(full);
    }
  }
  return out;
}

/** Rendered image files in a stage folder (ignores logs, json, partial temp files). */
function listRenderedImages(stageDir) {
  return walkFiles(stageDir)
    .filter((f) => IMAGE_EXT.has(extOf(f)))
    .filter((f) => {
      try {
        return fs.statSync(f).size > 0;
      } catch {
        return false;
      }
    })
    .map((file) => ({ file, num: parseFrameNumber(file), ext: extOf(file) }))
    .sort((a, b) => (a.num ?? 0) - (b.num ?? 0) || a.file.localeCompare(b.file));
}

function listRenderedMovies(stageDir) {
  return walkFiles(stageDir).filter((f) => MOVIE_EXT.has(extOf(f)));
}

/**
 * Was this image written to the end? A program that crashes while saving leaves half a file behind.
 * @returns {boolean|null} null when the format cannot be checked
 */
function isComplete(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const { size } = fs.fstatSync(fd);
    const read = (pos, len) => {
      const b = Buffer.alloc(Math.max(0, Math.min(len, size - pos)));
      return b.subarray(0, fs.readSync(fd, b, 0, b.length, pos));
    };
    if (size < 16) return false;
    const ext = extOf(file);
    if (ext === 'png') return read(Math.max(0, size - 4096), 4096).includes('IEND');
    if (ext === 'jpg' || ext === 'jpeg') return read(Math.max(0, size - 4096), 4096).lastIndexOf(Buffer.from([0xff, 0xd9])) >= 0;
    if (ext === 'tif' || ext === 'tiff') {
      const h = read(0, 16);
      const le = h.toString('latin1', 0, 2) === 'II';
      const u16 = (o) => (le ? h.readUInt16LE(o) : h.readUInt16BE(o));
      if (u16(2) === 43) return true; // BigTIFF
      const dir = le ? h.readUInt32LE(4) : h.readUInt32BE(4); // written last by most programs
      return dir >= 8 && dir < size;
    }
    if (ext === 'exr') return exrComplete(read(0, 1024 * 1024), size);
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The table of line offsets behind the header is filled in when an EXR is closed; zeros mean it never was. */
function exrComplete(buf, size) {
  if (buf.length < 9 || buf.readUInt32LE(0) !== 20000630) return false;
  const multipart = (buf.readUInt32LE(4) & 0x1000) !== 0;
  const str = (p) => { const e = buf.indexOf(0, p); return e < 0 ? buf.length : e + 1; };
  let p = 8;
  for (;;) {
    while (p < buf.length && buf[p] !== 0) {
      p = str(str(p)); // attribute name, type
      if (p + 4 > buf.length) return null;
      p += 4 + buf.readUInt32LE(p);
    }
    p += 1;
    if (!multipart || buf[p] === 0) break;
    if (p >= buf.length) return null;
  }
  if (multipart) p += 1;
  if (p + 8 > buf.length) return size > buf.length ? null : false;
  const first = Number(buf.readBigUInt64LE(p));
  return first > 0 && first < size;
}

/** Count frames quickly for live progress. */
function countRendered(stageDir) {
  try {
    return walkFiles(stageDir, 1).filter((f) => IMAGE_EXT.has(extOf(f))).length;
  } catch {
    return 0;
  }
}

/**
 * Decide which final frame number every rendered file gets.
 * Engines differ: some number by absolute frame, some start at 0, some at 1.
 * start/end may be null when the project's own range was rendered.
 */
function mapFrames(rendered, start, end) {
  const withNum = rendered.filter((r) => Number.isFinite(r.num));
  if (start == null || end == null) {
    return { mapped: withNum.map((r) => ({ ...r, frame: r.num })), missing: [] };
  }
  const expected = end - start + 1;
  let mapped;
  const inRange = withNum.filter((r) => r.num >= start && r.num <= end);
  if (withNum.length && inRange.length === withNum.length) {
    mapped = withNum.map((r) => ({ ...r, frame: r.num }));
  } else if (withNum.length) {
    // Constant offset (e.g. engine numbered the chunk from 0 or 1).
    const offset = start - withNum[0].num;
    const shifted = withNum.map((r) => ({ ...r, frame: r.num + offset }));
    if (shifted.every((r) => r.frame >= start && r.frame <= end)) {
      mapped = shifted;
    } else {
      mapped = withNum.slice(0, expected).map((r, i) => ({ ...r, frame: start + i }));
    }
  } else {
    mapped = rendered.slice(0, expected).map((r, i) => ({ ...r, frame: start + i }));
  }
  // de-duplicate by frame (keep the first)
  const seen = new Set();
  mapped = mapped.filter((r) => (seen.has(r.frame) ? false : (seen.add(r.frame), true)));
  const have = new Set(mapped.map((r) => r.frame));
  const missingFrames = [];
  for (let f = start; f <= end; f += 1) if (!have.has(f)) missingFrames.push(f);
  return { mapped, missing: toRanges(missingFrames) };
}

function toRanges(frames) {
  const sorted = [...new Set(frames)].sort((a, b) => a - b);
  const ranges = [];
  for (const f of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && f === last[1] + 1) last[1] = f;
    else ranges.push([f, f]);
  }
  return ranges;
}

function frameName(output, frame, ext) {
  return `${output.prefix || ''}${pad(frame, output.pad || 5)}.${ext === 'jpeg' ? 'jpg' : ext}`;
}

function finalFramePath(output, frame, ext) {
  return path.join(output.dir, frameName(output, frame, ext));
}

function movieName(output, ext) {
  return `${(output.prefix || 'render').replace(/[_.\-\s]+$/, '') || 'render'}.${ext}`;
}

async function copyWithRetry(src, dst, attempts = 4) {
  const temp = `${dst}.${uid()}.part`;
  let lastErr;
  for (let i = 0; i < attempts; i += 1) {
    try {
      await fs.promises.copyFile(src, temp);
      await fs.promises.rename(temp, dst);
      return;
    } catch (err) {
      lastErr = err;
      await fs.promises.rm(temp, { force: true }).catch(() => {});
      if (err.code === 'ENOENT') break;
      await sleep(600 * (i + 1));
    }
  }
  throw lastErr;
}

/** Make a completed frame visible at its final path. */
function publishFrame(item, output) {
  return copyWithRetry(item.file, finalFramePath(output, item.frame, item.ext));
}

async function publishMovie(stageDir, output) {
  const movies = listRenderedMovies(stageDir);
  if (!movies.length) throw new Error('The render finished but no movie file was written.');
  ensureDir(output.dir);
  const src = movies[0];
  const ext = extOf(src);
  const target = path.join(output.dir, movieName(output, ext));
  await copyWithRetry(src, target);
  return { file: target, ext };
}

module.exports = {
  IMAGE_EXT,
  MOVIE_EXT,
  PREVIEW_EXT,
  extOf,
  parseFrameNumber,
  listRenderedImages,
  isComplete,
  listRenderedMovies,
  countRendered,
  mapFrames,
  toRanges,
  finalFramePath,
  frameName,
  movieName,
  publishFrame,
  publishMovie,
};
