// 內嵌互動式終端機（node-pty）：支援原生 `claude`、Antigravity CLI (`agy`) 與一般系統 Shell（單純 CLI）。
// 對話一樣由各自的 CLI 寫進本地紀錄檔，樹狀圖即時監看並更新。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');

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

// 修正 node-pty 在 Windows 無主控台背景執行時關閉 PTY 會彈出終端機視窗的問題：
// node-pty 內建的 WindowsPtyAgent._getConsoleProcessList() 會以 child_process.fork()
// 啟動 conpty_console_list_agent 且未設 windowsHide: true，在預設終端機為 Windows Terminal
// 的 Windows 11 上會為每個被關閉的 PTY 彈出可見視窗（伺服器重啟時更會因 IPC 管線中斷留下
// 0x800700e8 錯誤視窗，平常也會在 server.log 噴出大量 AttachConsole failed）。
// 改用帶 windowsHide: true 的 taskkill /F /T 結束子程序樹，不再 fork conpty_console_list_agent。
function patchWindowsPtyAgent() {
  if (process.platform !== 'win32') return;
  try {
    const { WindowsPtyAgent } = require('node-pty/lib/windowsPtyAgent');
    if (!WindowsPtyAgent || !WindowsPtyAgent.prototype || WindowsPtyAgent.prototype._smindPatched) return;
    WindowsPtyAgent.prototype._smindPatched = true;
    WindowsPtyAgent.prototype._getConsoleProcessList = function () {
      if (this._smindTreeKilled) return Promise.resolve([]);
      const pid = this._innerPid;
      if (pid && Number.isInteger(pid) && pid > 0) {
        this._smindTreeKilled = true;
        try {
          const child = execFile('taskkill', ['/F', '/T', '/PID', String(pid)], {
            windowsHide: true,
            stdio: 'ignore',
            timeout: 3000,
          }, () => { /* ignore */ });
          if (child && typeof child.unref === 'function') child.unref();
        } catch { /* ignore */ }
        return Promise.resolve([pid]);
      }
      return Promise.resolve([]);
    };
  } catch { /* 略過 */ }
}
patchWindowsPtyAgent();

