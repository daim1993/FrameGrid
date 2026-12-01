'use strict';
// Runs one chunk on this PC: preflight checks, launch the engine, watch progress, publish frames.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');
const { spawn } = require('child_process');
const { IS_WIN, ensureDir, killTree, LineBuffer, existsSync } = require('./util');
const frames = require('./frames');
const { syncJob, uploadToHome, reachable } = require('../sync/transfer');

function applyPathMaps(p, maps) {
  if (!p || !Array.isArray(maps)) return p;
  const norm = (s) => String(s).replace(/\//g, '\\').replace(/\\+$/, '');
  const value = norm(p);
  for (const m of maps) {
    if (!m || !m.from || !m.to) continue;
    const from = norm(m.from);
    const to = norm(m.to);
    if (value.toLowerCase() === from.toLowerCase()) return to;
    if (value.toLowerCase().startsWith(`${from.toLowerCase()}\\`)) return to + value.slice(from.length);
  }
  return p;
}

function quoteForLog(a) {
  return /\s|"/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a;
}

function stageRoot(dataDir) {
  const profile = createHash('sha256').update(path.resolve(dataDir)).digest('hex').slice(0, 16);
  return path.join(os.tmpdir(), 'FrameGrid', 'stage-profiles', profile);
}

/**
 * @returns {Promise<{status:'done'|'partial'|'failed'|'cancelled', error?:string, frames:number, missing?:number[][], ext?:string, movieFile?:string, log:string[], renderSec:number}>}
 */
async function runTask({ job: rawJob, task, registry, settings, dataDir, log, onProgress, control, sync = {} }) {
  const started = Date.now();
  const buffer = new LineBuffer(400);
  const errorLines = [];
  const say = (line) => {
    buffer.push(`[FrameGrid] ${line}\n`);
  };
  const result = (status, extra = {}) => ({ status, frames: 0, log: buffer.tail(80), renderSec: Math.round((Date.now() - started) / 1000), ...extra });

  const maps = settings.value('pathMaps') || [];
  const job = { ...rawJob, project: applyPathMaps(rawJob.project, maps), output: { ...rawJob.output, dir: applyPathMaps(rawJob.output.dir, maps) } };
  const engine = registry.engine(job.engine);
  const install = registry.pick(job);
  if (!engine || !install) return result('failed', { error: `${engine ? engine.label : job.engine} is not installed on this PC.` });

  const remote = job.transfer === 'sync' && job.home && job.home.url;
  if (remote) {
    // Farm Sync: bring the project and everything it uses to this PC.
    try {
      say(`Getting project files from ${job.home.name || 'the submitting PC'}…`);
      const manifest = await sync.getManifest(job.id);
      const homeUrls = await reachable(job.home.urls || [job.home.url]);
      job.home = { ...job.home, url: homeUrls[0] || job.home.url };
      const peers = await reachable((job.sources || []).filter((u) => !(job.home.urls || []).includes(u)), 1500);
      job.sources = [...homeUrls, ...peers];
      const local = await syncJob({ job, manifest, sources: job.sources && job.sources.length ? job.sources : [job.home.url], extraSources: job.extraSources || [], token: settings.value('token'), onProgress: sync.onProgress, control, log, root: settings.value('cacheDir') || '' });
      job.project = local.project;
      job.local = local;
      if (sync.onSynced) sync.onSynced(job.id);
      say(local.downloaded ? `Received ${(local.downloaded / 1e6).toFixed(1)} MB of project files` : 'Project files already on this PC');
    } catch (err) {
      if (control && control.cancelled) return result('cancelled', { error: control.reason || 'Cancelled' });
      return result('failed', { error: `Could not get the project files: ${err.message}` });
    }
  }

  if (!existsSync(job.project)) {
    return result('failed', { error: `This PC cannot find the project: ${job.project}. Turn on "Send files automatically" when you submit, or put projects in a shared folder.` });
  }
  if (!remote) {
    try {
      ensureDir(job.output.dir);
      fs.accessSync(job.output.dir, fs.constants.W_OK);
    } catch (err) {
      return result('failed', { error: `This PC cannot write to the output folder ${job.output.dir} (${err.code || err.message}).` });
    }
  }

  const stageDir = fs.mkdtempSync(path.join(ensureDir(stageRoot(dataDir)), 'chunk-'));
  const logDir = ensureDir(path.join(dataDir, 'logs', 'tasks'));
  const logFile = fs.createWriteStream(path.join(logDir, `${task.id}.log`), { flags: 'a' });
  logFile.once('error', (err) => log('warn', `Could not write chunk log: ${err.message}`));
  const writeLog = (line) => logFile.write(`${line}\n`);

  try {
    if (engine.prepare) {
      say('Preparing engine…');
      await engine.prepare({ job, task, install, stageDir, dataDir, log, resourcesDir: registry.resourcesDir });
    }
    const cmd = engine.build({ job, task, install, stageDir, resourcesDir: registry.resourcesDir, dataDir });
    for (const f of cmd.files || []) fs.writeFileSync(f.path, f.content, 'utf8');

    const range = task.start == null ? 'project range' : `frames ${task.start}-${task.end}`;
    say(`${engine.label} ${install.version} · ${range}`);
    const cmdLine = [cmd.exe, ...cmd.args].map(quoteForLog).join(' ');
    writeLog(`\n===== ${new Date().toISOString()} ${job.name} ${range}\n${cmdLine}\n`);
    log('info', `Rendering "${job.name}" ${range} with ${engine.label}`);

    const child = spawn(cmd.exe, cmd.args, {
      cwd: cmd.cwd || stageDir,
      env: { ...process.env, ...(cmd.env || {}) },
      windowsHide: true,
      detached: !IS_WIN,
    });

    const onLine = (line) => {
      writeLog(line);
      if (/error/i.test(line) && errorLines.length < 60) errorLines.push(line);
    };
    child.stdout.on('data', (d) => buffer.push(d, onLine));
    child.stderr.on('data', (d) => buffer.push(d, onLine));

    const poll = setInterval(() => {
      if (control && control.cancelled) {
        killTree(child.pid);
        return;
      }
      if (onProgress) onProgress(frames.countRendered(stageDir), buffer.tail(30));
    }, 1500);

    const code = await new Promise((resolve) => {
      child.on('error', (err) => {
        buffer.push(`Could not start ${cmd.exe}: ${err.message}\n`, onLine);
        resolve(-1);
      });
      child.on('close', (c) => resolve(c == null ? -1 : c));
    });
    clearInterval(poll);
    buffer.flush(onLine);
    writeLog(`----- exit code ${code}`);

    if (control && control.cancelled) {
      return result('cancelled', { error: control.reason || 'Cancelled' });
    }

    const error = engine.checkOutput([...errorLines, ...buffer.tail(200)], code, { resultFile: cmd.resultFile });
    if (error && engine.crashReport) {
      const report = engine.crashReport({ project: job.project, started });
      if (report) buffer.push(`${report}\n`, writeLog);
    }

    if (job.kind === 'movie') {
      if (error) return result('failed', { error: withHint(engine, error) });
      if (remote) {
        const movies = frames.listRenderedMovies(stageDir);
        if (!movies.length) return result('failed', { error: 'The render finished but no movie file was written.' });
        const ext = frames.extOf(movies[0]);
        const name = frames.movieName(job.output, ext);
        say(`Sending ${name} to ${job.home.name || 'the submitting PC'}`);
        await uploadToHome(job.home.url, job.id, name, movies[0], settings.value('token'), control);
        return result('done', { frames: task.start == null ? 0 : task.end - task.start + 1, ext, movieFile: path.join(job.output.dir, name) });
      }
      const movie = await frames.publishMovie(stageDir, job.output);
      say(`Saved ${movie.file}`);
      return result('done', { frames: task.start == null ? 0 : task.end - task.start + 1, ext: movie.ext, movieFile: movie.file });
    }

    const rendered = frames.listRenderedImages(stageDir);
    const { mapped, missing } = frames.mapFrames(rendered, task.start, task.end);
    if (!mapped.length) {
      return result('failed', { error: withHint(engine, error || 'The render finished but no frames were written. Check the output format and the log.') });
    }
    say(remote ? `Sending ${mapped.length} frame(s) to ${job.home.name || 'the submitting PC'}` : `Copying ${mapped.length} frame(s) to ${job.output.dir}`);
    const published = [];
    let publishError;
    for (const item of mapped) {
      try {
        if (control && control.cancelled) return result('cancelled', { error: control.reason || 'Cancelled' });
        if (remote) {
          await uploadToHome(job.home.url, job.id, frames.frameName(job.output, item.frame, item.ext), item.file, settings.value('token'), control);
        } else {
          await frames.publishFrame(item, job.output);
        }
        published.push(item.frame);
      } catch (err) {
        if (control && control.cancelled) return result('cancelled', { error: control.reason || 'Cancelled' });
        publishError = err.message || String(err);
        break;
      }
    }
    if (publishError && (!published.length || task.start == null || task.end == null)) {
      return result('failed', { error: publishError });
    }
    const ext = mapped[0].ext === 'jpeg' ? 'jpg' : mapped[0].ext;
    if (publishError) {
      const saved = new Set(published);
      const unsaved = [];
      for (let frame = task.start; frame <= task.end; frame += 1) if (!saved.has(frame)) unsaved.push(frame);
      return result('partial', { frames: published.length, missing: frames.toRanges(unsaved), ext, error: publishError });
    }
    if (missing.length) {
      const text = `${published.length} of ${task.end - task.start + 1} frames rendered${error ? ` (${error})` : ''}`;
      return result('partial', { frames: published.length, missing, ext, error: text });
    }
    if (error) say(`Engine reported "${error}" but all frames were written, so the chunk counts as done.`);
    return result('done', { frames: published.length, ext });
  } catch (err) {
    return result('failed', { error: err.message || String(err) });
  } finally {
    logFile.end();
    const keep = settings.value('keepStageOnFail');
    if (!keep) fs.rm(stageDir, { recursive: true, force: true }, () => {});
  }
}

function withHint(engine, error) {
  const hint = engine && engine.hint ? engine.hint(error) : null;
  return hint ? `${error} — ${hint}` : error;
}

function cleanStage(dataDir) {
  try {
    fs.rmSync(stageRoot(dataDir), { recursive: true, force: true });
  } catch { /* in use */ }
}

module.exports = { runTask, applyPathMaps, cleanStage };
