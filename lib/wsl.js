// Windows WSL 發行版偵測與路徑轉換：讓 Windows 端執行的 Session Mind 也能自動監看與接續 WSL 內的 Claude Code / agy 對話。
'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const IGNORED_DISTRO_RE = /^(?:docker-desktop(?:-data)?|rancher-desktop(?:-data)?|podman-machine.*)$/i;
const WSL_UNC_RE = /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)\\/i;

function decodeWslOutput(buf) {
  if (!buf || !buf.length) return '';
  // wsl.exe 預設輸出 UTF-16LE（含 \0）；若設了 WSL_UTF8=1 則為 UTF-8
  const hasNull = Buffer.isBuffer(buf) ? buf.includes(0) : String(buf).includes('\0');
  const str = Buffer.isBuffer(buf)
    ? buf.toString(hasNull ? 'utf16le' : 'utf8')
    : String(buf);
  return str.replace(/^\uFEFF/, '').replace(/\0/g, '');
}

function parseDistroList(buf) {
  return decodeWslOutput(buf)
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(s => s && !IGNORED_DISTRO_RE.test(s));
}

function winToWslPath(winPath) {
  const s = String(winPath || '').trim();
  if (!s) return '';
  if (s.startsWith('/')) return s;
  const m = s.match(/^([A-Za-z]):[\\/](.*)$/);
  if (!m) return '';
  const drive = m[1].toLowerCase();
  const rest = m[2].replace(/\\/g, '/').replace(/\/+$/, '');
  return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
}

function wslToWinPath(wslPath) {
  const s = String(wslPath || '').trim();
  const m = s.match(/^\/mnt\/([A-Za-z])(?:\/(.*))?$/);
  if (!m) return '';
  const drive = m[1].toUpperCase();
  const rest = (m[2] || '').replace(/\//g, '\\');
  return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
}

function detectWslDistroFromPath(filePath) {
  const m = String(filePath || '').match(WSL_UNC_RE);
  return m ? m[1] : '';
}

const DISTRO_TTL_MS = 15000;
const DISTRO_FAIL_TTL_MS = 60000;
let distroCache = { at: 0, ttl: DISTRO_TTL_MS, list: [] };
let distroInFlight = null;

function listWslDistros({ force = false } = {}) {
  if (process.platform !== 'win32') return Promise.resolve([]);
  const now = Date.now();
  if (!force && distroCache.at && (now - distroCache.at < distroCache.ttl)) {
    return Promise.resolve(distroCache.list);
  }
  if (!force && distroInFlight) return distroInFlight;

  const task = new Promise((resolve) => {
    execFile('wsl.exe', ['-l', '-q'], { encoding: 'buffer', windowsHide: true, timeout: 4000 }, (err, stdout) => {
      if (err) {
        distroCache = { at: Date.now(), ttl: DISTRO_FAIL_TTL_MS, list: [] };
        return resolve([]);
      }
      const list = parseDistroList(stdout);
      distroCache = { at: Date.now(), ttl: DISTRO_TTL_MS, list };
      resolve(list);
    });
  });

  if (!force) distroInFlight = task;
  return task.finally(() => { if (distroInFlight === task) distroInFlight = null; });
}

const ROOTS_TTL_MS = 15000;
const distroHomesCache = new Map(); // distro -> { at, homes }
let claudeRootsCache = { at: 0, list: [] };
let claudeRootsInFlight = null;
let agyRootsCache = { at: 0, list: [] };
let agyRootsInFlight = null;

async function listDistroHomes(distro, { force = false } = {}) {
  const now = Date.now();
  const hit = distroHomesCache.get(distro);
  if (!force && hit && (now - hit.at < ROOTS_TTL_MS)) return hit.homes;
  const base = `\\\\wsl.localhost\\${distro}`;
  const homes = [];
  try {
    const ents = await fs.promises.readdir(path.join(base, 'home'), { withFileTypes: true });
    for (const e of ents) {
      if (e.isDirectory()) homes.push({ user: e.name, dir: path.join(base, 'home', e.name) });
    }
  } catch { /* ignore */ }
  homes.push({ user: 'root', dir: path.join(base, 'root') });
  distroHomesCache.set(distro, { at: Date.now(), homes });
  return homes;
}

async function discoverWslClaudeRoots({ force = false } = {}) {
  if (process.platform !== 'win32') return [];
  const now = Date.now();
  if (!force && claudeRootsCache.at && (now - claudeRootsCache.at < ROOTS_TTL_MS)) {
    return claudeRootsCache.list;
  }
  if (!force && claudeRootsInFlight) return claudeRootsInFlight;

  const task = (async () => {
    const distros = await listWslDistros({ force });
    const out = [];
    await Promise.all(distros.map(async (distro) => {
      const homes = await listDistroHomes(distro, { force });
      await Promise.all(homes.map(async (h) => {
        const projectsDir = path.join(h.dir, '.claude', 'projects');
        try {
          if ((await fs.promises.stat(projectsDir)).isDirectory()) {
            out.push({ root: projectsDir, wslDistro: distro, wslUser: h.user });
          }
        } catch { /* 目錄不存在或無權限 */ }
      }));
    }));
    claudeRootsCache = { at: Date.now(), list: out };
    return out;
  })();

  if (!force) claudeRootsInFlight = task;
  try { return await task; }
  finally { if (claudeRootsInFlight === task) claudeRootsInFlight = null; }
}

async function discoverWslAgyRoots({ force = false } = {}) {
  if (process.platform !== 'win32') return [];
  const now = Date.now();
  if (!force && agyRootsCache.at && (now - agyRootsCache.at < ROOTS_TTL_MS)) {
    return agyRootsCache.list;
  }
  if (!force && agyRootsInFlight) return agyRootsInFlight;

  const task = (async () => {
    const distros = await listWslDistros({ force });
    const out = [];
    await Promise.all(distros.map(async (distro) => {
      const homes = await listDistroHomes(distro, { force });
      await Promise.all(homes.map(async (h) => {
        const brainDir = path.join(h.dir, '.gemini', 'antigravity-cli', 'brain');
        try {
          if ((await fs.promises.stat(brainDir)).isDirectory()) {
            out.push({ brainDir, wslDistro: distro, wslUser: h.user });
          }
        } catch { /* 目錄不存在或無權限 */ }
      }));
    }));
    agyRootsCache = { at: Date.now(), list: out };
    return out;
  })();

  if (!force) agyRootsInFlight = task;
  try { return await task; }
  finally { if (agyRootsInFlight === task) agyRootsInFlight = null; }
}

function invalidateWslCache() {
  distroCache.at = 0;
  distroHomesCache.clear();
  claudeRootsCache.at = 0;
  agyRootsCache.at = 0;
}

module.exports = {
  decodeWslOutput,
  parseDistroList,
  winToWslPath,
  wslToWinPath,
  detectWslDistroFromPath,
  listWslDistros,
  discoverWslClaudeRoots,
  discoverWslAgyRoots,
  invalidateWslCache,
};
