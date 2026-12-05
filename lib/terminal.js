// 內嵌互動式終端機（node-pty）：支援原生 `claude` 與 Antigravity CLI (`agy`) 雙引擎。
// 對話一樣由各自的 CLI 寫進本地紀錄檔，樹狀圖即時監看並更新。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

// node-pty 的 macOS prebuild 在某些 npm 版本解壓後 spawn-helper 會缺少執行權限（0644），
// 在這裡自動補上 +x，避免同事在 macOS 安裝後第一次啟動就遇到 posix_spawnp failed。
function ensureMacSpawnHelper() {
  if (process.platform !== 'darwin') return;
  try {
    const pkgDir = path.dirname(require.resolve('node-pty/package.json'));
    for (const arch of [process.arch, 'arm64', 'x64']) {
      const helper = path.join(pkgDir, 'prebuilds', `darwin-${arch}`, 'spawn-helper');
      if (!fs.existsSync(helper)) continue;
      const st = fs.statSync(helper);
      if ((st.mode & 0o111) === 0) fs.chmodSync(helper, st.mode | 0o755);
    }
  } catch { /* 略過 */ }
}
ensureMacSpawnHelper();

const pty = require('node-pty');

// 找到本機 CLI 執行檔（跨 Windows / macOS / Linux）
function findBin(name, envKey, extraCandidates) {
  if (envKey && process.env[envKey]) return process.env[envKey];
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(cmd, [name], { encoding: 'utf8', windowsHide: true });
    const lines = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (process.platform === 'win32') {
      const exe = lines.find(l => /\.exe$/i.test(l));
      if (exe) return exe;
    }
    if (lines[0]) return lines[0];
  } catch { /* 接著試常見安裝路徑 */ }
  return (extraCandidates || []).find(p => p && fs.existsSync(p)) || name;
}

const HOME = os.homedir();
const CLAUDE_BIN = findBin('claude', 'CLAUDE_BIN', process.platform === 'win32'
  ? [
      path.join(HOME, '.local', 'bin', 'claude.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'claude', 'claude.exe'),
      path.join(process.env.APPDATA || '', 'npm', 'claude.cmd'),
    ]
  : [
      path.join(HOME, '.local', 'bin', 'claude'),
      path.join(HOME, '.claude', 'local', 'claude'),
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
    ]);

const AGY_BIN = findBin('agy', 'AGY_BIN', process.platform === 'win32'
  ? [
      path.join(HOME, '.local', 'bin', 'agy.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'antigravity', 'agy.exe'),
      path.join(process.env.APPDATA || '', 'npm', 'agy.cmd'),
    ]
  : [
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
      path.join(HOME, '.local', 'bin', 'agy'),
    ]);

// 若伺服器是從某個 Claude Code 或 Antigravity CLI 程序裡啟動的，清掉繼承來的 session 標記，
// 否則子程序可能無法正常開啟獨立對話紀錄。
const KEEP = new Set(['CLAUDE_CODE_GIT_BASH_PATH', 'CLAUDE_CONFIG_DIR']);
const STRIP_EXACT = new Set([
  'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT',
  'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_PROJECT_ID',
]);
function buildEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    KEEP.has(k) || (!/^CLAUDE_CODE_/.test(k) && !STRIP_EXACT.has(k))));
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  if (process.platform !== 'win32') {
    const extra = [path.join(HOME, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
    const cur = String(env.PATH || '').split(':').filter(Boolean);
    for (const d of extra) if (!cur.includes(d) && fs.existsSync(d)) cur.push(d);
    env.PATH = cur.join(':');
  }
  return env;
}

const MAX_SCROLLBACK = 120 * 1024;
const terms = new Map(); // termId -> TermRecord
const changeHooks = [];
function onChange(fn) { changeHooks.push(fn); }
function emitChange() { for (const fn of changeHooks) { try { fn(); } catch { /* ignore */ } } }

function broadcast(term, obj) {
  const msg = JSON.stringify(obj);
  for (const ws of term.clients) {
    if (ws.readyState === 1) ws.send(msg);
  }
}

function appendScrollback(term, chunk) {
  term.scrollback.push(chunk);
  term.scrollbackLen += chunk.length;
  while (term.scrollbackLen > MAX_SCROLLBACK && term.scrollback.length > 1) {
    term.scrollbackLen -= term.scrollback.shift().length;
  }
}

function spawnCommand(o) {
  const engine = o.engine === 'agy' ? 'agy' : 'claude';
  const bin = engine === 'agy' ? AGY_BIN : CLAUDE_BIN;
  const args = [];
  if (engine === 'agy') {
    if (o.resume && o.sessionId) args.push('--resume', o.sessionId);
  } else {
    if (o.resume && o.sessionId) args.push('--resume', o.sessionId);
    else if (o.sessionId) args.push('--session-id', o.sessionId);
  }
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) {
    return { file: process.env.COMSPEC || 'cmd.exe', args: ['/c', bin, ...args], bin };
  }
  return { file: bin, args, bin };
}

