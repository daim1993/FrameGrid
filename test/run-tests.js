'use strict';
// Backend tests: run with `npm test` (plain Node, no Electron needed).
process.env.FRAMEGRID_MOCK = '1';
process.env.FRAMEGRID_OFFLINE_MS = '4000';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dgram = require('dgram');
const { EventEmitter } = require('events');

const { Settings } = require('../src/core/settings');
const { Manager } = require('../src/core/manager');
const { RenderNode } = require('../src/core/node');
const { Listener, discoverOnce, MAGIC } = require('../src/core/discovery');
const { EngineRegistry, ENGINES } = require('../src/engines');
const frames = require('../src/core/frames');
const { applyPathMaps } = require('../src/core/runner');
const { listCompositions } = require('../src/engines/aep-parser');
const { sleep } = require('../src/core/util');

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name} (${Date.now() - t0} ms)`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.log(`  ✗ ${name}\n    ${err.stack}`);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-test-'));
const noLog = () => {};

function riffChunk(id, data) {
  const head = Buffer.alloc(8);
  head.write(id, 0, 'ascii');
  head.writeUInt32BE(data.length, 4);
  const padByte = data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0);
  return Buffer.concat([head, data, padByte]);
}
function list(type, children) {
  return riffChunk('LIST', Buffer.concat([Buffer.from(type, 'ascii'), ...children]));
}
function item(type, name, children = []) {
  const idta = Buffer.alloc(18);
  idta.writeUInt16BE(type, 0);
  return list('Item', [riffChunk('idta', idta), riffChunk('Utf8', Buffer.from(name, 'utf8')), ...children]);
}

/** After Effects without the right templates, played by test/fake-ae.js. */
async function afterEffectsTests() {
  if (process.platform === 'win32') return; // the stand-in is a script, Windows would need a real .exe
  const { runTask } = require('../src/core/runner');
  const templates = require('../src/engines/ae-templates');
  const { findFfmpeg } = require('../src/core/encoder');
  const { spawnSync } = require('child_process');
  const ff = findFfmpeg('');
  process.env.FAKE_AE_FFMPEG = ff;
  const T = (format, channels = 0, color = 1, depth = channels ? 32 : 24, more = {}) => ({ format, channels, color, depth, ...more });
  const standard = { 'High Quality': T('QuickTime'), 'High Quality with Alpha': T('QuickTime', 1), 'Multi-Machine Sequence': T('Photoshop Sequence', 1), 'TIFF Sequence with Alpha': T('TIFF Sequence', 1), '_HIDDEN X-Factor 8': T('TIFF Sequence', 1) };
  let n = 0;
  const pc = (list, more = {}) => {
    const dir = path.join(tmp, `ae%pc ${n += 1}`); // % and a space: both have special meanings somewhere
    fs.mkdirSync(dir, { recursive: true });
    for (const exe of ['aerender.exe', 'AfterFX.com']) fs.writeFileSync(path.join(dir, exe), `#!${process.execPath}\n${fs.readFileSync(path.join(__dirname, 'fake-ae.js'), 'utf8')}`, { mode: 0o755 });
    const file = path.join(dir, 'state.json');
    fs.writeFileSync(file, JSON.stringify({ templates: list, ...more }));
    const install = { path: path.join(dir, 'aerender.exe'), afterfx: path.join(dir, 'AfterFX.com'), version: 'fake' };
    return {
      dir, install, state: () => JSON.parse(fs.readFileSync(file, 'utf8')),
      change: (fn) => { const s = JSON.parse(fs.readFileSync(file, 'utf8')); fn(s); fs.writeFileSync(file, JSON.stringify(s)); },
      render: async (format, extra = {}) => {
        const out = path.join(dir, `out-${format}-${n += 1}`);
        const messages = [];
        const settings = new Settings(path.join(dir, 'data'));
        const movie = /^m/.test(format);
        const res = await runTask({
          job: { id: 'j', name: 'Test', engine: 'aftereffects', project: __filename, format, kind: movie ? 'movie' : 'sequence', params: { comp: 'Main', ...extra }, output: { dir: out, prefix: 'f_', pad: 5 } },
          task: movie ? { id: 't', start: null, end: null } : { id: 't', start: 9, end: 12 },
          registry: { engine: () => ENGINES.aftereffects, pick: () => install, resourcesDir: '' },
          settings, dataDir: path.join(dir, 'data'), log: (level, m) => messages.push(`${level}: ${m}`), control: {},
        });
        return { ...res, out, messages, files: fs.existsSync(out) ? fs.readdirSync(out).sort() : [] };
      },
    };
  };
  const four = (ext) => [9, 10, 11, 12].map((i) => `f_${String(i).padStart(5, '0')}.${ext}`);
  const pixels = (file, fmt) => {
    const r = spawnSync(ff, ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', fmt, 'pipe:1']);
    assert.strictEqual(r.status, 0, String(r.stderr));
    return r.stdout;
  };
  const near = (actual, expected, by, label) => expected.forEach((v, i) => assert.ok(Math.abs(actual[i] - v) <= by, `${label}: ${[...actual]} instead of ${expected}`));
  const left = 0; const right = 63;
  const px = (buf, i, size = 4) => buf.subarray(i * size, i * size + size);

  await test('after effects setup script is plain ES3 without risky constructs', () => {
    const js = templates.script('C:\\Users\\Jo "x"\\$& result.json');
    new (require('vm').Script)(js);
    assert.ok(js.includes('C:\\\\Users\\\\Jo \\"x\\"\\\\$& result.json'));
    assert.ok(!/\b(let|const|class)\s|=>|`|JSON\.|\.forEach|\.indexOf|\.map\(|\.trim\(|,\s*[\]}]/.test(js.replace(/\/\/.*$/gm, '')));
    assert.ok(!js.includes('"Format":') && !/set\("Format"/.test(js));
  });

  await test('after effects without PNG template: PNG, PNG + alpha and JPEG still come out right', async () => {
    const p = pc(standard);
    const png = await p.render('png');
    assert.strictEqual(png.status, 'done', png.error);
    assert.strictEqual(png.ext, 'png');
    assert.deepStrictEqual(png.files, four('png'));
    near(px(pixels(path.join(png.out, png.files[0]), 'rgba'), left), [200, 100, 50, 255], 0, 'png');
    near(px(pixels(path.join(png.out, png.files[0]), 'rgba'), right), [100, 50, 25, 255], 1, 'png on black');
    const a = await p.render('png_alpha');
    assert.deepStrictEqual(a.files, four('png'));
    near(px(pixels(path.join(a.out, a.files[3]), 'rgba'), right), [200, 100, 50, 128], 1, 'png alpha is straight');
    const jpg = await p.render('jpg');
    assert.deepStrictEqual(jpg.files, four('jpg'));
    near(px(pixels(path.join(jpg.out, jpg.files[0]), 'rgb24'), left, 3), [200, 100, 50], 4, 'jpg');
    const s = p.state();
    assert.strictEqual(s.launches, 1, 'After Effects is opened once per PC');
    assert.ok(s.quit && s.templates['FrameGrid TIFF'] && s.templates['FrameGrid TIFF Float'] && !s.templates['FrameGrid PNG']);
    assert.deepStrictEqual(s.renders, ['FrameGrid TIFF RGB', 'FrameGrid TIFF', 'FrameGrid TIFF RGB']);
  });

  await test('after effects EXR through 32-bit TIFF keeps values above white', async () => {
    const p = pc(standard);
    const r = await p.render('exr');
    assert.strictEqual(r.status, 'done', r.error);
    assert.deepStrictEqual(r.files, four('exr'));
    assert.strictEqual(frames.isComplete(path.join(r.out, r.files[0])), true);
    const raw = pixels(path.join(r.out, r.files[0]), 'gbrapf32le');
    const at = (plane, i) => raw.readFloatLE((plane * 64 * 40 + i) * 4);
    near([at(2, left), at(0, left), at(1, left), at(3, left)], [2.5, 0.25, 0.125, 1], 0.001, 'exr');
    near([at(2, 64 * 39 + right), at(3, 64 * 39 + right)], [2.5 * 128 / 255, 128 / 255], 0.001, 'exr premultiplied');
    assert.ok(!r.messages.some((m) => m.startsWith('warn')), r.messages.join('\n'));
    const plain = await pc(standard, { silent: true }).render('exr'); // only 8-bit colors: says so
    const eight = pixels(path.join(plain.out, plain.files[0]), 'gbrapf32le');
    near([eight.readFloatLE(2 * 64 * 40 * 4), eight.readFloatLE(3 * 64 * 40 * 4)], [200 / 255, 1], 0.0006, '8-bit exr');
    assert.ok(plain.messages.some((m) => /^warn: .*8\/16-bit/.test(m)), plain.messages.join('\n'));
  });

  await test('after effects: a PNG template of the user becomes the FrameGrid template', async () => {
    const p = pc({ ...standard, 'half size png': T('PNG Sequence', 1, 1, 32, { resize: true }), 'my png': T('PNG Sequence', 1, 0) });
    const r = await p.render('png');
    assert.deepStrictEqual(r.files, four('png'));
    assert.deepStrictEqual(p.state().renders, ['FrameGrid PNG']);
    assert.deepStrictEqual(p.state().templates['FrameGrid PNG'], { format: 'PNG Sequence', channels: 0, color: 0, depth: 24, resize: false });
  });

  await test('after effects: templates lost after the setup are made again during the render', async () => {
    const p = pc(standard);
    await p.render('png');
    p.change((s) => { for (const k of Object.keys(s.templates)) if (k.startsWith('FrameGrid')) delete s.templates[k]; });
    const marker = path.join(p.dir, 'data', 'ae-templates', fs.readdirSync(path.join(p.dir, 'data', 'ae-templates')).find((f) => /^\w{10}\.json$/.test(f)));
    fs.writeFileSync(marker, JSON.stringify({ ...JSON.parse(fs.readFileSync(marker, 'utf8')), at: Date.now() - 3600000 }));
    const r = await p.render('png');
    assert.strictEqual(r.status, 'done', r.error);
    assert.strictEqual(p.state().launches, 2);
    assert.strictEqual(p.state().renders.at(-1), 'FrameGrid TIFF RGB');
  });

  await test('after effects: setup impossible, TIFF template deleted: goes on until something works', async () => {
    const p = pc({ 'Multi-Machine Sequence': T('Photoshop Sequence', 1) }, { silent: true });
    const r = await p.render('png');
    assert.strictEqual(r.status, 'done', r.error);
    assert.deepStrictEqual(r.files, four('png'));
    assert.deepStrictEqual(p.state().renders, ['TIFF Sequence with Alpha', 'Multi-Machine Sequence']);
    const again = await p.render('png');
    assert.strictEqual(again.status, 'done');
    assert.strictEqual(p.state().renders.length, 3, 'remembers which template is missing');
    assert.ok(p.state().launches <= 2, 'does not open After Effects for every chunk');
  });

  await test('after effects: scripts may not write files: the exit code is enough', async () => {
    const p = pc(standard, { noWrite: true });
    const r = await p.render('png_alpha');
    assert.strictEqual(r.status, 'done', r.error);
    assert.deepStrictEqual(p.state().renders, ['FrameGrid TIFF']);
    assert.ok(p.state().quit);
  });

  await test('after effects open on the PC: nothing is started in it, frames still render', async () => {
    const p = pc(standard);
    const data = path.join(p.dir, 'data');
    const report = await templates.setup(p.install, data, noLog, { deps: { isOpen: async () => true } });
    assert.ok(report.open && !p.state().launches);
    assert.strictEqual(templates.readReport(p.install, data), null, 'tried again when it is closed');
    p.change((s) => { s.busy = true; });
    const late = await templates.setup(p.install, data, noLog, { deps: { isOpen: async () => false } });
    assert.ok(late.open && !p.state().closedUserProject, 'the project of the user stays open');
    assert.strictEqual((await p.render('png')).status, 'done');
  });

  await test('after effects without H.264 template makes the MP4 from QuickTime, with sound', async () => {
    const p = pc(standard);
    const r = await p.render('mp4');
    assert.strictEqual(r.status, 'done', r.error);
    assert.deepStrictEqual(r.files, ['f.mp4']);
    const info = spawnSync(ff, ['-i', path.join(r.out, 'f.mp4')], { encoding: 'utf8' }).stderr;
    assert.ok(/Video: h264/.test(info) && /Audio: aac/.test(info), info);
    const mov = await p.render('mov_alpha');
    assert.deepStrictEqual(mov.files, ['f.mov']);
  });

  await test('after effects: own template missing is explained, wrong file ending is corrected', async () => {
    const p = pc({ ...standard, Mine: T('JPEG Sequence') });
    const bad = await p.render('custom', { omTemplate: 'Nope' });
    assert.strictEqual(bad.status, 'failed');
    assert.ok(/exactly the same name/.test(bad.error), bad.error);
    assert.strictEqual(p.state().renders.length, 1);
    const good = await p.render('custom', { omTemplate: 'Mine' });
    assert.deepStrictEqual(good.files, four('jpg'));
    const none = await pc({}, { silent: true }).render('tif');
    assert.ok(none.status === 'failed' && /template/i.test(none.error), none.error);
  });

  await test('after effects: only real template errors count as template errors', () => {
    assert.ok(templates.isTemplateError('aerender ERROR: No output module template was found with the given name.'));
    assert.ok(!templates.isTemplateError('aerender ERROR: No render settings template was found with the given name.'));
    assert.ok(!templates.isTemplateError('After Effects error: Unable to open file E:\\Templates\\a.aep.'));
    assert.ok(!templates.isTemplateError('aerender ERROR: No comp was found with the given name.'));
  });
}

(async () => {
  console.log('\nUnit tests');

  await test('discovery survives a bind error and ignores invalid announcements', async () => {
    const createSocket = dgram.createSocket;
    let socket;
    const fakeSocket = (bind) => {
      socket = new EventEmitter();
      socket.bind = bind;
      socket.close = () => {};
      return socket;
    };
    try {
      dgram.createSocket = () => fakeSocket(() => socket.emit('error', new Error('UDP port is busy')));
      assert.strictEqual(await discoverOnce({ farmName: 'TestFarm' }), null);
      dgram.createSocket = () => fakeSocket((_port, ready) => ready());
      const listener = new Listener({ farmName: 'TestFarm' });
      assert.strictEqual(await listener.start(), true);
      const packet = { magic: MAGIC, farm: 'testfarm', id: 'manager1', port: 47800 };
      for (const data of [{ ...packet, farm: 3 }, { ...packet, port: -1 }, { ...packet, id: null }, packet]) {
        socket.emit('message', Buffer.from(JSON.stringify(data)), { address: '10.0.0.2' });
      }
      assert.deepStrictEqual(listener.managers().map((m) => m.url), ['http://10.0.0.2:47800']);
      listener.stop();
    } finally {
      dgram.createSocket = createSocket;
    }
  });

  await test('a late completion cannot finish a newer attempt on the same worker', () => {
    const farm = new Manager({ dataDir: path.join(tmp, 'attempts'), log: noLog });
    farm.heartbeat({ name: 'NODE', engines: { blender: {} } }, {});
    const job = farm.createJob({ engine: 'blender', project: __filename, start: 1, end: 1, output: { dir: tmp } });
    const first = farm.claim({ name: 'NODE' }).task;
    farm.requeue(farm.findJob(job.id), farm.findTask(first.id).task, 'connection lost');
    const second = farm.claim({ name: 'NODE' }).task;
    assert.strictEqual(first.id, second.id);
    assert.strictEqual(farm.heartbeat({ name: 'NODE', taskId: first.id, attempt: first.attempt }, {}).cancel, true);
    assert.strictEqual(farm.finish(first.id, { name: 'NODE', attempt: first.attempt, status: 'done' }).ignored, true);
    assert.strictEqual(farm.findTask(second.id).task.status, 'running');
    farm.finish(second.id, { name: 'NODE', attempt: second.attempt, status: 'done', frames: 1 });
    assert.strictEqual(farm.findJob(job.id).status, 'done');
    farm.stop();
  });

  await test('aep parser finds compositions (incl. nested folders)', () => {
    const body = Buffer.concat([
      Buffer.from('Egg!'),
      list('Fold', [
        item(1, 'Root', [list('Sfdr', [
          item(4, 'Main Comp'),
          item(7, 'footage.mov'),
          item(1, 'Precomps', [list('Sfdr', [item(4, 'Logo Sting'), item(4, 'Ünïcode comp')])]),
        ])]),
      ]),
    ]);
    const head = Buffer.alloc(8);
    head.write('RIFX', 0, 'ascii');
    head.writeUInt32BE(body.length, 4);
    const file = path.join(tmp, 'test.aep');
    fs.writeFileSync(file, Buffer.concat([head, body]));
    assert.deepStrictEqual(listCompositions(file).sort(), ['Logo Sting', 'Main Comp', 'Ünïcode comp']);
  });

  await test('frame mapping: absolute, offset, order, missing', () => {
    const mk = (nums) => nums.map((n) => ({ file: `f${n}.png`, num: n, ext: 'png' }));
    let r = frames.mapFrames(mk([11, 12, 13]), 11, 15);
    assert.deepStrictEqual(r.mapped.map((m) => m.frame), [11, 12, 13]);
    assert.deepStrictEqual(r.missing, [[14, 15]]);
    r = frames.mapFrames(mk([0, 1, 2, 3, 4]), 11, 15);
    assert.deepStrictEqual(r.mapped.map((m) => m.frame), [11, 12, 13, 14, 15]);
    assert.deepStrictEqual(r.missing, []);
    r = frames.mapFrames(mk([1, 2, 4]), 101, 104);
    assert.deepStrictEqual(r.mapped.map((m) => m.frame), [101, 102, 104]);
    assert.deepStrictEqual(r.missing, [[103, 103]]);
    r = frames.mapFrames(mk([5, 6]), null, null);
    assert.deepStrictEqual(r.mapped.map((m) => m.frame), [5, 6]);
    assert.strictEqual(frames.parseFrameNumber('Shot01.00042.exr'), 42);
    assert.strictEqual(frames.parseFrameNumber('frame_[00007].exr'), 7);
    assert.strictEqual(frames.parseFrameNumber('frame_0012.png'), 12);
  });

  await test('path mapping', () => {
    const maps = [{ from: '\\\\MAIN\\Projects', to: 'P:\\' }];
    assert.strictEqual(applyPathMaps('\\\\MAIN\\Projects\\shot\\a.blend', maps), 'P:\\shot\\a.blend');
    assert.strictEqual(applyPathMaps('\\\\main\\projects', maps), 'P:');
    assert.strictEqual(applyPathMaps('D:\\other\\a.blend', maps), 'D:\\other\\a.blend');
  });

  await test('blender command line', () => {
    const cmd = ENGINES.blender.build({
      job: { project: 'C:\\p\\a.blend', format: 'png', params: { scene: 'Scene', camera: 'Cam', percent: 50, device: 'OPTIX' } },
      task: { start: 11, end: 20 },
      install: { path: 'blender.exe' },
      stageDir: 'C:\\stage',
    });
    const a = cmd.args;
    assert.deepStrictEqual(a.slice(0, 4), ['-b', 'C:\\p\\a.blend', '-S', 'Scene']);
    assert.ok(a.indexOf('-o') < a.indexOf('-a') && a.indexOf('-s') < a.indexOf('-a'));
    assert.strictEqual(a[a.indexOf('-F') + 1], 'PNG');
    assert.ok(a[a.indexOf('-o') + 1].endsWith('frame_#####'));
    assert.deepStrictEqual(a.slice(-3), ['--', '--cycles-device', 'OPTIX']);
    assert.ok(cmd.files[0].content.includes('resolution_percentage = 50'));
    assert.ok(cmd.files[0].content.includes('"Cam"'));
  });

  await test('after effects command line', () => {
    const cmd = ENGINES.aftereffects.build({
      job: { project: 'C:\\p\\a.aep', format: 'tif', kind: 'sequence', params: { comp: 'Main Comp' } },
      task: { start: 0, end: 49 },
      install: { path: 'aerender.exe' },
      stageDir: 'C:\\stage',
    });
    const a = cmd.args;
    assert.strictEqual(a[a.indexOf('-comp') + 1], 'Main Comp');
    assert.strictEqual(a[a.indexOf('-OMtemplate') + 1], 'TIFF Sequence with Alpha');
    assert.ok(a[a.indexOf('-output') + 1].endsWith('frame_[#####].tif'));
    assert.strictEqual(ENGINES.aftereffects.checkOutput(['aerender ERROR: No comp was found with the given name.'], 0), 'aerender ERROR: No comp was found with the given name.');
  });

  await afterEffectsTests();

  await test('3ds max and unreal command lines', () => {
    const max = ENGINES.max.build({ job: { project: 'C:\\p\\a.max', format: 'exr', params: { camera: 'Cam01' } }, task: { start: 1, end: 5 }, install: { path: 'C:\\Max\\3dsmaxcmd.exe' }, stageDir: 'C:\\stage' });
    assert.ok(max.args.includes('-start:1') && max.args.includes('-end:5') && max.args.includes('-camera:Cam01'));
    assert.ok(max.args.some((x) => x.startsWith('-outputName:') && x.endsWith('frame_.exr')));
    const resources = path.join(__dirname, '..', 'src', 'resources');
    const stage = fs.mkdtempSync(path.join(tmp, 'ue-'));
    const ue = ENGINES.unreal.build({ job: { name: 'x', project: 'C:\\p\\Game.uproject', format: 'exr', params: { map: '/Game/M.M', sequence: '/Game/S.S' } }, task: { start: 10, end: 19 }, install: { path: 'UnrealEditor-Cmd.exe' }, stageDir: stage, resourcesDir: resources });
    const cfg = JSON.parse(ue.files[0].content);
    assert.strictEqual(cfg.start, 10);
    assert.strictEqual(cfg.end, 19);
    assert.ok(ue.args.some((x) => x.startsWith('-ExecutePythonScript=')));
    assert.strictEqual(ue.env.FRAMEGRID_UE_JOB, ue.files[0].path);
  });

  console.log('\nFarm tests (manager + 2 nodes, mock engine)');
  const dataDir = path.join(tmp, 'manager');
  const manager = new Manager({ dataDir, version: 'test', log: noLog });
  const port = 47900 + Math.floor(Math.random() * 50);
  await manager.start({ port, token: 'secret', farmName: 'TestFarm' });
  const url = `http://127.0.0.1:${port}`;

  const makeNode = (name) => {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir, { recursive: true });
    const settings = new Settings(dir);
    settings.set({ workerName: name, token: 'secret' });
    const registry = new EngineRegistry({ settings, resourcesDir: path.join(__dirname, '..', 'src', 'resources'), dataDir: dir, log: noLog });
    const node = new RenderNode({ settings, registry, dataDir: dir, version: 'test', log: noLog, resolveManager: async () => url });
    node.start();
    return node;
  };
  const nodeA = makeNode('NODE-A');
  const nodeB = makeNode('NODE-B');

  const api = async (method, route, body, token = 'secret') => {
    const res = await fetch(url + route, { method, headers: { 'Content-Type': 'application/json', 'x-framegrid-token': token }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, data: await res.json() };
  };
  const waitFor = async (fn, timeoutMs, label) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const v = await fn();
      if (v) return v;
      await sleep(250);
    }
    throw new Error(`timeout waiting for ${label}`);
  };

  await test('wrong password is rejected', async () => {
    const r = await api('GET', '/api/state', null, 'nope');
    assert.strictEqual(r.status, 401);
  });

  await test('both nodes register with all four engines', async () => {
    await waitFor(async () => (await api('GET', '/api/state')).data.workers.filter((w) => w.online).length === 2, 8000, 'nodes');
    const s = (await api('GET', '/api/state')).data;
    assert.deepStrictEqual(Object.keys(s.workers[0].engines).sort(), ['aftereffects', 'blender', 'max', 'unreal']);
  });

  const out1 = path.join(tmp, 'out1');
  let job1;
  await test('blender job renders 40 frames split across both nodes', async () => {
    const r = await api('POST', '/api/jobs', { engine: 'blender', project: __filename, format: 'png', start: 1, end: 40, chunk: 5, output: { dir: out1, prefix: 'shot_' }, params: { mockDelay: 60 } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.data));
    job1 = r.data;
    assert.strictEqual(job1.tasks.length, 8);
    const done = await waitFor(async () => {
      const j = (await api('GET', '/api/state')).data.jobs.find((x) => x.id === job1.id);
      return j.status === 'done' ? j : null;
    }, 30000, 'job1 done');
    assert.strictEqual(done.done, 40);
    const files = fs.readdirSync(out1).filter((f) => f.endsWith('.png'));
    assert.strictEqual(files.length, 40);
    assert.ok(files.includes('shot_00001.png') && files.includes('shot_00040.png'));
    const workers = new Set(done.tasks.map((t) => t.w));
    assert.ok(workers.has('NODE-A') && workers.has('NODE-B'), `expected both nodes, got ${[...workers]}`);
  });

  await test('preview endpoint serves the latest frame', async () => {
    const res = await fetch(`${url}/api/jobs/${job1.id}/preview`, { headers: { 'x-framegrid-token': 'secret' } });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get('content-type'), 'image/png');
    assert.strictEqual(res.headers.get('x-frame'), '40');
    await res.arrayBuffer();
    const cached = await fetch(`${url}/api/jobs/${job1.id}/preview?lastFrame=40`, { headers: { 'x-framegrid-token': 'secret' } });
    assert.strictEqual(cached.status, 204);
  });

  await test('crash mid-chunk keeps finished frames and retries only the missing ones', async () => {
    const out = path.join(tmp, 'out2');
    const r = await api('POST', '/api/jobs', { engine: 'aftereffects', project: __filename, format: 'png', start: 1, end: 20, chunk: 10, maxRetries: 1, output: { dir: out, prefix: 'f_' }, params: { comp: 'Main', mockDelay: 30, mockFailAt: 7 } });
    const id = r.data.id;
    const j = await waitFor(async () => {
      const x = (await api('GET', '/api/state')).data.jobs.find((y) => y.id === id);
      return ['failed', 'done'].includes(x.status) ? x : null;
    }, 30000, 'job2 settled');
    assert.strictEqual(j.status, 'failed');
    const files = fs.readdirSync(out).filter((f) => f.endsWith('.png'));
    assert.strictEqual(files.length, 16, `frames on disk: ${files.join(',')}`); // 1-6 and 11-20 survive
    assert.ok(!files.includes('f_00007.png'));
    assert.ok(j.tasks.some((t) => t.s === 7 && t.e === 10 && t.st === 'failed'));
    assert.strictEqual(j.done, 16);
    assert.strictEqual(j.failed, 4);
  });

  await test('cancel stops the running chunk', async () => {
    const out = path.join(tmp, 'out3');
    const r = await api('POST', '/api/jobs', { engine: 'max', project: __filename, format: 'png', start: 1, end: 400, chunk: 200, output: { dir: out, prefix: 'c_' }, params: { mockDelay: 100 } });
    const id = r.data.id;
    await waitFor(async () => (await api('GET', '/api/state')).data.jobs.find((y) => y.id === id).tasks.some((t) => t.st === 'running'), 8000, 'running');
    await api('POST', `/api/jobs/${id}/cancel`);
    await waitFor(async () => !nodeA.current && !nodeB.current, 10000, 'nodes idle after cancel');
    const j = (await api('GET', '/api/state')).data.jobs.find((y) => y.id === id);
    assert.strictEqual(j.status, 'cancelled');
    const count = fs.existsSync(out) ? fs.readdirSync(out).length : 0;
    assert.ok(count < 50, `cancel should stop early, got ${count} frames`);
  });

  await test('chunks of a node that disappears are re-queued and finished by the other node', async () => {
    const out = path.join(tmp, 'out4');
    const r = await api('POST', '/api/jobs', { engine: 'unreal', project: __filename, format: 'png', start: 1, end: 30, chunk: 15, output: { dir: out, prefix: 'u_' }, params: { map: '/Game/M.M', sequence: '/Game/S.S', mockDelay: 120 } });
    const id = r.data.id;
    await waitFor(async () => nodeA.current && nodeB.current, 8000, 'both rendering');
    // simulate a crash of node B: stop heartbeats and kill its render
    nodeB.running = false;
    await nodeB.cancelCurrent('simulated crash', true);
    const j = await waitFor(async () => {
      const x = (await api('GET', '/api/state')).data.jobs.find((y) => y.id === id);
      return x.status === 'done' ? x : null;
    }, 30000, 'job4 done by node A');
    assert.strictEqual(fs.readdirSync(out).length, 30);
    assert.ok(j.tasks.every((t) => t.w === 'NODE-A'));
  });

  await test('state survives a manager restart', async () => {
    manager.stop();
    const m2 = new Manager({ dataDir, version: 'test', log: noLog });
    assert.ok(m2.jobs.length >= 4);
    assert.ok(m2.jobs.find((j) => j.id === job1.id).tasks.every((t) => t.status === 'done'));
  });

  await nodeA.stop();
  await nodeB.stop();

  // ---------------------------------------------------------------- Farm Sync
  console.log('\nFarm Sync tests (no shared folders)');
  const { collectDependencies } = require('../src/sync/deps');
  const { PeerServer } = require('../src/sync/peer');
  const { readProject } = require('../src/engines/aep-parser');
  const homeRoot = path.join(tmp, 'home-pc');
  const footageDir = path.join(homeRoot, 'footage');
  fs.mkdirSync(footageDir, { recursive: true });
  for (let i = 1; i <= 3; i += 1) fs.writeFileSync(path.join(footageDir, `plate_${String(i).padStart(4, '0')}.png`), `frame ${i}`);
  fs.writeFileSync(path.join(footageDir, 'unrelated.txt'), 'x');

  // a tiny .aep with one composition (cdta) and one footage item (alas → plate_0001.png)
  const cdta = Buffer.alloc(204);
  cdta.writeUInt32BE(10, 44); cdta.writeUInt32BE(1, 48); // duration 10 s
  cdta.writeUInt32BE(0xffffffff, 36); cdta.writeUInt32BE(1, 40); // work area to end
  cdta.writeInt32BE(0, 28); cdta.writeUInt32BE(1, 32);
  cdta.writeUInt16BE(1920, 140); cdta.writeUInt16BE(1080, 142);
  cdta.writeUInt16BE(25, 156); cdta.writeInt32BE(0, 164); cdta.writeUInt32BE(1, 168);
  const alasJson = JSON.stringify({ ascendcount_base: 1, ascendcount_target: 1, fullpath: path.join(footageDir, 'plate_0001.png'), platform: 1, target_is_folder: false });
  const missingJson = JSON.stringify({ fullpath: path.join(homeRoot, 'gone', 'lost.mov'), platform: 1, target_is_folder: false });
  const footageItem = (json) => { const id = Buffer.alloc(18); id.writeUInt16BE(7, 0); return list('Item', [riffChunk('idta', id), riffChunk('Utf8', Buffer.from('')), list('Pin ', [list('Als2', [riffChunk('alas', Buffer.from(json))])])]); };
  const compIdta = Buffer.alloc(18); compIdta.writeUInt16BE(4, 0);
  const aepBody = Buffer.concat([Buffer.from('Egg!'), list('Fold', [list('Item', [riffChunk('idta', compIdta), riffChunk('Utf8', Buffer.from('Final Comp')), riffChunk('cdta', cdta)]), footageItem(alasJson), footageItem(missingJson)])]);
  const aepHead = Buffer.alloc(8); aepHead.write('RIFX', 0, 'ascii'); aepHead.writeUInt32BE(aepBody.length, 4);
  const aepFile = path.join(homeRoot, 'project', 'promo.aep');
  fs.mkdirSync(path.dirname(aepFile), { recursive: true });
  fs.writeFileSync(aepFile, Buffer.concat([aepHead, aepBody, Buffer.from('<x:xmpmeta/>')]));

  await test('After Effects: composition frame range and footage are read from the .aep', () => {
    const p = readProject(aepFile);
    assert.deepStrictEqual(p.comps.map((c) => [c.name, c.fps, c.start, c.end, c.workStart, c.workEnd]), [['Final Comp', 25, 0, 249, 0, 249]]);
    assert.strictEqual(p.footage.length, 2);
  });

  await test('dependencies: image sequence siblings found, missing footage reported', () => {
    const deps = collectDependencies('aftereffects', aepFile, {});
    const names = deps.files.map((f) => path.basename(f.path)).sort();
    assert.deepStrictEqual(names, ['plate_0001.png', 'plate_0002.png', 'plate_0003.png', 'promo.aep']);
    assert.strictEqual(deps.missing.length, 1);
    assert.ok(deps.missing[0].endsWith('lost.mov'));
  });

  await test('After Effects: footage paths point at the node copy after localizing', () => {
    const work = path.join(tmp, 'ae-work');
    const { mirrorPath } = require('../src/sync/paths');
    const local = mirrorPath(work, aepFile);
    fs.mkdirSync(path.dirname(local), { recursive: true });
    fs.copyFileSync(aepFile, local);
    const plate = mirrorPath(work, path.join(footageDir, 'plate_0001.png'));
    fs.mkdirSync(path.dirname(plate), { recursive: true });
    fs.writeFileSync(plate, 'frame 1');
    const job = { project: local, local: { work } };
    ENGINES.aftereffects.localizeProject(job, noLog);
    assert.ok(job.project.endsWith('.framegrid.aep'));
    const after = readProject(job.project);
    assert.ok(after.footage.some((f) => f.path === plate), JSON.stringify(after.footage));
    assert.ok(after.footage.some((f) => f.path.endsWith('lost.mov'))); // missing ones untouched
    assert.strictEqual(after.comps[0].name, 'Final Comp');
  });

  // ---- files that are not where the project says (moved project, other drive, other PC)
  const { Locator } = require('../src/sync/locate');
  const { addRemote } = require('../src/sync/deps');
  const { syncJob: syncFiles, askFarm } = require('../src/sync/transfer');
  const makeAep = (file, footage) => {
    const body = Buffer.concat([Buffer.from('Egg!'), list('Fold', [
      list('Item', [riffChunk('idta', compIdta), riffChunk('Utf8', Buffer.from('Main')), riffChunk('cdta', cdta)]),
      ...footage.map((fp) => footageItem(JSON.stringify({ fullpath: fp, platform: 1, target_is_folder: false }))),
    ])]);
    const head = Buffer.alloc(8); head.write('RIFX', 0, 'ascii'); head.writeUInt32BE(body.length, 4);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.concat([head, body]));
  };
  const put = (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); };
  const old = path.join(tmp, 'old-drive'); // never created: the project was made somewhere else
  const movedRoot = path.join(homeRoot, 'moved-job');
  const movedAep = path.join(movedRoot, 'ae', 'vault.aep');
  const wantClip = path.join(old, 'Vault', 'shots', 'clipA.mov');
  const wantSeq = path.join(old, 'Vault', 'shots', 'seq', 'img_0001.png');
  const wantRoot = path.join(old, 'Vault 3840x1920 30fps mirrored.mp4');
  const wantMusic = path.join(old, 'audio', 'music.wav');
  const wantRemote = path.join(old, 'renders_in', 'remote_clip.mov');
  makeAep(movedAep, [wantClip, wantSeq, wantRoot, wantMusic, wantRemote]);
  put(path.join(movedRoot, 'shots', 'clipA.mov'), 'clip A');
  put(path.join(movedRoot, 'shots', 'seq', 'img_0001.png'), 'img 1');
  put(path.join(movedRoot, 'shots', 'seq', 'img_0002.png'), 'img 2');
  put(path.join(movedRoot, 'ae', 'Vault 3840x1920 30fps mirrored.mp4'), 'mirrored');
  const library = path.join(tmp, 'library');
  put(path.join(library, 'sound', 'deep', 'music.wav'), 'music');
  put(path.join(library, 'sound', 'other', 'music.wav.bak'), 'no');

  let movedDeps;
  await test('moved files: found next to the project, a folder up, and as a whole image sequence', () => {
    const deps = collectDependencies('aftereffects', movedAep, {});
    const byPath = Object.fromEntries(deps.files.map((f) => [f.path, f]));
    assert.strictEqual(byPath[wantClip].src, path.join(movedRoot, 'shots', 'clipA.mov'));
    assert.strictEqual(byPath[wantRoot].src, path.join(movedRoot, 'ae', 'Vault 3840x1920 30fps mirrored.mp4'));
    assert.strictEqual(byPath[wantSeq].src, path.join(movedRoot, 'shots', 'seq', 'img_0001.png'));
    assert.strictEqual(byPath[path.join(old, 'Vault', 'shots', 'seq', 'img_0002.png')].src, path.join(movedRoot, 'shots', 'seq', 'img_0002.png'));
    assert.deepStrictEqual(deps.missing.sort(), [wantMusic, wantRemote].sort());
    assert.strictEqual(deps.relinked.length, 3);
    assert.strictEqual(byPath[movedAep].src, undefined, 'files that are in place are not marked as moved');
  });

  await test('moved files: a folder the user pointed at is searched by file name', () => {
    movedDeps = collectDependencies('aftereffects', movedAep, {}, { searchDirs: [library] });
    const music = movedDeps.files.find((f) => f.path === wantMusic);
    assert.strictEqual(music.src, path.join(library, 'sound', 'deep', 'music.wav'));
    assert.deepStrictEqual(movedDeps.missing, [wantRemote]);
  });

  await test('moved files: one found file teaches where the rest of its folder went', () => {
    const loc = new Locator({ projectFile: movedAep });
    assert.strictEqual(loc.locate(wantClip, 'file'), path.join(movedRoot, 'shots', 'clipA.mov'));
    put(path.join(movedRoot, 'extras', 'deep', 'a', 'b', 'c', 'title.png'), 't'); // too deep for the folder guesses
    assert.strictEqual(loc.locate(path.join(old, 'Vault', 'extras', 'deep', 'a', 'b', 'c', 'title.png'), 'file'), path.join(movedRoot, 'extras', 'deep', 'a', 'b', 'c', 'title.png'));
    assert.strictEqual(loc.locate(path.join(old, 'Vault', 'nope.png'), 'file'), null);
  });

  const otherPcDisk = path.join(tmp, 'other-pc-disk');
  put(path.join(otherPcDisk, 'incoming', 'remote_clip.mov'), 'remote clip');
  put(path.join(otherPcDisk, 'incoming', 'passwords.kdbx'), 'secret');
  let otherLocate = { enabled: true, searchDirs: [otherPcDisk] };
  const otherPeer = new PeerServer({ dataDir: path.join(tmp, 'other-data'), getToken: () => '', log: noLog, getLocate: () => otherLocate });
  const movedHomePeer = new PeerServer({ dataDir: path.join(tmp, 'moved-home-data'), getToken: () => '', log: noLog });
  await otherPeer.start(port + 140);
  await movedHomePeer.start(port + 141);
  const otherUrl = `http://127.0.0.1:${otherPeer.port}`;

  await test('farm lookup: another PC has the missing file and shares it; other file types are refused', async () => {
    const want = [...movedDeps.wanted, { p: path.join(otherPcDisk, 'incoming', 'passwords.kdbx'), kind: 'file' }];
    const answers = await askFarm([{ name: 'OTHER-PC', urls: [otherUrl] }, { name: 'OFF-PC', urls: ['http://127.0.0.1:9'] }], want, '');
    assert.strictEqual(answers.length, 1);
    assert.deepStrictEqual(answers[0].found.map((f) => f.p), [wantRemote]);
    assert.strictEqual(addRemote(movedDeps, answers[0]), 1);
    assert.deepStrictEqual(movedDeps.missing, []);
    const entry = movedDeps.files.find((f) => f.path === wantRemote);
    assert.deepStrictEqual(entry.from, [otherUrl]);
    assert.strictEqual(movedDeps.relinked.find((r) => r.path === wantRemote).host, entry.host);
    otherLocate = { enabled: false };
    assert.deepStrictEqual(await askFarm([{ name: 'OTHER-PC', urls: [otherUrl] }], want, ''), [], 'a PC that turned this off answers nothing');
    otherLocate = { enabled: true, searchDirs: [otherPcDisk] };
  });

  await test('moved files: a render PC gets them from where they really are and After Effects is pointed at its copy', async () => {
    movedHomePeer.share(movedDeps.files);
    const cache = path.join(tmp, 'moved-node-cache');
    const manifest = { project: movedDeps.project.id, files: movedDeps.files.map(({ src, ...f }) => f) };
    assert.ok(!JSON.stringify(manifest).includes(movedRoot + path.sep + 'shots'), 'local locations stay on the submitting PC');
    const local = await syncFiles({ job: { id: 'moved-1', name: 'moved' }, manifest, sources: [`http://127.0.0.1:${movedHomePeer.port}`], token: '', root: cache });
    const { mirrorPath } = require('../src/sync/paths');
    const read = (orig) => fs.readFileSync(mirrorPath(local.work, orig), 'utf8');
    assert.strictEqual(read(wantClip), 'clip A');
    assert.strictEqual(read(wantRoot), 'mirrored');
    assert.strictEqual(read(path.join(old, 'Vault', 'shots', 'seq', 'img_0002.png')), 'img 2');
    assert.strictEqual(read(wantMusic), 'music');
    assert.strictEqual(read(wantRemote), 'remote clip');
    const job = { project: local.project, local };
    ENGINES.aftereffects.localizeProject(job, noLog);
    const after = readProject(job.project).footage.map((f) => f.path).sort();
    assert.deepStrictEqual(after, [wantClip, wantSeq, wantRoot, wantMusic, wantRemote].map((o) => mirrorPath(local.work, o)).sort());
  });
  otherPeer.stop();
  movedHomePeer.stop();

  // An Unreal-style project folder on the "home" PC, nowhere shared.
  const ueRoot = path.join(homeRoot, 'AfterHours');
  for (const f of ['AfterHours.uproject', 'Content/Maps/City.umap', 'Content/Tex/T_Road.uasset', 'Saved/Logs/old.log', 'Intermediate/x.bin']) {
    fs.mkdirSync(path.dirname(path.join(ueRoot, f)), { recursive: true });
    fs.writeFileSync(path.join(ueRoot, f), `${f} `.repeat(2000));
  }
  const uproject = path.join(ueRoot, 'AfterHours.uproject');

  await test('dependencies: Unreal project without Saved/Intermediate caches', () => {
    const deps = collectDependencies('unreal', uproject, {});
    const rel = deps.files.map((f) => path.relative(ueRoot, f.path).replace(/\\/g, '/')).sort();
    assert.deepStrictEqual(rel, ['AfterHours.uproject', 'Content/Maps/City.umap', 'Content/Tex/T_Road.uasset']);
  });

  const m3dir = path.join(tmp, 'manager3');
  const m3 = new Manager({ dataDir: m3dir, version: 'test', log: noLog });
  const port3 = port + 60;
  await m3.start({ port: port3, token: '', farmName: 'SyncFarm' });
  const url3 = `http://127.0.0.1:${port3}`;
  const homePeer = new PeerServer({ dataDir: path.join(tmp, 'home-data'), getToken: () => '', log: noLog });
  await homePeer.start(port3 + 1);
  let homeRequests = 0;
  const realHandle = homePeer.handle.bind(homePeer);
  homePeer.handle = (req, res) => { if (req.url.includes('/fg/file/')) homeRequests += 1; return realHandle(req, res); };

  const syncNodes = {};
  const makeSyncNode = async (name, peerPort) => {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir, { recursive: true });
    const settings = new Settings(dir);
    settings.set({ workerName: name, cacheDir: path.join(dir, 'cache') });
    const registry = new EngineRegistry({ settings, resourcesDir: path.join(__dirname, '..', 'src', 'resources'), dataDir: dir, log: noLog });
    const peer = new PeerServer({ dataDir: dir, getToken: () => '', log: noLog, getCacheRoot: () => settings.value('cacheDir') });
    await peer.start(peerPort);
    const node = new RenderNode({ settings, registry, dataDir: dir, version: 'test', log: noLog, resolveManager: async () => url3, peer });
    node.start();
    syncNodes[name] = { node, peer, settings, dir };
    return node;
  };
  await makeSyncNode('SYNC-A', port3 + 10);
  await makeSyncNode('SYNC-B', port3 + 20);
  const api3 = async (method, route, body) => {
    const res = await fetch(url3 + route, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, data: await res.json() };
  };
  const submitSync = async (extra) => {
    const deps = collectDependencies('unreal', uproject, {});
    homePeer.share(deps.files);
    const output = { dir: path.join(homeRoot, 'renders', extra.name), prefix: 'city_', pad: 5 };
    const r = await api3('POST', '/api/jobs', {
      engine: 'unreal', project: uproject, format: 'png', start: 1, end: 40, chunk: 10, output,
      params: { map: '/Game/Maps/City.City', sequence: '/Game/Seq.Seq', mockDelay: 40 },
      transfer: 'sync', home: { name: 'HOME-PC', url: homePeer.url().replace(/\/\/[^:]+:/, '//127.0.0.1:') },
      manifest: { project: deps.project.id, files: deps.files, missing: deps.missing },
      ...extra,
    });
    assert.strictEqual(r.status, 201, JSON.stringify(r.data));
    homePeer.addHomeJob(r.data.id, output);
    return { job: r.data, output };
  };

  let syncJob1;
  await test('sync job: nodes fetch the project, render, and frames land on the submitting PC', async () => {
    syncJob1 = await submitSync({ name: 'sync-1' });
    const done = await waitFor(async () => {
      const j = (await api3('GET', '/api/state')).data.jobs.find((x) => x.id === syncJob1.job.id);
      return j.status === 'done' || j.status === 'failed' ? j : null;
    }, 40000, 'sync job done');
    assert.strictEqual(done.status, 'done', JSON.stringify(done.tasks.map((t) => t.err)));
    const frames = fs.readdirSync(syncJob1.output.dir).filter((f) => f.endsWith('.png'));
    assert.strictEqual(frames.length, 40);
    assert.ok(frames.includes('city_00001.png') && frames.includes('city_00040.png'));
    // both nodes have the project in their own cache, laid out like the original folders
    const { workDir, mirrorPath } = require('../src/sync/paths');
    for (const name of ['SYNC-A', 'SYNC-B']) {
      const work = workDir(syncNodes[name].settings.value('cacheDir'), syncJob1.job.id);
      assert.ok(fs.existsSync(mirrorPath(work, path.join(ueRoot, 'Content/Tex/T_Road.uasset'))), `${name} has the texture`);
      assert.ok(!fs.existsSync(mirrorPath(work, path.join(ueRoot, 'Saved/Logs/old.log'))), `${name} skipped Saved`);
    }
    assert.deepStrictEqual([...done.syncedNodes].sort(), ['SYNC-A', 'SYNC-B']);
  });

  await test('sync: a second render of the same project sends nothing again', async () => {
    const before = homeRequests;
    const { job } = await submitSync({ name: 'sync-2' });
    await waitFor(async () => (await api3('GET', '/api/state')).data.jobs.find((x) => x.id === job.id).status === 'done', 40000, 'sync job 2');
    assert.strictEqual(homeRequests - before, 0, 'files were downloaded again');
  });

  await test('sync: a frame upload failure retries only the unpublished frames', async () => {
    const receiveFrame = homePeer.receiveFrame.bind(homePeer);
    const calls = [];
    let interrupted = false;
    homePeer.receiveFrame = (req, res, id, name, fail) => {
      calls.push(name);
      if (!interrupted && name === 'city_00002.png') {
        interrupted = true;
        req.resume();
        return fail(400, 'Simulated frame upload error');
      }
      return receiveFrame(req, res, id, name, fail);
    };
    try {
      const { job } = await submitSync({ name: 'upload-retry', end: 4, chunk: 4 });
      const settled = await waitFor(async () => {
        const j = (await api3('GET', '/api/state')).data.jobs.find((x) => x.id === job.id);
        return ['done', 'failed'].includes(j.status) ? j : null;
      }, 40000, 'upload retry');
      assert.strictEqual(settled.status, 'done');
      assert.strictEqual(settled.done, 4);
      assert.deepStrictEqual(calls, ['city_00001.png', 'city_00002.png', 'city_00002.png', 'city_00003.png', 'city_00004.png']);
      const cached = await fetch(`http://127.0.0.1:${homePeer.port}/fg/preview/${job.id}?lastFrame=4`);
      assert.strictEqual(cached.status, 204);
      const earlierRange = await fetch(`http://127.0.0.1:${homePeer.port}/fg/preview/${job.id}?start=1&end=2`);
      assert.strictEqual(earlierRange.headers.get('x-frame'), '2');
      await earlierRange.arrayBuffer();
    } finally {
      homePeer.receiveFrame = receiveFrame;
    }
  });

  await test('sync: the PC that has the frames makes the MP4 and the job is finished after that', async () => {
    const { node } = syncNodes['SYNC-A'];
    const encoded = [];
    node.encoder = { encode: async (job) => { encoded.push(job.id); return { file: '/x/city.mp4' }; } };
    const { job } = await submitSync({ name: 'sync-mp4', end: 4, chunk: 4, home: { name: 'SYNC-A', url: homePeer.url().replace(/\/\/[^:]+:/, '//127.0.0.1:') }, encode: { enabled: true, fps: 25 } });
    const j = await waitFor(async () => {
      const x = (await api3('GET', '/api/state')).data.jobs.find((y) => y.id === job.id);
      return x.encode.status === 'done' ? x : null;
    }, 20000, 'MP4 reported');
    assert.strictEqual(j.status, 'done');
    assert.strictEqual(j.encode.file, '/x/city.mp4');
    assert.deepStrictEqual(encoded, [job.id]);
  });

  await test('sync: a new node gets the files from other nodes when the submitting PC cannot send them', async () => {
    homePeer.shares.clear(); // the submitting PC no longer serves files (frames can still come back)
    await makeSyncNode('SYNC-C', port3 + 30);
    await waitFor(async () => (await api3('GET', '/api/state')).data.workers.some((w) => w.name === 'SYNC-C' && w.online), 8000, 'node C online');
    const { job, output } = await submitSync({ name: 'sync-3', assigned: ['SYNC-C'], chunk: 40 });
    const j = await waitFor(async () => {
      const x = (await api3('GET', '/api/state')).data.jobs.find((y) => y.id === job.id);
      return ['done', 'failed'].includes(x.status) ? x : null;
    }, 40000, 'sync job 3');
    assert.strictEqual(j.status, 'done', JSON.stringify(j.tasks.map((t) => t.err)));
    assert.strictEqual(fs.readdirSync(output.dir).filter((f) => f.endsWith('.png')).length, 40);
  });

  for (const { node, peer } of Object.values(syncNodes)) {
    await node.stop();
    peer.stop();
  }
  homePeer.stop();
  m3.stop();

  // ---------------------------------------------------------------- robustness
  console.log('\nRobustness tests');
  const { readJsonSafe, writeJsonAtomic } = require('../src/core/util');
  const { runTask } = require('../src/core/runner');
  const { Farm } = require('../src/core/farm');
  const { Encoder, findFfmpeg } = require('../src/core/encoder');

  await test('a damaged queue file is restored from the last good copy', () => {
    const dir = path.join(tmp, 'damaged');
    const a = new Manager({ dataDir: dir, log: noLog });
    const job = a.createJob({ engine: 'blender', project: __filename, start: 1, end: 5, output: { dir: tmp } });
    a.save(true);
    a.save(true); // the second save keeps the first as .bak
    a.jobs = [];
    fs.writeFileSync(a.file, '{"jobs":[{"id":"x'); // power cut in the middle of a write
    const warnings = [];
    const b = new Manager({ dataDir: dir, log: (level, m) => warnings.push(m) });
    assert.deepStrictEqual(b.jobs.map((j) => j.id), [job.id]);
    assert.ok(warnings.some((w) => /restored/.test(w)));
    assert.ok(fs.existsSync(`${b.file}.damaged`));
    b.save(true);
    assert.strictEqual(readJsonSafe(b.file).data.jobs.length, 1);
  });

  await test('settings: wrong types and a damaged file fall back to safe values', () => {
    const dir = path.join(tmp, 'bad-settings');
    writeJsonAtomic(path.join(dir, 'settings.json'), { pathMaps: 'x', port: 99999999, role: 'boss', stallMinutes: -5, farmName: 'Studio', enginePaths: [] });
    const s = new Settings(dir).get();
    assert.deepStrictEqual([s.pathMaps, s.port, s.role, s.stallMinutes, s.farmName, s.enginePaths], [[], 47800, 'auto', 0, 'Studio', {}]);
  });

  await test('jobs: impossible ranges and file names are refused, huge ranges stay manageable', () => {
    const m = new Manager({ dataDir: path.join(tmp, 'limits'), log: noLog });
    const base = { engine: 'blender', project: __filename, output: { dir: tmp } };
    assert.throws(() => m.createJob({ ...base, start: 1, end: 2e9 }), /Check the frame range/);
    assert.throws(() => m.createJob({ ...base, start: 1, end: 2, output: { dir: tmp, prefix: '..\\..\\evil' } }), /File names cannot/);
    assert.ok(m.createJob({ ...base, start: 1, end: 100000, chunk: 1 }).tasks.length <= 5000);
    m.stop();
  });

  await test('a finished job cannot be cancelled, and bad "missing" ranges are ignored', () => {
    const m = new Manager({ dataDir: path.join(tmp, 'edge'), log: noLog });
    m.heartbeat({ name: 'N', engines: { blender: {} } });
    const { id } = m.createJob({ engine: 'blender', project: __filename, start: 1, end: 10, chunk: 10, output: { dir: tmp } });
    let t = m.claim({ name: 'N' }).task;
    m.finish(t.id, { name: 'N', attempt: 1, status: 'partial', frames: 8, missing: [[9, 500], ['x', null]] });
    const queued = m.findJob(id).tasks.filter((x) => x.status === 'queued');
    assert.deepStrictEqual(queued.map((x) => [x.start, x.end]), [[9, 10]]);
    t = m.claim({ name: 'N' }).task;
    m.finish(t.id, { name: 'N', attempt: t.attempt, status: 'done', frames: 2 });
    assert.strictEqual(m.findJob(id).status, 'done');
    m.jobAction(id, 'cancel');
    assert.strictEqual(m.findJob(id).status, 'done');
    m.stop();
  });

  await test('two PCs with the same name are told apart; every PC keeps its colour', () => {
    const m = new Manager({ dataDir: path.join(tmp, 'names'), log: noLog });
    m.heartbeat({ name: 'PC', instance: 'a', ip: '10.0.0.1' });
    assert.throws(() => m.heartbeat({ name: 'PC', instance: 'b', ip: '10.0.0.2' }), (e) => e.status === 409);
    m.heartbeat({ name: 'PC', instance: 'c', ip: '10.0.0.1' }); // the same PC after a restart
    m.heartbeat({ name: 'AAA', instance: 'd', ip: '10.0.0.3' });
    assert.deepStrictEqual(Object.fromEntries(m.state().workers.map((w) => [w.name, w.color])), { PC: 0, AAA: 1 });
    m.stop();
  });

  await test('a project with 40,000 files can be submitted (file list over 4 MB)', async () => {
    const m = new Manager({ dataDir: path.join(tmp, 'big'), log: noLog });
    await m.start({ port: port + 160, token: '', farmName: 'Big' });
    const post = (route, body) => fetch(`http://127.0.0.1:${port + 160}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    const files = Array.from({ length: 40000 }, (_, i) => ({ id: i.toString(16).padStart(24, '0'), path: `D:\\Unreal\\AfterHours\\Content\\City\\Downtown\\Meshes\\SM_Building_${i}.uasset`, size: 1, mtimeMs: 1 }));
    const body = JSON.stringify({ engine: 'unreal', project: 'D:\\a.uproject', start: 1, end: 2, output: { dir: tmp }, transfer: 'sync', home: { name: 'H', url: 'http://10.0.0.9:47802' }, manifest: { project: files[0].id, files } });
    assert.ok(body.length > 5e6);
    const res = await post('/api/jobs', body);
    assert.strictEqual(res.status, 201);
    assert.strictEqual((await res.json()).manifestInfo.files, 40000);
    const tooBig = await post('/api/nodes/heartbeat', JSON.stringify({ name: 'x'.repeat(5e6) }));
    assert.strictEqual(tooBig.status, 413, 'a clear answer instead of a dropped connection');
    assert.strictEqual((await fetch(`http://127.0.0.1:${port + 160}/api/%E0%A4%A`)).status, 400);
    m.stop();
  });

  await test('half-written images are recognised', () => {
    const file = (name, buf) => { const f = path.join(tmp, name); fs.writeFileSync(f, buf); return f; };
    const good = fs.readFileSync(path.join(out1, 'shot_00001.png'));
    assert.strictEqual(frames.isComplete(file('ok.png', good)), true);
    assert.strictEqual(frames.isComplete(file('cut.png', good.subarray(0, good.length - 40))), false);
    const attr = (n, t, v) => { const l = Buffer.alloc(4); l.writeUInt32LE(v.length); return Buffer.concat([Buffer.from(`${n}\0${t}\0`), l, v]); };
    const exr = (offset) => { const o = Buffer.alloc(8); o.writeBigUInt64LE(BigInt(offset)); return Buffer.concat([Buffer.from([0x76, 0x2f, 0x31, 0x01, 2, 0, 0, 0]), attr('compression', 'compression', Buffer.from([0])), Buffer.from([0]), o, Buffer.alloc(200)]); };
    assert.strictEqual(frames.isComplete(file('ok.exr', exr(60))), true);
    assert.strictEqual(frames.isComplete(file('cut.exr', exr(0))), false);
    assert.strictEqual(frames.isComplete(file('x.tga', Buffer.alloc(50))), null);
  });

  // one chunk run directly, with the fake engine told to misbehave
  const runMock = async (name, env, params = {}, set = {}) => {
    const dir = path.join(tmp, `run-${name}`);
    const settings = new Settings(dir);
    settings.set(set);
    const registry = new EngineRegistry({ settings, dataDir: dir, log: noLog });
    Object.assign(process.env, env);
    try {
      const out = path.join(dir, 'out');
      const result = await runTask({ job: { id: name, name, engine: 'blender', format: 'png', kind: 'sequence', project: __filename, params: { mockDelay: 10, ...params }, output: { dir: out, prefix: 'f_', pad: 5 } }, task: { id: name, start: 1, end: 6 }, registry, settings, dataDir: dir, log: noLog, control: {} });
      return { result, files: fs.existsSync(out) ? fs.readdirSync(out).sort() : [] };
    } finally {
      for (const k of Object.keys(env)) delete process.env[k];
    }
  };

  await test('a frame cut off by a crash is rendered again, not delivered', async () => {
    const { result, files } = await runMock('cut', { MOCK_CUT: '1' }, { mockFailAt: 4 });
    assert.strictEqual(result.status, 'partial');
    assert.deepStrictEqual(result.missing, [[4, 6]]);
    assert.deepStrictEqual(files, ['f_00001.png', 'f_00002.png', 'f_00003.png']);
  });

  await test('a render that hangs is stopped and reported', async () => {
    const { result } = await runMock('hang', { MOCK_HANG: '1', FRAMEGRID_STALL_MS: '2000' });
    assert.strictEqual(result.status, 'failed');
    assert.match(result.error, /stopped responding/);
  });

  await test('a helper process left behind by the render program does not block the chunk', async () => {
    const t0 = Date.now();
    const { result, files } = await runMock('orphan', { MOCK_ORPHAN: '1' });
    assert.strictEqual(result.status, 'done');
    assert.strictEqual(files.length, 6);
    assert.ok(Date.now() - t0 < 20000);
  });

  await test('settings changed while the farm is still starting are applied, one manager at the end', async () => {
    const dir = path.join(tmp, 'serial');
    const settings = new Settings(dir);
    settings.set({ role: 'manager', port: port + 170, renderLocally: false, farmName: 'One' });
    const registry = new EngineRegistry({ settings, dataDir: dir, log: noLog });
    const farm = new Farm({ settings, dataDir: dir, version: 'test', registry, log: noLog });
    const first = farm.start();
    settings.set({ farmName: 'Two' });
    const again = farm.restart();
    settings.set({ farmName: 'Three', port: port + 171 });
    await Promise.all([first, again, farm.restart()]);
    assert.strictEqual(farm.manager.farmName, 'Three');
    assert.strictEqual(farm.port, port + 171);
    await assert.rejects(fetch(`http://127.0.0.1:${port + 170}/api/ping`), 'the first manager is gone');
    await farm.stop();
    farm.peer.stop();
  });

  await test('sync: refused uploads get a clear answer; accents and symbols in file names work', async () => {
    const dir = path.join(tmp, 'upload');
    const peer = new PeerServer({ dataDir: path.join(tmp, 'upload-data'), getToken: () => '', log: noLog });
    await peer.start(port + 180);
    peer.addHomeJob('j1', { dir, prefix: '' });
    const put = (job, name, size = 10) => fetch(`http://127.0.0.1:${peer.port}/fg/frame/${job}/${encodeURIComponent(name)}`, { method: 'PUT', body: Buffer.alloc(size, 1) });
    assert.strictEqual((await put('unknown', 'a.png', 8e6)).status, 404);
    assert.strictEqual((await put('j1', 'مشهد & café_00001.png')).status, 200);
    for (const bad of ['..\\x.png', 'a/b.png', 'c:x.png', '.hidden', 'x.']) assert.strictEqual((await put('j1', bad)).status, 400, bad);
    assert.deepStrictEqual(fs.readdirSync(dir), ['مشهد & café_00001.png']);
    assert.throws(() => peer.checkOutput(path.join(__filename, 'no')), /Cannot write/);
    peer.stop();
  });

  await test('3ds Max: asset paths are found across read blocks and at odd positions', () => {
    const { maxWanted } = require('../src/sync/deps');
    const f = path.join(tmp, 'big.max');
    const block = 16 * 1024 * 1024;
    const buf = Buffer.alloc(block + 1000);
    buf.write('C:\\tex\\wood.png', 1001, 'utf16le');
    buf.write('C:\\tex\\border.exr', block - 10, 'utf16le');
    fs.writeFileSync(f, buf);
    assert.deepStrictEqual(maxWanted(f).map((w) => w.p).filter((p) => /^C:\\tex\\(wood\.png|border\.exr)$/.test(p)).sort(), ['C:\\tex\\border.exr', 'C:\\tex\\wood.png']);
    fs.rmSync(f);
  });

  if (findFfmpeg('')) {
    await test('MP4: a % in the folder name works and a failed run never leaves a broken MP4', async () => {
      const dir = path.join(tmp, '100% final');
      fs.cpSync(out1, dir, { recursive: true });
      const enc = new Encoder({ log: noLog });
      const job = { name: 'x', start: 1, outputExt: 'png', output: { dir, prefix: 'shot_', pad: 5 }, encode: { fps: 25 } };
      const { file } = await enc.encode(job);
      const { size } = fs.statSync(file);
      assert.ok(size > 500);
      await assert.rejects(enc.encode({ ...job, start: 5000 }));
      assert.strictEqual(fs.statSync(file).size, size);
      assert.ok(!fs.readdirSync(dir).some((f) => f.endsWith('.part')));
    });
  }

  // ---------------------------------------------------------------- updates
  console.log('\nUpdate tests (with a stand-in for GitHub)');
  const http = require('http');
  const crypto = require('crypto');
  const { Updater, compareVersions } = require('../src/core/updater');
  const hub = { version: '2.5.0', repo: 200, release: 200, token: '', cutAt: 0, damage: false, digest: true, hits: [], storageAuth: [] };
  const setup = crypto.randomBytes(3e6);
  const sum = crypto.createHash('sha256').update(setup).digest('hex');
  // GitHub sends downloads on to another server, which must not get our token
  const storage = http.createServer((req, res) => {
    hub.storageAuth.push(req.headers.authorization || null);
    const from = Number((req.headers.range || '').match(/bytes=(\d+)-/)?.[1] || 0);
    hub.hits.push(from);
    const data = hub.damage ? Buffer.alloc(setup.length, 7) : setup;
    res.writeHead(from ? 206 : 200, { 'content-length': data.length - from });
    if (hub.cutAt && from < hub.cutAt) {
      res.write(data.subarray(from, hub.cutAt));
      setTimeout(() => res.destroy(), 80);
    } else res.end(data.subarray(from));
  });
  const github = http.createServer((req, res) => {
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (hub.token && req.headers.authorization !== `Bearer ${hub.token}`) return json(404, { message: 'Not Found' });
    const base = `http://127.0.0.1:${github.address().port}/assets`;
    if (req.url === '/repos/me/app') return json(hub.repo, {});
    if (req.url === '/repos/me/app/releases/latest') {
      return json(hub.release, { tag_name: `v${hub.version}`, body: 'Faster\nand better', assets: [{ name: 'notes.txt', url: `${base}/x` }, { name: `FrameGrid-Setup-${hub.version}.exe`, size: setup.length, url: `${base}/setup`, digest: hub.digest === true ? `sha256:${sum}` : null }, ...(hub.digest === 'file' ? [{ name: `FrameGrid-Setup-${hub.version}.exe.sha256`, url: `${base}/sum` }] : [])] });
    }
    if (req.url === '/assets/sum') return res.end(`${sum}  FrameGrid-Setup-${hub.version}.exe\n`);
    if (req.url === '/assets/setup') { res.writeHead(302, { location: `http://localhost:${storage.address().port}/file` }); return res.end(); }
    return json(500, {});
  });
  await new Promise((r) => storage.listen(0, r));
  await new Promise((r) => github.listen(0, '127.0.0.1', r));
  const makeUpdater = (name, extra = {}) => {
    const u = new Updater({ dataDir: path.join(tmp, `upd-${name}`), version: '2.4.0', repo: 'me/app', supported: true, apiBase: `http://127.0.0.1:${github.address().port}`, log: noLog, ...extra });
    u.speedUp = 0.02;
    return u;
  };

  await test('version numbers are compared as numbers', () => {
    assert.ok(compareVersions('2.10.0', '2.9.9') > 0);
    assert.ok(compareVersions('v2.4.0', '2.4.0') === 0);
    assert.ok(compareVersions('latest', '0.0.1') < 0);
  });

  await test('a new version is downloaded, verified and installed as soon as the PC is free', async () => {
    let free = false;
    const launched = [];
    const u = makeUpdater('flow', { canInstall: () => (free ? { ok: true } : { ok: false, why: 'the render queue is finished' }), launch: async (file) => launched.push(file) });
    const s = await u.check();
    assert.deepStrictEqual([s.phase, s.version, s.progress, s.problem], ['ready', '2.5.0', 100, null]);
    assert.strictEqual(await u.maybeInstall(), false);
    assert.strictEqual(u.status().waitingFor, 'the render queue is finished');
    assert.deepStrictEqual(launched, []);
    free = true;
    assert.strictEqual(await u.maybeInstall(), true);
    assert.ok(fs.readFileSync(launched[0]).equals(setup));
    // the new version starts: says what is new once, removes the download
    const after = makeUpdater('flow', { version: '2.5.0' });
    assert.deepStrictEqual(after.settle(), { version: '2.5.0', notes: 'Faster\nand better' });
    assert.strictEqual(after.settle(), null);
    assert.deepStrictEqual(fs.readdirSync(after.dir), []);
    assert.strictEqual((await after.check()).phase, 'idle', 'nothing newer');
  });

  await test('a download that breaks off continues where it stopped', async () => {
    hub.hits = [];
    hub.cutAt = 1e6;
    const s = await makeUpdater('resume').check();
    hub.cutAt = 0;
    assert.strictEqual(s.phase, 'ready');
    assert.strictEqual(hub.hits[0], 0);
    assert.ok(hub.hits[1] > 0, `second request started at ${hub.hits[1]}`);
  });

  await test('a damaged download, or one without a checksum, is never installed', async () => {
    hub.damage = true;
    let s = await makeUpdater('damaged').check();
    hub.damage = false;
    assert.deepStrictEqual([s.phase, s.problem.message], ['idle', 'The downloaded update was damaged.']);
    hub.digest = false;
    s = await makeUpdater('nosum').check();
    assert.match(s.problem.message, /no checksum/);
    hub.digest = 'file';
    s = await makeUpdater('sumfile').check();
    hub.digest = true;
    assert.strictEqual(s.phase, 'ready');
  });

  await test('an installer that was changed after the download is not started', async () => {
    const launched = [];
    const u = makeUpdater('changed', { launch: async (f) => launched.push(f) });
    await u.check();
    fs.appendFileSync(u.file, 'evil');
    await assert.rejects(u.install(), /changed/);
    u.stop();
    assert.deepStrictEqual(launched, []);
  });

  await test('a version that does not install is tried twice, then left to the user', async () => {
    let started = 0;
    for (let i = 0; i < 4; i += 1) { // every start still runs the old version
      const u = makeUpdater('stuck', { launch: async () => { started += 1; } });
      assert.strictEqual(u.settle(), null);
      await u.check();
      await u.maybeInstall();
      if (i > 1) assert.strictEqual(u.status().givenUp, true);
    }
    assert.strictEqual(started, 2);
  });

  await test('switched off: nothing is installed by itself, the button still works', async () => {
    let started = 0;
    const u = makeUpdater('manual', { automatic: () => false, launch: async () => { started += 1; } });
    await u.check();
    assert.strictEqual(await u.maybeInstall(), false);
    assert.strictEqual(started, 0);
    await u.install();
    assert.strictEqual(started, 1);
  });

  await test('private repository: clear message, works with a token, token stays with GitHub', async () => {
    hub.token = 'github_pat_secret';
    let s = await makeUpdater('private').check();
    assert.strictEqual(s.problem.code, 'no-access');
    hub.storageAuth = [];
    s = await makeUpdater('token', { getToken: () => 'github_pat_secret' }).check();
    hub.token = '';
    assert.strictEqual(s.phase, 'ready');
    assert.ok(!JSON.stringify(s).includes('secret'), 'the window never gets the token');
    assert.deepStrictEqual(hub.storageAuth, [null]);
    hub.release = 404;
    s = await makeUpdater('empty').check();
    hub.release = 200;
    assert.strictEqual(s.problem.code, 'no-release');
  });

  await test('a render PC with a waiting update finishes its chunk and takes no new one', async () => {
    const m = new Manager({ dataDir: path.join(tmp, 'drain'), log: noLog });
    await m.start({ port: port + 190, token: '', farmName: 'Drain' });
    const settings = new Settings(path.join(tmp, 'drain-node'));
    settings.set({ workerName: 'DRAIN' });
    const registry = new EngineRegistry({ settings, dataDir: path.join(tmp, 'drain-node'), log: noLog });
    const node = new RenderNode({ settings, registry, dataDir: path.join(tmp, 'drain-node'), version: 't', log: noLog, resolveManager: async () => `http://127.0.0.1:${port + 190}` });
    const { id } = m.createJob({ engine: 'blender', project: __filename, start: 1, end: 8, chunk: 4, params: { mockDelay: 150 }, output: { dir: path.join(tmp, 'drain-out') } });
    node.start();
    await waitFor(async () => node.current, 10000, 'first chunk');
    node.setDraining(true);
    await waitFor(async () => !node.current && node.status === 'updating', 15000, 'drained');
    assert.deepStrictEqual(m.findJob(id).tasks.map((t) => t.status), ['done', 'queued']);
    node.setDraining(false);
    await waitFor(async () => m.findJob(id).status === 'done', 15000, 'goes on');
    await node.stop();
    m.stop();
  });
  github.close();
  storage.close();
  storage.closeAllConnections();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
})();
