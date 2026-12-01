'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { IS_WIN, existsSync, listDirNames, programFilesRoots, naturalCompare, run, readJson, writeJsonAtomic, ensureDir } = require('../core/util');
const { readProject, rewriteFootagePaths } = require('./aep-parser');
const { mirrorPath } = require('../sync/paths');

// "custom: true" templates are created automatically on each PC the first time they are needed.
const FORMATS = [
  { id: 'png', label: 'PNG sequence', ext: 'png', kind: 'sequence', template: 'FrameGrid PNG', custom: true },
  { id: 'png_alpha', label: 'PNG + alpha', ext: 'png', kind: 'sequence', template: 'FrameGrid PNG Alpha', custom: true },
  { id: 'jpg', label: 'JPEG sequence', ext: 'jpg', kind: 'sequence', template: 'FrameGrid JPEG', custom: true },
  { id: 'exr', label: 'OpenEXR sequence', ext: 'exr', kind: 'sequence', template: 'FrameGrid EXR', custom: true },
  { id: 'tif', label: 'TIFF + alpha', ext: 'tif', kind: 'sequence', template: 'TIFF Sequence with Alpha' },
  { id: 'psd', label: 'Photoshop sequence', ext: 'psd', kind: 'sequence', template: 'Multi-Machine Sequence' },
  { id: 'mp4', label: 'MP4 H.264 (one PC)', ext: 'mp4', kind: 'movie', template: 'H.264 - Match Render Settings - 15 Mbps' },
  { id: 'mov', label: 'QuickTime HQ (one PC)', ext: 'mov', kind: 'movie', template: 'High Quality' },
  { id: 'mov_alpha', label: 'QuickTime + alpha (one PC)', ext: 'mov', kind: 'movie', template: 'High Quality with Alpha' },
  { id: 'custom', label: 'My own output template…', ext: null, kind: 'sequence', template: null },
];

// [template name, format, extra settings, extra settings required?]
const CUSTOM_TEMPLATES = [
  ['FrameGrid PNG', 'PNG Sequence', { Channels: 'RGB' }, false],
  ['FrameGrid PNG Alpha', 'PNG Sequence', { Channels: 'RGB + Alpha', Color: 'Straight (Unmatted)' }, true],
  ['FrameGrid JPEG', 'JPEG Sequence', null, false],
  ['FrameGrid EXR', 'OpenEXR Sequence', { Channels: 'RGB + Alpha' }, false],
];

function detect() {
  if (!IS_WIN) return [];
  const found = [];
  for (const root of programFilesRoots()) {
    const base = path.join(root, 'Adobe');
    for (const dir of listDirNames(base)) {
      if (!/^Adobe After Effects/i.test(dir)) continue;
      const support = path.join(base, dir, 'Support Files');
      const exe = path.join(support, 'aerender.exe');
      if (!existsSync(exe) || found.some((f) => f.path.toLowerCase() === exe.toLowerCase())) continue;
      const version = (dir.match(/(20\d\d|CC \d{4}|\d+(\.\d+)?)\s*(\(Beta\))?$/i) || [])[0] || dir.replace(/^Adobe After Effects\s*/i, '');
      found.push({ path: exe, version: version.trim() || dir, afterfx: path.join(support, 'AfterFX.com'), beta: /beta/i.test(dir) });
    }
  }
  return found.sort((a, b) => (a.beta - b.beta) || naturalCompare(b.version, a.version));
}

async function inspect(file) {
  const result = { engine: 'aftereffects', comps: [], footage: [] };
  try {
    const project = readProject(file);
    result.comps = project.comps; // [{ name, fps, start, end, workStart, workEnd, width, height }]
    result.footage = project.footage.map((f) => f.path);
  } catch (err) {
    result.warning = `Could not read compositions (${err.message}). Type the composition name.`;
  }
  if (!result.comps.length && !result.warning) result.warning = 'No compositions found in this file. Type the composition name.';
  return result;
}

/** Farm Sync: write a copy of the project whose footage paths point at this PC's local files. */
function localizeProject(job, log) {
  if (!job.local || !/\.aep$/i.test(job.project)) return;
  const buf = fs.readFileSync(job.project);
  const result = rewriteFootagePaths(buf, (p) => {
    const local = mirrorPath(job.local.work, p);
    return local && fs.existsSync(local) ? local : null;
  });
  if (!result || !result.changed) return;
  const out = job.project.replace(/\.aep$/i, '.framegrid.aep');
  fs.writeFileSync(out, result.buffer);
  job.project = out;
  log('info', `Linked ${result.changed} footage item(s) to the copies on this PC`);
}

