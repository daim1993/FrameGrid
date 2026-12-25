'use strict';
// A stand-in for After Effects in the tests: runs the FrameGrid setup script against the same rules
// (the format of an output module cannot be changed by a script) and renders small test frames.
// Started as AfterFX.com or aerender.exe; state.json next to it holds the templates of this "PC".
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');

const dir = path.dirname(process.argv[1]);
const stateFile = path.join(dir, 'state.json');
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));
const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(name); return i < 0 ? null : args[i + 1]; };

const CHANNELS = ['RGB', 'RGB + Alpha', 'Alpha'];
const COLORS = ['Straight (Unmatted)', 'Premultiplied (Matted)'];
const DEPTHS = { 24: 'Millions of Colors', 32: 'Millions of Colors+', 48: 'Trillions of Colors', 64: 'Trillions of Colors+', 96: 'Floating Point', 128: 'Floating Point+' };

function afterfx() {
  state.launches = (state.launches || 0) + 1;
  save();
  if (state.silent) process.exit(0);
  let serial = 0;
  let current = { ...state.templates['High Quality'] };
  const outputModule = () => {
    const mine = serial;
    const live = (fn) => (...a) => { if (mine !== serial) throw new Error('Object is invalid'); return fn(...a); };
    const find = (table, v) => { const i = Object.entries(table).find(([k, t]) => t === v || Number(k) === v); if (!i) throw new Error('Invalid Value'); return Number(i[0]); };
    return {
      get templates() { return Object.keys(state.templates); },
      applyTemplate: live((name) => { if (!state.templates[name]) throw new Error('No such template'); current = { ...state.templates[name] }; }),
      getSettings: live((kind) => (kind === 'STRING'
        ? { Format: current.format, Channels: CHANNELS[current.channels] }
        : { Format: 7, Channels: current.channels, Color: current.color, Depth: current.depth, Resize: !!current.resize, Crop: false, 'Video Output': true })),
      setSettings: live((o) => {
        for (const [k, v] of Object.entries(o)) {
          if (k === 'Format') throw new Error('Invalid Value for key: <Format>. Property is read-only');
          else if (k === 'Channels') { current.channels = find(CHANNELS, v); current.depth = current.channels ? current.depth / 3 * 4 : current.depth; if (![24, 32, 48, 64, 96, 128].includes(current.depth)) current.depth = current.channels ? 32 : 24; }
          else if (k === 'Color') current.color = find(COLORS, v);
          else if (k === 'Depth') { const d = find(DEPTHS, v); if ((d % 32 === 0 && d !== 96) !== (current.channels === 1)) throw new Error('Invalid Value'); current.depth = d; }
          else if (k === 'Resize') current.resize = v === 'true';
          else if (!['Crop', 'Video Output', 'Use Comp Frame Number'].includes(k)) throw new Error(`Invalid key ${k}`);
        }
      }),
      saveAsTemplate: live((name) => { state.templates[name] = { ...current }; serial += 1; }),
    };
  };
  const files = [];
  const app = {
    version: '27.0x1', exitCode: 0, exitAfterLaunchAndEval: false,
    beginSuppressDialogs() {}, endSuppressDialogs() {}, newProject() {}, preferences: { saveToDisk() {} },
    project: {
      file: null, numItems: state.busy ? 3 : 0, dirty: false, bitsPerChannel: 8,
      items: { addComp: () => ({ remove() {} }) }, renderQueue: { items: { add: () => ({ outputModule, remove() {} }) } },
      close() { if (state.busy) state.closedUserProject = true; },
    },
    quit() { app.quitCalled = true; },
  };
  class File {
    constructor(p) { this.p = p; this.t = ''; files.push(this); }
    open() { if (state.noWrite) throw new Error('Permission denied (is the preference "Allow Scripts to Write Files" on?)'); return true; }
    write(t) { this.t += t; }
    close() { fs.writeFileSync(this.p, this.t); }
  }
  vm.runInNewContext(fs.readFileSync(arg('-r'), 'utf8'), { app, File, GetSettingsFormat: { STRING: 'STRING', NUMBER: 'NUMBER' }, CloseOptions: { DO_NOT_SAVE_CHANGES: 1 }, PostRenderAction: { NONE: 1 } });
  state.quit = !!app.quitCalled;
  if (!state.busy) save(); else { const s = JSON.parse(fs.readFileSync(stateFile, 'utf8')); s.closedUserProject = state.closedUserProject; fs.writeFileSync(stateFile, JSON.stringify(s)); }
  process.exit(app.exitCode);
}

