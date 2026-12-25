'use strict';
// Fake render engine used by the tests (FRAMEGRID_MOCK=1). Writes tiny PNG frames into the stage folder.
// usage: node mock-render.js <stageDir> <start> <end> <ext> <delayMs> <failAtFrame>
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const [stageDir, startArg, endArg, ext = 'png', delayArg = '150', failArg = '-1'] = process.argv.slice(2);
const start = Number(startArg);
const end = Number(endArg);
const delay = Number(delayArg);
const failAt = Number(failArg);

function crc32(buf) {
  let c;
  const table = [];
  for (let n = 0; n < 256; n += 1) {
    c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  let crc = 0xffffffff;
  for (const b of buf) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function png(frame) {
  const w = 64;
  const h = 36;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y += 1) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x += 1) {
      const o = y * (w * 3 + 1) + 1 + x * 3;
      raw[o] = (frame * 7 + x * 3) & 255;
      raw[o + 1] = (y * 6) & 255;
      raw[o + 2] = (200 - frame * 3) & 255;
    }
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

async function main() {
  if (process.env.MOCK_HANG) { console.log('mock hangs'); setInterval(() => {}, 1000); return; }
  console.log(`MOCK render ${start}-${end} -> ${stageDir}`);
  for (let f = start; f <= end; f += 1) {
    if (f === failAt) {
      console.error(`Error: mock crash at frame ${f}`);
      if (process.env.MOCK_CUT) fs.writeFileSync(path.join(stageDir, `frame_${String(f).padStart(5, '0')}.${ext}`), png(f).subarray(0, 90)); // died while saving
      process.exit(3);
    }
    await new Promise((r) => setTimeout(r, delay));
    const name = path.join(stageDir, `frame_${String(f).padStart(5, '0')}.${ext}`);
    fs.writeFileSync(name, png(f));
    console.log(`Fra:${f} saved ${name}`);
  }
  if (process.env.MOCK_ORPHAN) require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit', detached: true }).unref();
  console.log('Mock render finished');
}

main();
