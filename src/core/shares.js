'use strict';
// Makes paths usable by every PC: C:\Projects\shot.blend -> \\THIS-PC\Projects\shot.blend
// when C:\Projects is a Windows share, and Z:\shot.blend -> \\server\share\shot.blend for mapped drives.

const path = require('path');
const { run, IS_WIN, hostname } = require('./util');

let cache = { at: 0, shares: [], drives: [] };

async function refresh() {
  if (!IS_WIN) return cache;
  if (Date.now() - cache.at < 30000) return cache;
  const script = [
    '$s = @(Get-CimInstance Win32_Share | Where-Object { $_.Type -eq 0 } | Select-Object Name, Path)',
    '$d = @(Get-CimInstance Win32_LogicalDisk -Filter "DriveType=4" | Select-Object DeviceID, ProviderName)',
    '@{ shares = $s; drives = $d } | ConvertTo-Json -Compress -Depth 3',
  ].join('; ');
  const res = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 15000 });
  try {
    const data = JSON.parse(res.stdout.trim() || '{}');
    const arr = (v) => (Array.isArray(v) ? v : v ? [v] : []);
    cache = {
      at: Date.now(),
      shares: arr(data.shares).filter((s) => s && s.Path && s.Name).map((s) => ({ name: s.Name, path: s.Path })),
      drives: arr(data.drives).filter((d) => d && d.DeviceID && d.ProviderName).map((d) => ({ drive: d.DeviceID.toUpperCase(), unc: d.ProviderName })),
    };
  } catch {
    cache.at = Date.now();
  }
  return cache;
}

function isUnc(p) {
  return /^\\\\[^\\]+\\[^\\]+/.test(p || '');
}

/**
 * @returns {{ path: string, shared: boolean, converted: boolean, how?: string }}
 */
async function portablePath(p) {
  if (!p) return { path: p, shared: false, converted: false };
  if (isUnc(p)) return { path: p, shared: true, converted: false, how: 'network path' };
  if (!IS_WIN) return { path: p, shared: false, converted: false };
  const { shares, drives } = await refresh();
  const norm = path.win32.normalize(p);
  const drive = norm.slice(0, 2).toUpperCase();
  const mapped = drives.find((d) => d.drive === drive);
  if (mapped) {
    return { path: mapped.unc.replace(/\\+$/, '') + norm.slice(2), shared: true, converted: true, how: `mapped drive ${drive}` };
  }
  let best = null;
  for (const s of shares) {
    const root = path.win32.normalize(s.path).replace(/\\+$/, '');
    const lower = norm.toLowerCase();
    if (lower === root.toLowerCase() || lower.startsWith(`${root.toLowerCase()}\\`)) {
      if (!best || root.length > best.root.length) best = { root, name: s.name };
    }
  }
  if (best) {
    const rest = norm.slice(best.root.length);
    return { path: `\\\\${hostname()}\\${best.name}${rest}`, shared: true, converted: true, how: `shared folder "${best.name}"` };
  }
  return { path: p, shared: false, converted: false };
}

module.exports = { portablePath, isUnc, refresh };
