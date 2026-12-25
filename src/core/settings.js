'use strict';
const path = require('path');
const EventEmitter = require('events');
const { readJsonSafe, writeJsonAtomic, clamp } = require('./util');

const DEFAULTS = Object.freeze({
  // auto: join a manager if one is found on the LAN, otherwise become the manager
  role: 'auto', // 'auto' | 'manager' | 'node'
  renderLocally: true, // the manager PC also renders
  nodeEnabled: true, // this PC accepts render tasks
  managerUrl: '', // optional fixed manager address, e.g. http://192.168.1.20:47800
  farmName: 'FrameGrid',
  token: '', // optional farm password
  port: 47800,
  workerName: '',
  enginePaths: {}, // { blender: 'C:\\...\\blender.exe', ... } overrides auto-detection
  pathMaps: [], // [{ from: '\\\\MAIN\\Projects', to: 'P:\\' }]
  startWithWindows: false,
  autoUpdate: true, // download new versions from GitHub and install them when this PC is not needed
  minimizeToTray: true,
  reduceMotion: false,
  ffmpegPath: '',
  keepStageOnFail: false,
  stallMinutes: 180, // stop a render that prints nothing and saves no frame for this long (0 = never)
  cacheDir: '', // where Farm Sync keeps project copies (default: %LOCALAPPDATA%\\FrameGrid\\cache)
  searchDirs: [], // folders to look in when a project names files that are not where it says (remembered from "Find files…")
  shareOnRequest: true, // other farm PCs may fetch media/scene files from this PC when their project needs them
  explorerMenu: true, // "Render with FrameGrid" on right-click of project files (per user, no admin needed)
  explorerMenuFor: '', // exe path the menu currently points to
  shortcutsFor: '', // exe path desktop/start menu shortcuts were made for (portable copies)
});

// Changing any of these restarts the farm services.
const SERVICE_KEYS = ['role', 'managerUrl', 'farmName', 'token', 'port', 'workerName', 'renderLocally'];

/** Drop values of the wrong type (hand-edited or damaged file), so nothing later has to guard against them. */
function sanitize(data) {
  const out = {};
  for (const [key, def] of Object.entries(DEFAULTS)) {
    const v = data ? data[key] : undefined;
    const ok = Array.isArray(def) ? Array.isArray(v) : def && typeof def === 'object' ? v && typeof v === 'object' && !Array.isArray(v) : typeof v === typeof def;
    out[key] = ok ? v : JSON.parse(JSON.stringify(def));
  }
  if (!['auto', 'manager', 'node'].includes(out.role)) out.role = DEFAULTS.role;
  if (!(Number.isInteger(out.port) && out.port >= 1024 && out.port <= 65500)) out.port = DEFAULTS.port;
  out.stallMinutes = Number.isFinite(out.stallMinutes) ? clamp(Math.round(out.stallMinutes), 0, 10080) : DEFAULTS.stallMinutes;
  out.pathMaps = out.pathMaps.filter((m) => m && typeof m.from === 'string' && typeof m.to === 'string');
  out.searchDirs = out.searchDirs.filter((d) => typeof d === 'string' && d);
  return out;
}

class Settings extends EventEmitter {
  constructor(dir) {
    super();
    this.file = path.join(dir, 'settings.json');
    const { data, recovered, damaged } = readJsonSafe(this.file, {});
    this.recovered = recovered;
    this.damaged = damaged;
    this.data = sanitize(data);
  }

  get() {
    return JSON.parse(JSON.stringify(this.data));
  }

  value(key) {
    return this.data[key];
  }

  set(patch) {
    const before = this.get();
    const next = { ...this.data };
    for (const [key, value] of Object.entries(patch || {})) {
      if (!(key in DEFAULTS)) continue;
      next[key] = value;
    }
    next.port = Number.parseInt(next.port, 10) || DEFAULTS.port;
    next.managerUrl = String(next.managerUrl || '').trim().replace(/\/+$/, '');
    if (next.managerUrl && !/^https?:\/\//i.test(next.managerUrl)) next.managerUrl = `http://${next.managerUrl}`;
    if (next.managerUrl && !/:\d+$/.test(next.managerUrl.replace(/^https?:\/\//i, ''))) next.managerUrl += `:${next.port}`;
    next.stallMinutes = Number.parseInt(next.stallMinutes, 10);
    this.data = sanitize(next);
    writeJsonAtomic(this.file, this.data, { backup: true });
    const servicesChanged = SERVICE_KEYS.some((k) => JSON.stringify(before[k]) !== JSON.stringify(this.data[k]));
    this.emit('change', this.get(), { servicesChanged });
    return this.get();
  }
}

module.exports = { Settings, DEFAULTS };
