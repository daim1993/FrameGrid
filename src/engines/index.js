'use strict';
const path = require('path');
const { existsSync } = require('../core/util');

const ENGINES = {
  aftereffects: require('./aftereffects'),
  blender: require('./blender'),
  max: require('./max'),
  unreal: require('./unreal'),
};

function engineForFile(file) {
  const ext = path.extname(String(file || '')).toLowerCase();
  return Object.values(ENGINES).find((e) => e.extensions.includes(ext)) || null;
}

function catalog() {
  return Object.values(ENGINES).map((e) => ({ id: e.id, label: e.label, short: e.short, extensions: e.extensions, formats: e.formats }));
}

// ---- test mode: FRAMEGRID_MOCK=1 makes every engine "installed" and renders fake frames ----
const MOCK = !!process.env.FRAMEGRID_MOCK;
const mockScript = path.join(__dirname, '..', '..', 'test', 'mock-render.js');

function mockBuild({ job, task, stageDir }) {
  const fmt = (ENGINES[job.engine].formats.find((f) => f.id === job.format) || {}).ext || 'png';
  return {
    exe: process.execPath,
    args: [mockScript, stageDir, String(task.start ?? 1), String(task.end ?? 24), fmt, String(job.params.mockDelay ?? 150), String(job.params.mockFailAt ?? -1)],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  };
}

class EngineRegistry {
  constructor({ settings, resourcesDir, dataDir, log }) {
    this.settings = settings;
    this.resourcesDir = resourcesDir;
    this.dataDir = dataDir;
    this.log = log || (() => {});
    this.installs = {};
    this.scan();
  }

  scan() {
    const overrides = (this.settings && this.settings.value('enginePaths')) || {};
    for (const [id, engine] of Object.entries(ENGINES)) {
      let list = [];
      if (MOCK) list = [{ path: process.execPath, version: 'test' }];
      else {
        try {
          list = engine.detect();
        } catch (err) {
          this.log('warn', `${engine.label} detection failed: ${err.message}`);
        }
      }
      const custom = overrides[id];
      if (custom && existsSync(custom)) {
        list = list.filter((i) => i.path.toLowerCase() !== custom.toLowerCase());
        const entry = { path: custom, version: 'custom', custom: true };
        if (id === 'aftereffects') entry.afterfx = path.join(path.dirname(custom), 'AfterFX.com');
        const match = engine.detect && !MOCK ? (() => { try { return engine.detect().find((i) => i.path.toLowerCase() === custom.toLowerCase()); } catch { return null; } })() : null;
        if (match) Object.assign(entry, match, { custom: true });
        list.unshift(entry);
      }
      this.installs[id] = list;
    }
    return this.installs;
  }

  /** Engines this PC can render with, reported to the manager. */
  available() {
    const out = {};
    for (const [id, list] of Object.entries(this.installs)) {
      if (list.length) out[id] = { version: list[0].version, path: list[0].path, count: list.length };
    }
    return out;
  }

  list() {
    return Object.fromEntries(Object.entries(this.installs).map(([id, list]) => [id, list.map((i) => ({ path: i.path, version: i.version, custom: !!i.custom }))]));
  }

  pick(job) {
    const list = this.installs[job.engine] || [];
    const engine = ENGINES[job.engine];
    if (!list.length) return null;
    if (engine.pickInstall && !MOCK) return engine.pickInstall(list, job);
    return list[0];
  }

  async inspect(file) {
    const engine = engineForFile(file);
    if (!engine) return { engine: null, error: 'FrameGrid renders .aep, .blend, .max and .uproject files.' };
    if (MOCK && !['aftereffects', 'unreal'].includes(engine.id)) {
      return { engine: engine.id, scenes: [{ name: 'Scene', start: 1, end: 120, fps: 24, cameras: ['Camera'], camera: 'Camera', format: 'PNG' }], active: 'Scene', comps: [{ name: 'Main Comp', fps: 25, frames: 250, start: 0, end: 249, workStart: 0, workEnd: 149, width: 1920, height: 1080 }, { name: 'Logo Sting', fps: 30, frames: 90, start: 0, end: 89, workStart: 0, workEnd: 89, width: 1080, height: 1080 }], maps: ['/Game/Maps/Main.Main'], sequences: ['/Game/Cinematics/Shot01.Shot01'], presets: [] };
    }
    const install = (this.installs[engine.id] || [])[0] || null;
    try {
      const info = await engine.inspect(file, install, { resourcesDir: this.resourcesDir });
      return { ...info, engine: engine.id, installed: !!install };
    } catch (err) {
      return { engine: engine.id, installed: !!install, warning: `Could not read the project: ${err.message}` };
    }
  }

  engine(id) {
    const base = ENGINES[id];
    if (!base) return null;
    if (!MOCK) return base;
    return { ...base, prepare: null, build: mockBuild, checkOutput: (lines, code) => (code === 0 ? null : `mock render exited with ${code}`) };
  }
}

module.exports = { ENGINES, EngineRegistry, engineForFile, catalog };