function templateScript(resultPath) {
  const defs = JSON.stringify(CUSTOM_TEMPLATES);
  const out = resultPath.replace(/\\/g, '\\\\');
  return `// FrameGrid: creates the output module templates FrameGrid uses for PNG/JPEG/EXR.
(function () {
  try { app.exitAfterLaunchAndEval = true; } catch (e) {}
  try { app.beginSuppressDialogs(); } catch (e) {}
  var created = [], errors = [];
  function esc(s) { return String(s).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"').replace(/[\\r\\n]+/g, ' '); }
  try {
    if (!app.project) { app.newProject(); }
    var comp = app.project.items.addComp("__FRAMEGRID_TEMPLATES__", 64, 64, 1, 1, 24);
    var rq = app.project.renderQueue.items.add(comp);
    var om = rq.outputModule(1);
    var defs = ${defs};
    for (var i = 0; i < defs.length; i++) {
      var name = defs[i][0];
      try {
        try { om.setSettings({ "Output Audio": "Off" }); } catch (ea) {}
        om.setSettings({ "Format": defs[i][1] });
        if (defs[i][2]) {
          try {
            om.setSettings(defs[i][2]);
          } catch (e0) {
            if (defs[i][3]) { throw e0; }
          }
        }
        om.saveAsTemplate(name);
        created.push(name);
      } catch (e1) {
        errors.push(name + ": " + e1.toString());
      }
    }
    rq.remove();
    comp.remove();
  } catch (e2) {
    errors.push(e2.toString());
  }
  var f = new File("${out}");
  f.encoding = "UTF-8";
  f.open("w");
  var parts = [];
  for (var c = 0; c < created.length; c++) parts.push('"' + esc(created[c]) + '"');
  var errs = [];
  for (var k = 0; k < errors.length; k++) errs.push('"' + esc(errors[k]) + '"');
  f.write('{"created":[' + parts.join(',') + '],"errors":[' + errs.join(',') + ']}');
  f.close();
  try { app.project.close(CloseOptions.DO_NOT_SAVE_CHANGES); } catch (e3) {}
  try { app.endSuppressDialogs(false); } catch (e4) {}
  try { app.quit(); } catch (e5) {}
})();
`;
}

/** Make sure the FrameGrid output templates exist in this PC's After Effects. Runs once per AE version. */
async function ensureTemplates(install, dataDir, log, force = false) {
  const key = crypto.createHash('md5').update(install.path.toLowerCase()).digest('hex').slice(0, 10);
  const marker = path.join(dataDir, 'ae-templates', `${key}.json`);
  const cached = readJson(marker, null);
  if (!force && cached && Array.isArray(cached.created) && cached.created.length) return cached;
  if (!install.afterfx || !existsSync(install.afterfx)) throw new Error('AfterFX.com was not found next to aerender.exe, so FrameGrid could not create its PNG/JPEG/EXR templates.');
  const work = ensureDir(path.join(dataDir, 'ae-templates'));
  const resultPath = path.join(work, `result-${key}.json`);
  const jsx = path.join(work, 'create_templates.jsx');
  fs.rmSync(resultPath, { force: true });
  fs.writeFileSync(jsx, templateScript(resultPath), 'utf8');
  log('info', 'Preparing After Effects output templates on this PC (one time only)…');
  await run(install.afterfx, ['-noui', '-r', jsx], { timeoutMs: 6 * 60 * 1000 });
  const result = readJson(resultPath, null);
  if (!result || !result.created || !result.created.length) {
    const why = result && result.errors && result.errors.length ? result.errors.join('; ') : 'After Effects did not report back';
    throw new Error(`Could not create the FrameGrid output templates (${why}). Pick "TIFF + alpha" or "Photoshop sequence", which are built into After Effects.`);
  }
  writeJsonAtomic(marker, { ...result, at: new Date().toISOString(), aerender: install.path });
  log('info', `After Effects templates ready: ${result.created.join(', ')}`);
  return result;
}

async function prepare({ job, install, dataDir, log }) {
  localizeProject(job, log);
  const fmt = FORMATS.find((f) => f.id === job.format);
  if (!fmt || !fmt.custom) return;
  const result = await ensureTemplates(install, dataDir, log);
  if (!result.created.includes(fmt.template)) {
    throw new Error(`After Effects on this PC could not create the "${fmt.template}" template. Pick "TIFF + alpha" or "Photoshop sequence" instead.`);
  }
}

function build({ job, task, install, stageDir }) {
  const p = job.params || {};
  const fmt = FORMATS.find((f) => f.id === job.format) || FORMATS[0];
  const template = fmt.id === 'custom' ? String(p.omTemplate || '').trim() : fmt.template;
  const ext = fmt.ext || String(p.customExt || 'png').replace(/^\./, '');
  const movie = job.kind === 'movie';
  const out = movie ? path.join(stageDir, `render.${ext}`) : path.join(stageDir, `frame_[#####].${ext}`);

  const args = ['-project', job.project];
  if (p.comp) args.push('-comp', p.comp);
  else args.push('-rqindex', String(p.rqindex || 1));
  if (task.start != null) args.push('-s', String(task.start), '-e', String(task.end));
  args.push('-output', out);
  if (template) args.push('-OMtemplate', template);
  if (p.rsTemplate) args.push('-RStemplate', String(p.rsTemplate));
  if (p.continueOnMissing) args.push('-continueOnMissingFootage');
  args.push('-close', 'DO_NOT_SAVE_CHANGES');
  return { exe: install.path, args };
}

function checkOutput(lines, code) {
  const err = lines.find((l) => /aerender ERROR|After Effects error/i.test(l));
  if (err) return err.trim();
  if (code !== 0) return `aerender exited with code ${code}`;
  return null;
}

function hint(error) {
  if (/No comp was found/i.test(error)) return 'The composition name does not exist in this project. Check spelling (it is case sensitive).';
  if (/template/i.test(error)) return 'This output template does not exist on that PC. Use a built-in format such as TIFF or Photoshop sequence.';
  if (/project|file/i.test(error) && /not|unable|cannot/i.test(error)) return 'This PC cannot open the project. Use a shared folder path every PC can reach.';
  return null;
}

module.exports = {
  id: 'aftereffects',
  label: 'After Effects',
  short: 'Ae',
  extensions: ['.aep', '.aepx'],
  formats: FORMATS.map(({ id, label, ext, kind }) => ({ id, label, ext, kind })),
  detect,
  inspect,
  prepare,
  build,
  checkOutput,
  hint,
  ensureTemplates,
  localizeProject,
};
