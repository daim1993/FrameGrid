'use strict';
// Worker thread: image files -> OpenEXR (half float, ZIP, scanlines, premultiplied alpha).
// The bundled ffmpeg can decode float TIFF but cannot turn it into EXR, so the EXR is written here.

const fs = require('fs');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const { parentPort, workerData } = require('worker_threads');

// float32 bits -> half: tables by sign + exponent
const base = new Uint16Array(512);
const shift = new Uint8Array(512);
for (let i = 0; i < 256; i += 1) {
  const e = i - 127;
  let b; let s;
  if (e < -24) { b = 0; s = 24; } else if (e < -14) { b = 0x0400 >> (-e - 14); s = -e - 1; } else if (e <= 15) { b = (e + 15) << 10; s = 13; } else if (e < 128) { b = 0x7c00; s = 24; } else { b = 0x7c00; s = 13; }
  base[i] = b; base[i | 256] = b | 0x8000;
  shift[i] = s; shift[i | 256] = s;
}
const one = new Float32Array(1);
const bits = new Uint32Array(one.buffer);
function half(v) {
  one[0] = v;
  const x = bits[0];
  const i = x >>> 23;
  const s = shift[i];
  const m = x & 0x7fffff;
  let h = base[i] + (m >>> s);
  if (s < 24 && (h & 0x7c00) !== 0x7c00 && (m >>> (s - 1)) & 1) h += 1; // round to nearest
  return h;
}

function decode(ffmpegPath, file) {
  const info = spawnSync(ffmpegPath, ['-hide_banner', '-nostdin', '-i', file], { windowsHide: true, encoding: 'utf8' });
  if (info.error) throw info.error;
  const m = /Video: [^\n]*?, ([a-z0-9]+)(?:\([^)]*\))?, (\d+)x(\d+)/.exec(info.stderr || '');
  if (!m) throw new Error(`cannot read ${file}`);
  const width = Number(m[2]);
  const height = Number(m[3]);
  const float = /^(rgba?|gray)f32(le|be)$/.exec(m[1]);
  if (float && float[1] === 'gray') throw new Error('gray float images are not supported');
  const deep = !float && /(48|64|16)(le|be)$/.test(m[1]);
  const fmt = float ? m[1] : deep ? 'rgba64le' : 'rgba'; // 8-bit stays 8-bit: ffmpeg would turn white into 0.996
  const n = float && float[1] === 'rgb' ? 3 : 4;
  const raw = spawnSync(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', fmt, 'pipe:1'], { windowsHide: true, maxBuffer: 2 ** 31 - 1 });
  if (raw.error) throw raw.error;
  const size = float ? 4 : deep ? 2 : 1;
  if (raw.status !== 0 || raw.stdout.length !== width * height * n * size) throw new Error((raw.stderr.toString().trim() || `cannot decode ${file}`).slice(-300));
  const buf = raw.stdout;
  if (float && float[2] === 'be') buf.swap32();
  const aligned = buf.byteOffset % size ? Buffer.from(buf) : buf;
  const bytes = aligned.buffer.slice(aligned.byteOffset, aligned.byteOffset + buf.length);
  return { width, height, n, scale: float ? 1 : deep ? 1 / 65535 : 1 / 255, data: float ? new Float32Array(bytes) : deep ? new Uint16Array(bytes) : new Uint8Array(bytes) };
}

const str = (s) => Buffer.from(`${s}\0`, 'latin1');
const i32 = (...v) => { const b = Buffer.alloc(v.length * 4); v.forEach((x, i) => b.writeInt32LE(x, i * 4)); return b; };
const f32 = (...v) => { const b = Buffer.alloc(v.length * 4); v.forEach((x, i) => b.writeFloatLE(x, i * 4)); return b; };
const attr = (name, type, value) => Buffer.concat([str(name), str(type), i32(value.length), value]);

function encode({ width, height, n, scale, data }, straight) {
  const channels = n === 4 ? ['A', 'B', 'G', 'R'] : ['B', 'G', 'R'];
  const at = n === 4 ? [3, 2, 1, 0] : [2, 1, 0];
  const chlist = Buffer.concat([...channels.map((c) => Buffer.concat([str(c), i32(1, 0, 1, 1)])), Buffer.from([0])]);
  const box = i32(0, 0, width - 1, height - 1);
  const header = Buffer.concat([
    i32(20000630, 2),
    attr('channels', 'chlist', chlist), attr('compression', 'compression', Buffer.from([3])),
    attr('dataWindow', 'box2i', box), attr('displayWindow', 'box2i', box),
    attr('lineOrder', 'lineOrder', Buffer.from([0])), attr('pixelAspectRatio', 'float', f32(1)),
    attr('screenWindowCenter', 'v2f', f32(0, 0)), attr('screenWindowWidth', 'float', f32(1)),
    Buffer.from([0]),
  ]);
  const blocks = Math.ceil(height / 16);
  const table = Buffer.alloc(blocks * 8);
  const parts = [header, table];
  let pos = header.length + table.length;
  for (let b = 0; b < blocks; b += 1) {
    const y0 = b * 16;
    const rows = Math.min(16, height - y0);
    const px = new Uint16Array(width * channels.length * rows);
    let o = 0;
    for (let y = y0; y < y0 + rows; y += 1) {
      for (let c = 0; c < at.length; c += 1) {
        const multiply = straight && n === 4 && at[c] !== 3;
        let i = y * width * n + at[c];
        let a = y * width * n + 3;
        for (let x = 0; x < width; x += 1, i += n, a += n) px[o++] = half(data[i] * scale * (multiply ? data[a] * scale : 1));
      }
    }
    const raw = Buffer.from(px.buffer);
    // EXR's ZIP: even bytes first, then odd bytes, each stored as the difference to the one before
    const t = Buffer.allocUnsafe(raw.length);
    const mid = (raw.length + 1) >> 1;
    for (let i = 0, p = 0, q = mid; i < raw.length; i += 2) { t[p++] = raw[i]; t[q++] = raw[i + 1]; }
    let prev = t[0];
    for (let i = 1; i < t.length; i += 1) { const cur = t[i]; t[i] = (cur - prev + 384) & 255; prev = cur; }
    const zip = zlib.deflateSync(t, { level: 4 });
    const body = zip.length < raw.length ? zip : raw;
    table.writeBigUInt64LE(BigInt(pos), b * 8);
    parts.push(i32(y0, body.length), body);
    pos += 8 + body.length;
  }
  return Buffer.concat(parts);
}

for (const f of workerData.files) {
  try {
    fs.writeFileSync(f.to, encode(decode(workerData.ffmpegPath, f.from), workerData.straight));
  } catch (err) {
    try { fs.rmSync(f.to, { force: true }); } catch { /* not written */ }
    parentPort.postMessage({ error: err.message });
  }
}
