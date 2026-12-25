'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, nativeImage, powerSaveBlocker, powerMonitor, safeStorage, Notification } = require('electron');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const { Settings } = require('../core/settings');
const { Farm } = require('../core/farm');
const { EngineRegistry, ENGINES, catalog, engineForFile } = require('../engines');
const { portablePath } = require('../core/shares');
const { cleanStage } = require('../core/runner');
const { findFfmpeg } = require('../core/encoder');
const { ensureDir, run, writeJsonAtomic, readJson } = require('../core/util');
const { Updater } = require('../core/updater');
const { collectDependencies, addRemote } = require('../sync/deps');
const { cleanCache, cacheSize, clearCache, askFarm } = require('../sync/transfer');

const VERSION = app.getVersion();
const START_HIDDEN = process.argv.includes('--hidden');
const SCREENSHOT = (process.argv.find((a) => a.startsWith('--screenshot=')) || '').split('=')[1] || null;

app.setAppUserModelId('com.framegrid.renderfarm');
if (process.env.FRAMEGRID_DATA_DIR) app.setPath('userData', process.env.FRAMEGRID_DATA_DIR);

const FIRST_INSTANCE = app.requestSingleInstanceLock();
if (!FIRST_INSTANCE) app.quit();

// One unexpected error must not take a whole night of rendering down with it: write it down and carry on.
process.on('uncaughtException', (err) => log('error', `Unexpected error: ${err && (err.stack || err.message || err)}`));
process.on('unhandledRejection', (err) => log('error', `Unexpected error: ${err && (err.stack || err.message || err)}`));

let win = null;
let tray = null;
let settings = null;
let registry = null;
let farm = null;
let updater = null;
let updateNews = null; // { version, notes } right after an update
let quitting = false;
let pendingFile = null;
let blockerId = null;
const depsCache = new Map(); // project path -> collected dependencies (Farm Sync)
const infoCache = new Map(); // project path -> last inspection result

/**
 * Everything a project needs. Files that are not where the project says are looked for
 * on this PC first, then on the other farm PCs.
 */
async function gatherFiles(file, info) {
  const deps = collectDependencies(info.engine, file, info, { searchDirs: settings.value('searchDirs'), pathMaps: settings.value('pathMaps') });
  if (deps.wanted.length) {
    try {
      const state = await farm.api('GET', '/api/state', null, 3000);
      const me = farm.node ? farm.node.name : farm.status().hostname;
      const peers = (state.workers || [])
        .filter((w) => w.online && w.name !== me && Array.isArray(w.peerUrls) && w.peerUrls.length)
        .map((w) => ({ name: w.name, urls: w.peerUrls }));
      const answers = await askFarm(peers, deps.wanted.slice(0, 2000), settings.value('token'));
      for (const a of answers) addRemote(deps, a);
    } catch { /* no farm yet: only this PC was searched */ }
  }
  depsCache.set(file.toLowerCase(), deps);
  if (deps.relinked.length) log('info', `Found ${deps.relinked.length} moved file(s) for ${path.basename(file)}`);
  return {
    count: deps.files.length,
    bytes: deps.bytes,
    missing: deps.missing.slice(0, 100),
    missingCount: deps.missing.length,
    relinked: deps.relinked.slice(0, 100),
    relinkedCount: deps.relinked.length,
    list: deps.files.slice(0, 400).map((f) => ({ path: f.path, size: f.size, at: f.src || null, host: f.host || null })),
    problem: deps.problem,
    partial: info.engine === 'blender' && !info.installed,
  };
}
const logRing = [];
let logStream = null;

const assetsDir = path.join(__dirname, '..', 'assets');
const resourcesDir = path.join(__dirname, '..', 'resources').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);

// ---------------- logging ----------------
function log(level, message) {
  const entry = { t: new Date().toISOString(), level, message: String(message) };
  logRing.push(entry);
  if (logRing.length > 400) logRing.shift();
  try {
    if (logStream) logStream.write(`${entry.t} [${level}] ${entry.message}\n`);
  } catch { /* disk full */ }
  send('log', entry);
}

