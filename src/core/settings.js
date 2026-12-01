'use strict';
const path = require('path');
const EventEmitter = require('events');
const { readJson, writeJsonAtomic } = require('./util');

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
  minimizeToTray: true,
  reduceMotion: false,
  ffmpegPath: '',
  keepStageOnFail: false,
  cacheDir: '', // where Farm Sync keeps project copies (default: %LOCALAPPDATA%\\FrameGrid\\cache)
  searchDirs: [], // folders to look in when a project names files that are not where it says (remembered from "Find files…")
  shareOnRequest: true, // other farm PCs may fetch media/scene files from this PC when their project needs them
  explorerMenu: true, // "Render with FrameGrid" on right-click of project files (per user, no admin needed)
  explorerMenuFor: '', // exe path the menu currently points to
  shortcutsFor: '', // exe path desktop/start menu shortcuts were made for (portable copies)
});

// Changing any of these restarts the farm services.
const SERVICE_KEYS = ['role', 'managerUrl', 'farmName', 'token', 'port', 'workerName', 'renderLocally'];

class Settings extends EventEmitter {
  constructor(dir) {
    super();
    this.file = path.join(dir, 'settings.json');
    this.data = { ...DEFAULTS, ...(readJson(this.file, {}) || {}) };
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
    this.data = next;
    writeJsonAtomic(this.file, this.data);
    const servicesChanged = SERVICE_KEYS.some((k) => JSON.stringify(before[k]) !== JSON.stringify(next[k]));
    this.emit('change', this.get(), { servicesChanged });
    return this.get();
  }
}

module.exports = { Settings, DEFAULTS };
