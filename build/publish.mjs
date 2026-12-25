// Sends the current source to GitHub as a new version. GitHub tests it, builds the installer and
// publishes it; the farm PCs then update themselves. Started by Publish-Update.cmd.
//   node build/publish.mjs [version] [--notes "text"] [--yes]
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(n); return i < 0 ? null : args[i + 1] || ''; };
const yes = args.includes('--yes');
const stop = (m) => { console.error(`\n${m}\nNothing was published.`); process.exit(1); };
const git = (...a) => {
  const r = spawnSync('git', a, { cwd: root, encoding: 'utf8', stdio: ['inherit', 'pipe', 'pipe'] });
  if (r.error) stop('Git is not installed. Get it from https://git-scm.com');
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
};
const must = (...a) => { const r = git(...a); if (!r.ok) stop(`git ${a[0]} failed:\n${r.err || r.out}`); return r.out; };
const num = (v) => v.split('.').map(Number);
const newer = (a, b) => { const [x, y] = [num(a), num(b)]; for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] > y[i]; return false; };

if (must('rev-parse', '--abbrev-ref', 'HEAD') !== 'main') stop('This folder is not on the "main" branch.');
console.log('Asking GitHub for the published versions...');
must('fetch', '--quiet', 'origin', 'main');
if (!git('merge-base', '--is-ancestor', 'origin/main', 'HEAD').ok) stop('GitHub has changes that are not in this folder. Get them first (git pull).');
const tags = must('ls-remote', '--tags', 'origin').split('\n').map((l) => (l.match(/refs\/tags\/v(\d+\.\d+\.\d+)$/) || [])[1]).filter(Boolean);
const last = tags.reduce((a, b) => (newer(b, a) ? b : a), '0.0.0');

const file = path.join(root, 'package.json');
const text = fs.readFileSync(file, 'utf8');
const current = JSON.parse(text).version;
const bumped = `${num(last)[0]}.${num(last)[1]}.${num(last)[2] + 1}`;
let version = args[0] && !args[0].startsWith('--') ? args[0] : newer(current, last) ? current : bumped;

let notes = flag('--notes');
if (!yes) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log(`\nPublished now: ${last === '0.0.0' ? 'nothing yet' : last}`);
  version = (await rl.question(`Version to publish [${version}]: `)).trim() || version;
  if (notes == null) notes = (await rl.question('What is new? (shown after the update): ')).trim();
  console.log(`\nThis sends all changes in this folder to GitHub and updates every PC of the farm to ${version}.`);
  const ok = (await rl.question('Go ahead? [y/N]: ')).trim().toLowerCase();
  rl.close();
  if (!/^y(es)?$/.test(ok)) stop('Stopped.');
}
if (!/^\d+\.\d+\.\d+$/.test(version)) stop(`"${version}" is not a version like 2.4.1`);
if (!newer(version, last)) stop(`Version ${version} is not newer than ${last}.`);

if (version !== current) {
  fs.writeFileSync(file, text.replace(/("version":\s*")[^"]+(")/, `$1${version}$2`));
  const lock = path.join(root, 'package-lock.json');
  if (fs.existsSync(lock)) {
    const l = JSON.parse(fs.readFileSync(lock, 'utf8'));
    l.version = version;
    if (l.packages && l.packages['']) l.packages[''].version = version;
    fs.writeFileSync(lock, `${JSON.stringify(l, null, 2)}\n`);
  }
}
must('add', '-A');
if (git('diff', '--cached', '--quiet').ok) {
  // no changes: the version was committed but not pushed yet
} else must('commit', '-m', notes || `FrameGrid ${version}`);
must('push', 'origin', 'main');
const web = must('remote', 'get-url', 'origin').replace(/^git@github\.com:/, 'https://github.com/').replace(/\.git$/, '');
console.log(`\nSent. GitHub now builds version ${version} (about 10 minutes).\nFollow it here: ${web}/actions\nThe farm PCs update themselves after that, within a few hours.`);
