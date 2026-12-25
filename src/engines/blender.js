'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { IS_WIN, existsSync, listDirNames, programFilesRoots, naturalCompare, run } = require('../core/util');

const FORMATS = [
  { id: 'png', label: 'PNG', ext: 'png', blender: 'PNG' },
  { id: 'jpg', label: 'JPEG', ext: 'jpg', blender: 'JPEG' },
  { id: 'exr', label: 'OpenEXR', ext: 'exr', blender: 'OPEN_EXR' },
  { id: 'exr_multi', label: 'OpenEXR Multilayer', ext: 'exr', blender: 'OPEN_EXR_MULTILAYER' },
  { id: 'tif', label: 'TIFF', ext: 'tif', blender: 'TIFF' },
  { id: 'scene', label: 'As saved in the .blend', ext: null, blender: null },
];

function detect() {
  const found = [];
  const add = (exe, version) => {
    if (existsSync(exe) && !found.some((f) => f.path.toLowerCase() === exe.toLowerCase())) found.push({ path: exe, version });
  };
  if (IS_WIN) {
    for (const root of programFilesRoots()) {
      const base = path.join(root, 'Blender Foundation');
      for (const dir of listDirNames(base)) {
        if (!/^blender/i.test(dir)) continue;
        add(path.join(base, dir, 'blender.exe'), (dir.match(/(\d+\.\d+(\.\d+)?)/) || [])[1] || dir);
      }
      add(path.join(root, 'Steam', 'steamapps', 'common', 'Blender', 'blender.exe'), 'Steam');
    }
    const local = process.env.LOCALAPPDATA;
    if (local) {
      const base = path.join(local, 'Programs', 'Blender Foundation');
      for (const dir of listDirNames(base)) add(path.join(base, dir, 'blender.exe'), (dir.match(/(\d+\.\d+)/) || [])[1] || dir);
    }
  } else if (process.platform === 'darwin') {
    add('/Applications/Blender.app/Contents/MacOS/Blender', 'app');
  } else {
    add('/usr/bin/blender', 'system');
    add('/snap/bin/blender', 'snap');
  }
  return found.sort((a, b) => naturalCompare(b.version, a.version));
}

async function inspect(file, install, { resourcesDir }) {
  const result = { engine: 'blender', scenes: [], active: null, version: null };
  if (!install) {
    result.warning = 'Blender is not installed on this PC, so the scene list could not be read. Type the scene name or leave it empty.';
    return result;
  }
  const script = path.join(resourcesDir, 'blender_inspect.py');
  const res = await run(install.path, ['-b', '--factory-startup', file, '--python', script], { timeoutMs: 120000 });
  const line = `${res.stdout}\n${res.stderr}`.split(/\r?\n/).find((l) => l.startsWith('FRAMEGRID_JSON:'));
  if (!line) {
    result.warning = res.timedOut ? 'Blender took too long to open the file.' : 'Could not read scenes from this file.';
    return result;
  }
  try {
    Object.assign(result, JSON.parse(line.slice('FRAMEGRID_JSON:'.length)));
  } catch {
    result.warning = 'Could not read scenes from this file.';
  }
  return result;
}

function build({ job, task, install, stageDir }) {
  const p = job.params || {};
  const args = ['-b'];
  if (p.factoryStartup) args.push('--factory-startup');
  args.push(job.project);
  if (p.scene) args.push('-S', p.scene);

  // Overrides run as a small script file (avoids command-line quoting problems on Windows).
  const py = ['import bpy', 'scene = bpy.context.scene', 'r = scene.render'];
  if (job.local) py.push(...remapScript(job.local.work));
  if (p.camera) py.push(`cam = bpy.data.objects.get(${JSON.stringify(String(p.camera))})`, 'if cam is not None:', '    scene.camera = cam');
  if (p.percent && Number(p.percent) !== 100) py.push(`r.resolution_percentage = ${Math.max(1, Math.min(1000, Math.round(Number(p.percent))))}`);
  if (p.samples && Number(p.samples) > 0) {
    py.push('try:', `    scene.cycles.samples = ${Math.round(Number(p.samples))}`, 'except Exception:', '    pass');
  }
  // Never write a movie per chunk: switch to PNG if the scene was saved with a video format.
  py.push('try:', '    if r.is_movie_format:', "        if hasattr(r.image_settings, 'media_type'):", "            r.image_settings.media_type = 'IMAGE'", "        r.image_settings.file_format = 'PNG'", 'except Exception:', '    pass');
  py.push("print('FrameGrid overrides applied to scene', scene.name)");
  const overrides = path.join(stageDir, 'framegrid_overrides.py');
  args.push('--python', overrides);

  const fmt = FORMATS.find((f) => f.id === job.format);
  args.push('-o', path.join(stageDir, 'frame_#####'));
  if (fmt && fmt.blender) args.push('-F', fmt.blender);
  args.push('-x', '1');
  if (task.start != null) args.push('-s', String(task.start), '-e', String(task.end));
  args.push('-a');
  if (p.device && p.device !== 'file') args.push('--', '--cycles-device', p.device);
  return { exe: install.path, args, files: [{ path: overrides, content: `${py.join('\n')}\n` }] };
}

