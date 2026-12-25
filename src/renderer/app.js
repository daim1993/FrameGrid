'use strict';
/* global FG, icon, hydrateIcons */

// ============================================================
// helpers
// ============================================================
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => FG.escapeHtml(s == null ? '' : s);
const ENGINE_LABEL = { aftereffects: 'After Effects', blender: 'Blender', max: '3ds Max', unreal: 'Unreal Engine' };
const ENGINE_SHORT = { aftereffects: 'Ae', blender: 'Bl', max: 'Mx', unreal: 'UE' };
const NODE_COLORS = ['#4fd1a5', '#6cb6ff', '#b39bff', '#ff86b4', '#b7e05a', '#3fd0d4', '#ffa47a', '#e8c547', '#8fa9ff', '#7ee0c3'];
const PREVIEWABLE = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif']);

function h(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  const node = t.content.firstElementChild;
  hydrateIcons(node);
  return node;
}

async function api(channel, ...args) {
  const res = await window.fg.invoke(channel, ...args);
  if (!res || !res.ok) {
    const err = new Error((res && res.error) || 'Something went wrong');
    err.status = res && res.status;
    throw err;
  }
  return res.data;
}

function toInt(v) {
  if (v === '' || v == null) return null;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

function fmtDuration(sec) {
  if (sec == null || !Number.isFinite(sec)) return '—';
  sec = Math.max(0, Math.round(sec));
  const hh = Math.floor(sec / 3600);
  const mm = Math.floor((sec % 3600) / 60);
  const ss = sec % 60;
  if (hh) return `${hh}h ${String(mm).padStart(2, '0')}m`;
  if (mm) return `${mm}m ${String(ss).padStart(2, '0')}s`;
  return `${ss}s`;
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString('en-US');
}

function shortPath(p, max = 64) {
  const s = String(p || '');
  return s.length > max ? `…${s.slice(-(max - 1))}` : s;
}

function fmtBytes(n) {
  if (!n) return '0 MB';
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e8 ? 0 : 1)} MB`;
  return `${Math.max(1, Math.round(n / 1e3))} KB`;
}

function basename(p) {
  return String(p || '').split(/[\\/]/).pop();
}

function dirname(p) {
  const s = String(p || '');
  const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
  return i > 0 ? s.slice(0, i) : s;
}

/** Count to a new value. A newer value takes over from wherever the count is at that moment. */
function animateNumber(el, to, { suffix = '' } = {}) {
  const show = (v) => {
    const text = fmtNum(Math.round(v)) + suffix;
    if (el.textContent !== text) el.textContent = text;
  };
  if (el.count && el.count.to === to) return;
  const from = el.count ? el.count.now : to;
  if (el.count) FG.Ticker.remove(el.count.step);
  const run = { to, now: from, step: null };
  el.count = run;
  if (state.reduceMotion || from === to || document.hidden) {
    run.now = to;
    show(to);
    return;
  }
  const t0 = performance.now();
  run.step = (t) => {
    const p = Math.min(1, Math.max(0, (t - t0) / 700));
    run.now = from + (to - from) * FG.easeOut(p);
    show(run.now);
    return p < 1 ? 'fast' : false;
  };
  FG.Ticker.add(run.step);
}

/** Replace the content only when it is different: hover, focus and running transitions survive. */
function setHtml(el, html) {
  if (el.lastHtml === html) return false;
  el.lastHtml = html;
  el.innerHTML = html;
  hydrateIcons(el);
  return true;
}

// ============================================================
// toasts & modals
// ============================================================
function toast(kind, title, body = '', ms = 5200) {
  const el = h(`<div class="toast ${kind}"><b>${esc(title)}</b>${body ? `<p>${esc(body)}</p>` : ''}<span class="life" style="animation-duration:${ms}ms"></span></div>`);
  $('#toasts').appendChild(el);
  const close = () => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 320);
  };
  el.addEventListener('click', close);
  setTimeout(close, ms);
  while ($('#toasts').children.length > 4) $('#toasts').firstElementChild.remove();
}

function modal({ title, body, actions = [], wide = false }) {
  return new Promise((resolve) => {
    const back = h(`<div class="modal-back"><div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">
      <header><h2>${esc(title)}</h2></header>
      <div class="modal-body"></div>
      <footer></footer>
    </div></div>`);
    const bodyEl = $('.modal-body', back);
    if (typeof body === 'string') bodyEl.innerHTML = body;
    else if (body) bodyEl.appendChild(body);
    const close = (value) => {
      if (state.reduceMotion) back.remove();
      else {
        back.style.pointerEvents = 'none';
        back.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, fill: 'forwards' });
        setTimeout(() => back.remove(), 170);
      }
      document.removeEventListener('keydown', onKey, true);
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close(null);
      }
    };
    document.addEventListener('keydown', onKey, true);
    back.addEventListener('mousedown', (e) => { if (e.target === back) close(null); });
    const foot = $('footer', back);
    for (const a of actions) {
      const b = h(`<button class="btn ${a.kind || ''}">${esc(a.label)}</button>`);
      b.addEventListener('click', () => close(a.value));
      foot.appendChild(b);
    }
    $('#modalRoot').appendChild(back);
    const primary = $('footer .btn.primary, footer .btn.danger', back);
    if (primary) primary.focus();
  });
}

function confirmBox(title, text, okLabel, danger = false) {
  return modal({
    title,
    body: `<p>${esc(text)}</p>`,
    actions: [{ label: 'Keep it', value: false, kind: 'ghost' }, { label: okLabel, value: true, kind: danger ? 'danger' : 'primary' }],
  });
}

// ============================================================
// state
// ============================================================
const state = {
  status: null,
  farm: null,
  view: 'queue',
  reduceMotion: false,
  expanded: new Set(),
  jobEls: new Map(),
  unitEls: new Map(),
  spark: null,
  knownManagers: new Set(),
  lastJobStatus: new Map(),
  firstFarmRender: true,
  newJobIds: new Set(),
  searchingSince: null,
  pollTimer: null,
  stale: false,
};

function nodeColor(name) {
  if (!name) return '#4fd1a5';
  const w = state.farm && state.farm.workers.find((x) => x.name === name);
  let i = w && Number.isInteger(w.color) ? w.color : -1; // given out by the manager, the same on every PC
  if (i < 0) {
    i = 0;
    for (const ch of name) i = (i * 31 + ch.charCodeAt(0)) >>> 0;
  }
  return NODE_COLORS[i % NODE_COLORS.length];
}

function myNodeName() {
  const s = state.status;
  return (s && s.node && s.node.name) || (s && s.hostname) || '';
}

function formatsFor(engine) {
  const cat = (state.status && state.status.catalog) || [];
  const e = cat.find((c) => c.id === engine);
  return e ? e.formats : [];
}

function capableNodes(engine) {
  return ((state.farm && state.farm.workers) || []).filter((w) => w.online && w.enabled && w.engines && w.engines[engine]);
}

// ============================================================
// title bar, rail, views
// ============================================================
function buildLogo() {
  const svg = $('#logo');
  let html = '';
  const order = [0, 1, 2, 5, 8, 7, 6, 3, 4];
  order.forEach((cell, k) => {
    const x = (cell % 3) * 10.5;
    const y = Math.floor(cell / 3) * 10.5;
    html += `<rect data-k="${k}" x="${x}" y="${y}" width="8.5" height="8.5" rx="1.4" style="animation-delay:${k * 55}ms"></rect>`;
  });
  svg.innerHTML = html;
  let step = 0;
  setInterval(() => {
    const busy = state.farm && state.farm.stats && state.farm.stats.rendering > 0 && !state.reduceMotion && !document.hidden;
    const rects = $$('rect', svg);
    rects.forEach((r) => r.classList.remove('on', 'done'));
    if (!busy) return;
    step = (step + 1) % 18;
    rects.forEach((r) => {
      const k = Number(r.dataset.k);
      if (k < step % 9 || step >= 9) r.classList.add('done');
      if (k === step % 9) r.classList.add('on');
    });
  }, 260);
}

function setView(view) {
  state.view = view;
  document.body.classList.remove('view-queue', 'view-nodes', 'view-settings');
  document.body.classList.add(`view-${view}`);
  $$('.rail-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  const active = $('.rail-btn.active');
  $('#railMark').style.transform = `translateY(${active.offsetTop}px)`;
  $('#railMark').style.height = `${active.offsetHeight}px`;
  if (!state.reduceMotion) {
    const shown = $(`#view-${view}`);
    shown.classList.add('arrive');
    clearTimeout(shown.arrive);
    shown.arrive = setTimeout(() => shown.classList.remove('arrive'), 900);
  }
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
  if (view === 'settings') renderSettings();
  if (view === 'nodes') renderNodesView();
}

function wireChrome() {
  $$('.win-btn').forEach((b) => b.addEventListener('click', () => api(`win:${b.dataset.win}`).catch(() => {})));
  $('#titlebar').addEventListener('dblclick', (e) => { if (!e.target.closest('button')) api('win:maximize').catch(() => {}); });
  $$('.rail-btn').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
  $('#newRenderBtn').addEventListener('click', () => openDrawer());
  $('#heroOpenBtn').addEventListener('click', () => pickProject());
  $('#clearFinishedBtn').addEventListener('click', async () => {
    try {
      const r = await api('farm:job', '_', 'clear-finished');
      toast('info', 'Finished renders cleared', `${r.removed} removed from the list. The files stay on disk.`);
      refreshState();
    } catch (err) { toast('error', 'Could not clear the list', err.message); }
  });
  $('#saveSettingsBtn').addEventListener('click', saveSettings);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && document.body.classList.contains('drawer-open') && !$('.modal-back')) closeDrawer();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') { e.preventDefault(); openDrawer(); }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); pickProject(); }
  });

  // drag & drop anywhere
  let depth = 0;
  let hotTimer = null;
  const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth += 1;
    document.body.classList.add('dragging');
    clearTimeout(hotTimer);
    hotTimer = setTimeout(() => document.body.classList.add('drag-hot'), 500);
  });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    depth -= 1;
    if (depth <= 0) {
      depth = 0;
      clearTimeout(hotTimer);
      document.body.classList.remove('dragging', 'drag-hot');
    }
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    clearTimeout(hotTimer);
    const file = e.dataTransfer.files[0];
    const p = file ? window.fg.pathForFile(file) : '';
    document.body.classList.add('dropped');
    setTimeout(() => document.body.classList.remove('dragging', 'drag-hot', 'dropped'), 380);
    if (p) setTimeout(() => openDrawer(p), 200);
  });

  // hero engine chips
  $('#heroEngines').innerHTML = Object.keys(ENGINE_LABEL)
    .map((id) => `<span class="eng-chip eng-${id}"><b>${ENGINE_SHORT[id]}</b>${ENGINE_LABEL[id]}</span>`).join('');
}

async function pickProject() {
  try {
    const file = await api('dialog:project');
    if (file) openDrawer(file);
  } catch (err) { toast('error', 'Could not open the file picker', err.message); }
}

// ============================================================
// status (role, connection)
// ============================================================
function applyStatus(status) {
  const prev = state.status;
  state.status = status;
  const s = status.settings || {};
  state.reduceMotion = !!s.reduceMotion || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  FG.Ticker.reduce = state.reduceMotion;
  FG.Ticker.eco = !!(status.node && status.node.status === 'rendering');
  document.body.classList.toggle('reduce-motion', !!s.reduceMotion);
  document.body.classList.toggle('maximized', !!status.maximized);

  const led = $('#farmLed');
  const text = $('#farmPillText');
  const node = status.node;
  const managerName = state.farm && state.farm.manager ? state.farm.manager.name : null;
  let pill = 'Starting';
  let ledClass = '';
  if (status.phase === 'discovering') { pill = 'Looking for the farm'; ledClass = 'busy'; }
  else if (status.isManager) { pill = 'This PC runs the farm'; ledClass = 'ok'; }
  else if (!status.managerUrl) { pill = 'No manager found'; ledClass = 'bad'; }
  else if (node && node.status === 'offline') { pill = 'Manager not responding'; ledClass = 'bad'; }
  else if (node && node.status === 'name-taken') { pill = 'Another PC has this name'; ledClass = 'bad'; }
  else if (node && node.status === 'denied') { pill = 'Wrong farm password'; ledClass = 'bad'; }
  else { pill = managerName ? `Joined ${managerName}` : 'Joined the farm'; ledClass = 'ok'; }
  if (node && node.status === 'rendering') ledClass = 'busy';
  text.textContent = pill;
  led.className = `led ${ledClass}`;
  $('#farmPill').title = status.managerUrl ? `Manager address: ${status.managerUrl.replace('127.0.0.1', status.ip)}` : '';

  // searching overlay
  const searching = status.phase === 'discovering' || (status.phase === 'running' && !status.isManager && !status.managerUrl);
  if (searching && !state.searchingSince) state.searchingSince = Date.now();
  if (!searching) state.searchingSince = null;
  document.body.classList.toggle('searching', searching);
  renderSearchActions(status);

  renderThisPc();
  renderUpdate(status);
  if (!prev || prev.managerUrl !== status.managerUrl) refreshState();
  if (state.view === 'settings' && !$('#settingsForm').dataset.dirty && !$('#settingsForm').contains(document.activeElement) &&
      settingsKey(status) !== $('#settingsForm').dataset.key) renderSettings();
  for (const m of status.isManager ? status.otherManagers || [] : []) {
    if (state.knownManagers.has(m.url)) continue;
    state.knownManagers.add(m.url);
    toast('warn', 'There are two managers', `${m.name || m.url} also runs a “${s.farmName}” farm with its own queue. To make one farm, set one of the two PCs to “Only render” in Settings.`, 12000);
  }
  if (status.error && (!prev || prev.error !== status.error)) toast('error', 'Farm problem', status.error, 9000);
}

