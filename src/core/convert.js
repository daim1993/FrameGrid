'use strict';
// Turns what an engine could write into what was asked for, on the render PC, before frames are published.
// PNG, JPEG, TIFF and movies go through the built-in ffmpeg; OpenEXR is written by exr-worker.js.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Worker } = require('worker_threads');
const { ensureDir, killTree, IS_WIN } = require('./util');
const frames = require('./frames');

/** 1 = colors are multiplied with alpha, 2 = straight, 0 = the file does not say. */
function tiffAlpha(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const read = (pos, len) => { const b = Buffer.alloc(len); fs.readSync(fd, b, 0, len, pos); return b; };
    const head = read(0, 8);
    const le = head.toString('latin1', 0, 2) === 'II';
    const u16 = (b, o) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
    const u32 = (b, o) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
    if (u16(head, 2) !== 42) return 0;
    const at = u32(head, 4);
    const count = u16(read(at, 2), 0);
    const dir = read(at + 2, count * 12);
    for (let i = 0; i < count; i += 1) if (u16(dir, i * 12) === 338) return u16(dir, i * 12 + 8);
    return 0;
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function ffmpeg(exe, args, control) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { windowsHide: true, detached: !IS_WIN, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    const timer = setInterval(() => { if (control && control.cancelled) killTree(child.pid); }, 500);
    child.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    child.on('error', (e) => { clearInterval(timer); reject(new Error(`Could not start ffmpeg: ${e.message}`)); });
    child.on('close', (code) => {
      clearInterval(timer);
      if (control && control.cancelled) reject(new Error(control.reason || 'Cancelled'));
      else resolve({ code, err: err.trim().split('\n').slice(-2).join(' ') });
    });
  });
}

/** 'straight' | 'premultiplied' | 'none' */
function alphaOf(plan, file) {
  if (plan.channels === 0) return 'none';
  if (plan.color === 0) return 'straight';
  if (plan.color === 1) return 'premultiplied';
  return ['tif', 'tiff'].includes(frames.extOf(file)) && tiffAlpha(file) === 2 ? 'straight' : 'premultiplied';
}

function imageArgs(to, alpha) {
  const flat = alpha === 'straight' ? 'format=gbrap,premultiply=inplace=1,' : ''; // as if rendered on black
  if (to === 'png') return ['-vf', `${flat}format=rgb24`, '-compression_level', '4', '-pred', 'mixed'];
  if (to === 'png_alpha') return ['-vf', `${alpha === 'premultiplied' ? 'format=gbrap,unpremultiply=inplace=1,' : ''}format=rgba`, '-compression_level', '4', '-pred', 'mixed'];
  if (to === 'jpg') return ['-vf', `${flat}format=rgb24,scale=out_color_matrix=bt601:out_range=full,format=yuvj444p`, '-q:v', '2'];
  if (to === 'tif') return ['-compression_algo', 'lzw'];
  throw new Error(`Cannot convert frames to ${to}`);
}

/** Neighbouring frame numbers, so that one ffmpeg handles a whole run of frames. */
function runsOf(list) {
  const runs = [];
  for (const r of list) {
    const last = runs[runs.length - 1];
    if (last && r.num === last[last.length - 1].num + 1) last.push(r);
    else runs.push([r]);
  }
  return runs;
}

/**
 * @param rendered what frames.listRenderedImages returned
 * @returns the converted frames in the same shape; frames that could not be converted are left out
 */