function openLog(dataDir) {
  const dir = ensureDir(path.join(dataDir, 'logs'));
  const file = path.join(dir, 'framegrid.log');
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > 5 * 1024 * 1024) fs.renameSync(file, path.join(dir, 'framegrid.old.log'));
  } catch { /* ignore */ }
  logStream = fs.createWriteStream(file, { flags: 'a' });
  logStream.on('error', () => { logStream = null; }); // disk full or folder gone: keep running without a log file
}

// ---------------- window ----------------
function send(channel, payload) {
  if (win && !win.isDestroyed() && !win.webContents.isCrashed()) win.webContents.send(channel, payload);
}

let statusTimer = null;
function pushStatus() {
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => send('status', fullStatus()), 120);
}

function fullStatus() {
  return {
    ...(farm ? farm.status() : { phase: 'starting' }),
    settings: settings ? settings.get() : null,
    installs: registry ? registry.list() : {},
    catalog: catalog(),
    update: updater ? updater.status() : null,
    maximized: !!(win && !win.isDestroyed() && win.isMaximized()),
  };
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 680,
    frame: false,
    backgroundColor: '#06070b',
    show: false,
    icon: path.join(assetsDir, 'icon.png'),
    title: 'FrameGrid',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'), { hash: process.env.FRAMEGRID_VIEW || '' });
  win.once('ready-to-show', () => {
    if (!START_HIDDEN || SCREENSHOT) win.show();
  });
  win.on('close', (e) => {
    if (quitting) return;
    if (settings && settings.value('minimizeToTray')) {
      e.preventDefault();
      win.hide();
      if (tray && !win.__trayHintShown) {
        win.__trayHintShown = true;
        notify('FrameGrid keeps rendering', 'It is still running in the system tray. Right-click the tray icon to quit.');
      }
    }
  });
  win.on('maximize', () => send('status', fullStatus()));
  win.on('unmaximize', () => send('status', fullStatus()));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  const currentWindow = win;
  const contents = currentWindow.webContents;
  let lastRecoveryAt = 0;
  contents.on('render-process-gone', (_event, { reason, exitCode }) => {
    if (quitting) return;
    log('warn', `FrameGrid interface closed unexpectedly: ${reason} (exit code ${exitCode})`);
    const now = Date.now();
    const retry = now - lastRecoveryAt >= 60_000;
    if (retry) lastRecoveryAt = now;
    // Wait for Electron to finish tearing down the crashed renderer before reloading.
    setImmediate(async () => {
      if (quitting || contents.isDestroyed() || !contents.isCrashed()) return;
      if (retry) {
        contents.reload();
        return;
      }
      if (!currentWindow.isVisible()) return;
      try {
        const { response } = await dialog.showMessageBox(currentWindow, {
          type: 'warning',
          title: 'FrameGrid window stopped',
          message: 'The FrameGrid window stopped responding again.',
          detail: 'The render farm is still running. Reload the window, or reopen FrameGrid from the system tray later.',
          buttons: ['Reload window', 'Keep farm running'],
          defaultId: 0,
          cancelId: 1,
        });
        if (quitting || contents.isDestroyed() || !contents.isCrashed()) return;
        if (response === 0) contents.reload();
        else currentWindow.hide();
      } catch (err) {
        if (!quitting) log('warn', `Could not show FrameGrid recovery prompt: ${err.message}`);
      }
    });
  });

  if (SCREENSHOT) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        const image = await win.webContents.capturePage();
        fs.writeFileSync(SCREENSHOT, image.toPNG());
        quitting = true;
        app.quit();
      }, Number(process.env.FRAMEGRID_SCREENSHOT_DELAY || 6000));
    });
  }
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  else if (win.webContents.isCrashed()) win.webContents.reload();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function previewData({ bytes, type, frame }) {
  if (type === 'image/png' || type === 'image/jpeg') {
    const image = nativeImage.createFromBuffer(bytes);
    if (!image.isEmpty()) {
      const { width, height } = image.getSize();
      const scale = Math.min(1600 / width, 900 / height);
      if (scale < 1) {
        const size = { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
        return { dataUrl: image.resize({ ...size, quality: 'good' }).toDataURL(), frame };
      }
    }
  }
  return { dataUrl: `data:${type};base64,${bytes.toString('base64')}`, frame };
}

function notify(title, body) {
  try {
    if (Notification.isSupported()) new Notification({ title, body, icon: path.join(assetsDir, 'icon.png'), silent: false }).show();
  } catch { /* ignore */ }
}

function buildTray() {
  const icon = nativeImage.createFromPath(path.join(assetsDir, 'tray.png'));
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
  tray.setToolTip('FrameGrid render farm');
  tray.on('click', showWindow);
  updateTrayMenu();
}

function updateTrayMenu() {
  if (!tray) return;
  const node = farm && farm.node;
  const paused = node ? node.paused : false;
  const st = farm ? farm.status() : null;
  const label = st ? `${st.isManager ? 'Manager' : 'Render node'} · ${st.node ? st.node.status : 'starting'}` : 'Starting…';
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'FrameGrid', enabled: false },
    { label, enabled: false },
    { type: 'separator' },
    { label: 'Open FrameGrid', click: showWindow },
    { label: paused ? 'Resume rendering on this PC' : 'Pause rendering on this PC', enabled: !!node, click: () => { if (farm.node) farm.node.setPaused(!paused); updateTrayMenu(); pushStatus(); } },
    { type: 'separator' },
    { label: 'Quit FrameGrid', click: () => { quitting = true; app.quit(); } },
  ]));
}