// ---------------- updates ----------------
function updateText(status) {
  const u = status.update;
  const v = `FrameGrid ${esc(status.version)}`;
  if (!u || !u.supported) return `${v}. Updates work in the installed app.`;
  if (u.phase === 'checking') return `${v}. Looking for a new version…`;
  if (u.phase === 'downloading') return `Downloading version ${esc(u.version)}… ${u.progress}%`;
  if (u.phase === 'installing') return `Installing version ${esc(u.version)}. FrameGrid closes and opens again.`;
  if (u.phase === 'ready') {
    if (u.givenUp) return `Version ${esc(u.version)} could not be installed by itself. Click the button to try again.`;
    if (status.settings.autoUpdate === false) return `Version ${esc(u.version)} is ready to install.`;
    return `Version ${esc(u.version)} is ready. ${u.waitingFor ? `It is installed when ${esc(u.waitingFor)}.` : 'It is installed in a moment.'}`;
  }
  if (u.problem) return `${v}. ${esc(u.problem.message)}`;
  if (u.checkedAt) return `${v} is the newest version. Checked at ${new Date(u.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`;
  return `${v}.`;
}

function renderUpdate(status) {
  const u = status.update || {};
  const pill = $('#updatePill');
  const show = u.phase === 'ready' || u.phase === 'downloading' || u.phase === 'installing';
  if (show) {
    $('span', pill).textContent = u.phase === 'ready' ? `Update to ${u.version}` : u.phase === 'downloading' ? `Downloading ${u.version} · ${u.progress}%` : 'Updating';
    pill.dataset.phase = u.phase;
    pill.style.setProperty('--p', u.phase === 'downloading' ? `${u.progress}%` : '100%');
    pill.title = u.phase === 'ready' ? 'Install now and restart FrameGrid' : '';
  }
  pill.hidden = !show;
  const box = $('#updateBox');
  if (!box) return;
  setHtml(box, `<p class="update-text${u.problem && u.problem.code !== 'no-release' ? ' bad' : ''}">${updateText(status)}</p>
    ${u.phase === 'downloading' ? `<div class="update-bar"><span style="width:${u.progress}%"></span></div>` : ''}
    ${u.phase === 'ready' && u.notes ? `<div class="update-notes">${esc(u.notes)}</div>` : ''}
    <div class="input-row">${u.phase === 'ready'
    ? '<button type="button" class="btn primary small" data-update="install"><i data-icon="retry"></i>Install and restart</button>'
    : `<button type="button" class="btn small" data-update="check" ${!u.supported || ['checking', 'downloading', 'installing'].includes(u.phase) ? 'disabled' : ''}><i data-icon="retry"></i>Check now</button>`}</div>`);
}

async function installUpdate() {
  const st = state.status;
  if (!st.update || st.update.phase !== 'ready') {
    setView('settings');
    return;
  }
  const rendering = st.node && st.node.status === 'rendering';
  const queue = st.isManager && state.farm && state.farm.stats.activeJobs > 0;
  if (rendering || queue) {
    const ok = await modal({
      title: `Update to ${st.update.version} now?`,
      body: `<p>${rendering ? 'This PC is rendering. The chunk it works on is rendered again after the update. ' : ''}${queue ? 'This PC runs the farm. The queue is kept and goes on after the restart.' : ''}</p>`,
      actions: [{ label: 'Later', value: false, kind: 'ghost' }, { label: 'Update now', value: true, kind: 'primary' }],
    });
    if (!ok) return;
  }
  try { await api('update:install'); } catch (err) { toast('error', 'The update was not installed', err.message, 9000); }
}

function renderSearchActions(status) {
  const box = $('#searchActions');
  const waited = state.searchingSince ? Date.now() - state.searchingSince : 0;
  if (status.phase === 'discovering') {
    $('#searchTitle').textContent = 'Looking for the farm';
    $('#searchText').textContent = 'Checking your network for a FrameGrid manager. If none answers, this PC becomes the manager.';
    box.innerHTML = '';
    return;
  }
  $('#searchTitle').textContent = 'The farm manager is not answering';
  $('#searchText').textContent = 'This PC is set to join an existing farm, but no manager has been seen on the network. It keeps looking in the background.';
  if (box.dataset.built === '1') return;
  box.dataset.built = '1';
  box.innerHTML = '';
  const become = h(`<button class="btn primary"><i data-icon="crown"></i>Make this PC the manager</button>`);
  become.addEventListener('click', async () => {
    become.disabled = true;
    try { await api('farm:become-manager'); toast('success', 'This PC is now the manager'); } catch (err) { toast('error', 'Could not start the manager', err.message); }
    become.disabled = false;
  });
  const row = h(`<div class="input-row"><input type="text" placeholder="Manager address, e.g. 192.168.1.20" id="manualAddr"><button class="btn">Connect</button></div>`);
  $('button', row).addEventListener('click', async () => {
    const v = $('#manualAddr').value.trim();
    if (!v) return;
    try { await api('settings:set', { managerUrl: v }); toast('info', 'Connecting', v); } catch (err) { toast('error', 'Could not save the address', err.message); }
  });
  box.append(become, row);
  if (waited < 0) box.hidden = true;
}

function renderThisPc() {
  const s = state.status;
  if (!s) return;
  const node = s.node;
  const el = $('#thisPc');
  const engines = Object.entries((node && node.engines) || {}).map(([id, i]) => `<span class="eng-chip eng-${id}"><b>${ENGINE_SHORT[id]}</b>${esc(i.version)}</span>`).join('') || '<span>No render software found</span>';
  const statusText = {
    idle: 'Ready for work', rendering: 'Rendering', paused: 'Paused', disabled: 'Not accepting jobs', 'no-engines': 'No render software', 'manager-only': 'Runs the farm only',
    searching: 'Looking for the manager', offline: 'Manager not responding', denied: 'Wrong farm password', starting: 'Starting', 'name-taken': 'Another PC has this name', updating: 'Updating FrameGrid',
  }[node ? node.status : 'starting'] || (node ? node.status : '');
  const paused = node && node.paused;
  if (!setHtml(el, `
    <div class="row"><span>This PC <b>${esc(myNodeName())}</b></span><span>${esc(s.ip || '')}</span></div>
    <div class="row" style="margin-top:6px"><span>${s.nodeRunning ? esc(statusText) : 'Not rendering (manager only)'}</span>
      ${s.nodeRunning ? `<button class="btn ghost small" id="pauseLocal"><i data-icon="${paused ? 'resume' : 'pause'}"></i>${paused ? 'Resume' : 'Pause'}</button>` : ''}
    </div>
    ${node && node.status === 'name-taken' ? `<div class="job-note err">${esc(node.message)}</div>` : ''}
    <div class="unit-engines" style="margin-top:8px">${engines}</div>`)) return;
  const btn = $('#pauseLocal', el);
  if (btn) btn.addEventListener('click', () => api('node:pause', !paused).catch((err) => toast('error', 'Could not pause', err.message)));
}

// ============================================================
// farm state polling
// ============================================================
let refreshing = false;
async function refreshState() {
  const manager = state.status && state.status.managerUrl;
  if (!manager || refreshing) return;
  refreshing = true;
  try {
    const farm = await api('farm:state');
    if (manager !== state.status?.managerUrl) return;
    state.stale = false;
    const first = !state.farm;
    state.farm = farm;
    renderFarm(first);
  } catch (err) {
    state.stale = true;
  } finally {
    refreshing = false;
  }
}

function schedulePoll() {
  clearTimeout(state.pollTimer);
  state.pollTimer = setTimeout(async () => {
    await refreshState();
    schedulePoll();
  }, document.hidden ? 4000 : 1000);
}

let dirtyTimer = null;
function onFarmDirty() {
  clearTimeout(dirtyTimer);
  dirtyTimer = setTimeout(refreshState, 120);
}

function renderFarm(first) {
  const farm = state.farm;
  const st = state.status;
  const stats = farm.stats || {};
  const pcs = (n) => `${n} ${n === 1 ? 'PC' : 'PCs'}`;
  const who = st && st.isManager ? `This PC runs the “${farm.farm}” farm.` : `Joined the “${farm.farm}” farm on ${farm.manager ? farm.manager.name : 'the manager'}.`;
  $('#farmSub').textContent = `${who} ${pcs(stats.online || 0)} online, ${stats.rendering || 0} rendering.`;
  animateNumber($('#speedVal'), Math.round(stats.farmFpm || 0));
  animateNumber($('#todayVal'), stats.framesToday || 0);
  if (!state.spark) state.spark = new FG.Spark($('#spark'));
  state.spark.push(stats.farmFpm || 0, stats.rendering > 0);

  if (document.body.classList.contains('drawer-open') && sub.info && sub.form.engine) updateSummary();
  detectTransitions(farm.jobs, first);
  renderJobs(farm.jobs);
  renderRack(farm.workers);
  if (state.view === 'nodes') renderNodesView();
  $('#managerAddress').textContent = st ? `${st.isManager ? st.ip : (st.managerUrl || '').replace(/^https?:\/\//, '').replace(/:\d+$/, '')}` : '';
  if (st && st.isManager) $('#managerAddress').textContent = `${st.ip}:${st.port}`;
}

function detectTransitions(jobs, first) {
  for (const j of jobs) {
    const prev = state.lastJobStatus.get(j.id);
    if (!first && prev && prev !== j.status) {
      if (j.status === 'done' && prev !== 'encoding') toast('success', 'Render finished', `${j.name}: ${fmtNum(j.done)} frames${j.encode && j.encode.enabled ? '. Making the MP4 now.' : ''}`);
      if (j.status === 'done' && prev === 'encoding' && j.encode && j.encode.status === 'done') toast('success', 'MP4 ready', j.encode.file);
      if (j.status === 'failed') toast('error', 'Render failed', `${j.name}: ${j.failed} frames could not be rendered. Open the job to see why.`, 9000);
    }
    state.lastJobStatus.set(j.id, j.status);
  }
}

// ============================================================
// jobs
// ============================================================
function jobDetailLabel(job) {
  const p = job.params || {};
  if (job.engine === 'blender') return p.scene ? `“${p.scene}” scene` : 'Active scene';
  if (job.engine === 'aftereffects') return p.comp ? p.comp : `Render queue item ${p.rqindex || 1}`;
  if (job.engine === 'unreal') return p.sequence ? basename(String(p.sequence).split('.')[0]) : 'Sequence';
  if (job.engine === 'max') return p.camera ? `Camera ${p.camera}` : 'Scene camera';
  return '';
}

function formatLabel(job) {
  const f = formatsFor(job.engine).find((x) => x.id === job.format);
  return f ? f.label : (job.format || '').toUpperCase();
}

/** Where on the screen a PC is, as the start of the flight of a frame it rendered. */
function nodeSpot(name) {
  if (state.view !== 'queue' || document.body.classList.contains('drawer-open')) return null;
  const rec = state.unitEls.get(name);
  if (!rec || !rec.el.isConnected) return null;
  const r = rec.el.getBoundingClientRect();
  const list = $('#rackList').getBoundingClientRect();
  if (!r.width || r.bottom < list.top || r.top > list.bottom) return null;
  const now = performance.now();
  if (now - (rec.pulsedAt || 0) > 420) {
    rec.pulsedAt = now;
    const c = nodeColor(name);
    rec.el.animate([{ boxShadow: `inset 5px 0 18px -6px ${c}`, borderColor: c }, { boxShadow: 'inset 0 0 0 0 transparent' }], { duration: 700, easing: 'ease-out' });
  }
  return { x: r.left + 6, y: r.top + r.height / 2, s: 9 };
}

