// Builds dist/FrameGrid-Setup-<version>.exe from the source. Used by GitHub (.github/workflows/release.yml).
//   npm install && node build/make-installer.mjs [--fast]
// Needs NSIS (makensis): Linux "apt install nsis", Windows "winget install NSIS.NSIS".
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const work = path.join(root, 'dist', 'build-tmp'); // no dot in the name: the unpack patterns below skip dot folders
const app = path.join(work, 'app');
const src = path.join(work, 'source');
const out = path.join(root, 'dist', `FrameGrid-Setup-${pkg.version}.exe`);
if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) throw new Error(`Version ${pkg.version} is not x.y.z`);

fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(app, { recursive: true });

// 1. Electron for Windows (checksum verified by @electron/get)
const electronVersion = JSON.parse(fs.readFileSync(path.join(root, 'node_modules/electron/package.json'), 'utf8')).version;
console.log(`Electron ${electronVersion} for Windows`);
const { downloadArtifact } = await import('@electron/get');
const zip = await downloadArtifact({ version: electronVersion, artifactName: 'electron', platform: 'win32', arch: 'x64' });
if (process.platform === 'win32') execFileSync('tar', ['-xf', zip, '-C', app]);
else execFileSync('unzip', ['-q', zip, '-d', app]);
fs.rmSync(path.join(app, 'resources/default_app.asar'), { force: true });
fs.rmSync(path.join(app, 'version'), { force: true });
fs.renameSync(path.join(app, 'LICENSE'), path.join(app, 'LICENSE.electron.txt'));

// 2. FrameGrid itself, with ffmpeg for Windows
fs.cpSync(path.join(root, 'src'), path.join(src, 'src'), { recursive: true });
const { name, productName, version, description, main, author, license, repository } = pkg;
fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({ name, productName, version, description, main, author, license, private: true, repository }, null, 2));
const ff = path.join(src, 'node_modules/ffmpeg-static');
fs.mkdirSync(ff, { recursive: true });
const ffPkg = path.join(root, 'node_modules/ffmpeg-static');
for (const f of ['index.js', 'package.json', 'LICENSE']) fs.copyFileSync(path.join(ffPkg, f), path.join(ff, f));
console.log('ffmpeg for Windows');
execFileSync(process.execPath, [path.join(ffPkg, 'install.js')], { stdio: 'inherit', env: { ...process.env, npm_config_platform: 'win32', npm_config_arch: 'x64' } });
const FFMPEG_SHA256 = '04e1307997530f9cf2fe35cba2ca7e8875ca91da02f89d6c7243df819c94ad00'; // b6.1.1, win32-x64
const ffmpeg = fs.readFileSync(path.join(ffPkg, 'ffmpeg.exe'));
if (crypto.createHash('sha256').update(ffmpeg).digest('hex') !== FFMPEG_SHA256) throw new Error('ffmpeg.exe is not the expected file. After updating ffmpeg-static, check it and change FFMPEG_SHA256.');
fs.writeFileSync(path.join(ff, 'ffmpeg.exe'), ffmpeg);

const asar = await import('@electron/asar');
await asar.createPackageWithOptions(src, path.join(app, 'resources/app.asar'), { unpack: '{**/src/resources/**,**/node_modules/ffmpeg-static/**}' });

// 3. icon and version of FrameGrid.exe
const R = await import('resedit');
const exe = R.NtExecutable.from(fs.readFileSync(path.join(app, 'electron.exe')), { ignoreCert: true });
const res = R.NtExecutableResource.from(exe);
const ico = R.Data.IconFile.from(fs.readFileSync(path.join(root, 'build/icon.ico')));
const group = R.Resource.IconGroupEntry.fromEntries(res.entries)[0];
R.Resource.IconGroupEntry.replaceIconsForResource(res.entries, group.id, group.lang, ico.icons.map((i) => i.data));
const info = R.Resource.VersionInfo.fromEntries(res.entries)[0];
const v = version.split('.').map(Number);
info.setFileVersion(...v, 0);
info.setProductVersion(...v, 0);
info.setStringValues({ lang: 1033, codepage: 1200 }, { ProductName: productName, FileDescription: productName, CompanyName: productName, LegalCopyright: productName, OriginalFilename: 'FrameGrid.exe', InternalName: productName });
info.outputToResourceEntries(res.entries);
res.outputResource(exe);
fs.writeFileSync(path.join(app, 'FrameGrid.exe'), Buffer.from(exe.generate()));
fs.rmSync(path.join(app, 'electron.exe'));

// 4. never ship a package with empty or missing parts
const packed = path.join(app, 'resources/app.asar');
const files = asar.listPackage(packed, {}).map((f) => f.replace(/\\/g, '/').replace(/^\//, ''));
const wanted = [];
(function walk(dir, rel) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) walk(path.join(dir, e.name), `${rel}${e.name}/`);
    else wanted.push(`${rel}${e.name}`);
  }
}(path.join(root, 'src'), 'src/'));
for (const f of [...wanted, 'package.json', 'node_modules/ffmpeg-static/index.js', 'node_modules/ffmpeg-static/package.json', 'node_modules/ffmpeg-static/ffmpeg.exe']) {
  if (!files.includes(f)) throw new Error(`${f} is missing from the package`);
  const loose = path.join(`${packed}.unpacked`, f);
  if (/^src\/resources\/|ffmpeg-static\//.test(f) && !fs.existsSync(loose)) throw new Error(`${f} must be outside the archive, other programs open it`);
  const data = fs.existsSync(loose) ? fs.readFileSync(loose) : asar.extractFile(packed, f);
  if (!data.length || data.subarray(0, 64).every((b) => b === 0)) throw new Error(`${f} is empty in the package`);
  if (f.endsWith('.js') && spawnSync(process.execPath, ['--check', '-'], { input: data }).status !== 0) throw new Error(`${f} is damaged in the package`);
  if (f.startsWith('src/') && !data.equals(fs.readFileSync(path.join(root, f)))) throw new Error(`${f} differs in the package`);
}
if (fs.readFileSync(path.join(`${packed}.unpacked`, 'node_modules/ffmpeg-static/ffmpeg.exe')).subarray(0, 2).toString() !== 'MZ') throw new Error('ffmpeg.exe is not a Windows program');
console.log(`Package checked: ${files.length} entries`);

// 5. installer
const makensis = [process.env.MAKENSIS, 'makensis', 'C:/Program Files (x86)/NSIS/makensis.exe', 'C:/Program Files/NSIS/makensis.exe']
  .filter(Boolean).find((c) => spawnSync(c, ['-VERSION']).status === 0);
if (!makensis) throw new Error('NSIS was not found. Windows: winget install NSIS.NSIS   Linux: apt install nsis');
console.log('Compressing, this takes a few minutes');
execFileSync(makensis, ['-V2', '-INPUTCHARSET', 'UTF8', `-DSRC=${app}`, `-DOUT=${out}`, `-DVERSION=${version}`, ...(process.argv.includes('--fast') ? ['-DFAST=zlib'] : []), 'FrameGrid.nsi'], { cwd: path.join(root, 'build'), stdio: 'inherit' });
const hash = crypto.createHash('sha256').update(fs.readFileSync(out)).digest('hex');
fs.writeFileSync(`${out}.sha256`, `${hash}  ${path.basename(out)}\n`);
if (!process.env.KEEP_BUILD) fs.rmSync(work, { recursive: true, force: true });
console.log(`Done: ${out} (${(fs.statSync(out).size / 1e6).toFixed(0)} MB)`);