// ---------------- files from Explorer ("Render with FrameGrid") ----------------
function fileFromArgv(argv) {
  for (const arg of argv.slice(1)) {
    if (!arg || arg.startsWith('-')) continue;
    if (engineForFile(arg) && fs.existsSync(arg)) return path.resolve(arg);
  }
  return null;
}

app.on('second-instance', (_e, argv) => {
  showWindow();
  const file = fileFromArgv(argv);
  if (!file) return;
  if (win.webContents.isLoading()) pendingFile = file; // the window asks for it when it is ready
  else send('open-file', file);
});

// ---------------- IPC ----------------
function registerIpc() {
  const handle = (channel, fn) => ipcMain.handle(channel, async (_e, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      return { ok: false, error: err.message || String(err), status: err.status || null };
    }
  });

  handle('app:status', () => fullStatus());
  handle('app:logs', () => logRing.slice(-300));
  handle('app:open-logs', () => shell.openPath(path.join(app.getPath('userData'), 'logs')));
  handle('app:pending-file', () => {
    const f = pendingFile;
    pendingFile = null;
    return f;
  });
  handle('app:quit', () => { quitting = true; app.quit(); });

  handle('farm:state', () => farm.api('GET', '/api/state', null, 5000));
  handle('farm:submit', async (payload) => {
    const me = farm.node ? farm.node.name : farm.status().hostname;
    const body = { ...payload, submittedBy: me };
    if (payload.transfer === 'sync') {
      await farm.ensurePeer();
      if (!farm.peer.url()) throw new Error('This PC could not start its file sharing service, so files cannot be sent. Use a shared folder instead.');
      const key = String(payload.project).toLowerCase();
      if (!depsCache.has(key)) await gatherFiles(payload.project, await registry.inspect(payload.project));
      const deps = depsCache.get(key);
      if (!deps.project) throw new Error(`Cannot read ${payload.project}`);
      farm.peer.checkOutput(payload.output.dir);
      farm.peer.share(deps.files);
      body.home = { name: me, url: farm.peer.url(), urls: farm.peer.urls() };
      // `src` (where a moved file really is on this PC) stays here; render PCs only need the project's own path
      body.manifest = { project: deps.project.id, files: deps.files.map(({ src, ...f }) => f), missing: deps.missing };
    }
    const job = await farm.api('POST', '/api/jobs', body, 180000);
    if (payload.transfer === 'sync') farm.peer.addHomeJob(job.id, payload.output);
    log('info', `Submitted "${job.name}"${payload.transfer === 'sync' ? ' (files are sent to the render PCs automatically)' : ''}`);
    return job;
  });
  handle('farm:job', (id, action, body) => (action === 'delete'
    ? farm.api('DELETE', `/api/jobs/${encodeURIComponent(id)}`)
    : farm.api('POST', `/api/jobs/${encodeURIComponent(id)}/${action}`, body || {})));
  handle('farm:node', (name, action) => farm.api('POST', `/api/nodes/${encodeURIComponent(name)}/${action}`, {}));
  handle('farm:preview', async (id, home, lastFrame, start, end) => {
    const params = new URLSearchParams();
    if (lastFrame != null) params.set('lastFrame', lastFrame);
    if (start != null) params.set('start', start);
    if (end != null) params.set('end', end);
    const query = params.size ? `?${params}` : '';
    if (home && home.url) {
      // Farm Sync: the frames are on the submitting PC
      try {
        const token = settings.value('token');
        const res = await fetch(`${home.url}/fg/preview/${encodeURIComponent(id)}${query}`, { headers: token ? { 'x-framegrid-token': token } : {}, signal: AbortSignal.timeout(8000) });
        const frame = res.headers.get('x-frame');
        if (!res.ok || res.status === 204 || (lastFrame != null && frame === lastFrame)) {
          await res.body?.cancel();
          return null;
        }
        const type = res.headers.get('content-type') || 'image/png';
        return previewData({ bytes: Buffer.from(await res.arrayBuffer()), type, frame });
      } catch {
        return null;
      }
    }
    const image = await farm.api('GET', `/api/jobs/${encodeURIComponent(id)}/preview${query}`, null, 8000).catch(() => null);
    return image && image.frame !== lastFrame ? previewData(image) : null;
  });
  handle('cache:info', () => cacheSize(settings.value('cacheDir')));
  handle('cache:clear', () => {
    if (farm.node && farm.node.current) throw new Error('This PC is rendering right now. Clear the cache when it is idle.');
    clearCache(settings.value('cacheDir'));
    return cacheSize(settings.value('cacheDir'));
  });
  handle('farm:log', (taskId) => farm.api('GET', `/api/tasks/${encodeURIComponent(taskId)}/log`));
  handle('farm:become-manager', async () => {
    await farm.restart({ forceRole: 'manager' });
    return fullStatus();
  });
  handle('farm:rejoin', async () => {
    await farm.restart();
    return fullStatus();
  });

  handle('project:inspect', async (file) => {
    const [info, portable] = await Promise.all([registry.inspect(file), portablePath(file)]);
    const dir = path.dirname(file);
    const base = path.basename(file, path.extname(file)).replace(/[^\w\-. ]+/g, '_');
    const outDir = path.join(dir, 'renders', base);
    const outPortable = await portablePath(outDir);
    // Farm Sync: everything the project needs, so other PCs can get it without a shared folder.
    let files = null;
    if (info.engine) {
      infoCache.set(file.toLowerCase(), info);
      files = await gatherFiles(file, info);
    }
    return { file, info, portable, files, output: { dir: outDir, portable: outPortable, prefix: `${base}_` } };
  });
  // "Find files…": look in a folder the user points at, and remember it for next time
  handle('project:locate', async (file, folder) => {
    if (folder) {
      const dirs = [folder, ...(settings.value('searchDirs') || []).filter((d) => d.toLowerCase() !== folder.toLowerCase())].slice(0, 12);
      settings.set({ searchDirs: dirs });
    }
    const info = infoCache.get(String(file).toLowerCase()) || await registry.inspect(file);
    return gatherFiles(file, info);
  });
  handle('path:portable', (p) => portablePath(p));

  handle('dialog:project', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: 'Choose a project to render',
      properties: ['openFile'],
      filters: [
        { name: 'Render projects', extensions: ['aep', 'aepx', 'blend', 'max', 'uproject'] },
        { name: 'All files', extensions: ['*'] },
      ],
    });
    return res.canceled ? null : res.filePaths[0];
  });
  handle('dialog:folder', async (defaultPath, title) => {
    const res = await dialog.showOpenDialog(win, { title: title || 'Choose the output folder', defaultPath: defaultPath || undefined, properties: ['openDirectory', 'createDirectory'] });
    return res.canceled ? null : res.filePaths[0];
  });
  handle('dialog:file', async (title, filters) => {
    const res = await dialog.showOpenDialog(win, { title: title || 'Choose a file', properties: ['openFile'], filters: filters || [{ name: 'Programs', extensions: ['exe', 'com'] }, { name: 'All files', extensions: ['*'] }] });
    return res.canceled ? null : res.filePaths[0];
  });
  handle('shell:open', async (p) => {
    // folders only: job paths come from other PCs and must never start a program here
    let dir = false;
    try { dir = fs.statSync(p).isDirectory(); } catch { throw new Error(`The folder is not there yet, or this PC cannot reach it: ${p}`); }
    if (!dir) throw new Error(`Not a folder: ${p}`);
    const err = await shell.openPath(p);
    if (err) throw new Error(err);
    return true;
  });
  handle('shell:show', (p) => { shell.showItemInFolder(p); return true; });

  handle('settings:get', () => settings.get());
  handle('settings:set', async (patch) => {
    const before = settings.get();
    const next = settings.set(patch);
    if (JSON.stringify(before.enginePaths) !== JSON.stringify(next.enginePaths)) registry.scan();
    if (before.startWithWindows !== next.startWithWindows) {
      app.setLoginItemSettings({ openAtLogin: !!next.startWithWindows, args: ['--hidden'] });
    }
    if (before.explorerMenu !== next.explorerMenu) windowsIntegration();
    pushStatus();
    return next;
  });
  handle('engines:rescan', () => {
    registry.scan();
    pushStatus();
    return registry.list();
  });
  handle('ae:templates', async () => {
    const install = (registry.installs.aftereffects || [])[0];
    if (!install) throw new Error('After Effects is not installed on this PC.');
    return ENGINES.aftereffects.setupTemplates(install, app.getPath('userData'), log, findFfmpeg(settings.value('ffmpegPath')));
  });
  handle('update:check', () => updater.check());
  handle('update:install', async () => {
    const status = updater.status();
    if (status.phase !== 'ready') throw new Error('There is no update to install yet.');
    await updater.install();
    return true;
  });
  handle('update:token', async (token) => {
    saveUpdateToken(String(token || '').trim());
    return updater.check();
  });
  handle('update:news', () => {
    const n = updateNews;
    updateNews = null;
    return n;
  });
  handle('node:pause', (paused) => {
    if (farm.node) farm.node.setPaused(paused);
    updateTrayMenu();
    return true;
  });
  handle('win:minimize', () => win && win.minimize());
  handle('win:maximize', () => {
    if (!win) return false;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    return win.isMaximized();
  });
  handle('win:close', () => win && win.close());
}

