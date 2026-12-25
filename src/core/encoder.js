'use strict';
// Turns a finished image sequence into an MP4 with ffmpeg (bundled ffmpeg-static or one on PATH).

const fs = require('fs');
const path = require('path');
const { run, existsSync, IS_WIN } = require('./util');
const { parseFrameNumber, extOf } = require('./frames');

function bundledFfmpeg() {
  try {
    // eslint-disable-next-line global-require
    const p = require('ffmpeg-static');
    if (!p) return null;
    const unpacked = p.replace('app.asar', 'app.asar.unpacked');
    if (existsSync(unpacked)) return unpacked;
    if (existsSync(p)) return p;
  } catch { /* optional dependency not installed */ }
  return null;
}

function findFfmpeg(preferred) {
  if (preferred && existsSync(preferred)) return preferred;
  const bundled = bundledFfmpeg();
  if (bundled) return bundled;
  const exe = IS_WIN ? 'ffmpeg.exe' : 'ffmpeg';
  const dirs = (process.env.PATH || '').split(path.delimiter);
  if (IS_WIN) dirs.push('C:\\ffmpeg\\bin', 'C:\\Program Files\\ffmpeg\\bin', path.join(process.env.LOCALAPPDATA || '', 'Microsoft\\WinGet\\Links'));
  for (const d of dirs) {
    const candidate = path.join(d, exe);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

class Encoder {
  constructor({ getFfmpegPath, log }) {
    this.getFfmpegPath = getFfmpegPath || (() => '');
    this.log = log || (() => {});
  }

  available() {
    return !!findFfmpeg(this.getFfmpegPath());
  }

  async encode(job) {
    const ffmpeg = findFfmpeg(this.getFfmpegPath());
    if (!ffmpeg) throw new Error('ffmpeg was not found. Set its path in Settings.');
    const ext = job.outputExt;
    if (!ext) throw new Error('No frames were rendered.');
    const { dir, prefix = '', pad = 5 } = job.output;
    let start = job.start;
    if (start == null) {
      const nums = fs.readdirSync(dir)
        .filter((f) => f.startsWith(prefix) && extOf(f) === ext)
        .map((f) => parseFrameNumber(f))
        .filter((n) => Number.isFinite(n));
      if (!nums.length) throw new Error('No frames found to encode.');
      start = Math.min(...nums);
    }
    // a % in the folder or file name would be read as part of ffmpeg's number pattern
    const pattern = `${`${dir.replace(/[\\/]+$/, '')}${path.sep}${prefix}`.replace(/%/g, '%%')}%0${pad}d.${ext}`;
    const out = path.join(dir, `${(prefix.replace(/[_.\-\s]+$/, '') || job.name.replace(/\.[^.]+$/, '') || 'render')}.mp4`);
    const part = `${out}.${process.pid}.part`; // a cut-off MP4 never replaces a good one
    const args = ['-y', '-hide_banner', '-loglevel', 'error', '-framerate', String(job.encode.fps || 30), '-start_number', String(start), '-i', pattern];
    if (ext === 'exr') args.push('-apply_trc', 'iec61966_2_1');
    args.push('-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-preset', 'medium', '-crf', '17', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-f', 'mp4', part);
    this.log('info', `Encoding MP4: ${out}`);
    const res = await run(ffmpeg, args, { timeoutMs: 6 * 60 * 60 * 1000 });
    if (res.code !== 0) {
      fs.rmSync(part, { force: true });
      throw new Error((res.timedOut ? 'ffmpeg took too long' : res.stderr || res.stdout || 'ffmpeg failed').trim().split('\n').slice(-3).join(' '));
    }
    fs.renameSync(part, out);
    return { file: out };
  }
}

module.exports = { Encoder, findFfmpeg };
