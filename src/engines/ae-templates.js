'use strict';
// Output module templates for After Effects.
//
// aerender can only choose an output format through a template that exists on that PC, and a script
// cannot make a PNG template out of nothing: the "Format" of an output module is read-only.
// So FrameGrid
//   1. asks After Effects once per PC which templates it has, and saves its own from those,
//   2. makes a list of ways to get the wanted files, best first ("plans"), where a plan may render
//      TIFF, Photoshop or QuickTime and convert that with the built-in ffmpeg,
//   3. goes on to the next plan by itself when aerender says that a template does not exist.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { existsSync, run, readJson, writeJsonAtomic, ensureDir, sleep, IS_WIN } = require('../core/util');

const REPORT_VERSION = 3;
const RETRY_MS = 30 * 60 * 1000; // after a failed setup, leave After Effects alone for a while
const LAUNCH_MS = 4 * 60 * 1000;

// name, format, channels (0 RGB, 1 RGB + alpha), color (0 straight, 1 premultiplied), allowed depths (first = preferred)
const WANT = [
  ['FrameGrid PNG', 'png', 0, null, [24, 48]],
  ['FrameGrid PNG Alpha', 'png', 1, 0, [32, 64]],
  ['FrameGrid JPEG', 'jpe?g', 0, null, null],
  ['FrameGrid EXR', 'exr', 1, null, null],
  ['FrameGrid TIFF', 'tiff', 1, 0, [32, 64]],
  ['FrameGrid TIFF RGB', 'tiff', 0, null, [24, 48]],
  ['FrameGrid TIFF Float', 'tiff', 1, 1, [128]],
];

const inFlight = new Map(); // aerender path -> promise of a running setup
const missing = new Set(); // "aerender path|template" that aerender could not find

const missKey = (install, template) => `${install.path.toLowerCase()}|${template}`;

