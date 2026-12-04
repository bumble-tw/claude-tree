// WezTerm 整合：列出分頁、送出文字、按鍵、開新分頁、讀取畫面。
'use strict';
const { execFile } = require('child_process');

const WEZ = process.env.WEZTERM_BIN || 'wezterm';

// 若伺服器是從某個 Claude Code 程序裡啟動的，不能讓新分頁繼承它的 session 標記，
// 否則新開的 claude 會關閉對話紀錄（inherited CLAUDE_CODE_CHILD_SESSION marker）。
const KEEP = new Set(['CLAUDE_CODE_GIT_BASH_PATH', 'CLAUDE_CONFIG_DIR']);
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  KEEP.has(k) || !(/^CLAUDE_CODE_/.test(k) || k === 'CLAUDECODE' || k === 'CLAUDE_PID' || k === 'CLAUDE_EFFORT')));

function run(args, input) {
  return new Promise((resolve, reject) => {
    const p = execFile(WEZ, ['cli', ...args], { windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 * 1024, env: cleanEnv },
      (err, stdout, stderr) => err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout));
    if (input !== undefined) { p.stdin.end(input); }
  });
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Claude Code 會把分頁標題設成「狀態符號 + 對話標題」。
const cleanTitle = (t) => String(t || '').replace(/^[^\p{L}\p{N}]+/u, '').trim();

async function listPanes() {
  const out = await run(['list', '--format', 'json']);
  return JSON.parse(out).map(p => ({
    paneId: p.pane_id, tabId: p.tab_id, windowId: p.window_id,
    title: p.title, cleanTitle: cleanTitle(p.title),
    cwd: decodeURIComponent(String(p.cwd || '').replace(/^file:\/\/\/?/, '')),
    active: p.is_active,
  }));
}

async function sendText(paneId, text) {
  // 多行用括號貼上（不會提早送出）；單行直接打字。最後補 Enter。
  if (/\n/.test(text)) await run(['send-text', '--pane-id', String(paneId)], text);
  else await run(['send-text', '--pane-id', String(paneId), '--no-paste'], text);
  await sleep(150);
  await run(['send-text', '--pane-id', String(paneId), '--no-paste'], '\r');
}

// 送出原始按鍵序列（例如 ESC、方向鍵）。
const KEYS = { esc: '\x1b', enter: '\r', up: '\x1b[A', down: '\x1b[B' };
async function sendKeys(paneId, seq, gap = 120) {
  for (const k of seq) {
    await run(['send-text', '--pane-id', String(paneId), '--no-paste'], KEYS[k] ?? k);
    await sleep(gap);
  }
}

async function getText(paneId) {
  return run(['get-text', '--pane-id', String(paneId)]);
}

async function spawnTab({ windowId, paneId, cwd, prog }) {
  const args = ['spawn'];
  if (windowId !== undefined && windowId !== null) args.push('--window-id', String(windowId));
  else if (paneId !== undefined && paneId !== null) args.push('--pane-id', String(paneId));
  if (cwd) args.push('--cwd', cwd);
  args.push('--', ...prog);
  const out = await run(args);
  return Number(out.trim());
}

module.exports = { listPanes, sendText, sendKeys, getText, spawnTab, cleanTitle, sleep };
