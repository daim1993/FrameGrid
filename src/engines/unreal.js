'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { IS_WIN, existsSync, listDirNames, programFilesRoots, naturalCompare, readJson, ensureDir } = require('../core/util');

const FORMATS = [
  { id: 'png', label: 'PNG', ext: 'png' },
  { id: 'jpg', label: 'JPEG', ext: 'jpg' },
  { id: 'exr', label: 'OpenEXR', ext: 'exr' },
  { id: 'bmp', label: 'BMP', ext: 'bmp' },
];

function editorExe(engineDir) {
  for (const name of ['UnrealEditor-Cmd.exe', 'UE4Editor-Cmd.exe']) {
    const exe = path.join(engineDir, 'Engine', 'Binaries', 'Win64', name);
    if (existsSync(exe)) return exe;
  }
  return null;
}

function registryInstalls() {
  const out = [];
  const query = (key) => {
    try {
      return execFileSync('reg', ['query', key, '/s'], { windowsHide: true, timeout: 5000, encoding: 'utf8' });
    } catch {
      return '';
    }
  };
  let current = '';
  for (const line of query('HKLM\\SOFTWARE\\EpicGames\\Unreal Engine').split(/\r?\n/)) {
    if (/^HKEY_/i.test(line)) current = line.trim();
    const m = line.match(/^\s+InstalledDirectory\s+REG_SZ\s+(.+)$/i);
    if (m) out.push({ dir: m[1].trim(), version: current.split('\\').pop() });
  }
  for (const line of query('HKCU\\SOFTWARE\\Epic Games\\Unreal Engine\\Builds').split(/\r?\n/)) {
    const m = line.match(/^\s+(\S+)\s+REG_SZ\s+(.+)$/i);
    if (m) out.push({ dir: m[2].trim().replace(/\//g, '\\'), version: m[1].replace(/[{}]/g, ''), source: true });
  }
  return out;
}

function detect() {
  if (!IS_WIN) return [];
  const found = [];
  const add = (dir, version) => {
    const exe = editorExe(dir);
    if (exe && !found.some((f) => f.path.toLowerCase() === exe.toLowerCase())) found.push({ path: exe, version });
  };
  for (const root of programFilesRoots()) {
    const base = path.join(root, 'Epic Games');
    for (const dir of listDirNames(base)) {
      const m = dir.match(/^UE_(\d+\.\d+)/i);
      if (m) add(path.join(base, dir), m[1]);
    }
  }
  for (const r of registryInstalls()) add(r.dir, r.version);
  return found.sort((a, b) => naturalCompare(b.version, a.version));
}

function pickInstall(installs, job) {
  if (!installs.length) return null;
  const proj = readJson(job.project, null);
  const assoc = proj && proj.EngineAssociation;
  return (assoc && installs.find((i) => i.version === assoc)) || installs[0];
}

async function readHead(file, bytes = 384 * 1024) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

async function inspect(file) {
  const result = { engine: 'unreal', maps: [], sequences: [], presets: [], engineVersion: null, warnings: [] };
  const proj = readJson(file, null);
  if (!proj) {
    result.warning = 'This .uproject file could not be read.';
    return result;
  }
  result.engineVersion = proj.EngineAssociation || null;
  const plugins = new Map((proj.Plugins || []).map((pl) => [pl.Name, pl.Enabled]));
  const missing = [];
  if (!plugins.get('PythonScriptPlugin')) missing.push('Python Editor Script Plugin');
  if (!plugins.get('MovieRenderPipeline')) missing.push('Movie Render Queue');
  if (missing.length) result.warnings.push(`Make sure these plugins are enabled in the project: ${missing.join(', ')}.`);

  const content = path.join(path.dirname(file), 'Content');
  const stack = [''];
  let scanned = 0;
  while (stack.length && scanned < 25000) {
    const rel = stack.pop();
    let entries = [];
    try {
      entries = await fs.promises.readdir(path.join(content, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (e.name.startsWith('__') || e.name === 'Collections' || e.name.startsWith('.')) continue;
        stack.push(childRel);
        continue;
      }
      scanned += 1;
      const ext = path.extname(e.name).toLowerCase();
      const assetName = path.basename(e.name, ext);
      const objectPath = `/Game/${childRel.slice(0, -ext.length)}.${assetName}`;
      if (ext === '.umap') {
        result.maps.push(objectPath);
      } else if (ext === '.uasset') {
        try {
          const full = path.join(content, childRel);
          const st = await fs.promises.stat(full);
          if (st.size > 40 * 1024 * 1024) continue;
          const head = await readHead(full);
          const has = (s) => head.includes(s);
          if (has('MoviePipelinePrimaryConfig') || has('MoviePipelineMasterConfig')) result.presets.push(objectPath);
          else if (has('LevelSequence') && has('MovieScene') && !has('BlueprintGeneratedClass')) result.sequences.push(objectPath);
        } catch { /* unreadable asset */ }
      }
    }
  }
  const byName = (a, b) => naturalCompare(a.split('.').pop(), b.split('.').pop());
  result.maps.sort(byName);
  result.sequences.sort(byName);
  result.presets.sort(byName);
  if (!result.sequences.length) result.warnings.push('No Level Sequences were found automatically. Type the sequence path, e.g. /Game/Cinematics/Shot01.Shot01');
  if (result.warnings.length) result.warning = result.warnings.join(' ');
  return result;
}

/** UE parses -ExecutePythonScript poorly when the path has spaces, so keep a copy in a space-free folder. */
function scriptPath(resourcesDir) {
  const src = path.join(resourcesDir, 'ue_mrq_render.py');
  if (!IS_WIN) return src;
  const roots = [process.env.ProgramData, process.env.PUBLIC, 'C:\\'].filter(Boolean);
  for (const root of roots) {
    try {
      const dir = ensureDir(path.join(root, 'FrameGrid', 'ue'));
      const dst = path.join(dir, 'ue_mrq_render.py');
      fs.copyFileSync(src, dst);
      if (!/\s/.test(dst)) return dst;
    } catch { /* try next */ }
  }
  return src;
}

function build({ job, task, install, stageDir, resourcesDir }) {
  const p = job.params || {};
  const fmt = FORMATS.find((f) => f.id === job.format) || FORMATS[0];
  const jobFile = path.join(stageDir, 'framegrid_job.json');
  const resultFile = path.join(stageDir, 'framegrid_result.json');
  const cfg = {
    jobName: job.name,
    map: p.map || '',
    sequence: p.sequence || '',
    preset: p.preset || '',
    outputDir: stageDir,
    start: task.start,
    end: task.end,
    format: fmt.id,
    width: Number(p.width) || 0,
    height: Number(p.height) || 0,
    resultFile,
  };
  const args = [
    job.project,
    `-ExecutePythonScript=${scriptPath(resourcesDir)}`,
    '-unattended', '-nosplash', '-nopause', '-nosound', '-windowed', '-ResX=1280', '-ResY=720',
    '-log', '-stdout', '-FullStdOutLogOutput', '-NoLoadingScreen', '-NoTextureStreaming',
  ];
  return {
    exe: install.path,
    args,
    env: { FRAMEGRID_UE_JOB: jobFile },
    files: [{ path: jobFile, content: JSON.stringify(cfg, null, 2) }],
    resultFile,
  };
}

function checkOutput(lines, code, { resultFile } = {}) {
  const result = resultFile ? readJson(resultFile, null) : null;
  if (!result) {
    return 'Unreal did not run the FrameGrid render script. Enable "Python Editor Script Plugin" and "Movie Render Queue" in the project.';
  }
  if (!result.success) return result.error || 'Movie Render Queue reported a failure.';
  return null;
}

function hint(error) {
  if (/plugin/i.test(error)) return 'Open the project in Unreal, go to Edit → Plugins, enable Python Editor Script Plugin and Movie Render Queue, then restart.';
  if (/sequence|map/i.test(error) && /load|find|invalid/i.test(error)) return 'Check the map and sequence paths. They look like /Game/Folder/Name.Name';
  return null;
}

module.exports = {
  id: 'unreal',
  label: 'Unreal Engine',
  short: 'UE',
  extensions: ['.uproject'],
  formats: FORMATS.map(({ id, label, ext }) => ({ id, label, ext, kind: 'sequence' })),
  detect,
  pickInstall,
  inspect,
  build,
  checkOutput,
  hint,
};