function script(resultPath) {
  return fs.readFileSync(path.join(__dirname, 'ae-templates.jsx'), 'utf8')
    .replace('__OUT__', () => resultPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"'))
    .replace('__WANT__', () => JSON.stringify(WANT));
}

function markerPath(install, dataDir) {
  const key = crypto.createHash('md5').update(install.path.toLowerCase()).digest('hex').slice(0, 10);
  return path.join(dataDir, 'ae-templates', `${key}.json`);
}

/** Changes when After Effects is updated or reinstalled. */
function stamp(install) {
  try {
    return Math.round(fs.statSync(install.path).mtimeMs);
  } catch {
    return 0;
  }
}

async function afterEffectsOpen() {
  if (!IS_WIN) return false;
  const res = await run('tasklist', ['/FI', 'IMAGENAME eq AfterFX*', '/NH', '/FO', 'CSV'], { timeoutMs: 15000 });
  return /afterfx/i.test(res.stdout);
}

/** What After Effects on this PC can do, or null when that is not known. Never throws. */
function readReport(install, dataDir) {
  const saved = readJson(markerPath(install, dataDir), null);
  return saved && saved.v === REPORT_VERSION && saved.stamp === stamp(install) ? saved : null;
}

function fromExitCode(code) {
  if (!(code >= 128 && code < 128 + 2 ** WANT.length)) return null;
  const bits = code - 128;
  return {
    ready: WANT.filter((w, i) => bits & (2 ** i)).map(([name, format, channels, color, depths]) => ({ name, format, channels, color, depth: depths ? depths[0] : null })),
    all: null,
    errors: ['After Effects may not write files from scripts, so only its short answer is known'],
  };
}

async function launch(install, dataDir, log, deps) {
  const marker = markerPath(install, dataDir);
  const work = ensureDir(path.dirname(marker));
  const resultPath = path.join(work, `result-${path.basename(marker)}`);
  const jsx = path.join(work, 'framegrid_templates.jsx');
  const save = (r) => {
    const report = { v: REPORT_VERSION, stamp: stamp(install), at: Date.now(), aerender: install.path, ...r };
    try {
      writeJsonAtomic(marker, report);
    } catch (err) {
      log('warn', `Could not remember the After Effects templates: ${err.message}`);
    }
    return report;
  };
  try {
    if (!install.afterfx || !existsSync(install.afterfx)) return save({ failed: 'AfterFX.com was not found next to aerender.exe' });
    // A script started now would run inside the open After Effects, in somebody's project.
    if (await deps.isOpen()) return { failed: 'After Effects is open on this PC', open: true };
    fs.rmSync(resultPath, { force: true });
    fs.writeFileSync(jsx, script(resultPath), 'utf8');
    log('info', 'Setting up After Effects output templates on this PC (one time only)…');
    const until = Date.now() + deps.launchMs;
    const res = await deps.run(install.afterfx, ['-noui', '-r', jsx], { timeoutMs: deps.launchMs });
    let result = readJson(resultPath, null);
    // Some versions hand the script over and return at once.
    while (!result && !fromExitCode(res.code) && !res.timedOut && Date.now() < until && await deps.isOpen()) {
      await sleep(1000);
      result = readJson(resultPath, null);
    }
    if (result && result.busy) return { failed: 'After Effects is open on this PC', open: true };
    if (!result) result = fromExitCode(res.code);
    if (!result) return save({ failed: res.timedOut ? 'After Effects did not finish in time' : `After Effects did not report back (exit code ${res.code})` });
    for (const key of missing) {
      const [pc, name] = key.split('|');
      if (pc === install.path.toLowerCase() && (result.all || result.ready || []).concat(result.ready || []).some((t) => t.name === name)) missing.delete(key);
    }
    const names = (result.ready || []).map((t) => t.name);
    log('info', names.length ? `After Effects templates ready: ${names.join(', ')}` : 'After Effects has no image sequence template to start from');
    return save(result);
  } catch (err) {
    return save({ failed: err.message });
  } finally {
    fs.rmSync(resultPath, { force: true });
  }
}

const realDeps = () => ({ run, isOpen: afterEffectsOpen, launchMs: LAUNCH_MS });

/** Look at the templates of this After Effects and save FrameGrid's own. Runs once per PC; never throws. */
async function setup(install, dataDir, log, { force = false, deps } = {}) {
  const key = install.path.toLowerCase();
  if (inFlight.has(key)) return inFlight.get(key);
  const saved = readReport(install, dataDir);
  if (saved && !force && (!saved.failed || Date.now() - saved.at < RETRY_MS)) return saved;
  const job = launch(install, dataDir, log, { ...realDeps(), ...deps }).finally(() => inFlight.delete(key));
  inFlight.set(key, job);
  return job;
}

// ---- plans ----

const IMAGE_BUILTIN = [
  { template: 'TIFF Sequence with Alpha', from: 'tif', color: null, depth: null, channels: 1 },
  { template: 'Multi-Machine Sequence', from: 'psd', color: null, depth: null, channels: 1 },
];
const MOVIE_BUILTIN = [
  { template: 'High Quality', from: 'mov' },
  { template: 'Lossless', from: 'avi' },
];
const MOVIE_ALPHA_BUILTIN = [
  { template: 'High Quality with Alpha', from: 'mov' },
  { template: 'Lossless with Alpha', from: 'avi' },
];

function kindOf(format) {
  if (/png/i.test(format)) return 'png';
  if (/tiff/i.test(format)) return 'tif';
  if (/jpe?g/i.test(format)) return 'jpg';
  if (/exr/i.test(format)) return 'exr';
  if (/photoshop|psd/i.test(format)) return 'psd';
  if (/h\.?264/i.test(format)) return 'mp4';
  if (/quicktime/i.test(format)) return 'mov';
  if (/avi/i.test(format)) return 'avi';
  return null;
}

/**
 * Ways to get this format on this PC, best first.
 * from: what After Effects writes; to: what it must be converted to (null = nothing to do)
 */
function plansFor(format, report, install) {
  const own = (report && report.ready) || [];
  const known = report && Array.isArray(report.all) ? report.all : null;
  const describe = (t) => ({ template: t.name, from: kindOf(t.format), channels: t.channels, color: t.color, depth: t.depth });
  const ownPlan = (name) => own.filter((t) => t.name === name).map(describe);
  const others = (kinds, test = () => true) => (known || []).filter((t) => !t.changed && kinds.includes(kindOf(t.format)) && test(t)).map(describe);
  // names that come with After Effects; when its list is known, only those that are really there
  const builtin = (list) => list.filter((b) => !known || known.some((t) => t.name === b.template))
    .map((b) => { const t = (known || []).find((x) => x.name === b.template); return t ? describe(t) : b; });
  const alpha = (t) => t.channels === 1;
  const mbps = (t) => (/match render settings/i.test(t.name) ? 1000 : 0) + (Number((t.name.match(/(\d+)\s*mbps/i) || [])[1]) || 0);

  let list = [];
  if (format === 'png') list = [...ownPlan('FrameGrid PNG'), ...ownPlan('FrameGrid TIFF RGB'), ...ownPlan('FrameGrid TIFF')];
  if (format === 'png_alpha') list = [...ownPlan('FrameGrid PNG Alpha'), ...ownPlan('FrameGrid TIFF')];
  if (format === 'jpg') list = [...ownPlan('FrameGrid JPEG'), ...ownPlan('FrameGrid TIFF RGB'), ...ownPlan('FrameGrid TIFF')];
  if (format === 'exr') list = [...ownPlan('FrameGrid EXR'), ...ownPlan('FrameGrid TIFF Float'), ...ownPlan('FrameGrid TIFF')];
  if (format === 'tif') list = [...builtin(IMAGE_BUILTIN.slice(0, 1)), ...ownPlan('FrameGrid TIFF')];
  if (format === 'psd') list = [...builtin(IMAGE_BUILTIN.slice(1)), ...others(['psd'])];
  if (['png', 'png_alpha', 'jpg', 'exr', 'tif'].includes(format)) {
    list.push(...builtin(IMAGE_BUILTIN), ...others(['tif', 'psd', 'png'], alpha), ...(format === 'png_alpha' ? [] : others(['tif', 'psd', 'png'])));
  }
  if (format === 'mp4') {
    const h264 = [...(known || [])].filter((t) => kindOf(t.format) === 'mp4' && !t.changed).sort((a, b) => mbps(b) - mbps(a)).map(describe);
    list = [...builtin([{ template: 'H.264 - Match Render Settings - 15 Mbps', from: 'mp4' }]), ...h264, ...builtin(MOVIE_BUILTIN), ...others(['mov', 'avi'])];
  }
  if (format === 'mov') list = [...builtin(MOVIE_BUILTIN), ...others(['mov', 'avi'])];
  if (format === 'mov_alpha') list = [...builtin(MOVIE_ALPHA_BUILTIN), ...others(['mov', 'avi'], alpha)];

  const target = format === 'png_alpha' ? 'png' : format === 'mov_alpha' ? 'mov' : format;
  const seen = new Set();
  return list
    .filter((p) => p.from && !seen.has(p.template) && seen.add(p.template))
    .filter((p) => !install || !missing.has(missKey(install, p.template)))
    .map((p) => ({ ...p, to: needsConversion(p, format, target) ? format : null }));
}

function needsConversion(p, format, target) {
  if (p.from !== target) return true;
  if (format === 'png') return p.channels === 1; // PNG without alpha was asked for
  if (format === 'png_alpha') return p.color !== 0;
  return false;
}

// aerender: "No output module template was found with the given name." A file or comp with "template" in its name is something else.
const isTemplateError = (error) => /output[ -]?module template|no template|template (was |is |could )?not |template "[^"]*" (was |is )?(not|does)/i.test(error || '') && !/render[ -]?settings template/i.test(error);

function markMissing(install, template) {
  missing.add(missKey(install, template));
}

/** One sentence per format group, for the Settings page. */
function summary(report, hasFfmpeg) {
  const rows = [['PNG', 'png'], ['PNG + alpha', 'png_alpha'], ['JPEG', 'jpg'], ['OpenEXR', 'exr'], ['TIFF', 'tif'], ['MP4', 'mp4']];
  const direct = [];
  const converted = [];
  const none = [];
  for (const [label, id] of rows) {
    const plan = plansFor(id, report).find((p) => !p.to || hasFfmpeg);
    (!plan ? none : plan.to ? converted : direct).push(label);
  }
  return { direct, converted, none, failed: (report && report.failed) || null };
}

module.exports = { WANT, setup, readReport, plansFor, isTemplateError, markMissing, summary, script, kindOf, fromExitCode, _missing: missing };