function createJobEl(job) {
  const el = h(`<article class="job eng-${job.engine}" data-id="${esc(job.id)}">
    <div class="job-tab"></div>
    <div class="job-body">
      <div class="job-top">
        <div class="engine-slug eng-${job.engine}">${ENGINE_SHORT[job.engine]}</div>
        <div class="job-title"><h3></h3><div class="job-sub"></div></div>
        <span class="status-tag"></span>
        <div class="job-actions"></div>
      </div>
      <div class="grid-wrap"><canvas class="frame-grid" role="img"></canvas></div>
      <div class="job-foot">
        <div class="pct">0%</div>
        <div class="kv k-frames"><span>Frames</span><b></b></div>
        <div class="kv k-speed"><span>Speed</span><b></b></div>
        <div class="kv k-time"><span>Time left</span><b></b></div>
        <div class="kv k-out"><span>Output</span><a href="#"></a></div>
        <div class="legend"></div>
      </div>
      <div class="job-notes"></div>
      <div class="job-detail" hidden></div>
    </div>
    <div class="job-preview" title="Click to enlarge"><span class="frame-no"></span></div>
  </article>`);
  const rec = {
    el,
    grid: new FG.FrameGridView($('canvas', el), { colorFor: nodeColor, sourceFor: nodeSpot, maxHeight: 76 }),
    preview: { at: 0, frame: null, url: null },
    actionsKey: '',
  };
  $('.k-out a', el).addEventListener('click', (e) => {
    e.preventDefault();
    const j = state.farm.jobs.find((x) => x.id === job.id);
    if (j) api('shell:open', j.output.dir).catch((err) => toast('error', 'Could not open the folder', err.message));
  });
  $('.job-preview', el).addEventListener('click', () => {
    if (rec.preview.url) modal({ title: `Frame ${rec.preview.frame}`, body: `<img class="big-preview" src="${rec.preview.url}">`, wide: true, actions: [{ label: 'Close', value: null }] });
  });
  return rec;
}

function jobActions(job) {
  const a = [];
  const active = ['queued', 'rendering'].includes(job.status);
  if (active) a.push(['pause', 'pause', 'Pause (running chunks finish first)']);
  if (job.status === 'paused') a.push(['resume', 'resume', 'Resume']);
  if (job.failed > 0 || job.status === 'cancelled' || job.status === 'failed') a.push(['retry', 'retry', 'Retry failed frames']);
  if (active || job.status === 'paused') a.push(['cancel', 'stop', 'Cancel render']);
  if (job.status === 'encoding') a.push(['cancel', 'stop', 'Do not make the MP4']);
  if (job.status === 'done' && job.kind !== 'movie' && state.status && state.status.isManager && state.status.ffmpeg && !(job.encode && job.encode.status === 'done')) a.push(['encode', 'film', 'Make an MP4 from the frames']);
  if (job.transfer !== 'sync' || !job.home || job.home.name === myNodeName()) a.push(['folder', 'folder', 'Open output folder']);
  a.push(['details', 'chevron', 'Chunks and logs']);
  a.push(['delete', 'trash', 'Remove from the list']);
  return a;
}

async function onJobAction(job, action) {
  try {
    if (action === 'details') {
      if (state.expanded.has(job.id)) state.expanded.delete(job.id);
      else state.expanded.add(job.id);
      renderJobs(state.farm.jobs);
      return;
    }
    if (action === 'folder') return void (await api('shell:open', job.output.dir));
    if (action === 'cancel' && job.status !== 'encoding') {
      if (!(await confirmBox('Cancel this render?', `${job.name}: chunks that are rendering now stop, and frames that are already saved stay on disk.`, 'Cancel render', true))) return;
    }
    if (action === 'delete') {
      const active = ['queued', 'rendering', 'paused', 'encoding'].includes(job.status);
      const ok = await confirmBox('Remove this render from the list?', active ? 'It is still running. Rendering stops and the job disappears from the queue. Saved frames stay on disk.' : 'The rendered files stay on disk.', 'Remove', true);
      if (!ok) return;
    }
    if (action === 'encode') {
      await api('farm:job', job.id, 'encode', { fps: (job.params && job.params.fps) || (job.encode && job.encode.fps) || 30 });
      toast('info', 'Making the MP4', job.name);
    } else {
      await api('farm:job', job.id, action);
    }
    const words = { pause: 'Paused', resume: 'Resumed', cancel: job.status === 'encoding' ? 'MP4 cancelled' : 'Render cancelled', retry: 'Failed frames re-queued', delete: 'Removed from the list' };
    if (words[action]) toast('info', words[action], job.name, 3000);
    refreshState();
  } catch (err) {
    toast('error', 'That did not work', err.message);
  }
}

function updateJobEl(rec, job) {
  const el = rec.el;
  $('h3', el).textContent = job.name;
  $('h3', el).title = job.project;
  const range = job.start == null ? 'Project frame range' : `Frames ${job.start}–${job.end}`;
  setHtml($('.job-sub', el), `<span class="eng-name">${ENGINE_LABEL[job.engine]}</span><span>${esc(jobDetailLabel(job))}</span><span>${range}</span><span>${esc(formatLabel(job))}</span>${job.transfer === 'sync' && job.home ? `<span title="Project files are sent from ${esc(job.home.name)} and frames go back there">files from ${esc(job.home.name)}</span>` : job.submittedBy ? `<span>from ${esc(job.submittedBy)}</span>` : ''}`);
  const tag = $('.status-tag', el);
  const statusText = { queued: 'Waiting', rendering: 'Rendering', paused: 'Paused', done: 'Done', failed: 'Failed', cancelled: 'Cancelled', encoding: 'Making MP4' }[job.status] || job.status;
  tag.textContent = statusText;
  tag.dataset.s = job.status;
  if (rec.status && rec.status !== job.status && !state.reduceMotion) {
    tag.animate([{ transform: 'scale(.82)', filter: 'brightness(2)' }, { transform: 'scale(1.08)', offset: 0.45 }, { transform: 'none', filter: 'none' }], { duration: 520, easing: 'ease-out' });
    if (job.status === 'done' && rec.status !== 'encoding') {
      el.classList.add('celebrate');
      setTimeout(() => el.classList.remove('celebrate'), 3200);
    }
  }
  rec.status = job.status;

  const acts = jobActions(job);
  const key = acts.map((a) => a[0]).join(',') + (state.expanded.has(job.id) ? '+x' : '');
  if (key !== rec.actionsKey) {
    rec.actionsKey = key;
    const box = $('.job-actions', el);
    box.innerHTML = '';
    for (const [action, ic, title] of acts) {
      const b = h(`<button class="icon-btn ${action === 'delete' || action === 'cancel' ? 'danger' : ''}" title="${esc(title)}" aria-label="${esc(title)}"><i data-icon="${ic}"></i></button>`);
      if (action === 'details' && state.expanded.has(job.id)) b.style.transform = 'rotate(180deg)';
      b.addEventListener('click', () => onJobAction(state.farm.jobs.find((x) => x.id === job.id) || job, action));
      box.appendChild(b);
    }
  }

  rec.grid.set(job, { animate: !state.firstFarmRender });

  const total = job.total || 0;
  const pct = total ? Math.floor((job.done / total) * 100) : (job.status === 'done' ? 100 : 0);
  animateNumber($('.pct', el), pct, { suffix: '%' });
  $('canvas.frame-grid', el).setAttribute('aria-label', `${pct}% rendered, ${fmtNum(job.done)} of ${fmtNum(total || job.done)} frames`);
  $('.k-frames b', el).textContent = total ? `${fmtNum(job.done)} of ${fmtNum(total)}${job.failed ? `, ${job.failed} failed` : ''}` : `${fmtNum(job.done)} rendered`;
  $('.k-speed b', el).textContent = job.status === 'rendering' && job.fpm ? `${job.fpm} per min` : '—';
  const timeKv = $('.k-time', el);
  if (['done', 'failed', 'cancelled'].includes(job.status) && job.startedAt && job.finishedAt) {
    $('span', timeKv).textContent = 'Took';
    $('b', timeKv).textContent = fmtDuration((Date.parse(job.finishedAt) - Date.parse(job.startedAt)) / 1000);
  } else {
    $('span', timeKv).textContent = 'Time left';
    $('b', timeKv).textContent = job.etaSec != null ? fmtDuration(job.etaSec) : job.status === 'queued' ? 'Not started' : '—';
  }
  const out = $('.k-out a', el);
  out.textContent = shortPath(job.output.dir, 46);
  out.title = `Open ${job.output.dir}`;

  const workersUsed = [...new Set(job.tasks.filter((t) => t.w && (t.st === 'done' || t.st === 'running')).map((t) => t.w))];
  setHtml($('.legend', el), workersUsed.map((w) => `<span><i style="background:${nodeColor(w)}"></i>${esc(w)}</span>`).join(''));

  // notes
  const notes = [];
  if (job.status === 'queued' && !capableNodes(job.engine).length) notes.push(['', `No PC with ${ENGINE_LABEL[job.engine]} is online right now. The render starts as soon as one connects.`]);
  const lastFail = [...job.tasks].reverse().find((t) => t.st === 'failed' || (t.err && t.st === 'queued' && t.a > 0));
  if (lastFail && lastFail.err && job.status !== 'done') notes.push([lastFail.st === 'failed' ? 'err' : '', `${lastFail.st === 'failed' ? 'Failed' : 'Retrying'} frames ${lastFail.s ?? ''}–${lastFail.e ?? ''}${lastFail.w ? ` on ${lastFail.w}` : ''}: ${lastFail.err}`]);
  if (job.encode && job.encode.status === 'failed') notes.push(['err', `MP4 could not be made: ${job.encode.error}`]);
  if (job.encode && job.encode.status === 'done') notes.push(['ok', `MP4 ready: ${job.encode.file}`]);
  if (job.movieFile) notes.push(['ok', `Saved ${job.movieFile}`]);
  if (job.manifestInfo && job.manifestInfo.missing) notes.push(['', `${job.manifestInfo.missing} file(s) the project uses were not on ${job.home ? job.home.name : 'the submitting PC'} and could not be sent.`]);
  if (job.encode && job.encode.status === 'home') notes.push(['', `${job.home ? job.home.name : 'The submitting PC'} is making the MP4.`]);
  for (const n of job.notes || []) notes.push(['', n]);
  const notesKey = JSON.stringify(notes);
  if (rec.notesKey !== notesKey) {
    rec.notesKey = notesKey;
    $('.job-notes', el).innerHTML = notes.map(([k, t]) => `<div class="job-note ${k}">${esc(t)}</div>`).join('');
  }

  // details
  const detail = $('.job-detail', el);
  if (state.expanded.has(job.id)) {
    detail.hidden = false;
    renderJobDetail(detail, job);
  } else if (!detail.hidden) {
    detail.hidden = true;
    detail.innerHTML = '';
  }

}

function renderJobDetail(detail, job) {
  const rows = [...job.tasks].sort((a, b) => (a.s ?? 0) - (b.s ?? 0) || a.seq - b.seq);
  const stName = { queued: 'Waiting', running: 'Rendering', done: 'Done', failed: 'Failed', cancelled: 'Cancelled' };
  const key = JSON.stringify(rows.map((t) => [t.id, t.st, t.fd, t.w, t.a, t.err]));
  if (detail.dataset.key === key) return;
  detail.dataset.key = key;
  const p = job.params || {};
  const extra = Object.entries(p).filter(([k, v]) => v !== '' && v != null && v !== false && !/^mock/.test(k)).map(([k, v]) => `${k}: ${v}`).join(', ');
  detail.innerHTML = `
    <dl class="detail-paths">
      <dt>Project</dt><dd>${esc(job.project)}</dd>
      <dt>Output</dt><dd>${esc(job.output.dir)}\\${esc(job.output.prefix)}${'#'.repeat(job.output.pad || 5)}.${esc(job.outputExt || '…')}</dd>
      <dt>Chunks</dt><dd>${job.tasks.length} ${job.chunk ? `of up to ${job.chunk} frames` : ''}, ${job.maxRetries} retries each${job.assigned && job.assigned.length ? `, only on ${esc(job.assigned.join(', '))}` : ''}</dd>
      ${extra ? `<dt>Settings</dt><dd>${esc(extra)}</dd>` : ''}
    </dl>
    <table class="chunks">
      <thead><tr><th>Frames</th><th>Node</th><th>Status</th><th>Tries</th><th>Time</th><th>Problem</th><th></th></tr></thead>
      <tbody>${rows.map((t) => `<tr>
        <td>${t.s == null ? 'Project range' : `${t.s}–${t.e}`}</td>
        <td>${t.w ? `<span class="dot" style="background:${nodeColor(t.w)}"></span>${esc(t.w)}` : '—'}</td>
        <td>${stName[t.st] || t.st}${t.st === 'running' && t.s != null ? ` ${t.fd}/${t.e - t.s + 1}` : ''}${t.p ? ' (partly)' : ''}</td>
        <td>${t.a}</td>
        <td>${t.sec ? fmtDuration(t.sec) : t.st === 'running' && t.at ? fmtDuration((Date.now() - Date.parse(t.at)) / 1000) : '—'}</td>
        <td class="err">${esc(t.err || '')}</td>
        <td>${t.a ? `<button class="btn ghost small" data-log="${esc(t.id)}"><i data-icon="log"></i>Log</button>` : ''}</td>
      </tr>`).join('')}</tbody>
    </table>`;
  hydrateIcons(detail);
  $$('[data-log]', detail).forEach((b) => b.addEventListener('click', () => showTaskLog(b.dataset.log)));
}