async function convertImages({ rendered, plan, stageDir, ffmpegPath, control, say }) {
  const list = rendered.filter((r) => Number.isFinite(r.num));
  if (!list.length) return [];
  if (!ffmpegPath) throw new Error('ffmpeg is missing on this PC, so the frames could not be converted. Set its path in Settings.');
  const ext = plan.to === 'png_alpha' ? 'png' : plan.to;
  const label = { png: 'PNG', jpg: 'JPEG', exr: 'OpenEXR', tif: 'TIFF' }[ext];
  say(`Converting ${list.length} frame(s) from ${list[0].ext.toUpperCase()} to ${label}`);
  const alpha = alphaOf(plan, list[0].file);
  const outDir = ensureDir(path.join(stageDir, 'converted'));
  const outFile = (num) => path.join(outDir, `frame_${String(num).padStart(5, '0')}.${ext}`);
  let problem = '';
  if (ext === 'exr') {
    problem = await exrFrames(list.map((r) => ({ from: r.file, to: outFile(r.num) })), alpha, ffmpegPath, control);
  } else {
    const args = imageArgs(plan.to, alpha);
    const one = async (r) => {
      const res = await ffmpeg(ffmpegPath, ['-i', r.file, '-frames:v', '1', '-update', '1', ...args, outFile(r.num)], control);
      if (res.code !== 0) {
        problem = res.err || `ffmpeg exit code ${res.code}`;
        fs.rmSync(outFile(r.num), { force: true });
      }
    };
    for (const group of runsOf(list)) {
      const name = path.basename(group[0].file);
      const digits = (name.match(/(\d+)(?!.*\d)/) || [''])[0];
      const pattern = path.join(path.dirname(group[0].file), `${name.slice(0, name.lastIndexOf(digits)).replace(/%/g, '%%')}%0${digits.length}d${path.extname(name)}`);
      const same = digits && group.every((r) => r.file === path.join(path.dirname(group[0].file), name.replace(/\d+(?!.*\d)/, String(r.num).padStart(digits.length, '0'))));
      if (group.length > 1 && same) {
        const start = String(group[0].num);
        const res = await ffmpeg(ffmpegPath, ['-start_number', start, '-i', pattern.replace(path.dirname(group[0].file), path.dirname(group[0].file).replace(/%/g, '%%')), '-frames:v', String(group.length), ...args, '-fps_mode', 'passthrough', '-start_number', start, path.join(outDir.replace(/%/g, '%%'), `frame_%05d.${ext}`)], control);
        if (res.code === 0 && group.every((r) => fs.existsSync(outFile(r.num)))) continue;
        for (const r of group) fs.rmSync(outFile(r.num), { force: true });
      }
      for (const r of group) await one(r); // one damaged frame must not cost the others
    }
  }
  const done = list.filter((r) => { try { return fs.statSync(outFile(r.num)).size > 0; } catch { return false; } });
  if (!done.length) throw new Error(`The frames were rendered but could not be converted to ${label}: ${problem || 'unknown reason'}`);
  if (done.length < list.length) say(`${list.length - done.length} frame(s) could not be converted: ${problem}`);
  for (const r of done) fs.rmSync(r.file, { force: true });
  return done.map((r) => ({ file: outFile(r.num), num: r.num, ext }));
}

/** @returns {Promise<string>} the last problem, or '' */
function exrFrames(files, alpha, ffmpegPath, control) {
  return new Promise((resolve, reject) => {
    // Read here and started from text, because a worker cannot always be loaded from inside the app package.
    const worker = new Worker(fs.readFileSync(path.join(__dirname, 'exr-worker.js'), 'utf8'), { eval: true, workerData: { files, straight: alpha === 'straight', ffmpegPath } });
    let problem = '';
    const timer = setInterval(() => { if (control && control.cancelled) worker.terminate(); }, 500);
    worker.on('message', (m) => { if (m.error) problem = m.error; });
    worker.on('error', (err) => { problem = err.message; });
    worker.on('exit', () => {
      clearInterval(timer);
      if (control && control.cancelled) reject(new Error(control.reason || 'Cancelled'));
      else resolve(problem);
    });
  });
}

/** Convert the movie in the stage folder; the original is removed. */
async function convertMovie({ plan, stageDir, ffmpegPath, control, say }) {
  const source = frames.listRenderedMovies(stageDir)[0];
  if (!source) return;
  if (!ffmpegPath) throw new Error('ffmpeg is missing on this PC, so the movie could not be converted. Set its path in Settings.');
  const mp4 = plan.to === 'mp4';
  say(`Converting the movie to ${mp4 ? 'MP4' : 'QuickTime'}`);
  const temp = path.join(ensureDir(path.join(stageDir, 'converted')), mp4 ? 'render.mp4' : 'render.mov');
  const args = mp4
    ? ['-map', '0:v:0', '-map', '0:a?', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2:out_color_matrix=bt709:out_range=tv', '-c:v', 'libx264', '-preset', 'medium', '-crf', '16', '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-c:a', 'aac', '-b:a', '320k', '-movflags', '+faststart']
    : ['-map', '0:v:0', '-map', '0:a?', '-c:v', 'prores_ks', ...(plan.to === 'mov_alpha' ? ['-profile:v', '4444', '-pix_fmt', 'yuva444p10le', '-alpha_bits', '16'] : ['-profile:v', 'hq', '-pix_fmt', 'yuv422p10le']), '-vendor', 'apl0', '-c:a', 'pcm_s16le'];
  const res = await ffmpeg(ffmpegPath, ['-i', source, ...args, temp], control);
  if (res.code !== 0) throw new Error(`The movie was rendered but could not be converted: ${res.err || `ffmpeg exit code ${res.code}`}`);
  fs.rmSync(source, { force: true });
}

/** What kind of image is this really? A template of the user's own may write something other than its file name says. */
function realExt(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(16);
    fs.readSync(fd, b, 0, 16, 0);
    const hex = b.toString('hex');
    if (hex.startsWith('89504e47')) return 'png';
    if (hex.startsWith('ffd8ff')) return 'jpg';
    if (hex.startsWith('762f3101')) return 'exr';
    if (hex.startsWith('49492a00') || hex.startsWith('4d4d002a')) return 'tif';
    if (hex.startsWith('38425053')) return 'psd';
    if (hex.startsWith('53445058') || hex.startsWith('58504453')) return 'dpx';
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

module.exports = { convertImages, convertMovie, realExt, tiffAlpha };