/** Farm Sync: files that were absolute paths on the submitting PC are found in the local workspace. */
function remapScript(work) {
  return `import os
WORK = ${JSON.stringify(work)}
BS = chr(92)
def _mirror(p):
    p = os.path.normpath(p).replace('/', BS)
    if p.startswith(BS + BS):
        return os.path.join(WORK, 'UNC', *[x for x in p.split(BS) if x])
    if len(p) > 1 and p[1] == ':':
        return os.path.join(WORK, p[0].upper(), *[x for x in p[2:].split(BS) if x])
    if p.startswith(BS):
        return os.path.join(WORK, 'ROOT', *[x for x in p.split(BS) if x])
    return None
def _fix(block):
    fp = getattr(block, 'filepath', '') or ''
    if not fp or fp.startswith('<') or getattr(block, 'packed_file', None):
        return False
    try:
        ab = bpy.path.abspath(fp, library=getattr(block, 'library', None))
    except Exception:
        ab = bpy.path.abspath(fp)
    if os.path.exists(ab):
        return False
    m = _mirror(ab)
    if m and (os.path.exists(m) or os.path.isdir(os.path.dirname(m))):
        block.filepath = m
        return True
    return False
_n = 0
for _coll in ('images', 'movieclips', 'sounds', 'fonts', 'cache_files', 'volumes'):
    for _b in getattr(bpy.data, _coll, []):
        try:
            _n += 1 if _fix(_b) else 0
        except Exception as _e:
            print('FrameGrid: could not relink', _b.name, _e)
for _lib in bpy.data.libraries:
    try:
        if _fix(_lib):
            _n += 1
            _lib.reload()
    except Exception as _e:
        print('FrameGrid: could not relink library', _lib.name, _e)
print('FrameGrid: linked', _n, 'file(s) to the copies on this PC')`.split('\n');
}

function checkOutput(lines, code) {
  if (code !== 0 && lines.some((line) => /EXCEPTION_ACCESS_VIOLATION/i.test(line))) {
    return 'Blender crashed with EXCEPTION_ACCESS_VIOLATION';
  }
  const errorLine = lines.find((l) => /^(Error|ERROR)[: ]/.test(l.trim()) && !/Not freed memory|unfreed memory/i.test(l));
  if (code !== 0) return errorLine || `Blender exited with code ${code}`;
  return null; // missing frames are detected from the files
}

function crashReport({ project, started }) {
  for (const name of [`${path.parse(project).name}.crash.txt`, 'blender.crash.txt']) {
    const report = path.join(os.tmpdir(), name);
    try {
      const stat = fs.lstatSync(report);
      if (!stat.isFile() || stat.mtimeMs < started || stat.size > 256 * 1024) continue;
      const excerpt = fs.readFileSync(report, 'utf8').split(/\r?\n/).slice(0, 35).map((line) => line.slice(0, 500)).join('\n');
      return `[FrameGrid] Blender crash report (excerpt)\n${excerpt}`;
    } catch { /* Blender may exit without writing a crash report. */ }
  }
  return null;
}

function hint(error) {
  if (/Cannot read file|No such file/i.test(error)) return 'This PC cannot open the .blend file. Use a shared folder path every PC can reach.';
  if (/CUDA|OptiX|HIP/i.test(error)) return 'GPU device problem on this PC. Try "Device: from file" or CPU.';
  return null;
}

module.exports = {
  id: 'blender',
  label: 'Blender',
  short: 'Bl',
  extensions: ['.blend'],
  formats: FORMATS.map(({ id, label, ext }) => ({ id, label, ext, kind: 'sequence' })),
  detect,
  inspect,
  build,
  checkOutput,
  crashReport,
  hint,
};