async function showTaskLog(taskId) {
  try {
    const data = await api('farm:log', taskId);
    const box = h('<div class="log-view"></div>');
    box.innerHTML = (data.log || []).map((l) => `<div class="${/error/i.test(l) ? 'error' : /warn/i.test(l) ? 'warn' : ''}">${esc(l)}</div>`).join('') || '<div>No output yet.</div>';
    const title = data.worker ? `Log from ${data.worker}` : 'Chunk log';
    setTimeout(() => { box.scrollTop = box.scrollHeight; }, 30);
    await modal({ title, body: box, wide: true, actions: [{ label: 'Close', value: null }] });
  } catch (err) {
    toast('error', 'Could not load the log', err.message);
  }
}

let previewBusy = false;
async function updatePreview(rec, job) {
  const ext = job.outputExt;
  const can = ext && PREVIEWABLE.has(ext) && job.done > 0 && job.start != null;
  rec.el.classList.toggle('has-preview', !!(can && rec.preview.url));
  if (!can || previewBusy || document.hidden) return;
  const now = Date.now();
  const due = now - rec.preview.at > 5000 && (job.status === 'rendering' || !rec.preview.url || rec.preview.status !== job.status);
  if (!due) return;
  previewBusy = true;
  rec.preview.at = now;
  rec.preview.status = job.status;
  try {
    const res = await api('farm:preview', job.id, job.transfer === 'sync' ? job.home : null, rec.preview.frame, job.start, job.end);
    if (res && res.dataUrl && res.frame !== rec.preview.frame) {
      rec.preview.frame = res.frame;
      rec.preview.url = res.dataUrl;
      const box = $('.job-preview', rec.el);
      const img = new Image();
      img.alt = `Frame ${res.frame}`;
      img.onload = () => {
        box.insertBefore(img, $('.frame-no', box));
        requestAnimationFrame(() => img.classList.add('show'));
        const old = $$('img', box).filter((i) => i !== img);
        setTimeout(() => old.forEach((o) => o.remove()), 700);
      };
      img.src = res.dataUrl;
      $('.frame-no', box).textContent = `Frame ${res.frame}`;
      rec.el.classList.add('has-preview');
    }
  } catch { /* preview is optional */ }
  finally { previewBusy = false; }
}

function renderJobs(jobs) {
  const order = jobs.map((j) => j.id).join() + [...state.expanded].join();
  const same = order === state.jobOrder;
  state.jobOrder = order;
  if (same || state.firstFarmRender) placeJobs(jobs);
  else FG.Flip.run([...state.jobEls.values()].map((r) => r.el), () => placeJobs(jobs));
}

function placeJobs(jobs) {
  const box = $('#jobs');
  const ids = new Set(jobs.map((j) => j.id));
  for (const [id, rec] of state.jobEls) {
    if (!ids.has(id)) {
      rec.grid.dispose();
      FG.Flip.leave(rec.el);
      state.jobEls.delete(id);
      state.expanded.delete(id);
      state.lastJobStatus.delete(id);
    }
  }
  jobs.forEach((job, index) => {
    let rec = state.jobEls.get(job.id);
    if (!rec) {
      rec = createJobEl(job);
      state.jobEls.set(job.id, rec);
      if (!state.firstFarmRender) {
        rec.el.classList.add('enter');
        setTimeout(() => rec.el.classList.remove('enter'), 1100);
      }
    }
    if (box.children[index] !== rec.el) box.insertBefore(rec.el, box.children[index] || null);
    updateJobEl(rec, job);
  });
  if (!previewBusy && !document.hidden) {
    const oldestFirst = [...jobs].sort((a, b) => state.jobEls.get(a.id).preview.at - state.jobEls.get(b.id).preview.at);
    for (const job of oldestFirst) {
      updatePreview(state.jobEls.get(job.id), job);
      if (previewBusy) break;
    }
  }
  $('#dropHero').hidden = jobs.length > 0;
  if (!jobs.length) {
    if (!state.hero) state.hero = new FG.HeroRender($('#heroCanvas'));
    state.hero.start();
  }
  $('#jobsToolbar').hidden = jobs.length === 0;
  const active = jobs.filter((j) => ['queued', 'rendering', 'paused', 'encoding'].includes(j.status)).length;
  $('#jobsCount').textContent = `${jobs.length} ${jobs.length === 1 ? 'render' : 'renders'}, ${active} active`;
  $('#clearFinishedBtn').hidden = !jobs.some((j) => ['done', 'cancelled'].includes(j.status));
  state.firstFarmRender = false;
}

// ============================================================
// rack (right column) and nodes view
// ============================================================
const NODE_STATUS = {
  idle: 'Ready', rendering: 'Rendering', paused: 'Paused', disabled: 'Not accepting jobs', 'no-engines': 'No render software', offline: 'Offline', starting: 'Starting', 'name-taken': 'Name already used', updating: 'Updating', 'manager-only': 'Runs the farm only',
};

function engineChips(engines) {
  return Object.entries(engines || {}).map(([id, i]) => `<span class="eng-chip eng-${id}" title="${esc(i.path || '')}"><b>${ENGINE_SHORT[id] || id}</b>${esc(i.version || '')}</span>`).join('');
}

function renderRack(workers) {
  const list = $('#rackList');
  const names = new Set(workers.map((w) => w.name));
  for (const [name, rec] of state.unitEls) {
    if (!names.has(name)) {
      if (rec.grid) rec.grid.dispose();
      rec.el.remove();
      state.unitEls.delete(name);
    }
  }
  workers.forEach((w, index) => {
    let rec = state.unitEls.get(w.name);
    if (!rec) {
      rec = { el: h('<div class="unit"><div class="unit-top"><span class="unit-name"></span><span class="unit-state"></span></div><div class="unit-body"></div></div>'), grid: null, key: '' };
      state.unitEls.set(w.name, rec);
    }
    if (list.children[index] !== rec.el) list.insertBefore(rec.el, list.children[index] || null);
    const el = rec.el;
    el.style.setProperty('--node', nodeColor(w.name));
    el.className = `unit ${w.online ? '' : 'offline'} ${w.status === 'rendering' ? 'rendering' : ''}`;
    setHtml($('.unit-name', el), `${esc(w.name)}${w.name === myNodeName() ? '<em>this PC</em>' : ''}`);
    const stEl = $('.unit-state', el);
    stEl.textContent = w.enabled ? (NODE_STATUS[w.status] || w.status) : 'Switched off';
    stEl.className = `unit-state ${w.status}`;
    const body = $('.unit-body', el);
    const cur = w.current;
    const key = `${w.online}|${cur ? cur.jobId + cur.start : ''}|${Object.keys(w.engines || {}).join()}`;
    if (key !== rec.key) {
      rec.key = key;
      if (rec.grid) { rec.grid.dispose(); rec.grid = null; }
      body.innerHTML = `
        ${cur ? `<div class="unit-task"><span>${esc(cur.jobName)}</span><span class="cur-count"></span></div>${cur.start != null ? '<canvas class="mini-grid"></canvas>' : ''}` : ''}
        ${!cur && w.online ? `<div class="unit-engines">${engineChips(w.engines) || '<span class="unit-state">No render software</span>'}</div>` : ''}
        ${w.online && w.sys ? `<div class="unit-bars"><span>CPU</span><div class="bar cpu"><i></i></div><span>RAM</span><div class="bar ram"><i></i></div></div>` : ''}`;
      const c = $('canvas', body);
      if (c) rec.grid = new FG.FrameGridView(c, { mini: true, colorFor: () => nodeColor(w.name) });
    }
    if (cur) {
      const count = $('.cur-count', body);
      if (count) {
        count.textContent = cur.sync && cur.sync.total
          ? `getting files ${Math.floor((cur.sync.done / cur.sync.total) * 100)}%`
          : cur.start != null ? `${cur.start + cur.framesDone}/${cur.end}` : `${cur.framesDone} frames`;
      }
      if (rec.grid) rec.grid.set({ start: cur.start, end: cur.end, status: 'rendering', tasks: [{ id: `${cur.jobId}-${cur.start}`, s: cur.start, e: cur.end, st: 'running', fd: cur.framesDone, w: w.name, seq: 1 }] });
    }
    if (w.sys) {
      const cpu = $('.bar.cpu i', body);
      const ram = $('.bar.ram i', body);
      if (cpu) cpu.style.width = `${w.sys.cpuPct || 0}%`;
      if (ram && w.sys.ramGB) ram.style.width = `${Math.round((1 - w.sys.freeGB / w.sys.ramGB) * 100)}%`;
    }
  });
  const online = workers.filter((w) => w.online).length;
  $('#rackCount').textContent = `${online} of ${workers.length} online`;
  if (!workers.length) list.innerHTML = '<div class="empty-line">No PCs have joined yet.</div>';
  else { const e = $('.empty-line', list); if (e) e.remove(); }
}

function renderNodesView() {
  const workers = (state.farm && state.farm.workers) || [];
  const box = $('#nodesList');
  $('#nodesSub').textContent = `${workers.filter((w) => w.online).length} of ${workers.length} PCs online. Each color is used in the frame grid to show which PC rendered a frame.`;
  if (!workers.length) {
    setHtml(box, '<div class="empty-line">No PCs have joined yet.</div>');
    return;
  }
  const focused = document.activeElement && box.contains(document.activeElement);
  if (focused || box.querySelector(':active')) return;
  const changed = setHtml(box, workers.map((w) => {
    const sys = w.sys || {};
    const cur = w.current;
    return `<div class="node-card ${w.online ? '' : 'offline'}" style="--node:${nodeColor(w.name)}">
      <h3>${esc(w.name)}${w.name === myNodeName() ? '<em>this PC</em>' : ''}</h3>
      <div class="node-meta"><span>${w.enabled ? esc(NODE_STATUS[w.status] || w.status) : 'Switched off'}</span><span>${esc(w.ip || '')}</span><span>${fmtNum(w.framesRendered)} frames rendered</span>${w.version ? `<span>FrameGrid ${esc(w.version)}</span>` : ''}</div>
      ${cur ? `<div class="job-note">Rendering ${esc(cur.jobName)}${cur.start != null ? `, frames ${cur.start}–${cur.end} (${cur.framesDone} done)` : ''}</div>` : ''}
      ${w.message ? `<div class="job-note">${esc(w.message)}</div>` : ''}
      <dl class="node-specs">
        <dt>Software</dt><dd class="chips">${engineChips(w.engines) || 'None found'}</dd>
        <dt>CPU</dt><dd>${esc(sys.cpu || '—')}${sys.cores ? `, ${sys.cores} threads` : ''}${sys.cpuPct != null && w.online ? `, ${sys.cpuPct}% busy` : ''}</dd>
        <dt>GPU</dt><dd>${esc(sys.gpu || '—')}</dd>
        <dt>Memory</dt><dd>${sys.ramGB ? `${sys.ramGB} GB, ${sys.freeGB} GB free` : '—'}</dd>
      </dl>
      <div class="node-actions">
        <label class="switch"><input type="checkbox" data-node="${esc(w.name)}" ${w.enabled ? 'checked' : ''}>Accept render jobs</label>
        ${!w.online ? `<button class="btn ghost small" data-forget="${esc(w.name)}"><i data-icon="trash"></i>Remove</button>` : ''}
      </div>
    </div>`;
  }).join(''));
  if (!changed) return;
  $$('[data-node]', box).forEach((cb) => cb.addEventListener('change', async () => {
    try {
      await api('farm:node', cb.dataset.node, cb.checked ? 'enable' : 'disable');
      toast('info', cb.checked ? `${cb.dataset.node} accepts render jobs again` : `${cb.dataset.node} no longer gets new chunks`, '', 3000);
      refreshState();
    } catch (err) { toast('error', 'Could not change the node', err.message); }
  }));
  $$('[data-forget]', box).forEach((b) => b.addEventListener('click', async () => {
    try { await api('farm:node', b.dataset.forget, 'forget'); refreshState(); } catch (err) { toast('error', 'Could not remove the node', err.message); }
  }));
}

