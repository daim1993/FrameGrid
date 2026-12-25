'use strict';
const fs = require('fs');
const path = require('path');
const { IS_WIN, existsSync, listDirNames, programFilesRoots, naturalCompare } = require('../core/util');
const { readProject, rewriteFootagePaths } = require('./aep-parser');
const { mirrorPath } = require('../sync/paths');
const templates = require('./ae-templates');
const convert = require('../core/convert');

// Which template is used for each of these depends on the PC, see ae-templates.js.
const FORMATS = [
  { id: 'png', label: 'PNG sequence', ext: 'png', kind: 'sequence' },
  { id: 'png_alpha', label: 'PNG + alpha', ext: 'png', kind: 'sequence' },
  { id: 'jpg', label: 'JPEG sequence', ext: 'jpg', kind: 'sequence' },
  { id: 'exr', label: 'OpenEXR sequence', ext: 'exr', kind: 'sequence' },
  { id: 'tif', label: 'TIFF + alpha', ext: 'tif', kind: 'sequence' },
  { id: 'psd', label: 'Photoshop sequence', ext: 'psd', kind: 'sequence' },
  { id: 'mp4', label: 'MP4 H.264 (one PC)', ext: 'mp4', kind: 'movie' },
  { id: 'mov', label: 'QuickTime HQ (one PC)', ext: 'mov', kind: 'movie' },
  { id: 'mov_alpha', label: 'QuickTime + alpha (one PC)', ext: 'mov', kind: 'movie' },
  { id: 'custom', label: 'My own output template…', ext: null, kind: 'sequence' },
];
// These need a template that does not come with After Effects, so look what this PC has before the first try.
const SETUP_FIRST = new Set(['png', 'png_alpha', 'jpg', 'exr']);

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

const labelOf = (format) => (FORMATS.find((f) => f.id === format) || FORMATS[0]).label;

function customPlan(job) {
  const p = job.params || {};
  return { template: String(p.omTemplate || '').trim(), from: String(p.customExt || 'png').replace(/^\./, ''), to: null, custom: true };
}

/** The best way left on this PC to get the format of this job. */
function choosePlan(job, install, dataDir, tried = new Set()) {
  if (job.format === 'custom') return tried.size ? null : customPlan(job);
  return templates.plansFor(job.format, templates.readReport(install, dataDir), install).find((p) => !tried.has(p.template)) || null;
}

async function prepare({ job, install, dataDir, log }) {
  localizeProject(job, log);
  if (SETUP_FIRST.has(job.format)) await templates.setup(install, dataDir, log);
  job.plan = choosePlan(job, install, dataDir);
  if (!job.plan) await nextPlan({ job, install, dataDir, log });
  if (!job.plan) throw new Error(noTemplate(job, templates.readReport(install, dataDir)));
}

function noTemplate(job, report) {
  const found = report && report.all ? ` Templates on this PC: ${report.all.map((t) => t.name).join(', ') || 'none'}.` : '';
  return `After Effects on this PC has no output template that can be used for ${labelOf(job.format)}.${found} In After Effects, Edit > Templates > Output Module, add one with the format TIFF Sequence.`;
}

/**
 * The render failed. When that was because of a missing template, pick another way.
 * @returns {Promise<boolean>} true = job.plan is a new one, render again
 */
async function recover({ job, install, dataDir, log, error }) {
  if (!templates.isTemplateError(error) || job.format === 'custom') return false;
  return nextPlan({ job, install, dataDir, log });
}

async function nextPlan({ job, install, dataDir, log }) {
  job.tried = job.tried || new Set();
  if (job.plan) {
    job.tried.add(job.plan.template);
    templates.markMissing(install, job.plan.template);
    log('warn', `After Effects on this PC has no template "${job.plan.template}"`);
  }
  if (!job.lookedAgain) {
    // What we knew was wrong (preferences reset, another version) or never looked at: ask After Effects.
    job.lookedAgain = true;
    const before = templates.readReport(install, dataDir);
    const fresh = !!before && Date.now() - before.at < 10 * 60 * 1000;
    if (!fresh) {
      const report = await templates.setup(install, dataDir, log, { force: true });
      for (const t of (report && report.ready) || []) job.tried.delete(t.name); // just made again
    }
  }
  job.plan = choosePlan(job, install, dataDir, job.tried);
  return !!job.plan;
}

function build({ job, task, install, stageDir }) {
  const p = job.params || {};
  const plan = job.plan || (job.format === 'custom' ? customPlan(job) : templates.plansFor(job.format, null)[0]);
  const movie = job.kind === 'movie';
  const out = movie ? path.join(stageDir, `render.${plan.from}`) : path.join(stageDir, `frame_[#####].${plan.from}`);

  const args = ['-project', job.project];
  if (p.comp) args.push('-comp', p.comp);
  else args.push('-rqindex', String(p.rqindex || 1));
  if (task.start != null) args.push('-s', String(task.start), '-e', String(task.end));
  args.push('-output', out);
  if (plan.template) args.push('-OMtemplate', plan.template);
  if (p.rsTemplate) args.push('-RStemplate', String(p.rsTemplate));
  if (p.continueOnMissing) args.push('-continueOnMissingFootage');
  args.push('-close', 'DO_NOT_SAVE_CHANGES');
  return { exe: install.path, args };
}

/** Frames are rendered: convert them if After Effects could not write the wanted format itself. */
async function finish({ job, rendered, stageDir, ffmpegPath, control, say, log }) {
  const plan = job.plan;
  if (!plan) return rendered;
  if (plan.custom) return rendered.map((r) => ({ ...r, ext: convert.realExt(r.file) || r.ext }));
  if (!plan.to) return rendered;
  if (job.kind === 'movie') {
    await convert.convertMovie({ plan, stageDir, ffmpegPath, control, say });
    return rendered;
  }
  if (plan.to === 'exr' && plan.from !== 'exr' && !(plan.depth >= 96)) {
    log('warn', `"${job.name}": After Effects on this PC has no OpenEXR or 32-bit template, so the EXR files hold 8/16-bit colors without values above white`);
  }
  return convert.convertImages({ rendered, plan, stageDir, ffmpegPath, control, say });
}

/** Settings > Render software: look again and say what works. */
async function setupTemplates(install, dataDir, log, ffmpegPath) {
  const report = await templates.setup(install, dataDir, log, { force: true });
  return templates.summary(report, !!ffmpegPath);
}

function checkOutput(lines, code) {
  const err = lines.find((l) => /aerender ERROR|After Effects error/i.test(l));
  if (err) return err.trim();
  if (code !== 0) return `aerender exited with code ${code}`;
  return null;
}

function hint(error) {
  if (/No comp was found/i.test(error)) return 'The composition name does not exist in this project. Check spelling (it is case sensitive).';
  if (templates.isTemplateError(error)) return 'That PC\'s After Effects does not have this output template. Save it there under exactly the same name (Edit > Templates > Output Module), or pick one of the other formats: those work without it.';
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
  recover,
  finish,
  setupTemplates,
  localizeProject,
};
