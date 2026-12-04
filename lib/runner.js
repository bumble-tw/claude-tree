// 在背景執行 `claude -p`，讓 app 本身就是對話介面。
// 對話內容由 Claude Code 照常寫進 session 檔，樹會透過檔案監看自動更新。
'use strict';
const { spawn, execFileSync, execFile } = require('child_process');
const commands = require('./commands');

function findClaude() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['claude'], { encoding: 'utf8', windowsHide: true });
    return out.split(/\r?\n/).find(Boolean) || 'claude';
  } catch { return 'claude'; }
}
const CLAUDE_BIN = findClaude();

// 若伺服器是從某個 Claude Code 程序裡啟動的，不能讓子程序繼承它的 session 標記，
// 否則 claude 會關閉對話紀錄（inherited CLAUDE_CODE_CHILD_SESSION marker）。
const KEEP = new Set(['CLAUDE_CODE_GIT_BASH_PATH', 'CLAUDE_CONFIG_DIR']);
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  KEEP.has(k) || !(/^CLAUDE_CODE_/.test(k) || k === 'CLAUDECODE' || k === 'CLAUDE_PID' || k === 'CLAUDE_EFFORT')));

const MODES = new Set(['auto', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk', 'manual']);
const runs = new Map();     // sessionId -> { proc, startedAt }
const results = new Map();  // sessionId -> 最後一次執行結果

function isRunning(id) { return runs.has(id); }

const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

/**
 * @param {object} o
 * @param {string} o.sessionId
 * @param {boolean} o.resume   true：接續既有 session；false：用這個 id 建立新 session
 * @param {string} o.cwd
 * @param {string} o.text
 * @param {string} [o.model]
 * @param {string} [o.permissionMode]
 * @param {string} [o.effort]  low | medium | high | xhigh | max
 * @param {{mediaType:string,data:string}[]} [o.images]  貼上的圖片（base64）
 */
function start(o) {
  if (runs.has(o.sessionId)) throw new Error('這個 session 正在執行中');
  const args = ['-p', o.resume ? '--resume' : '--session-id', o.sessionId, '--output-format', 'stream-json', '--verbose'];
  if (o.permissionMode && MODES.has(o.permissionMode)) args.push('--permission-mode', o.permissionMode);
  if (o.model && /^[A-Za-z0-9._\-[\]]+$/.test(o.model)) args.push('--model', o.model);
  if (o.effort && EFFORTS.has(o.effort)) args.push('--effort', o.effort);
  const images = o.images || [];
  // 有圖片時改用 stream-json 輸入，才能把圖片當成訊息內容一起送出
  if (images.length) args.push('--input-format', 'stream-json');
  const proc = spawn(CLAUDE_BIN, args, { cwd: o.cwd || undefined, env: cleanEnv, windowsHide: true });
  const run = { proc, startedAt: Date.now(), stderr: '', result: null };
  runs.set(o.sessionId, run);
  results.delete(o.sessionId);

  let buf = '';
  proc.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const l of lines) {
      let ev; try { ev = JSON.parse(l); } catch { continue; }
      if (ev.type === 'result') run.result = ev;
      if (ev.type === 'system' && ev.subtype === 'init') commands.remember(o.cwd, ev);
    }
  });
  proc.stderr.on('data', (d) => { run.stderr = (run.stderr + d.toString('utf8')).slice(-4000); });
  const finish = (code, err) => {
    runs.delete(o.sessionId);
    const r = run.result;
    const denials = (r && r.permission_denials) || [];
    results.set(o.sessionId, {
      at: Date.now(),
      ok: !err && !!r && !r.is_error && !run.stopped,
      stopped: !!run.stopped,
      error: err ? String(err.message || err) : (r && r.is_error ? (r.result || r.subtype || '執行失敗') :
        (!r && !run.stopped ? (run.stderr.trim() || `claude 結束（代碼 ${code}）`) : null)),
      denials: denials.map(d => d.tool_name + (d.tool_input && (d.tool_input.command || d.tool_input.file_path) ? `：${d.tool_input.command || d.tool_input.file_path}` : '')),
      cost: r && r.total_cost_usd,
    });
    for (const fn of finishHooks) { try { fn(o.sessionId, results.get(o.sessionId)); } catch (e) { console.error(e); } }
  };
  proc.on('error', (e) => finish(null, e));
  proc.on('close', (code) => { if (runs.get(o.sessionId) === run) finish(code); });
  proc.stdin.on('error', () => {});
  if (images.length) {
    const content = [{ type: 'text', text: o.text },
      ...images.map(im => ({ type: 'image', source: { type: 'base64', media_type: im.mediaType, data: im.data } }))];
    proc.stdin.end(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');
  } else proc.stdin.end(o.text);
}

function stop(id) {
  const run = runs.get(id);
  if (!run) return false;
  run.stopped = true;
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(run.proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
  else run.proc.kill('SIGINT');
  return true;
}

function status(ids) {
  const out = {};
  for (const id of ids) {
    if (runs.has(id)) out[id] = { running: true, since: runs.get(id).startedAt };
    else if (results.has(id)) out[id] = { running: false, ...results.get(id) };
  }
  return out;
}

// 執行查詢類指令：用 --fork-session + --no-session-persistence，不會改動任何 session 檔。
function runOnce({ cwd, resumeId, text, timeoutMs = 120000 }) {
  return new Promise((resolve, reject) => {
    const args = ['-p', '--no-session-persistence', '--output-format', 'json'];
    if (resumeId) args.push('--resume', resumeId, '--fork-session');
    const proc = spawn(CLAUDE_BIN, args, { cwd: cwd || undefined, env: cleanEnv, windowsHide: true });
    let out = '', err = '';
    const timer = setTimeout(() => {
      if (process.platform === 'win32') execFile('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
      else proc.kill('SIGINT');
      reject(new Error('執行逾時'));
    }, timeoutMs);
    proc.stdout.on('data', (d) => { out += d.toString('utf8'); });
    proc.stderr.on('data', (d) => { err = (err + d.toString('utf8')).slice(-4000); });
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      let r;
      try { r = JSON.parse(out); } catch { return reject(new Error(err.trim() || `claude 結束（代碼 ${code}）`)); }
      resolve({ ok: !r.is_error, text: String(r.result || '') });
    });
    proc.stdin.on('error', () => {});
    proc.stdin.end(text);
  });
}

// 回合結束時要做的事（例如送出排隊中的訊息）
const finishHooks = [];
function onFinish(fn) { finishHooks.push(fn); }

function ownPids() { return new Set([...runs.values()].map(r => r.proc.pid)); }

module.exports = { start, stop, status, isRunning, runOnce, ownPids, onFinish, CLAUDE_BIN };
