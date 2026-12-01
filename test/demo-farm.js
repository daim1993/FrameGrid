'use strict';
// Starts extra mock render nodes and queues demo jobs against a running FrameGrid manager.
// usage: FRAMEGRID_MOCK=1 node test/demo-farm.js http://127.0.0.1:47800
process.env.FRAMEGRID_MOCK = '1';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Settings } = require('../src/core/settings');
const { RenderNode } = require('../src/core/node');
const { EngineRegistry } = require('../src/engines');
const { PeerServer } = require('../src/sync/peer');

const url = process.argv[2] || 'http://127.0.0.1:47800';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-demo-'));

// FRAMEGRID_DEMO_SEARCH: a folder RENDER-02 hands files out of when another PC is missing them
const demoSearch = process.env.FRAMEGRID_DEMO_SEARCH ? [process.env.FRAMEGRID_DEMO_SEARCH] : [];
let peerPort = 47810;
for (const name of ['RENDER-02', 'RENDER-03', 'WORKSTATION-04']) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  const settings = new Settings(dir);
  settings.set({ workerName: name, cacheDir: path.join(dir, 'cache') });
  const registry = new EngineRegistry({ settings, resourcesDir: path.join(__dirname, '..', 'src', 'resources'), dataDir: dir });
  if (name === 'WORKSTATION-04') {
    delete registry.installs.unreal;
    delete registry.installs.max;
  }
  const peer = new PeerServer({ dataDir: dir, getToken: () => '', getCacheRoot: () => settings.value('cacheDir'), getLocate: () => ({ enabled: true, searchDirs: name === 'RENDER-02' ? demoSearch : [] }) });
  peer.start(peerPort);
  peerPort += 10;
  new RenderNode({ settings, registry, dataDir: dir, version: '2.2.0', resolveManager: async () => url, peer }).start();
}

async function post(route, body) {
  const res = await fetch(url + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return res.json();
}

(async () => {
  if (process.env.FRAMEGRID_DEMO_NOJOBS) return; // only the extra render PCs
  await new Promise((r) => setTimeout(r, 2500));
  const out = (n) => path.join(tmp, 'renders', n);
  const project = (n) => {
    const p = path.join(tmp, 'projects', n);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, 'demo');
    return p;
  };
  await post('/api/jobs', { engine: 'aftereffects', project: project('VERILENS main.aep'), name: 'VERILENS main (Main Comp)', format: 'png', start: 0, end: 59, chunk: 12, output: { dir: out('verilens'), prefix: 'verilens_' }, params: { comp: 'Main Comp', mockDelay: 40 } });
  await new Promise((r) => setTimeout(r, 400));
  await post('/api/jobs', { engine: 'unreal', project: project('AfterHours.uproject'), name: 'AfterHours (Seq_Downtown)', format: 'png', start: 1, end: 180, chunk: 20, output: { dir: out('afterhours'), prefix: 'downtown_' }, params: { map: '/Game/Maps/Downtown.Downtown', sequence: '/Game/Cinematics/Seq_Downtown.Seq_Downtown', mockDelay: 900, mockFailAt: Number(process.env.DEMO_FAIL || 47) } });
  await new Promise((r) => setTimeout(r, 400));
  await post('/api/jobs', { engine: 'blender', project: project('jailbreak_v3.blend'), name: 'jailbreak_v3 (Scene)', format: 'png', start: 1, end: 360, chunk: 15, output: { dir: out('jailbreak'), prefix: 'jailbreak_' }, params: { scene: 'Scene', mockDelay: 700 } });
  console.log('demo jobs queued', tmp);
})();