// ============================================================
// new render drawer
// ============================================================
const sub = { file: null, info: null, portable: null, out: null, form: {}, loading: false, error: null, token: 0 };

function openDrawer(file) {
  document.body.classList.add('drawer-open');
  $('#drawer').setAttribute('aria-hidden', 'false');
  if (file) loadProject(file);
  else if (!sub.file) renderPick();
}

function closeDrawer() {
  document.body.classList.remove('drawer-open');
  $('#drawer').setAttribute('aria-hidden', 'true');
}

function resetDrawerHead(engine, title, file) {
  const slug = $('#drawerSlug');
  slug.className = `engine-slug ${engine ? `eng-${engine}` : ''}`;
  slug.textContent = engine ? ENGINE_SHORT[engine] : '?';
  $('#drawerTitle').textContent = title;
  $('#drawerFile').textContent = file ? shortPath(file, 80) : 'Choose a project file to start';
  $('#drawerFile').title = file || '';
}

function renderPick() {
  sub.file = null;
  resetDrawerHead(null, 'New render', '');
  $('#drawerBody').innerHTML = '';
  const pick = h(`<div class="pick-file">
    <div class="hero-buckets" aria-hidden="true"><span></span><span></span><span></span><span></span></div>
    <p>Drop a project anywhere in this window, or choose it here.</p>
    <button class="btn primary"><i data-icon="folder"></i>Choose a project</button>
  </div>`);
  $('button', pick).addEventListener('click', pickProject);
  $('#drawerBody').appendChild(pick);
  $('#submitBtn').disabled = true;
  $('#drawerHint').textContent = 'After Effects (.aep), Blender (.blend), 3ds Max (.max), Unreal (.uproject)';
}

async function loadProject(file) {
  const token = ++sub.token;
  sub.file = file;
  sub.loading = true;
  resetDrawerHead(null, basename(file), file);
  $('#drawerBody').innerHTML = `<div class="inspecting"><span class="mini-bucket"></span>Reading ${esc(basename(file))}…</div>`;
  $('#submitBtn').disabled = true;
  try {
    const res = await api('project:inspect', file);
    if (token !== sub.token) return;
    sub.loading = false;
    if (!res.info.engine) {
      $('#drawerBody').innerHTML = `<div class="share-note warn"><i data-icon="alert"></i><div>${esc(res.info.error || 'FrameGrid cannot render this file type.')}</div></div>`;
      hydrateIcons($('#drawerBody'));
      return;
    }
    sub.info = res.info;
    sub.files = res.files;
    sub.portable = res.portable;
    sub.out = res.output.portable;
    sub.form = defaultsFor(res);
    buildForm();
  } catch (err) {
    if (token !== sub.token) return;
    $('#drawerBody').innerHTML = `<div class="share-note warn"><i data-icon="alert"></i><div>Could not read the project: ${esc(err.message)}</div></div>`;
    hydrateIcons($('#drawerBody'));
  }
}

const BLENDER_FORMAT = { PNG: 'png', JPEG: 'jpg', OPEN_EXR: 'exr', OPEN_EXR_MULTILAYER: 'exr_multi', TIFF: 'tif' };

function defaultsFor(res) {
  const info = res.info;
  const base = basename(res.file).replace(/\.[^.]+$/, '');
  const f = {
    engine: info.engine, name: base, start: '', end: '', format: 'png',
    outDir: res.output.dir, prefix: res.output.prefix, encode: false, fps: 30,
    nodes: 'all', picked: [], chunk: '', priority: 0, retries: 2, anyPc: false,
  };
  if (info.engine === 'blender') {
    const scenes = info.scenes || [];
    const sc = scenes.find((s) => s.name === info.active) || scenes[0];
    Object.assign(f, { scene: sc ? sc.name : '', camera: '', percent: 100, device: 'file', factoryStartup: false });
    if (sc) {
      Object.assign(f, { start: sc.start, end: sc.end, fps: Math.round(sc.fps) || 30 });
      f.format = sc.isMovie ? 'png' : (BLENDER_FORMAT[sc.format] || 'scene');
    }
    if (scenes.length > 1 && sc) f.name = `${base} (${sc.name})`;
  } else if (info.engine === 'aftereffects') {
    const c = (info.comps || [])[0];
    Object.assign(f, { comp: c ? c.name : '', continueOnMissing: false, omTemplate: '', customExt: 'png' });
    if (c && c.workStart != null) Object.assign(f, { start: c.workStart, end: c.workEnd, fps: Math.round(c.fps) || 30 });
    if (f.comp) f.name = `${base} (${f.comp})`;
  } else if (info.engine === 'max') {
    Object.assign(f, { camera: '', width: '', height: '' });
  } else if (info.engine === 'unreal') {
    Object.assign(f, { map: (info.maps || [])[0] || '', sequence: (info.sequences || [])[0] || '', preset: '', width: '', height: '' });
    if (f.sequence) f.name = `${base} (${basename(f.sequence.split('.')[0])})`;
  }
  // Farm Sync is the default unless the project and output are already in a shared folder.
  const shared = res.portable && res.portable.shared && res.output.portable && res.output.portable.shared;
  f.transfer = shared ? 'direct' : 'sync';
  return f;
}