function resolveCwd(cwd) {
  if (cwd) {
    try { if (fs.statSync(cwd).isDirectory()) return cwd; } catch { /* fallback */ }
  }
  return HOME;
}

function clamp(n, lo, hi) {
  n = Math.floor(Number(n) || lo);
  return Math.min(hi, Math.max(lo, n));
}

function spawnInto(term, opts) {
  const cwd = resolveCwd(term.cwd);
  const cols = clamp(opts.cols || term.cols || 100, 20, 400);
  const rows = clamp(opts.rows || term.rows || 24, 5, 200);
  term.cols = cols;
  term.rows = rows;
  const { file, args } = spawnCommand({ engine: term.engine, resume: opts.resume, sessionId: term.sessionId });
  let proc;
  try {
    proc = pty.spawn(file, args, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd,
      env: buildEnv(),
    });
  } catch (e) {
    const hint = term.engine === 'agy'
      ? '請確認已安裝 Antigravity CLI (`agy`)（或設定環境變數 AGY_BIN）。'
      : '請確認已安裝 Claude Code CLI（或設定環境變數 CLAUDE_BIN）。';
    const errText = `\r\n\x1b[31m無法啟動 ${file}：${e.message}\x1b[0m\r\n${hint}\r\n`;
    appendScrollback(term, errText);
    term.alive = false;
    term.exitCode = -1;
    term.pty = null;
    broadcast(term, { type: 'data', data: errText });
    broadcast(term, { type: 'exit', exitCode: -1 });
    emitChange();
    return term;
  }

  term.pty = proc;
  term.pid = proc.pid;
  term.alive = true;
  term.exitCode = null;
  term.startedAt = Date.now();
  term.lastOutputAt = 0;

  proc.onData((data) => {
    appendScrollback(term, data);
    // 啟動前 2 秒內是畫面初始化，不算正在思考
    if (Date.now() - term.startedAt > 2000) term.lastOutputAt = Date.now();
    broadcast(term, { type: 'data', data });
  });

  proc.onExit(({ exitCode, signal }) => {
    if (term.pty !== proc) return;
    term.pty = null;
    term.pid = null;
    term.alive = false;
    term.exitCode = exitCode;
    const note = `\r\n\x1b[90m[程序已結束，代碼 ${exitCode}]\x1b[0m\r\n`;
    appendScrollback(term, note);
    broadcast(term, { type: 'data', data: note });
    broadcast(term, { type: 'exit', exitCode, signal });
    emitChange();
  });

  emitChange();
  return term;
}

function create({ engine = 'claude', sessionId = null, resume = false, cwd, groupKey = null, label = '', cols = 100, rows = 24 }) {
  const id = crypto.randomBytes(6).toString('hex');
  const normEngine = engine === 'agy' ? 'agy' : 'claude';
  const term = {
    id,
    engine: normEngine,
    sessionId: sessionId || null,
    cwd: resolveCwd(cwd),
    groupKey,
    label: label || path.basename(resolveCwd(cwd)) || (normEngine === 'agy' ? 'agy' : 'Claude'),
    cols,
    rows,
    pty: null,
    pid: null,
    alive: false,
    exitCode: null,
    startedAt: Date.now(),
    lastOutputAt: 0,
    scrollback: [],
    scrollbackLen: 0,
    clients: new Set(),
  };
  terms.set(id, term);
  spawnInto(term, { resume, cols, rows });
  return summary(term);
}