function aerender() {
  state.renders = [...(state.renders || []), arg('-OMtemplate')];
  save();
  const t = state.templates[arg('-OMtemplate')];
  if (!t) {
    console.log('aerender ERROR: No output module template was found with the given name.');
    process.exit(1);
  }
  const out = arg('-output');
  const ff = (a) => { const r = spawnSync(process.env.FAKE_AE_FFMPEG, ['-v', 'error', '-y', ...a], { encoding: 'utf8' }); if (r.status !== 0) { console.log(`After Effects error: ${r.stderr}`); process.exit(1); } };
  if (/quicktime|avi/i.test(t.format)) {
    ff(['-f', 'lavfi', '-i', 'testsrc=s=64x48:r=25:d=1', '-f', 'lavfi', '-i', 'sine=d=1', '-c:v', 'png', '-c:a', 'pcm_s16le', out]);
  } else {
    // left half: opaque orange (200,100,50); right half: the same color, 50% transparent
    const w = 64; const h = 40;
    for (let f = Number(arg('-s')); f <= Number(arg('-e')); f += 1) {
      const float = t.depth >= 96;
      const n = t.channels === 1 ? 4 : 3;
      const raw = Buffer.alloc(w * h * n * (float ? 4 : 1));
      for (let i = 0; i < w * h; i += 1) {
        const a = i % w < w / 2 ? 1 : 128 / 255;
        const m = t.color === 0 && n === 4 ? 1 : a; // no alpha in the file = on black
        const px = float ? [2.5 * m, 0.25 * m, 0.125 * m, a] : [200 * m, 100 * m, 50 * m, a * 255].map(Math.round);
        for (let c = 0; c < n; c += 1) if (float) raw.writeFloatLE(px[c], (i * n + c) * 4); else raw[i * n + c] = px[c];
      }
      const file = out.replace('[#####]', String(f).padStart(5, '0'));
      if (/tiff/i.test(t.format)) writeTiff(file, w, h, n, float, raw, t.color);
      else ff(['-f', 'rawvideo', '-pix_fmt', n === 4 ? 'rgba' : 'rgb24', '-s', `${w}x${h}`, '-i', writeTemp(raw), '-frames:v', '1', '-update', '1', '-f', 'image2', '-c:v', /jpe?g/i.test(t.format) ? 'mjpeg' : 'png', file]);
      console.log(`PROGRESS:  0:00:00:${f} (${f}): 0 Seconds`);
    }
  }
  console.log('PROGRESS:  Finished composition');
  process.exit(0);
}

function writeTemp(raw) {
  const f = path.join(dir, 'raw.bin');
  fs.writeFileSync(f, raw);
  return f;
}

/** Uncompressed big-endian-free baseline TIFF, with the alpha kind in ExtraSamples. */
function writeTiff(file, w, h, n, float, raw, color) {
  const bits = float ? 32 : 8;
  const tags = [[256, 3, 1, w], [257, 3, 1, h], [258, 3, n, 0], [259, 3, 1, 1], [262, 3, 1, 2], [273, 4, 1, 0], [277, 3, 1, n], [278, 3, 1, h], [279, 4, 1, raw.length], [284, 3, 1, 1]];
  if (n === 4) tags.push([338, 3, 1, color === 0 ? 2 : 1]);
  tags.push([339, 3, n, 0]);
  const ifd = Buffer.alloc(2 + tags.length * 12 + 4);
  const extra = 8 + ifd.length;
  const data = extra + n * 4;
  ifd.writeUInt16LE(tags.length, 0);
  tags.forEach(([id, type, count, value], i) => {
    const o = 2 + i * 12;
    ifd.writeUInt16LE(id, o); ifd.writeUInt16LE(type, o + 2); ifd.writeUInt32LE(count, o + 4);
    ifd.writeUInt32LE(id === 258 ? extra : id === 339 ? extra + n * 2 : id === 273 ? data : value, o + 8);
  });
  const more = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i += 1) { more.writeUInt16LE(bits, i * 2); more.writeUInt16LE(float ? 3 : 1, n * 2 + i * 2); }
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0x49, 0x49, 42, 0, 8, 0, 0, 0]), ifd, more, raw]));
}

if (args.includes('-r')) afterfx(); else aerender();
