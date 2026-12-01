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

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
})();