function restart(termId, { resume = true } = {}) {
  const term = terms.get(termId);
  if (!term) return null;
  if (term.alive) return summary(term);
  const name = term.engine === 'agy' ? 'Antigravity (agy)' : 'Claude';
  const sep = `\r\n\x1b[90m── 重新啟動 ${name} ──\x1b[0m\r\n`;
  appendScrollback(term, sep);
  broadcast(term, { type: 'data', data: sep });
  spawnInto(term, { resume });
  return summary(term);
}

function close(termId) {
  const term = terms.get(termId);
  if (!term) return false;
  terms.delete(termId);
  if (term.pty) {
    try { term.pty.kill(); } catch { /* already dead */ }
    term.pty = null;
  }
  for (const ws of term.clients) {
    try { ws.close(1000, 'closed'); } catch { /* ignore */ }
  }
  term.clients.clear();
  emitChange();
  return true;
}

function updateMeta(termId, patch) {
  const term = terms.get(termId);
  if (!term) return null;
  if (patch.groupKey !== undefined) term.groupKey = patch.groupKey;
  if (patch.label !== undefined) term.label = patch.label;
  emitChange();
  return summary(term);
}

function summary(t) {
  const busy = t.alive && t.lastOutputAt > 0 && (Date.now() - t.lastOutputAt < 3000);
  return {
    id: t.id,
    engine: t.engine,
    sessionId: t.sessionId,
    cwd: t.cwd,
    groupKey: t.groupKey,
    label: t.label,
    alive: t.alive,
    busy,
    exitCode: t.exitCode,
    startedAt: t.startedAt,
    pid: t.pid,
  };
}

function list() {
  return [...terms.values()].map(summary);
}

function get(termId) {
  return terms.get(termId) || null;
}

function findBySession(sessionId, onlyAlive = true) {
  if (!sessionId) return null;
  for (const t of terms.values()) {
    if (t.sessionId === sessionId && (!onlyAlive || t.alive)) return t;
  }
  return null;
}

function status(sessionIds) {
  const out = {};
  for (const id of sessionIds) {
    const t = findBySession(id, true);
    if (t) {
      out[id] = {
        termId: t.id,
        engine: t.engine,
        alive: true,
        running: t.lastOutputAt > 0 && (Date.now() - t.lastOutputAt < 3000),
        since: t.startedAt,
      };
    }
  }
  return out;
}

function ownPids() {
  const s = new Set();
  for (const t of terms.values()) if (t.alive && t.pid) s.add(t.pid);
  return s;
}

function ownSessionIds() {
  const s = new Set();
  for (const t of terms.values()) if (t.alive && t.sessionId) s.add(t.sessionId);
  return s;
}

function attach(termId, ws) {
  const term = terms.get(termId);
  if (!term) {
    ws.send(JSON.stringify({ type: 'error', message: '找不到這個終端機分頁' }));
    ws.close(1008, 'not found');
    return;
  }
  term.clients.add(ws);
  ws.send(JSON.stringify({
    type: 'init',
    term: summary(term),
    data: term.scrollback.join(''),
  }));

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (msg.type === 'input' && typeof msg.data === 'string' && term.pty) {
      try { term.pty.write(msg.data); } catch { /* ignore */ }
    } else if (msg.type === 'resize' && term.pty) {
      const cols = clamp(msg.cols, 20, 400);
      const rows = clamp(msg.rows, 5, 200);
      term.cols = cols;
      term.rows = rows;
      try { term.pty.resize(cols, rows); } catch { /* ignore */ }
    }
  });

  ws.on('close', () => { term.clients.delete(ws); });
}

function disposeAll() {
  for (const id of [...terms.keys()]) close(id);
}

module.exports = {
  create, restart, close, updateMeta, list, get, findBySession,
  status, ownPids, ownSessionIds, attach, onChange, disposeAll, CLAUDE_BIN, AGY_BIN,
};