// ---------------- updates ----------------
// The GitHub token (only for a private repository) is encrypted with this Windows account and never sent to the window.
const tokenFile = () => path.join(app.getPath('userData'), 'update-token.json');
let updateToken = null;

function readUpdateToken() {
  if (updateToken != null) return updateToken;
  updateToken = '';
  const saved = readJson(tokenFile(), null);
  if (saved && saved.data) {
    try {
      updateToken = safeStorage.decryptString(Buffer.from(saved.data, 'base64'));
    } catch {
      log('warn', 'The GitHub access token cannot be read on this Windows account. Enter it again in Settings.');
    }
  }
  return updateToken;
}

function saveUpdateToken(token) {
  if (token && !/^[\w-]{20,300}$/.test(token)) throw new Error('That does not look like a GitHub access token.');
  if (!token) fs.rmSync(tokenFile(), { force: true });
  else {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('This PC cannot store the token safely.');
    writeJsonAtomic(tokenFile(), { data: safeStorage.encryptString(token).toString('base64') });
  }
  updateToken = token;
}

/** Can the installer replace the folder FrameGrid runs from without asking Windows for permission? */
function canReplaceItself(dir) {
  for (const probe of [`${dir}.probe`, path.join(dir, '.probe')]) {
    try {
      fs.mkdirSync(probe);
      fs.rmdirSync(probe);
    } catch {
      return false;
    }
  }
  return true;
}