// 找到本機 CLI 執行檔（跨 Windows / macOS / Linux）
function findBin(name, envKey, extraCandidates) {
  if (envKey && process.env[envKey]) return process.env[envKey];
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(cmd, [name], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const lines = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (process.platform === 'win32') {
      const exe = lines.find(l => /\.exe$/i.test(l));
      if (exe) return exe;
      const cmdBin = lines.find(l => /\.(cmd|bat)$/i.test(l));
      if (cmdBin) return cmdBin;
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

function findShell() {
  if (process.env.SHELL_BIN) return process.env.SHELL_BIN;
  if (process.platform === 'win32') {
    const pwsh = findBin('pwsh', null, [
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe'),
    ]);
    if (pwsh !== 'pwsh') return pwsh;
    const ps = findBin('powershell', null, [
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ]);
    if (ps !== 'powershell') return ps;
    return process.env.COMSPEC || 'cmd.exe';
  }
  if (process.env.SHELL && fs.existsSync(process.env.SHELL)) return process.env.SHELL;
  return ['/bin/zsh', '/bin/bash', '/bin/sh'].find(p => fs.existsSync(p)) || '/bin/sh';
}
const SHELL_BIN = findShell();

function normalizeEngine(engine) {
  if (engine === 'agy') return 'agy';
  if (engine === 'shell' || engine === 'cli') return 'shell';
  return 'claude';
}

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
const OUT_FLUSH_MS = 16;          // 合併約一幀內的 PTY 輸出，大幅減少 WS 封包與 JSON 開銷
const OUT_MAX_BATCH = 32 * 1024;  // 單批超過 32KB 立即送出
const WS_HIGH_WATER = 512 * 1024; // WebSocket 緩衝高水位：暫停 PTY 讀取
const WS_LOW_WATER = 128 * 1024;  // WebSocket 緩衝低水位：恢復 PTY 讀取
const WS_DROP_WATER = 4 * 1024 * 1024; // 嚴重卡死的殭屍連線直接切斷，避免記憶體暴漲
const ACK_HIGH_WATER = 256 * 1024; // 前端 xterm 未消化量高水位
const ACK_LOW_WATER = 64 * 1024;   // 前端 xterm 未消化量低水位
const MAX_PAUSE_MS = 3000;         // 最多暫停 3 秒，防止背景分頁節流導致 CLI 假死
const MAX_TERMS = 12;              // 最多保留的分頁上限（超過時優先清除已結束分頁）
const IDLE_WARN_MS = Math.max(60 * 1000, Number(process.env.SESSION_MIND_IDLE_WARN_MS) || 40 * 60 * 1000); // 預設 40 分鐘（避開 Claude Code 55 分鐘閒置自動壓縮）
const DEFAULT_AUTO_HIBERNATE_MS = 45 * 60 * 1000; // 預設 45 分鐘自動休眠（比 55 分鐘背景壓縮提前 10 分鐘）
const RAW_AUTO_HIB_ENV = process.env.SESSION_MIND_AUTO_HIBERNATE_MS;
let autoHibernateEnabled = !(RAW_AUTO_HIB_ENV === '0' || String(RAW_AUTO_HIB_ENV || '').toLowerCase() === 'false');
let autoHibernateMs = (RAW_AUTO_HIB_ENV && Number(RAW_AUTO_HIB_ENV) > 0)
  ? Math.max(60 * 1000, Number(RAW_AUTO_HIB_ENV))
  : DEFAULT_AUTO_HIBERNATE_MS;

const terms = new Map(); // termId -> TermRecord
const changeHooks = [];
function onChange(fn) { changeHooks.push(fn); }
function emitChange() { for (const fn of changeHooks) { try { fn(); } catch { /* ignore */ } } }

function broadcastRaw(term, frame, dataLen = 0) {
  if (!term.clients.size) return;
  for (const ws of [...term.clients]) {
    if (ws.readyState !== 1) continue;
    if (ws.bufferedAmount > WS_DROP_WATER) {
      term.clients.delete(ws);
      try { ws.terminate(); } catch { /* ignore */ }
      continue;
    }
    try {
      ws.send(frame);
      if (dataLen && ws._visible !== false) {
        ws._unackedBytes = (ws._unackedBytes || 0) + dataLen;
      }
    } catch { /* ignore */ }
  }
}

function broadcast(term, obj) {
  if (!term.clients.size) return;
  const msg = JSON.stringify(obj);
  const dataLen = obj.type === 'data' && typeof obj.data === 'string' ? obj.data.length : 0;
  broadcastRaw(term, msg, dataLen);
}

// PTY 原始輸出改以 '0' 前綴直傳，避免高頻輸出大量 ANSI 控制碼時反覆 JSON 轉義與解析
function broadcastData(term, data) {
  if (!term.clients.size || !data) return;
  broadcastRaw(term, '0' + data, data.length);
}

function appendScrollback(term, chunk) {
  term.scrollback.push(chunk);
  term.scrollbackLen += chunk.length;
  while (term.scrollbackLen > MAX_SCROLLBACK && term.scrollback.length > 1) {
    term.scrollbackLen -= term.scrollback.shift().length;
  }
}

function updateFlowControl(term) {
  if (!term.pty || !term.alive) {
    if (term.drainTimer) { clearInterval(term.drainTimer); term.drainTimer = null; }
    term.ptyPaused = false;
    term.ptyPausedAt = 0;
    return;
  }
  const now = Date.now();
  let wsOver = false;
  let ackOver = false;
  let wsDrained = true;
  let ackDrained = true;

  for (const ws of term.clients) {
    if (ws.readyState !== 1) continue;
    if (ws.bufferedAmount > WS_HIGH_WATER) wsOver = true;
    if (ws.bufferedAmount > WS_LOW_WATER) wsDrained = false;
    if (ws._visible !== false) {
      const u = ws._unackedBytes || 0;
      if (u > ACK_HIGH_WATER) ackOver = true;
      if (u > ACK_LOW_WATER) ackDrained = false;
    }
  }

  // 若僅因前端未 ack 而暫停超過 MAX_PAUSE_MS（例如視窗被系統節流），自動放行避免 CLI 停擺
  if (term.ptyPaused && !wsOver && ackOver && term.ptyPausedAt && (now - term.ptyPausedAt > MAX_PAUSE_MS)) {
    for (const ws of term.clients) ws._unackedBytes = 0;
    ackOver = false;
    ackDrained = true;
  }

  if (!term.ptyPaused && (wsOver || ackOver)) {
    term.ptyPaused = true;
    term.ptyPausedAt = now;
    try { term.pty.pause(); } catch { /* ignore */ }
    if (!term.drainTimer) {
      term.drainTimer = setInterval(() => updateFlowControl(term), 100);
    }
  } else if (term.ptyPaused && wsDrained && ackDrained) {
    term.ptyPaused = false;
    term.ptyPausedAt = 0;
    try { term.pty.resume(); } catch { /* ignore */ }
    if (term.drainTimer) { clearInterval(term.drainTimer); term.drainTimer = null; }
  }
}

function flushOutput(term) {
  if (term.outTimer) { clearTimeout(term.outTimer); term.outTimer = null; }
  if (!term.outBuf.length) return;
  const data = term.outBuf.length === 1 ? term.outBuf[0] : term.outBuf.join('');
  term.outBuf.length = 0;
  term.outBufLen = 0;
  appendScrollback(term, data);
  broadcastData(term, data);
  updateFlowControl(term);
}

function enqueueOutput(term, chunk) {
  term.outBuf.push(chunk);
  term.outBufLen += chunk.length;
  if (term.outBufLen >= OUT_MAX_BATCH) {
    flushOutput(term);
  } else if (!term.outTimer) {
    term.outTimer = setTimeout(() => flushOutput(term), OUT_FLUSH_MS);
  }
}

function ptyExited(proc) {
  return !proc || (proc._agent && proc._agent._exitCode !== undefined);
}

function guardPtyErrors(proc) {
  if (!proc) return;
  try {
    if (typeof proc.on === 'function') {
      // node-pty 的 WindowsTerminal 在 outSocket 發生非 EIO 錯誤（如關閉時的 EPIPE）時，
      // 僅在 listeners('error').length >= 2 時才不重拋例外；確保至少掛載兩個吞錯監聽器。
      proc.on('error', () => { /* 由 onExit 統一收尾 */ });
      if (typeof proc.listeners === 'function' && proc.listeners('error').length < 2) {
        proc.on('error', () => { /* 避免 WindowsTerminal 重新拋出 EPIPE */ });
      }
    }
    const agent = proc._agent;
    if (agent) {
      if (agent.inSocket && typeof agent.inSocket.on === 'function') {
        agent.inSocket.on('error', () => { /* 忽略 Windows ConPTY 關閉時的 EPIPE/EOF */ });
      }
      if (agent.outSocket && typeof agent.outSocket.on === 'function') {
        agent.outSocket.on('error', () => { /* 忽略 Windows ConPTY 關閉時的 pipe error */ });
      }
      if (agent._conoutSocketWorker && agent._conoutSocketWorker._worker && typeof agent._conoutSocketWorker._worker.on === 'function') {
        agent._conoutSocketWorker._worker.on('error', () => { /* 忽略 ConPTY worker 關閉時的 EPIPE */ });
      }
    }
  } catch { /* ignore */ }
}

function disposePty(proc) {
  if (!proc) return;
  try {
    if (process.platform === 'win32' && proc._isReady === false && proc._agent) {
      // WindowsTerminal 在首次 data 前呼叫 destroy() 會被延遲；直接釋放底層 agent 避免背景殘留或拋錯
      try { proc._agent.kill(); } catch { /* ignore */ }
      return;
    }
    if (typeof proc.destroy === 'function') proc.destroy();
    else proc.kill();
  } catch {
    try { proc.kill(); } catch { /* already dead */ }
  }
}

function pruneDeadTerms() {
  if (terms.size < MAX_TERMS) return;
  const dead = [...terms.values()]
    .filter(t => !t.alive)
    .sort((a, b) => (a.lastActiveAt || a.startedAt) - (b.lastActiveAt || b.startedAt));
  while (terms.size >= MAX_TERMS && dead.length) {
    close(dead.shift().id);
  }
}

function spawnCommand(o) {
  const engine = normalizeEngine(o.engine);
  if (process.platform === 'win32' && o.wslDistro) {
    const wslArgs = ['-d', o.wslDistro];
    if (o.cwd && String(o.cwd).startsWith('/')) wslArgs.push('--cd', String(o.cwd));
    if (engine === 'shell') {
      return { file: 'wsl.exe', args: wslArgs, bin: 'wsl.exe' };
    }
    const cliName = engine === 'agy' ? 'agy' : 'claude';
    const cliArgs = [];
    if (engine === 'agy') {
      if (o.resume && o.sessionId) cliArgs.push('--resume', o.sessionId);
    } else {
      if (o.resume && o.sessionId) cliArgs.push('--resume', o.sessionId);
      else if (o.sessionId) cliArgs.push('--session-id', o.sessionId);
    }
    // 使用 --exec 直接執行 bash（不經由外層預設 shell，避免 "$@" 被外層提前展開成空字串導致 --resume / --session-id 遺失）
    wslArgs.push('--exec', 'bash', '-lc', `export PATH="$HOME/.local/bin:$HOME/.claude/local:$PATH"; exec ${cliName} "$@"`, '_', ...cliArgs);
    return { file: 'wsl.exe', args: wslArgs, bin: 'wsl.exe' };
  }
  if (engine === 'shell') {
    const bin = SHELL_BIN;
    const args = [];
    if (process.platform === 'win32' && /(?:pwsh|powershell)(?:\.exe)?$/i.test(bin)) {
      args.push('-NoLogo');
    }
    return { file: bin, args, bin };
  }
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
  const cwd = term.wslDistro ? HOME : resolveCwd(term.cwd);
  const cols = clamp(opts.cols || term.cols || 100, 20, 400);
  const rows = clamp(opts.rows || term.rows || 24, 5, 200);
  term.cols = cols;
  term.rows = rows;
  const { file, args } = spawnCommand({
    engine: term.engine,
    resume: opts.resume,
    sessionId: term.sessionId,
    wslDistro: term.wslDistro,
    cwd: term.cwd,
  });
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
      : term.engine === 'shell'
        ? '請確認系統 Shell 可用（或設定環境變數 SHELL_BIN）。'
        : '請確認已安裝 Claude Code CLI（或設定環境變數 CLAUDE_BIN）。';
    const errText = `\r\n\x1b[31m無法啟動 ${file}：${e.message}\x1b[0m\r\n${hint}\r\n`;
    appendScrollback(term, errText);
    term.alive = false;
    term.exitCode = -1;
    term.pty = null;
    broadcastData(term, errText);
    broadcast(term, { type: 'exit', exitCode: -1 });
    emitChange();
    return term;
  }

  guardPtyErrors(proc);
  term.pty = proc;
  term.pid = proc.pid;
  term.alive = true;
  term.hibernated = false;
  term.hibernatedAt = 0;
  term.exitCode = null;
  term.startedAt = Date.now();
  term.lastInputAt = term.startedAt;
  term.lastOutputAt = 0;
  term.lastActiveAt = term.startedAt;
  term.ptyPaused = false;
  term.ptyPausedAt = 0;

  proc.onData((data) => {
    const now = Date.now();
    // 啟動前 2 秒內是畫面初始化，不算正在思考
    if (now - term.startedAt > 2000) term.lastOutputAt = now;
    term.lastActiveAt = now;
    enqueueOutput(term, data);
  });

  proc.onExit(({ exitCode, signal }) => {
    if (term.pty !== proc) return;
    flushOutput(term);
    if (term.drainTimer) { clearInterval(term.drainTimer); term.drainTimer = null; }
    term.pty = null;
    term.pid = null;
    term.alive = false;
    term.ptyPaused = false;
    term.ptyPausedAt = 0;
    term.exitCode = exitCode;
    const note = `\r\n\x1b[90m[程序已結束，代碼 ${exitCode}]\x1b[0m\r\n`;
    appendScrollback(term, note);
    broadcastData(term, note);
    broadcast(term, { type: 'exit', exitCode, signal });
    emitChange();
  });

  emitChange();
  return term;
}

function create({ engine = 'claude', sessionId = null, resume = false, cwd, wslDistro = '', groupKey = null, label = '', anchorTurnId = '', anchorLabel = '', mode = '', cols = 100, rows = 24 }) {
  pruneDeadTerms();
  const id = crypto.randomBytes(6).toString('hex');
  const normEngine = normalizeEngine(engine);
  const now = Date.now();
  const normWsl = String(wslDistro || '').trim();
  const resolvedCwd = normWsl ? (String(cwd || '').trim() || '/') : resolveCwd(cwd);
  const defaultName = normEngine === 'agy' ? 'agy' : (normEngine === 'shell' ? 'CLI' : 'Claude');
  const term = {
    id,
    engine: normEngine,
    sessionId: sessionId || null,
    cwd: resolvedCwd,
    wslDistro: normWsl,
    groupKey,
    label: label || path.basename(resolvedCwd) || defaultName,
    anchorTurnId: String(anchorTurnId || ''),
    anchorLabel: String(anchorLabel || ''),
    mode: String(mode || ''),
    cols,
    rows,
    pty: null,
    pid: null,
    alive: false,
    hibernated: false,
    hibernatedAt: 0,
    exitCode: null,
    startedAt: now,
    lastInputAt: now,
    lastOutputAt: 0,
    lastActiveAt: now,
    scrollback: [],
    scrollbackLen: 0,
    outBuf: [],
    outBufLen: 0,
    outTimer: null,
    drainTimer: null,
    ptyPaused: false,
    ptyPausedAt: 0,
    clients: new Set(),
  };
  terms.set(id, term);
  spawnInto(term, { resume, cols, rows });
  return summary(term);
}

function hibernate(termId, { reason = '' } = {}) {
  const term = terms.get(termId);
  if (!term || !term.alive) return false;
  flushOutput(term);
  if (term.drainTimer) { clearInterval(term.drainTimer); term.drainTimer = null; }
  const oldPty = term.pty;
  term.pty = null;
  term.pid = null;
  term.alive = false;
  term.hibernated = true;
  term.hibernatedAt = Date.now();
  term.ptyPaused = false;
  term.ptyPausedAt = 0;
  term.exitCode = null;
  if (oldPty) disposePty(oldPty);
  const mins = Math.max(1, Math.round(autoHibernateMs / 60000));
  const msg = reason || `已自動休眠（閒置達 ${mins} 分鐘，防止背景自動壓縮消耗 Token；點「喚醒續聊」即可無縫接續）`;
  const sep = `\r\n\x1b[90m── ${msg} ──\x1b[0m\r\n`;
  appendScrollback(term, sep);
  broadcastData(term, sep);
  broadcast(term, { type: 'hibernate', hibernatedAt: term.hibernatedAt });
  emitChange();
  return true;
}

function getAutoHibernateConfig() {
  return { enabled: autoHibernateEnabled, ms: autoHibernateMs };
}

function setAutoHibernate({ enabled, ms } = {}) {
  let changed = false;
  if (enabled !== undefined && Boolean(enabled) !== autoHibernateEnabled) {
    autoHibernateEnabled = Boolean(enabled);
    changed = true;
  }
  if (ms !== undefined && Number.isFinite(Number(ms)) && Number(ms) >= 60 * 1000) {
    const nextMs = Math.floor(Number(ms));
    if (nextMs !== autoHibernateMs) {
      autoHibernateMs = nextMs;
      changed = true;
    }
  }
  if (changed) emitChange();
  return getAutoHibernateConfig();
}

function runAutoHibernateSweep(now = Date.now()) {
  if (!autoHibernateEnabled || autoHibernateMs <= 0) return [];
  const ids = getIdleCandidates([...terms.values()], {
    now,
    minIdleMs: autoHibernateMs,
    keepActiveId: '',
    engines: ['claude'],
    includeOthers: false,
  });
  const hibernatedIds = [];
  for (const id of ids) {
    if (hibernate(id)) hibernatedIds.push(id);
  }
  return hibernatedIds;
}

const autoHibernateTimer = setInterval(async () => {
  try { await refreshSessionActivity(); } catch { /* ignore */ }
  try { runAutoHibernateSweep(); } catch { /* ignore */ }
}, 60 * 1000);
if (typeof autoHibernateTimer.unref === 'function') autoHibernateTimer.unref();

function restart(termId, { resume = true, force = false, reason = '' } = {}) {
  const term = terms.get(termId);
  if (!term) return null;
  if (term.alive && !force) return summary(term);
  const wasHibernated = !!term.hibernated;
  if (term.pty) {
    const oldPty = term.pty;
    term.pty = null;
    term.alive = false;
    disposePty(oldPty);
  }
  term.hibernated = false;
  term.hibernatedAt = 0;
  const name = term.engine === 'agy' ? 'Antigravity (agy)' : (term.engine === 'shell' ? 'CLI' : 'Claude');
  const note = reason || (wasHibernated ? `已從休眠喚醒 ${name}` : `重新啟動 ${name}`);
  const sep = `\r\n\x1b[90m── ${note} ──\x1b[0m\r\n`;
  appendScrollback(term, sep);
  broadcastData(term, sep);
  spawnInto(term, { resume });
  return summary(term);
}

function close(termId) {
  const term = terms.get(termId);
  if (!term) return false;
  terms.delete(termId);
  if (term.outTimer) { clearTimeout(term.outTimer); term.outTimer = null; }
  if (term.drainTimer) { clearInterval(term.drainTimer); term.drainTimer = null; }
  term.outBuf.length = 0;
  term.outBufLen = 0;
  term.scrollback.length = 0;
  term.scrollbackLen = 0;
  if (term.pty) {
    const p = term.pty;
    term.pty = null;
    disposePty(p);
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

// 對話活動探針：由 server 注入，回傳各終端機對應 session 檔的最後寫入時間（Map<termId, ms>）
let activityProbe = null;
const SESSION_BUSY_WINDOW_MS = 15 * 60 * 1000;
function setActivityProbe(fn) { activityProbe = typeof fn === 'function' ? fn : null; }

async function refreshSessionActivity() {
  if (!activityProbe) return;
  const list = [...terms.values()].filter(t => t.alive && t.engine === 'claude' && t.sessionId);
  if (!list.length) return;
  let m = null;
  try { m = await activityProbe(list.map(t => ({ id: t.id, sessionId: t.sessionId }))); } catch { return; }
  for (const t of list) {
    const v = m && m.get(t.id);
    if (Number(v) > 0) t.sessionWriteAt = Number(v);
  }
}

// 閒置判斷：以使用者輸入與 session 檔寫入（真正的對話活動）為準。
// 終端機輸出不算，因為切換分頁、調整大小造成的 TUI 重繪會不斷刷新輸出時間，讓閒置計時永遠歸零。
// 尚未取得 session 寫入時間（非 Claude、找不到檔案）時沿用舊行為，把輸出也算進去。
function lastActivityOf(t) {
  if (!t) return 0;
  const base = Math.max(t.lastInputAt || 0, t.startedAt || 0);
  if (!(t.sessionWriteAt > 0)) return Math.max(base, t.lastOutputAt || 0);
  return Math.max(base, t.sessionWriteAt);
}

// 正在產生回覆：近 3 秒有輸出；若已知 session 檔超過 15 分鐘沒寫入，輸出只是畫面重繪，不算忙碌
function isBusy(t, now = Date.now()) {
  if (!(t.lastOutputAt > 0 && now - t.lastOutputAt < 3000)) return false;
  if (t.sessionWriteAt > 0 && now - t.sessionWriteAt > SESSION_BUSY_WINDOW_MS) return false;
  return true;
}

function getIdleCandidates(termList, { now = Date.now(), minIdleMs = IDLE_WARN_MS, keepActiveId = '', engines = ['claude'], includeOthers = false } = {}) {
  const engSet = Array.isArray(engines) && engines.length ? new Set(engines) : null;
  const threshold = Math.max(0, Number(minIdleMs) || 0);
  const out = [];
  for (const t of (termList || [])) {
    if (!t || !t.alive) continue;
    if (keepActiveId && t.id === keepActiveId) continue;
    if (engSet && !engSet.has(t.engine)) continue;
    if (isBusy(t, now)) continue;
    if (includeOthers) {
      out.push(t.id);
      continue;
    }
    const idleMs = Math.max(0, now - lastActivityOf(t));
    if (idleMs >= threshold) out.push(t.id);
  }
  return out;
}

function closeIdle(opts = {}) {
  const ids = getIdleCandidates([...terms.values()], opts);
  const closedIds = [];
  for (const id of ids) {
    if (close(id)) closedIds.push(id);
  }
  return { closedIds, count: closedIds.length };
}

function summary(t) {
  const busy = t.alive && isBusy(t);
  return {
    id: t.id,
    engine: t.engine,
    sessionId: t.sessionId,
    cwd: t.cwd,
    wslDistro: t.wslDistro || '',
    groupKey: t.groupKey,
    label: t.label,
    anchorTurnId: t.anchorTurnId || '',
    anchorLabel: t.anchorLabel || '',
    mode: t.mode || '',
    alive: t.alive,
    hibernated: !!t.hibernated,
    hibernatedAt: t.hibernatedAt || 0,
    busy,
    exitCode: t.exitCode,
    startedAt: t.startedAt,
    lastActiveAt: t.lastActiveAt || t.startedAt,
    lastInputAt: t.lastInputAt || t.startedAt,
    lastActivityAt: lastActivityOf(t),
    idleWarnMs: IDLE_WARN_MS,
    autoHibernateEnabled,
    autoHibernateMs,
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
  flushOutput(term);
  ws._unackedBytes = 0;
  ws._visible = true;
  term.lastActiveAt = Date.now();
  term.clients.add(ws);
  ws.send(JSON.stringify({
    type: 'init',
    term: summary(term),
    data: term.scrollback.join(''),
  }));

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (msg.type === 'input' && typeof msg.data === 'string' && term.alive && term.pty && !ptyExited(term.pty)) {
      const now = Date.now();
      term.lastActiveAt = now;
      term.lastInputAt = now;
      try { term.pty.write(msg.data); } catch { /* ignore */ }
    } else if (msg.type === 'resize' && term.alive && term.pty && !ptyExited(term.pty)) {
      const cols = clamp(msg.cols, 20, 400);
      const rows = clamp(msg.rows, 5, 200);
      if (cols !== term.cols || rows !== term.rows) {
        term.cols = cols;
        term.rows = rows;
        try { term.pty.resize(cols, rows); } catch { /* ignore */ }
      }
    } else if (msg.type === 'ack') {
      const bytes = Number(msg.bytes) || 0;
      if (bytes > 0) {
        ws._unackedBytes = Math.max(0, (ws._unackedBytes || 0) - bytes);
        updateFlowControl(term);
      }
    } else if (msg.type === 'visibility') {
      ws._visible = !!msg.visible;
      if (!ws._visible) ws._unackedBytes = 0;
      updateFlowControl(term);
    }
  });

  ws.on('close', () => {
    term.clients.delete(ws);
    updateFlowControl(term);
  });
}

function disposeAll() {
  if (process.platform === 'win32') {
    const pids = [];
    for (const term of terms.values()) {
      const agent = term.pty && term.pty._agent;
      const pid = agent ? agent._innerPid : term.pid;
      if (pid && Number.isInteger(pid) && pid > 0) pids.push(pid);
      if (agent) agent._smindTreeKilled = true;
    }
    if (pids.length) {
      try {
        execFileSync('taskkill', ['/F', '/T', ...pids.flatMap(p => ['/PID', String(p)])], {
          windowsHide: true,
          stdio: 'ignore',
          timeout: 1500,
        });
      } catch { /* fallback to per-pty kill */ }
    }
  }
  for (const id of [...terms.keys()]) close(id);
}

module.exports = {
  create, restart, close, hibernate, closeIdle, getIdleCandidates, lastActivityOf,
  IDLE_WARN_MS, DEFAULT_AUTO_HIBERNATE_MS, setActivityProbe, refreshSessionActivity, isBusy, getAutoHibernateConfig, setAutoHibernate, runAutoHibernateSweep,
  updateMeta, list, get, findBySession,
  status, ownPids, ownSessionIds, attach, onChange, disposeAll,
  normalizeEngine, spawnCommand, CLAUDE_BIN, AGY_BIN, SHELL_BIN,
};
