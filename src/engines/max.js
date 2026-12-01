'use strict';
const path = require('path');
const { IS_WIN, existsSync, listDirNames, programFilesRoots, naturalCompare } = require('../core/util');

const FORMATS = [
  { id: 'png', label: 'PNG', ext: 'png' },
  { id: 'jpg', label: 'JPEG', ext: 'jpg' },
  { id: 'exr', label: 'OpenEXR', ext: 'exr' },
  { id: 'tif', label: 'TIFF', ext: 'tif' },
  { id: 'tga', label: 'Targa', ext: 'tga' },
];

function detect() {
  if (!IS_WIN) return [];
  const found = [];
  for (const root of programFilesRoots()) {
    const base = path.join(root, 'Autodesk');
    for (const dir of listDirNames(base)) {
      if (!/^3ds Max/i.test(dir)) continue;
      const exe = path.join(base, dir, '3dsmaxcmd.exe');
      if (!existsSync(exe) || found.some((f) => f.path.toLowerCase() === exe.toLowerCase())) continue;
      found.push({ path: exe, version: (dir.match(/(20\d\d)/) || [])[1] || dir });
    }
  }
  return found.sort((a, b) => naturalCompare(b.version, a.version));
}

async function inspect() {
  // .max files can only be read by 3ds Max itself; the scene's own render settings are used for anything left empty.
  return { engine: 'max', info: 'Leave the frame range empty to use the range saved in the scene (renders on one PC).' };
}

function build({ job, task, install, stageDir }) {
  const p = job.params || {};
  const fmt = FORMATS.find((f) => f.id === job.format) || FORMATS[0];
  const args = [job.project, `-outputName:${path.join(stageDir, `frame_.${fmt.ext}`)}`];
  if (task.start != null) args.push(`-start:${task.start}`, `-end:${task.end}`);
  if (p.camera) args.push(`-camera:${p.camera}`);
  if (Number(p.width) > 0 && Number(p.height) > 0) args.push(`-width:${Number(p.width)}`, `-height:${Number(p.height)}`);
  if (p.preset) args.push(`-preset:${p.preset}`);
  if (p.sceneState) args.push(`-sceneState:${p.sceneState}`);
  const files = [];
  if (job.local && job.local.dirs && job.local.dirs.length) {
    // Farm Sync: a path file lists every folder of the local copies so Max finds moved maps and xrefs.
    const dirs = job.local.dirs.slice(0, 500);
    const lines = (section) => [`[${section}]`, ...dirs.map((d, i) => `Dir${i + 1}=${d}`)];
    const mxp = path.join(stageDir, 'framegrid_paths.mxp');
    files.push({ path: mxp, content: [...lines('BitmapDirs'), '', ...lines('XReferenceDirs'), ''].join('\r\n') });
    args.push(`-pathFile:${mxp}`, `-bitmapPath:${path.dirname(job.project)}`);
  }
  args.push('-continueOnError', '-v:5');
  return { exe: install.path, args, cwd: path.dirname(install.path), files };
}

function checkOutput(lines, code) {
  if (code === 0) return null;
  const err = lines.find((l) => /\berror\b/i.test(l) && !/continueOnError/i.test(l));
  return (err && err.trim()) || `3dsmaxcmd exited with code ${code}`;
}

function hint(error) {
  if (/licen/i.test(error)) return '3ds Max licensing problem on this PC. Open 3ds Max once and sign in.';
  if (/not found|cannot open|unable to open/i.test(error)) return 'This PC cannot open the .max file. Use a shared folder path every PC can reach.';
  return null;
}

module.exports = {
  id: 'max',
  label: '3ds Max',
  short: 'Mx',
  extensions: ['.max'],
  formats: FORMATS.map(({ id, label, ext }) => ({ id, label, ext, kind: 'sequence' })),
  detect,
  inspect,
  build,
  checkOutput,
  hint,
};