/** Who still needs this PC? The updater asks every few seconds while an update is ready. */
function updateMayInstall({ wanted }) {
  const node = farm && farm.node;
  let why = null;
  if (!wanted || !farm || farm.phase !== 'running') why = 'FrameGrid is starting';
  else if (farm.manager && farm.manager.jobs.some((j) => ['queued', 'rendering', 'encoding'].includes(j.status))) why = 'the render queue is finished';
  else if (Date.now() - farm.peer.lastUsed < 2 * 60 * 1000) why = 'files are sent';
  else if (node && node.encoding.size) why = 'the MP4 is made';
  else if (win && !win.isDestroyed() && win.isVisible() && powerMonitor.getSystemIdleTime() < 10 * 60) why = 'you close the window or leave the PC for 10 minutes';
  else if (!canReplaceItself(path.dirname(process.execPath))) why = 'you click the button (Windows asks for permission here)';
  // Only a render left: finish this chunk and take no new one, other PCs carry on with the queue.
  if (node) node.setDraining(!why);
  if (!why && node && node.current) why = 'the current chunk is rendered';
  return { ok: !why, why };
}

async function launchInstaller(file) {
  const dir = path.dirname(process.execPath);
  const silent = canReplaceItself(dir);
  // /D= has to be last and without quotes, also with spaces in the path (NSIS rule)
  const args = silent ? ['/S', '/UPDATE', ...(win && !win.isDestroyed() && win.isVisible() ? ['/SHOW'] : []), `/D=${dir}`] : [];
  await new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd: path.dirname(file), detached: true, stdio: 'ignore', windowsVerbatimArguments: true });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
  quitting = true;
  setTimeout(() => app.quit(), 300);
}