function field(label, inner, { hint = '', wide = false } = {}) {
  return `<div class="field ${wide ? 'wide' : ''}"><label>${esc(label)}</label>${inner}${hint ? `<small>${hint}</small>` : ''}</div>`;
}
function input(k, value, attrs = '') {
  return `<input type="text" data-k="${k}" value="${esc(value ?? '')}" ${attrs}>`;
}
function num(k, value, attrs = '') {
  return `<input type="number" data-k="${k}" value="${esc(value ?? '')}" ${attrs}>`;
}
function select(k, value, options) {
  return `<select data-k="${k}">${options.map(([v, l]) => `<option value="${esc(v)}" ${String(v) === String(value) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
}
function datalist(k, value, options, placeholder = '') {
  const id = `dl-${k}`;
  return `<input type="text" data-k="${k}" value="${esc(value ?? '')}" list="${id}" placeholder="${esc(placeholder)}"><datalist id="${id}">${options.map((o) => `<option value="${esc(o)}"></option>`).join('')}</datalist>`;
}
function toggle(k, checked, label) {
  return `<label class="switch"><input type="checkbox" data-k="${k}" ${checked ? 'checked' : ''}>${esc(label)}</label>`;
}

function engineSection() {
  const f = sub.form;
  const info = sub.info;
  const formats = formatsFor(f.engine).map((x) => [x.id, x.label]);
  if (f.engine === 'blender') {
    const scenes = info.scenes || [];
    const sc = scenes.find((s) => s.name === f.scene);
    const cams = sc ? sc.cameras || [] : [];
    return `<div class="form-grid">
      ${scenes.length ? field('Scene', select('scene', f.scene, scenes.map((s) => [s.name, `${s.name}  (${s.start}–${s.end})`]))) : field('Scene', input('scene', f.scene, 'placeholder="Active scene"'))}
      ${field('Camera', cams.length ? select('camera', f.camera, [['', sc && sc.camera ? `Scene camera (${sc.camera})` : 'Scene camera'], ...cams.map((c) => [c, c])]) : input('camera', f.camera, 'placeholder="Scene camera"'))}
      ${field('Image format', select('format', f.format, formats), { hint: sc && sc.isMovie ? 'The scene is set to a video format. Video can\'t be split across PCs, so frames are saved as images instead.' : '' })}
      ${field('Resolution', `<div class="input-row">${num('percent', f.percent, 'min="1" max="400" style="max-width:90px"')}<span style="color:var(--muted)">% ${sc && sc.width ? `of ${sc.width}×${sc.height}` : ''}</span></div>`)}
    </div>
    ${info.warning ? `<div class="share-note warn"><i data-icon="alert"></i><div>${esc(info.warning)}</div></div>` : ''}`;
  }
  if (f.engine === 'aftereffects') {
    const comps = info.comps || [];
    const cur = comps.find((c) => c.name === f.comp);
    let hint = comps.length ? `${comps.length} compositions in the project` : (info.warning ? esc(info.warning) : '');
    if (cur && cur.frames) {
      hint = `${cur.width}×${cur.height}, ${cur.fps} fps. Frames: <button type="button" class="link-btn ${String(f.start) === String(cur.workStart) && String(f.end) === String(cur.workEnd) ? 'on' : ''}" data-range="work">work area ${cur.workStart}–${cur.workEnd}</button> <button type="button" class="link-btn ${String(f.start) === String(cur.start) && String(f.end) === String(cur.end) ? 'on' : ''}" data-range="comp">whole comp ${cur.start}–${cur.end}</button>`;
    }
    return `<div class="form-grid">
      ${field('Composition', datalist('comp', f.comp, comps.map((c) => c.name), 'Render queue item 1'), { hint, wide: true })}
      ${field('Output format', select('format', f.format, formats), { hint: f.format === 'custom' ? 'Every PC needs a template with this name in its After Effects.' : 'No templates to prepare: each PC uses what its After Effects has and converts the rest.' })}
      ${f.format === 'custom' ? field('Output module template', input('omTemplate', f.omTemplate, 'placeholder="Exact template name"')) : `<div></div>`}
    </div>`;
  }
  if (f.engine === 'max') {
    return `<div class="form-grid">
      ${field('Camera', input('camera', f.camera, 'placeholder="Active view"'))}
      ${field('Image format', select('format', f.format, formats))}
      ${field('Width', num('width', f.width, 'placeholder="From scene"'))}
      ${field('Height', num('height', f.height, 'placeholder="From scene"'))}
    </div>`;
  }
  if (f.engine === 'unreal') {
    return `<div class="form-grid">
      ${field('Map', datalist('map', f.map, info.maps || [], '/Game/Maps/Main.Main'), { wide: true })}
      ${field('Level sequence', datalist('sequence', f.sequence, info.sequences || [], '/Game/Cinematics/Shot.Shot'), { wide: true })}
      ${field('Movie Render Queue preset', datalist('preset', f.preset, info.presets || [], 'Optional'), { hint: 'Leave empty to use the default settings.', wide: true })}
      ${field('Image format', select('format', f.format, formats))}
      ${field('Resolution', `<div class="input-row">${num('width', f.width, 'placeholder="Width"')}${num('height', f.height, 'placeholder="Height"')}</div>`)}
    </div>
    ${info.warning ? `<div class="share-note warn"><i data-icon="alert"></i><div>${esc(info.warning)}</div></div>` : ''}`;
  }
  return '';
}

function currentFormat() {
  return formatsFor(sub.form.engine).find((x) => x.id === sub.form.format) || { kind: 'sequence', ext: 'png' };
}

function sharingState() {
  const projectShared = !!(sub.portable && sub.portable.shared);
  const outputShared = !!(sub.out && sub.out.shared);
  const localOnly = sub.form.transfer !== 'sync' && !(projectShared && outputShared) && !sub.form.anyPc;
  return { projectShared, outputShared, localOnly };
}

function targetNodes() {
  const f = sub.form;
  const capable = capableNodes(f.engine);
  const { localOnly } = sharingState();
  if (localOnly) return capable.filter((w) => w.name === myNodeName());
  if (f.nodes === 'pick') return capable.filter((w) => f.picked.includes(w.name));
  return capable;
}

function farmSection() {
  const f = sub.form;
  const capable = capableNodes(f.engine);
  const all = ((state.farm && state.farm.workers) || []).filter((w) => w.online);
  const { localOnly } = sharingState();
  return `
    <div class="field">
      <span class="field-label">Which PCs render</span>
      <div class="segmented" data-seg="nodes">
        <button type="button" data-v="all" class="${f.nodes === 'all' ? 'on' : ''}" ${localOnly ? 'disabled' : ''}>Every PC with ${ENGINE_LABEL[f.engine]}</button>
        <button type="button" data-v="pick" class="${f.nodes === 'pick' ? 'on' : ''}" ${localOnly ? 'disabled' : ''}>Choose PCs</button>
      </div>
      ${f.nodes === 'pick' && !localOnly ? `<div class="node-picks" style="margin-top:8px">${all.map((w) => {
        const ok = !!(w.engines && w.engines[f.engine]);
        return `<button type="button" class="node-pick ${f.picked.includes(w.name) ? 'on' : ''}" data-pick="${esc(w.name)}" style="--node:${nodeColor(w.name)}" ${ok ? '' : 'disabled title="No ' + ENGINE_LABEL[f.engine] + ' on this PC"'}><i></i>${esc(w.name)}</button>`;
      }).join('')}</div>` : ''}
      <small id="noCapable" ${capable.length ? 'hidden' : ''}>No online PC has ${ENGINE_LABEL[f.engine]} yet. The render waits in the queue until one joins.</small>
    </div>
    <div class="split-preview" id="splitPreview"></div>`;
}

function firstFileName() {
  const f = sub.form;
  const fmt = currentFormat();
  const ext = fmt.ext || '…';
  if (fmt.kind === 'movie') return `${(f.prefix || 'render').replace(/[_.\-\s]+$/, '')}.${ext}`;
  return `${f.prefix}${String(Math.max(0, toInt(f.start) ?? 1)).padStart(5, '0')}.${ext}`;
}

function outputSection() {
  const f = sub.form;
  const example = firstFileName();
  return `<div class="form-grid">
    ${field('Output folder', `<div class="input-row"><input type="text" class="path-input" data-k="outDir" value="${esc(f.outDir)}"><button type="button" class="btn small" id="browseOut"><i data-icon="folder"></i>Browse</button></div>`, { wide: true })}
    ${field('File names start with', input('prefix', f.prefix), { hint: `First file: <span id="firstFile">${esc(example)}</span>` })}
    ${field('Frames', `<div class="input-row">${num('start', f.start, `placeholder="${f.engine === 'blender' ? 'First' : 'From project'}"`)}<span style="color:var(--muted)">to</span>${num('end', f.end, `placeholder="${f.engine === 'blender' ? 'Last' : 'From project'}"`)}</div>`, { hint: f.start === '' && f.end === '' ? 'Empty uses the project\'s own range and renders on one PC.' : '' })}
  </div>`;
}

function sharingNote() {
  const { projectShared, outputShared } = sharingState();
  const p = sub.portable || {};
  const o = sub.out || {};
  if (projectShared && outputShared) {
    const conv = [p.converted ? `Other PCs open the project as <b>${esc(p.path)}</b>` : '', o.converted ? `and save frames to <b>${esc(o.path)}</b>` : ''].filter(Boolean).join(' ');
    return `<div class="share-note ok"><i data-icon="share"></i><div>${conv || 'The project and output folder are on the network, so every PC can reach them.'}</div></div>`;
  }
  const what = !projectShared && !outputShared ? 'The project and the output folder are' : !projectShared ? 'The project is' : 'The output folder is';
  return `<div class="share-note warn"><i data-icon="alert"></i><div>${what} only on this PC, so this render stays on <b>${esc(myNodeName())}</b>. To use the whole farm, put the project in a shared folder (right-click the folder → Properties → Sharing) and drop it again.
    <div>${toggle('anyPc', sub.form.anyPc, 'Every PC can reach this path (same drive letter on all PCs)')}</div></div></div>`;
}

function filesSection() {
  const f = sub.form;
  const files = sub.files;
  const seg = `<div class="segmented" data-seg="transfer">
      <button type="button" data-v="sync" class="${f.transfer === 'sync' ? 'on' : ''}">Send them to the render PCs</button>
      <button type="button" data-v="direct" class="${f.transfer !== 'sync' ? 'on' : ''}">They are in a shared folder</button>
    </div>`;
  if (f.transfer !== 'sync') return seg + sharingNote();
  const others = files ? files.count - 1 : 0;
  const what = files ? `${esc(basename(sub.file))}${others > 0 ? ` and ${fmtNum(others)} file${others === 1 ? '' : 's'} it uses` : ''} (${fmtBytes(files.bytes)})` : esc(basename(sub.file));
  let html = `${seg}<div class="share-note ok"><i data-icon="share"></i><div><b>${what}</b> go to the render PCs over the network. No shared folder needed. Each PC keeps a copy, so files that did not change are never sent twice. The frames come back to the output folder on this PC, so keep FrameGrid running here until the render is done.</div></div>`;
  if (files && files.problem) {
    html += `<div class="share-note warn"><i data-icon="alert"></i><div>FrameGrid could not read which files this project uses (${esc(files.problem)}), so it only sends the project file itself. If it uses footage or textures, choose “They are in a shared folder” instead.</div></div>`;
  }
  if (files && files.partial) {
    html += `<div class="share-note warn"><i data-icon="alert"></i><div>Blender is not installed on this PC, so FrameGrid can't see which textures the .blend uses and only sends the .blend itself. Pack the textures into it first (File → External Data → Pack Resources).</div></div>`;
  }
  if (files && files.relinkedCount) {
    const n = files.relinkedCount;
    const one = n === 1;
    const shown = files.relinked.slice(0, 6);
    html += `<div class="share-note ok"><i data-icon="check"></i><div>${n} file${one ? ' was' : 's were'} not where the project says. FrameGrid found ${one ? 'it' : 'them'} and sends ${one ? 'it' : 'them'} from there:
      <ul class="file-found">${shown.map((r) => `<li><b>${esc(basename(r.path))}</b><span title="${esc(r.at)}">${r.host ? `on ${esc(r.host)}, ` : ''}${esc(shortPath(r.at, 62))}</span></li>`).join('')}</ul>${n > shown.length ? `<div class="note-more">and ${fmtNum(n - shown.length)} more</div>` : ''}</div></div>`;
  }
  if (files && files.missingCount) {
    const n = files.missingCount;
    const one = n === 1;
    html += `<div class="share-note warn"><i data-icon="alert"></i><div>${n} file${one ? '' : 's'} the project uses ${one ? 'is' : 'are'} not on this PC or on any other farm PC, so ${one ? 'it' : 'they'} can't be sent:
      <ul class="file-miss">${files.missing.slice(0, 5).map((m) => `<li>${esc(m)}</li>`).join('')}</ul>${n > 5 ? `<div class="note-more">and ${fmtNum(n - 5)} more</div>` : ''}
      <div class="note-actions"><button type="button" class="btn small" id="findFiles"><i data-icon="folder"></i>Find ${one ? 'it' : 'them'}…</button><span>Pick the folder ${one ? 'it is' : 'they are'} in. FrameGrid remembers it for next time.</span></div></div></div>`;
  }
  if (files && files.list && files.list.length > 1) {
    html += `<details class="more file-list"><summary>Show the ${fmtNum(files.count)} files</summary><div>${files.list.map((x) => `<div><span title="${esc(x.host ? `on ${x.host}` : x.at || x.path)}">${esc(x.path)}</span><b>${fmtBytes(x.size)}</b></div>`).join('')}${files.count > files.list.length ? `<div><span>and ${fmtNum(files.count - files.list.length)} more</span></div>` : ''}</div></details>`;
  }
  return html;
}

/** "Find them…": look for the missing files in a folder the user picks (remembered for next time). */
async function findMissingFiles(btn) {
  const file = sub.file;
  const before = sub.files ? sub.files.missingCount : 0;
  const folder = await api('dialog:folder', dirname(file), 'Choose the folder the missing files are in').catch(() => null);
  if (!folder) return;
  btn.disabled = true;
  btn.lastChild.textContent = 'Looking…';
  try {
    const files = await api('project:locate', file, folder);
    if (sub.file !== file) return;
    sub.files = files;
    const found = before - files.missingCount;
    if (found > 0) toast('ok', `Found ${found} of ${before} file${before === 1 ? '' : 's'}`, files.missingCount ? `${files.missingCount} still missing.` : 'Everything the project uses can be sent now.');
    else toast('warn', 'Not in that folder', `None of the missing files are in ${shortPath(folder, 50)} or the folders inside it.`);
    buildForm();
  } catch (err) {
    toast('err', 'Could not look for the files', err.message);
    btn.disabled = false;
  }
}

function buildForm() {
  const f = sub.form;
  resetDrawerHead(f.engine, f.name, sub.file);
  const fmt = currentFormat();
  $('#drawerBody').innerHTML = `
    <div class="form-block">${field('Render name', input('name', f.name))}</div>
    <div class="form-block"><h3>${ENGINE_LABEL[f.engine]}</h3>${engineSection()}</div>
    <div class="form-block"><h3>Frames and output</h3>${outputSection()}</div>
    <div class="form-block"><h3>Project files</h3>${filesSection()}</div>
    <div class="form-block"><h3>Farm</h3>${farmSection()}</div>
    <details class="more"><summary>More options</summary><div class="form-grid three">
      ${field('Frames per chunk', num('chunk', f.chunk, 'min="1" placeholder="Automatic"'), { hint: 'Smaller chunks share work more evenly.' })}
      ${field('Priority', select('priority', f.priority, [[1, 'High'], [0, 'Normal'], [-1, 'Low']]))}
      ${field('Retries per chunk', num('retries', f.retries, 'min="0" max="10"'))}
      ${f.engine === 'blender' ? field('Render device', select('device', f.device, [['file', 'As saved in the file'], ['CPU', 'CPU'], ['CUDA', 'NVIDIA CUDA'], ['OPTIX', 'NVIDIA OptiX'], ['HIP', 'AMD HIP'], ['ONEAPI', 'Intel oneAPI']])) : ''}
      ${f.engine === 'blender' ? `<div class="field wide">${toggle('factoryStartup', f.factoryStartup, 'Render without my add-ons (use if add-on errors break the render)')}</div>` : ''}
      ${f.engine === 'aftereffects' ? `<div class="field wide">${toggle('continueOnMissing', f.continueOnMissing, 'Keep rendering when footage is missing')}</div>` : ''}
      ${fmt.kind !== 'movie' && state.status && state.status.ffmpeg ? `<div class="field wide">${toggle('encode', f.encode, 'Make an MP4 from the frames when the render is done')}</div>${f.encode ? field('MP4 frame rate', num('fps', f.fps, 'min="1" max="240"')) : ''}` : ''}
    </div></details>`;
  hydrateIcons($('#drawerBody'));
  wireForm();
  updateSummary();
}

function wireForm() {
  const body = $('#drawerBody');
  const rebuildKeys = new Set(['scene', 'format', 'anyPc', 'encode', 'comp']);
  const onChange = (e) => {
    const k = e.target.dataset.k;
    if (!k) return;
    const v = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    sub.form[k] = v;
    if (k === 'name') $('#drawerTitle').textContent = v || 'New render';
    if (k === 'scene') {
      const sc = (sub.info.scenes || []).find((s) => s.name === v);
      if (sc) Object.assign(sub.form, { start: sc.start, end: sc.end, camera: '', fps: Math.round(sc.fps) || sub.form.fps, name: `${basename(sub.file).replace(/\.[^.]+$/, '')} (${sc.name})` });
    }
    if (k === 'comp' && v) {
      sub.form.name = `${basename(sub.file).replace(/\.[^.]+$/, '')} (${v})`;
      const c = (sub.info.comps || []).find((x) => x.name === v);
      if (c && c.workStart != null && e.type === 'change') Object.assign(sub.form, { start: c.workStart, end: c.workEnd, fps: Math.round(c.fps) || sub.form.fps });
    }
    if (k === 'outDir') refreshOutputSharing();
    if (rebuildKeys.has(k) && e.type === 'change') buildForm();
    else updateSummary();
  };
  body.addEventListener('input', onChange);
  body.addEventListener('change', onChange);
  $$('[data-seg="transfer"] button', body).forEach((b) => b.addEventListener('click', () => {
    sub.form.transfer = b.dataset.v;
    buildForm();
  }));
  const findBtn = $('#findFiles', body);
  if (findBtn) findBtn.addEventListener('click', () => findMissingFiles(findBtn));
  $$('[data-range]', body).forEach((b) => b.addEventListener('click', () => {
    const c = (sub.info.comps || []).find((x) => x.name === sub.form.comp);
    if (!c) return;
    Object.assign(sub.form, b.dataset.range === 'work' ? { start: c.workStart, end: c.workEnd } : { start: c.start, end: c.end });
    buildForm();
  }));
  $$('[data-seg="nodes"] button', body).forEach((b) => b.addEventListener('click', () => {
    sub.form.nodes = b.dataset.v;
    if (b.dataset.v === 'pick' && !sub.form.picked.length) sub.form.picked = capableNodes(sub.form.engine).map((w) => w.name);
    buildForm();
  }));
  $$('[data-pick]', body).forEach((b) => b.addEventListener('click', () => {
    const name = b.dataset.pick;
    const list = sub.form.picked;
    if (list.includes(name)) list.splice(list.indexOf(name), 1);
    else list.push(name);
    b.classList.toggle('on', list.includes(name));
    updateSummary();
  }));
  const browse = $('#browseOut', body);
  if (browse) browse.addEventListener('click', async () => {
    const dir = await api('dialog:folder', sub.form.outDir).catch(() => null);
    if (!dir) return;
    sub.form.outDir = dir;
    $('[data-k="outDir"]', body).value = dir;
    await refreshOutputSharing();
    buildForm();
  });
}

let shareTimer = null;
function refreshOutputSharing() {
  clearTimeout(shareTimer);
  return new Promise((resolve) => {
    shareTimer = setTimeout(async () => {
      try {
        sub.out = await api('path:portable', sub.form.outDir);
      } catch { /* keep previous */ }
      resolve();
    }, 350);
  });
}

function autoChunk(total, nodes, engine) {
  const minChunk = { aftereffects: 10, blender: 1, max: 2, unreal: 20 }[engine] || 1;
  const per = engine === 'blender' ? 4 : 3;
  return Math.min(total, Math.max(minChunk, Math.min(250, Math.ceil(total / (Math.max(1, nodes) * per)))));
}

function updateSummary() {
  const f = sub.form;
  const fmt = currentFormat();
  const targets = targetNodes();
  const start = toInt(f.start);
  const end = toInt(f.end);
  const box = $('#splitPreview');
  let hint = '';
  let valid = true;
  if ((start == null) !== (end == null) || (start != null && start > end)) {
    valid = false;
    hint = 'Enter both the first and last frame, or leave both empty.';
  }
  if (f.engine === 'unreal' && (!f.map || !f.sequence)) { valid = false; hint = 'Choose a map and a level sequence.'; }
  if (f.engine === 'aftereffects' && f.format === 'custom' && !String(f.omTemplate || '').trim()) { valid = false; hint = 'Type the name of your output module template.'; }
  if (!f.outDir) { valid = false; hint = 'Choose an output folder.'; }
  if (/[<>:"/\\|?*]/.test(f.prefix) || String(f.prefix).startsWith('.')) { valid = false; hint = 'File names cannot start with a dot or contain < > : " / \\ | ? *'; }
  if ($('#firstFile')) $('#firstFile').textContent = firstFileName();

  if (box) {
    if (start != null && end != null && start <= end && fmt.kind !== 'movie') {
      const total = end - start + 1;
      const chunk = toInt(f.chunk) || autoChunk(total, targets.length, f.engine);
      const count = Math.ceil(total / chunk);
      const shown = Math.min(count, 96);
      const colors = targets.length ? targets.map((w) => nodeColor(w.name)) : ['#5a667b'];
      let bars = '';
      for (let i = 0; i < shown; i += 1) bars += `<span style="--node:${colors[i % colors.length]};animation-delay:${Math.min(i * 12, 500)}ms"></span>`;
      const pcs = targets.length === 1 ? targets[0].name : `${targets.length} PCs`;
      box.innerHTML = `<div class="split-bar">${bars}</div><div class="split-text">${fmtNum(total)} frames in ${count} ${count === 1 ? 'chunk' : 'chunks'} of ${chunk === total ? 'all' : `up to ${chunk}`} frames${targets.length ? `, shared by ${esc(pcs)}` : ''}.</div>`;
    } else if (fmt.kind === 'movie') {
      box.innerHTML = '<div class="split-text">Video files can\'t be split, so one PC renders the whole range. For the farm, pick an image format.</div>';
    } else {
      box.innerHTML = '<div class="split-text">The project\'s own frame range renders as one chunk on one PC. Enter a frame range to split it across the farm.</div>';
    }
  }

  const noCap = $('#noCapable');
  if (noCap) noCap.hidden = capableNodes(f.engine).length > 0;
  const btn = $('#submitBtn');
  btn.disabled = !valid || sub.loading;
  const n = targets.length;
  $('span', btn).textContent = n > 1 && fmt.kind !== 'movie' && start != null ? `Render on ${n} PCs` : n === 1 && targets[0].name === myNodeName() ? 'Render on this PC' : n === 1 ? `Render on ${targets[0].name}` : 'Add to queue';
  $('#drawerHint').textContent = hint || (n ? '' : `Waits until a PC with ${ENGINE_LABEL[f.engine]} is online.`);
}

function buildPayload() {
  const f = sub.form;
  const fmt = currentFormat();
  const { localOnly } = sharingState();
  const params = {};
  if (f.engine === 'blender') Object.assign(params, { scene: f.scene, camera: f.camera, percent: Number(f.percent) || 100, device: f.device, factoryStartup: !!f.factoryStartup, fps: Number(f.fps) || 30 });
  if (f.engine === 'aftereffects') Object.assign(params, { comp: String(f.comp || '').trim(), continueOnMissing: !!f.continueOnMissing, omTemplate: f.omTemplate, customExt: f.customExt, fps: Number(f.fps) || 30 });
  if (f.engine === 'max') Object.assign(params, { camera: f.camera, width: toInt(f.width), height: toInt(f.height), fps: Number(f.fps) || 30 });
  if (f.engine === 'unreal') Object.assign(params, { map: f.map, sequence: f.sequence, preset: f.preset, width: toInt(f.width), height: toInt(f.height), fps: Number(f.fps) || 30 });
  let assigned = [];
  const notes = [];
  if (localOnly) {
    assigned = [myNodeName()];
    notes.push(`Renders on ${myNodeName()} only, because the files are not in a shared folder.`);
  } else if (f.nodes === 'pick') {
    assigned = [...f.picked];
  }
  const sync = f.transfer === 'sync';
  const outDir = !sync && sub.out && sub.out.shared && sub.out.converted ? sub.out.path : f.outDir;
  return {
    engine: f.engine,
    project: !sync && sub.portable && sub.portable.shared ? sub.portable.path : sub.file,
    transfer: sync ? 'sync' : 'direct',
    name: f.name || basename(sub.file),
    start: toInt(f.start),
    end: toInt(f.end),
    kind: fmt.kind,
    format: fmt.id,
    ext: fmt.ext,
    output: { dir: outDir, prefix: f.prefix, pad: 5 },
    params,
    chunk: toInt(f.chunk) || 0,
    priority: Number(f.priority) || 0,
    maxRetries: toInt(f.retries) ?? 2,
    assigned,
    encode: { enabled: !!f.encode && fmt.kind !== 'movie', fps: Number(f.fps) || 30 },
    notes,
  };
}

async function submit() {
  const btn = $('#submitBtn');
  btn.disabled = true;
  try {
    const job = await api('farm:submit', buildPayload());
    state.newJobIds.add(job.id);
    closeDrawer();
    setView('queue');
    toast('success', 'Render queued', `${job.name}: ${job.tasks.length} ${job.tasks.length === 1 ? 'chunk' : 'chunks'}`);
    sub.file = null;
    setTimeout(renderPick, 600);
    refreshState();
  } catch (err) {
    toast('error', 'Could not queue the render', err.message, 8000);
    btn.disabled = false;
  }
}

// ============================================================
// settings
// ============================================================
/** What the settings page shows. While this stays the same the page is left alone. */
function settingsKey(st) {
  const u = st.update || {};
  return JSON.stringify([st.settings, st.installs, st.isManager, st.ffmpeg, st.ips, st.hostname, needsToken(u), u.hasToken]);
}

/** Only a private repository needs an access token. */
function needsToken(u) {
  return !!u.hasToken || !!(u.problem && u.problem.code === 'no-access');
}

function renderSettings() {
  const st = state.status;
  if (!st || !st.settings) return;
  const s = st.settings;
  const installs = st.installs || {};
  const form = $('#settingsForm');
  const engines = Object.keys(ENGINE_LABEL).map((id) => {
    const list = installs[id] || [];
    const custom = (s.enginePaths || {})[id] || '';
    return `<div class="engine-row">
      <div class="engine-slug eng-${id}">${ENGINE_SHORT[id]}</div>
      <div class="field">
        <label>${ENGINE_LABEL[id]}</label>
        ${list.length ? `<span class="found">Found ${esc(list[0].version)}: ${esc(list[0].path)}${list.length > 1 ? ` (and ${list.length - 1} more)` : ''}</span>` : '<span class="missing">Not found on this PC</span>'}
        <div class="input-row"><input type="text" class="path-input" data-engine="${id}" value="${esc(custom)}" placeholder="Use a different version: path to ${{ aftereffects: 'aerender.exe', blender: 'blender.exe', max: '3dsmaxcmd.exe', unreal: 'UnrealEditor-Cmd.exe' }[id]}"><button type="button" class="btn small" data-browse-engine="${id}">Browse</button></div>
        ${id === 'aftereffects' && list.length ? '<div><button type="button" class="btn ghost small" id="aeTemplates"><i data-icon="retry"></i>Set up output templates now</button></div>' : ''}
      </div>
    </div>`;
  }).join('');
  const maps = (s.pathMaps || []).map((m, i) => `<div class="map-row" data-map="${i}">
      <input type="text" class="path-input" data-map-from value="${esc(m.from)}" placeholder="\\\\MAIN-PC\\Projects">
      <span class="arrow">→</span>
      <input type="text" class="path-input" data-map-to value="${esc(m.to)}" placeholder="P:\\">
      <button type="button" class="icon-btn danger" data-map-del="${i}" aria-label="Remove"><i data-icon="x"></i></button>
    </div>`).join('');
  const u = st.update || {};
  form.innerHTML = `
    <section class="set-group">
      <h2>Updates</h2>
      <div id="updateBox"></div>
      <div class="toggles" style="margin-top:12px">${settingToggle('autoUpdate', s.autoUpdate !== false, 'Update by itself when this PC is not rendering')}</div>
      ${needsToken(u) ? `<div class="set-grid" style="margin-top:12px">${field('GitHub access token', `<div class="input-row"><input type="password" id="updateToken" autocomplete="off" placeholder="${u.hasToken ? 'Saved on this PC' : 'github_pat_…'}"><button type="button" class="btn small" id="saveToken">Save token</button>${u.hasToken ? '<button type="button" class="btn ghost small" id="removeToken">Remove</button>' : ''}</div>`, { wide: true, hint: `Needed because ${esc(u.repo)} is private. Make a fine-grained token on GitHub for only this repository, with read-only access to Contents. It is stored encrypted on this PC.` })}</div>` : ''}
    </section>
    <section class="set-group">
      <h2>This PC</h2>
      <p>Automatic is right for almost every farm: the first PC that opens FrameGrid runs the farm, every other PC joins it.</p>
      <div class="set-grid">
        ${field('Role', `<div class="segmented" data-seg="role">${[['auto', 'Automatic'], ['manager', 'Run the farm'], ['node', 'Only render']].map(([v, l]) => `<button type="button" data-v="${v}" class="${s.role === v ? 'on' : ''}">${l}</button>`).join('')}</div>`, { hint: st.isManager ? 'Right now this PC runs the farm.' : 'Right now this PC renders for another PC.' })}
        ${field('Name on the farm', `<input type="text" name="workerName" value="${esc(s.workerName)}" placeholder="${esc(st.hostname)}">`)}
        <div class="toggles wide">
          ${settingToggle('renderLocally', s.renderLocally, 'Render on this PC too when it runs the farm')}
          ${settingToggle('nodeEnabled', s.nodeEnabled, 'Accept render jobs on this PC')}
          ${settingToggle('explorerMenu', s.explorerMenu, 'Show “Render with FrameGrid” when right-clicking project files')}
          ${settingToggle('startWithWindows', s.startWithWindows, 'Start FrameGrid with Windows (in the tray)')}
          ${settingToggle('minimizeToTray', s.minimizeToTray, 'Keep rendering in the tray when the window is closed')}
          ${settingToggle('reduceMotion', s.reduceMotion, 'Reduce animations')}
        </div>
      </div>
    </section>
    <section class="set-group">
      <h2>Farm</h2>
      <p>PCs only join farms with the same name and password. Leave the manager address empty to find it automatically.</p>
      <div class="set-grid">
        ${field('Farm name', `<input type="text" name="farmName" value="${esc(s.farmName)}">`)}
        ${field('Farm password', `<input type="password" name="token" value="${esc(s.token)}" placeholder="No password">`)}
        ${field('Manager address', `<input type="text" name="managerUrl" value="${esc(s.managerUrl)}" placeholder="Find automatically">`, { hint: 'Only needed when automatic discovery is blocked, e.g. over VPN.' })}
        ${field('Port', `<input type="number" name="port" value="${esc(s.port)}">`, { hint: `Discovery uses UDP 47801. This PC: ${esc((st.ips || []).join(', '))}` })}
      </div>
    </section>
    <section class="set-group">
      <h2>Render software</h2>
      <p>FrameGrid finds installed versions by itself. Set a path only to use a different version.</p>
      ${engines}
      <div class="set-grid" style="margin-top:14px">${field('Stop a render that hangs after', `<div class="input-row"><input type="number" name="stallMinutes" min="0" max="10080" value="${esc(s.stallMinutes)}" style="max-width:110px"><span style="color:var(--muted)">minutes without output or a new frame</span></div>`, { hint: 'The chunk is then tried again. Use 0 to never stop it. Set it higher if a single frame can take longer than this.' })}</div>
      <div style="margin-top:12px"><button type="button" class="btn small" id="rescanBtn"><i data-icon="retry"></i>Scan again</button></div>
    </section>
    <section class="set-group">
      <h2>Different drive letters</h2>
      <p>If this PC reaches the shared projects under another path than the PC that submitted them, map one to the other here.</p>
      <div id="mapRows">${maps}</div>
      <button type="button" class="btn small" id="addMap"><i data-icon="plus"></i>Add a mapping</button>
    </section>
    <section class="set-group">
      <h2>Sending project files</h2>
      <p>When a project is not in a shared folder, FrameGrid sends it to the render PCs and keeps a copy on each of them. Copies that are not used for two weeks are removed.</p>
      <div class="set-grid">
        ${field('Copies are kept in', `<input type="text" class="path-input" name="cacheDir" value="${esc(s.cacheDir)}" placeholder="Default (in your AppData folder)">`, { hint: 'Pick a big, fast drive if C: is small.' })}
        <div class="field"><label>Space used on this PC</label><div class="input-row"><b id="cacheSize">…</b><button type="button" class="btn small" id="clearCache"><i data-icon="trash"></i>Clear copies</button></div></div>
        ${field('Look here for files that moved', `<textarea name="searchDirs" rows="3" spellcheck="false" placeholder="One folder per line">${esc((s.searchDirs || []).join('\n'))}</textarea>`, { wide: true, hint: 'When a project names a file that is not there, FrameGrid looks next to the project, on the other drives, in these folders, and on the other farm PCs.' })}
      </div>
      <div class="toggles">${settingToggle('shareOnRequest', s.shareOnRequest !== false, 'Other farm PCs may get files from this PC when their project needs them (pictures, video, sound, 3D and project files only)')}</div>
    </section>
    <section class="set-group">
      <h2>Video and files</h2>
      <div class="set-grid">
        ${field('ffmpeg', `<input type="text" class="path-input" name="ffmpegPath" value="${esc(s.ffmpegPath)}" placeholder="${st.ffmpeg ? 'Built-in ffmpeg' : 'Path to ffmpeg.exe'}">`, { hint: st.ffmpeg ? 'Used to make MP4s from finished frames.' : 'Not found. MP4s can\'t be made until a path is set.' })}
        <div class="toggles">${settingToggle('keepStageOnFail', s.keepStageOnFail, 'Keep temporary render files of failed chunks (for troubleshooting)')}</div>
      </div>
    </section>
    <section class="set-group">
      <h2>Activity</h2>
      <p>FrameGrid ${esc(st.version)} on ${esc(st.hostname)}.</p>
      <div class="log-view" id="activityLog"></div>
      <div style="margin-top:10px"><button type="button" class="btn small" id="openLogs"><i data-icon="folder"></i>Open the log folder</button></div>
    </section>`;
  hydrateIcons(form);
  renderUpdate(st);
  form.dataset.role = s.role;
  form.dataset.key = settingsKey(st);
  delete form.dataset.dirty;
  if (!form.dataset.wired) {
    form.dataset.wired = '1';
    const mark = (e) => { if (e.target.id !== 'updateToken' && e.target.closest('input, select, textarea, [data-seg] button, #addMap, [data-map-del], [data-browse-engine]')) form.dataset.dirty = '1'; };
    form.addEventListener('input', mark);
    form.addEventListener('click', mark);
    form.addEventListener('click', (e) => {
      const b = e.target.closest('[data-update]');
      if (!b) return;
      if (b.dataset.update === 'install') installUpdate();
      else api('update:check').catch((err) => toast('error', 'Could not check for updates', err.message));
    });
  }
  $$('[data-seg="role"] button', form).forEach((b) => b.addEventListener('click', () => {
    form.dataset.role = b.dataset.v;
    $$('[data-seg="role"] button', form).forEach((x) => x.classList.toggle('on', x === b));
  }));
  $$('[data-browse-engine]', form).forEach((b) => b.addEventListener('click', async () => {
    const p = await api('dialog:file', `Choose ${ENGINE_LABEL[b.dataset.browseEngine]}`).catch(() => null);
    if (p) $(`[data-engine="${b.dataset.browseEngine}"]`, form).value = p;
  }));
  $('#rescanBtn', form).addEventListener('click', async () => {
    await api('engines:rescan').catch(() => {});
    toast('info', 'Scanned for render software', '', 2500);
  });
  const saveToken = async (token) => {
    try {
      const r = await api('update:token', token);
      if (token) toast(r.problem ? 'warn' : 'success', r.problem ? 'Saved, but it does not work yet' : 'Access token saved', r.problem ? r.problem.message : '', 7000);
    } catch (err) { toast('error', 'The token was not saved', err.message); }
  };
  if ($('#saveToken', form)) $('#saveToken', form).addEventListener('click', () => { const i = $('#updateToken', form); if (i.value.trim()) saveToken(i.value.trim()).then(() => { i.value = ''; }); });
  if ($('#removeToken', form)) $('#removeToken', form).addEventListener('click', () => saveToken(''));
  const ae = $('#aeTemplates', form);
  if (ae) ae.addEventListener('click', async () => {
    ae.disabled = true;
    toast('info', 'Setting up After Effects templates', 'After Effects opens in the background for a minute.');
    try {
      const r = await api('ae:templates');
      const text = [
        r.direct.length ? `Straight from After Effects: ${r.direct.join(', ')}.` : '',
        r.converted.length ? `Rendered, then converted: ${r.converted.join(', ')}.` : '',
        r.none.length ? `Not possible yet: ${r.none.join(', ')}.` : '',
      ].filter(Boolean).join(' ');
      if (r.failed) toast('warn', `Templates were not set up: ${r.failed}`, `Rendering still works. ${text}`, 12000);
      else toast(r.none.length ? 'warn' : 'success', 'After Effects is ready', text, 9000);
    } catch (err) { toast('error', 'Templates could not be created', err.message, 9000); }
    ae.disabled = false;
  });
  $('#addMap', form).addEventListener('click', () => {
    const row = h(`<div class="map-row"><input type="text" class="path-input" data-map-from placeholder="\\\\MAIN-PC\\Projects"><span class="arrow">→</span><input type="text" class="path-input" data-map-to placeholder="P:\\"><button type="button" class="icon-btn danger" aria-label="Remove"><i data-icon="x"></i></button></div>`);
    $('button', row).addEventListener('click', () => row.remove());
    $('#mapRows', form).appendChild(row);
  });
  $$('[data-map-del]', form).forEach((b) => b.addEventListener('click', () => b.closest('.map-row').remove()));
  $('#openLogs', form).addEventListener('click', () => api('app:open-logs'));
  const showCache = (c) => { const el = $('#cacheSize', form); if (el) el.textContent = `${fmtBytes(c.bytes)} in ${fmtNum(c.files)} files`; };
  api('cache:info').then(showCache).catch(() => {});
  $('#clearCache', form).addEventListener('click', async () => {
    try { showCache(await api('cache:clear')); toast('info', 'Project copies removed from this PC', 'They are sent again when needed.'); } catch (err) { toast('error', 'Could not clear the copies', err.message); }
  });
  loadActivity();
}

function settingToggle(name, checked, label) {
  return `<label class="switch"><input type="checkbox" name="${name}" ${checked ? 'checked' : ''}>${esc(label)}</label>`;
}

async function loadActivity() {
  const box = $('#activityLog');
  if (!box) return;
  const entries = await api('app:logs').catch(() => []);
  box.innerHTML = entries.slice(-150).map((e) => `<div class="${e.level}"><time>${new Date(e.t).toLocaleTimeString()}</time>${esc(e.message)}</div>`).join('');
  box.scrollTop = box.scrollHeight;
}

async function saveSettings() {
  const form = $('#settingsForm');
  const val = (n) => { const i = $(`[name="${n}"]`, form); return i ? i.value : undefined; };
  const chk = (n) => { const i = $(`[name="${n}"]`, form); return i ? i.checked : undefined; };
  const enginePaths = {};
  $$('[data-engine]', form).forEach((i) => { if (i.value.trim()) enginePaths[i.dataset.engine] = i.value.trim(); });
  const pathMaps = $$('.map-row', form).map((r) => ({ from: $('[data-map-from]', r).value.trim(), to: $('[data-map-to]', r).value.trim() })).filter((m) => m.from && m.to);
  const patch = {
    role: form.dataset.role,
    workerName: val('workerName').trim(),
    renderLocally: chk('renderLocally'),
    nodeEnabled: chk('nodeEnabled'),
    startWithWindows: chk('startWithWindows'),
    autoUpdate: chk('autoUpdate'),
    explorerMenu: chk('explorerMenu'),
    minimizeToTray: chk('minimizeToTray'),
    reduceMotion: chk('reduceMotion'),
    farmName: val('farmName').trim() || 'FrameGrid',
    token: val('token'),
    managerUrl: val('managerUrl').trim(),
    port: Number(val('port')) || 47800,
    ffmpegPath: val('ffmpegPath').trim(),
    stallMinutes: toInt(val('stallMinutes')) ?? 180,
    cacheDir: val('cacheDir').trim(),
    searchDirs: (val('searchDirs') || '').split(/\r?\n/).map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean).slice(0, 12),
    shareOnRequest: chk('shareOnRequest'),
    keepStageOnFail: chk('keepStageOnFail'),
    enginePaths,
    pathMaps,
  };
  try {
    await api('settings:set', patch);
    delete form.dataset.dirty;
    renderSettings();
    toast('success', 'Settings saved', '', 2500);
  } catch (err) {
    toast('error', 'Could not save the settings', err.message);
  }
}

// ============================================================
// boot
// ============================================================
async function boot() {
  hydrateIcons();
  buildLogo();
  wireChrome();
  setView('queue');
  $('#drawerClose').addEventListener('click', closeDrawer);
  $('#drawerScrim').addEventListener('click', closeDrawer);
  $('#submitBtn').addEventListener('click', submit);
  $('#updatePill').addEventListener('click', installUpdate);
  renderPick();

  window.fg.on('status', applyStatus);
  window.fg.on('farm-dirty', onFarmDirty);
  window.fg.on('toast', (t) => toast(t.kind || 'info', t.title, t.body));
  window.fg.on('open-file', (file) => openDrawer(file));
  window.fg.on('log', (entry) => {
    const box = $('#activityLog');
    if (box && state.view === 'settings') {
      box.insertAdjacentHTML('beforeend', `<div class="${entry.level}"><time>${new Date(entry.t).toLocaleTimeString()}</time>${esc(entry.message)}</div>`);
      box.scrollTop = box.scrollHeight;
    }
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) schedulePoll(); });

  try {
    applyStatus(await api('app:status'));
  } catch { /* main not ready yet; status event will follow */ }
  setTimeout(() => document.body.classList.remove('booting'), 1200);
  schedulePoll();
  const pending = await api('app:pending-file').catch(() => null);
  if (pending) openDrawer(pending);
  const news = await api('update:news').catch(() => null);
  if (news) toast('success', `Updated to FrameGrid ${news.version}`, news.notes.split('\n')[0].slice(0, 200), 9000);

  // #nodes, #settings or #open=<file> (used by tests and the Explorer menu)
  const hash = decodeURIComponent(location.hash.slice(1));
  if (hash === 'nodes' || hash === 'settings') setView(hash);
  if (hash === 'drag') setTimeout(() => document.body.classList.add('dragging', 'drag-hot'), 4000);
  if (hash.startsWith('open=')) {
    // open=<file>[&submit][&files][&<delay ms>]
    const [file, ...flags] = hash.slice(5).split('&');
    const delay = Number(flags.find((x) => /^\d+$/.test(x))) || 2500;
    setTimeout(() => openDrawer(file), delay);
    if (flags.includes('submit')) setTimeout(() => { if (!$('#submitBtn').disabled) submit(); }, delay + 4500);
    if (flags.includes('files')) setTimeout(() => { const el = $('.segmented[data-seg="transfer"]'); if (el) el.closest('.form-block').scrollIntoView(); }, delay + 3500);
  }
}

boot();