function startUpdater(dataDir) {
  const pkg = require('../../package.json');
  const testing = !app.isPackaged && process.env.FRAMEGRID_UPDATE_API; // tests use a stand-in for GitHub
  updater = new Updater({
    dataDir,
    version: VERSION,
    repo: String(pkg.repository || '').replace(/^github:/, ''),
    supported: (process.platform === 'win32' && app.isPackaged) || !!testing,
    apiBase: testing || undefined,
    log,
    getToken: readUpdateToken,
    automatic: () => settings.value('autoUpdate') !== false,
    canInstall: updateMayInstall,
    launch: testing ? async () => {} : launchInstaller,
  });
  updateNews = updater.settle();
  updater.on('change', pushStatus);
  updater.start(testing ? { firstCheckMs: 1500, installEveryMs: 1000 } : {});
}

// ---------------- Windows integration without an installer ----------------
// The portable copy sets itself up per user (no admin, no firewall changes):
// desktop + Start menu shortcuts, and "Render with FrameGrid" on right-click of project files.
const MENU_EXTS = ['.aep', '.blend', '.max', '.uproject'];

async function setExplorerMenu(exe, enable) {
  for (const ext of MENU_EXTS) {
    const key = `HKCU\\Software\\Classes\\SystemFileAssociations\\${ext}\\shell\\FrameGrid`;
    if (enable) {
      await run('reg.exe', ['add', key, '/ve', '/d', 'Render with FrameGrid', '/f'], { timeoutMs: 10000 });
      await run('reg.exe', ['add', key, '/v', 'Icon', '/d', `"${exe}",0`, '/f'], { timeoutMs: 10000 });
      await run('reg.exe', ['add', `${key}\\command`, '/ve', '/d', `"${exe}" "%1"`, '/f'], { timeoutMs: 10000 });
    } else {
      await run('reg.exe', ['delete', key, '/f'], { timeoutMs: 10000 });
    }
  }
}

async function windowsIntegration() {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  const exe = process.execPath;
  const s = settings.get();
  try {
    const installed = fs.existsSync(path.join(path.dirname(exe), 'Uninstall FrameGrid.exe'));
    // after moving from another folder, Windows would still start the old copy
    if (s.startWithWindows) app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'] });
    if (!installed && s.shortcutsFor !== exe) {
      const opts = { target: exe, cwd: path.dirname(exe), icon: exe, iconIndex: 0, description: 'FrameGrid render farm' };
      shell.writeShortcutLink(path.join(app.getPath('desktop'), 'FrameGrid.lnk'), 'create', opts);
      const startMenu = ensureDir(path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
      shell.writeShortcutLink(path.join(startMenu, 'FrameGrid.lnk'), 'create', opts);
      settings.set({ shortcutsFor: exe });
      log('info', 'Added FrameGrid to the desktop and the Start menu');
    }
    if (s.explorerMenu && s.explorerMenuFor !== exe) {
      await setExplorerMenu(exe, true);
      settings.set({ explorerMenuFor: exe });
      log('info', 'Added "Render with FrameGrid" to the Explorer right-click menu');
    } else if (!s.explorerMenu && s.explorerMenuFor) {
      await setExplorerMenu(exe, false);
      settings.set({ explorerMenuFor: '' });
    }
  } catch (err) {
    log('warn', `Windows integration: ${err.message}`);
  }
}

// ---------------- boot ----------------
app.whenReady().then(async () => {
  if (!FIRST_INSTANCE) return;
  const dataDir = app.getPath('userData');
  openLog(dataDir);
  log('info', `FrameGrid ${VERSION} starting`);
  settings = new Settings(dataDir);
  if (!settings.value('keepStageOnFail')) cleanStage(dataDir);
  pendingFile = fileFromArgv(process.argv);
  if (settings.recovered) log('warn', 'The settings file was damaged. The last good copy was restored.');
  else if (settings.damaged) log('error', 'The settings file was damaged. FrameGrid starts with the default settings.');
  const tidy = () => {
    if (farm && farm.node && farm.node.current) return;
    try { cleanCache({ root: settings.value('cacheDir') }); } catch { /* busy */ }
  };
  setTimeout(tidy, 15000);
  setInterval(tidy, 12 * 3600 * 1000); // farm PCs stay on for weeks

  registry = new EngineRegistry({ settings, resourcesDir, dataDir, log });
  const found = Object.entries(registry.available()).map(([id, i]) => `${ENGINES[id].label} ${i.version}`);
  log('info', found.length ? `Render software on this PC: ${found.join(', ')}` : 'No render software found on this PC (it can still be the manager)');

  farm = new Farm({ settings, dataDir, version: VERSION, registry, log });
  farm.on('change', () => { pushStatus(); updateTrayMenu(); });
  farm.on('farm-change', () => send('farm-dirty', true));
  // In-app toasts come from the window itself; the system notification is for when nobody is looking.
  farm.on('job-finished', (job) => {
    if (!win || !win.isVisible() || !win.isFocused()) notify('Render finished', `${job.name}: ${job.done} frames`);
  });
  farm.on('job-failed', (job) => {
    if (!win || !win.isVisible() || !win.isFocused()) notify('Render failed', `${job.name}: ${job.failed} frames could not be rendered`);
  });
  farm.on('encode-finished', (job) => {
    if (!win || !win.isVisible() || !win.isFocused()) notify('MP4 ready', job.encode.file);
  });
  settings.on('change', (_s, { servicesChanged }) => {
    if (servicesChanged) {
      log('info', 'Farm settings changed, reconnecting');
      farm.restart().catch((err) => log('error', `Restart failed: ${err.message}`));
    }
  });
  // Stay awake while this PC is needed: also as the manager, and while it hands out files or gets frames back.
  const keepAwake = () => {
    const busy = farm.busy();
    if (busy && blockerId == null) blockerId = powerSaveBlocker.start('prevent-app-suspension');
    else if (!busy && blockerId != null) {
      powerSaveBlocker.stop(blockerId);
      blockerId = null;
    }
  };
  setInterval(keepAwake, 20000);
  farm.on('task-start', keepAwake);
  farm.on('task-end', ({ result }) => {
    if (result && result.status === 'failed') send('toast', { kind: 'warn', title: 'A chunk failed on this PC', body: result.error });
  });

  startUpdater(dataDir);
  registerIpc();
  createWindow();
  buildTray();
  windowsIntegration();
  await farm.start();
  pushStatus();
});

app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', () => {
  if (quitting || !settings || !settings.value('minimizeToTray')) app.quit();
});

let stopping = false;
app.on('will-quit', (e) => {
  if (updater) updater.stop();
  if (stopping || !farm) return;
  e.preventDefault();
  stopping = true;
  Promise.race([farm.stop(), new Promise((r) => setTimeout(r, 4000))]).finally(() => {
    try { farm.peer.stop(); } catch { /* ignore */ }
    if (logStream) logStream.end();
    app.exit(0);
  });
});
