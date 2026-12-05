// Session Mind：把 Claude Code 與 Antigravity CLI (agy) 的對話投射成心智圖與分支樹，並透過內嵌終端機直接接續或開新分支。
// Claude 從同一個根分岔出來的多個 session 會合併成一個「群組」顯示；agy 每個對話為獨立群組。
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { SessionState, assemble, turnDetail } = require('./lib/parse');
const { AgySessionState, assembleAgy, extractUserText } = require('./lib/parse-agy');
const { forkSession } = require('./lib/fork');
const terminal = require('./lib/terminal');
const annotations = require('./lib/annotations');

const PORT = Number(process.env.PORT) || 4317;
const CLAUDE_ROOT = process.env.CLAUDE_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects');
const AGY_DATA_DIR = process.env.AGY_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity-cli');
const AGY_BRAIN_DIR = path.join(AGY_DATA_DIR, 'brain');
const AGY_LS_ADDRESS = process.env.ANTIGRAVITY_LS_ADDRESS || '';
const AGY_CSRF_TOKEN = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
let titleRev = 0; // 原生改名後遞增，讓 SSE 立即推送新標題
// Claude Code 每個執行中的程序會在這裡留一個 <pid>.json（含 sessionId），用來判斷 session 是否在外部終端機開著
const LIVE_DIR = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions');

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
let liveCache = { at: 0, map: new Map() };
// 在別的終端機（WezTerm、VS Code…）開著的 Claude session：sessionId -> { pid, entrypoint, status }
function liveElsewhere() {
  if (Date.now() - liveCache.at < 2000) return liveCache.map;
  const map = new Map();
  const minePids = terminal.ownPids();
  const mineSessions = terminal.ownSessionIds();
  let files = [];
  try { files = fs.readdirSync(LIVE_DIR).filter(f => /^\d+\.json$/.test(f)); } catch { /* 沒有這個資料夾 */ }
  for (const f of files) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(LIVE_DIR, f), 'utf8')); } catch { continue; }
    if (!j || !j.sessionId || !j.pid || minePids.has(j.pid) || mineSessions.has(j.sessionId) || !pidAlive(j.pid)) continue;
    map.set(j.sessionId, { pid: j.pid, entrypoint: j.entrypoint || '', status: j.status || '' });
  }
  liveCache = { at: Date.now(), map };
  return map;
}
const PUBLIC = path.join(__dirname, 'public');
const ID_RE = /^[A-Za-z0-9._-]+$/;

// 計算目前後端程式碼的修改時間戳，供 launch.js 偵測背景程序是否已過期並自動重啟
function codeStamp() {
  let max = 0;
  for (const f of ['server.js', 'lib/parse.js', 'lib/parse-agy.js', 'lib/terminal.js', 'lib/fork.js', 'lib/annotations.js']) {
    try { max = Math.max(max, Math.floor(fs.statSync(path.join(__dirname, f)).mtimeMs)); } catch { /* ignore */ }
  }
  return max;
}
const BUILD_STAMP = codeStamp();

// ---- session 清單 / 群組（Claude + Antigravity） ------------------------------
const metaCache = new Map(); // file -> meta

function readChunk(file, start, len) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, start);
    return buf.toString('utf8', 0, n);
  } finally { fs.closeSync(fd); }
}

function claudeSessionMeta(file, st) {
  const hit = metaCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit;
  const meta = { mtimeMs: st.mtimeMs, customTitle: '', title: '', cwd: '', firstPrompt: '', root: (hit && hit.root) || '' };
  const head = readChunk(file, 0, Math.min(st.size, 256 * 1024));
  const tail = st.size > 256 * 1024 ? readChunk(file, st.size - 256 * 1024, 256 * 1024) : head;
  let aiTitle = '';
  for (const line of tail.split('\n').reverse()) {
    if (!meta.customTitle && line.includes('"custom-title"')) {
      try {
        const r = JSON.parse(line);
        if (r.type === 'custom-title' && typeof r.customTitle === 'string' && r.customTitle.trim()) {
          meta.customTitle = r.customTitle.trim();
        }
      } catch { /* 片段行 */ }
    }
    if (!aiTitle && line.includes('"ai-title"')) {
      try {
        const r = JSON.parse(line);
        if (r.type === 'ai-title' && r.aiTitle) aiTitle = r.aiTitle;
      } catch { /* 片段行 */ }
    }
    if (meta.customTitle && aiTitle) break;
  }
  meta.title = meta.customTitle || aiTitle;
  for (const line of head.split('\n')) {
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (!meta.cwd && r.cwd) meta.cwd = r.cwd;
    if (!meta.root && r.type === 'user' && r.uuid && !r.isMeta && !r.isSidechain) meta.root = r.uuid;
    if (!meta.firstPrompt && r.type === 'user' && !r.isMeta && typeof (r.message && r.message.content) === 'string'
      && !r.message.content.startsWith('<')) meta.firstPrompt = r.message.content.slice(0, 80);
    if (meta.cwd && meta.firstPrompt && meta.root) break;
  }
  metaCache.set(file, meta);
  return meta;
}

function listClaudeSessions() {
  const out = [];
  let projects = [];
  try { projects = fs.readdirSync(CLAUDE_ROOT, { withFileTypes: true }).filter(d => d.isDirectory()); } catch { return out; }
  for (const p of projects) {
    let files = [];
    try { files = fs.readdirSync(path.join(CLAUDE_ROOT, p.name)).filter(f => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const file = path.join(CLAUDE_ROOT, p.name, f);
      let st; try { st = fs.statSync(file); } catch { continue; }
      if (st.size === 0) continue;
      const meta = claudeSessionMeta(file, st);
      const id = f.slice(0, -6);
      out.push({
        source: 'claude', project: p.name, id, file, mtime: st.mtimeMs, size: st.size,
        customTitle: meta.customTitle || '',
        title: meta.title || meta.firstPrompt || '(無標題)', cwd: meta.cwd,
        group: meta.root ? `g-${meta.root}` : `s-${id}`,
      });
    }
  }
  return out;
}

function inferDirFromAgyToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls)) return '';
  for (const tc of toolCalls) {
    const raw = tc && tc.args && (tc.args.Path || tc.args.Cwd);
    if (typeof raw !== 'string') continue;
    let p = raw;
    try { p = JSON.parse(raw); } catch { /* plain string */ }
    if (typeof p !== 'string') continue;
    if (!p.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(p)) continue;
    if (/[\\/]\.gemini[\\/]|^\/(?:tmp|var|private|etc|usr|opt)\b/i.test(p)) continue;
    return path.dirname(p);
  }
  return '';
}

function agySessionMeta(file, st) {
  const hit = metaCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit;
  const meta = { mtimeMs: st.mtimeMs, title: '', cwd: '', hasUserInput: false };
  const head = readChunk(file, 0, Math.min(st.size, 128 * 1024));
  for (const line of head.split('\n')) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (!meta.hasUserInput && r.type === 'USER_INPUT' && (!r.source || r.source === 'USER_EXPLICIT')) {
      const txt = extractUserText(r.content);
      if (txt) {
        meta.hasUserInput = true;
        meta.title = txt.split('\n')[0].slice(0, 80);
      }
    }
    if (!meta.cwd && r.type === 'PLANNER_RESPONSE' && r.tool_calls) {
      meta.cwd = inferDirFromAgyToolCalls(r.tool_calls);
    }
    if (meta.hasUserInput && meta.cwd) break;
  }
  metaCache.set(file, meta);
  return meta;
}

function agyTranscriptPath(convId) {
  const logsDir = path.join(AGY_BRAIN_DIR, convId, '.system_generated', 'logs');
  const compact = path.join(logsDir, 'transcript.jsonl');
  if (fs.existsSync(compact)) return compact;
  const full = path.join(logsDir, 'transcript_full.jsonl');
  if (fs.existsSync(full)) return full;
  return null;
}

// Antigravity 原生標題同步（當伺服器具備 ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN 時）
const agyTitleCache = new Map(); // convId -> native title
let agySyncInFlight = false;

function callAgyService(method, payload) {
  return new Promise((resolve, reject) => {
    if (!AGY_LS_ADDRESS || !AGY_CSRF_TOKEN) {
      return reject(Object.assign(new Error('未設定 Antigravity 連線環境變數'), { code: 503 }));
    }
    const [host, portStr] = AGY_LS_ADDRESS.split(':');
    const body = JSON.stringify(payload || {});
    const req = http.request({
      hostname: host || '127.0.0.1',
      port: Number(portStr) || 80,
      path: `/product.v1.ConversationService/${method}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': AGY_CSRF_TOKEN,
      },
      timeout: 3500,
    }, (res) => {
      let s = '';
      res.on('data', c => s += c);
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(Object.assign(new Error(`Antigravity API HTTP ${res.statusCode}: ${s.slice(0, 160)}`), { code: 502 }));
        }
        try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => { req.destroy(Object.assign(new Error('Antigravity API 逾時'), { code: 504 })); });
    req.on('error', (err) => reject(Object.assign(new Error(`無法連線 Antigravity 服務：${err.message}`), { code: 502 })));
    req.write(body);
    req.end();
  });
}

async function refreshAgyTitles() {
  if (!AGY_LS_ADDRESS || !AGY_CSRF_TOKEN || agySyncInFlight) return;
  agySyncInFlight = true;
  try {
    const res = await callAgyService('ListConversations', { pageSize: 100, includeArchived: true });
    let changed = false;
    for (const c of (res.conversations || [])) {
      const t = (c.annotations && c.annotations.title) || (c.state && c.state.summary) || '';
      if (c.id && t && agyTitleCache.get(c.id) !== t) {
        agyTitleCache.set(c.id, t);
        changed = true;
      }
    }
    if (changed) titleRev++;
  } catch { /* 非 Antigravity 連線環境時靜默略過 */ }
  finally { agySyncInFlight = false; }
}
if (AGY_LS_ADDRESS && AGY_CSRF_TOKEN) {
  refreshAgyTitles();
  setInterval(refreshAgyTitles, 5000);
}

function listAgySessions() {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(AGY_BRAIN_DIR, { withFileTypes: true }).filter(d => d.isDirectory()); } catch { return out; }
  for (const d of dirs) {
    if (!ID_RE.test(d.name)) continue;
    const file = agyTranscriptPath(d.name);
    if (!file) continue;
    let st; try { st = fs.statSync(file); } catch { continue; }
    if (st.size === 0) continue;
    const meta = agySessionMeta(file, st);
    if (!meta.hasUserInput) continue; // 略過沒有互動提問的子代理或空白目錄
    const nativeTitle = agyTitleCache.get(d.name);
    out.push({
      source: 'agy',
      project: 'agy',
      id: d.name,
      file,
      mtime: st.mtimeMs,
      size: st.size,
      title: nativeTitle || meta.title || '(Antigravity 對話)',
      cwd: meta.cwd,
      group: `agy-${d.name}`,
    });
  }
  return out;
}

function listGroups(sourceFilter = '') {
  const groups = new Map();
  if (!sourceFilter || sourceFilter === 'claude') {
    for (const s of listClaudeSessions()) {
      let g = groups.get(s.group);
      if (!g) { g = { key: s.group, source: 'claude', sessions: [], mtime: 0, title: '', customTitle: '', customMtime: 0, cwd: s.cwd }; groups.set(s.group, g); }
      g.sessions.push(s.id);
      g.mtime = Math.max(g.mtime, s.mtime);
      if (s.customTitle && s.mtime >= g.customMtime) {
        g.customTitle = s.customTitle.trim().split('\n')[0];
        g.customMtime = s.mtime;
      }
      const t = s.title.trim().split('\n')[0];
      if (!g.title || (g.title.startsWith('⑂') && !t.startsWith('⑂'))) g.title = t;
    }
  }
  if (!sourceFilter || sourceFilter === 'agy') {
    for (const s of listAgySessions()) {
      groups.set(s.group, {
        key: s.group,
        source: 'agy',
        sessions: [s.id],
        mtime: s.mtime,
        title: s.title.trim().split('\n')[0] || '(Antigravity 對話)',
        cwd: s.cwd,
      });
    }
  }
  const out = [];
  for (const g of groups.values()) {
    const title = (g.customTitle || g.title).replace(/^(⑂\s*)+/, '') || '(無標題)';
    out.push({ key: g.key, source: g.source, sessions: g.sessions, mtime: g.mtime, title, cwd: g.cwd });
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

function claudeGroupFiles(key) {
  return listClaudeSessions().filter(s => s.group === key).map(s => s.file);
}

// ---- 解析狀態快取 -------------------------------------------------------------
const claudeStates = new Map();
function getClaudeState(file) {
  let s = claudeStates.get(file);
  if (!s) { s = new SessionState(file); claudeStates.set(file, s); }
  s.update();
  return s;
}

const agyStates = new Map();
function getAgyState(convId, file) {
  let s = agyStates.get(file);
  if (!s) { s = new AgySessionState(convId, file); agyStates.set(file, s); }
  s.update();
  return s;
}

function withExternal(st, ids) {
  const live = liveElsewhere();
  for (const id of ids) if (live.has(id)) st[id] = { ...(st[id] || { running: false }), external: live.get(id) };
  return st;
}

function buildGroup(key) {
  if (key.startsWith('agy-')) {
    const convId = key.slice(4);
    const file = agyTranscriptPath(convId);
    if (!file) {
      return {
        source: 'agy', a: { title: '找不到對話', turns: new Map(), out: [], latest: null }, sts: [],
        payload: { key, source: 'agy', canBranch: false, title: '找不到對話', cwd: '', sessions: [], latestSession: null, status: {}, turns: [] },
      };
    }
    const s = getAgyState(convId, file);
    const cachedTitle = agyTitleCache.get(convId);
    if (cachedTitle) s.title = cachedTitle;
    const a = assembleAgy(s);
    const ids = [s.id];
    return {
      source: 'agy', a, sts: [s],
      payload: {
        key, source: 'agy', canBranch: false, title: a.title, cwd: s.launchCwd,
        sessions: [{ id: s.id, leaf: s.leaf, mtime: s.mtimeMs, title: a.title }],
        latestSession: s.id,
        status: terminal.status(ids),
        turns: a.out.map(t => ({ ...t, ann: t.kind === 'root' ? null : annotations.get(t.id) })),
      },
    };
  }

  const files = claudeGroupFiles(key);
  const sts = files.map(getClaudeState);
  const a = assemble(sts);
  const ids = sts.map(s => s.id);
  return {
    source: 'claude', a, sts,
    payload: {
      key, source: 'claude', canBranch: true, title: a.title, cwd: a.latest ? a.latest.launchCwd : '',
      sessions: sts.map(s => ({ id: s.id, leaf: s.leaf, mtime: s.mtimeMs, title: s.title })),
      latestSession: a.latest ? a.latest.id : null,
      status: withExternal(terminal.status(ids), ids),
      turns: a.out.map(t => ({ ...t, ann: t.kind === 'root' ? null : annotations.get(t.id) })),
    },
  };
}

// ---- HTTP ------------------------------------------------------------------
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

// 前端用的函式庫直接從 node_modules 提供（不需建置、不需連外網）
const VENDOR = {
  '/vendor/marked.js': { file: path.join(__dirname, 'node_modules', 'marked', 'lib', 'marked.umd.js'), type: 'text/javascript' },
  '/vendor/purify.js': { file: path.join(__dirname, 'node_modules', 'dompurify', 'dist', 'purify.min.js'), type: 'text/javascript' },
  '/vendor/xterm.js': { file: path.join(__dirname, 'node_modules', '@xterm', 'xterm', 'lib', 'xterm.js'), type: 'text/javascript' },
  '/vendor/xterm.css': { file: path.join(__dirname, 'node_modules', '@xterm', 'xterm', 'css', 'xterm.css'), type: 'text/css' },
  '/vendor/xterm-fit.js': { file: path.join(__dirname, 'node_modules', '@xterm', 'addon-fit', 'lib', 'addon-fit.js'), type: 'text/javascript' },
  '/vendor/xterm-links.js': { file: path.join(__dirname, 'node_modules', '@xterm', 'addon-web-links', 'lib', 'addon-web-links.js'), type: 'text/javascript' },
};
function serveFile(res, file, type) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'max-age=3600' });
    res.end(data);
  });
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': (MIME[path.extname(file)] || 'application/octet-stream') + '; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(data);
  });
}

// 即時推送：輪詢群組內所有檔案與終端機狀態。
function streamGroup(req, res, key) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  let last = '';
  const tick = () => {
    try {
      const { payload } = buildGroup(key);
      const sig = JSON.stringify([annotations.rev(), titleRev, payload.title, payload.sessions, payload.status, payload.turns.length,
        payload.turns.map(t => t.lastTs).join()]);
      if (sig !== last) { last = sig; res.write(`event: tree\ndata: ${JSON.stringify(payload)}\n\n`); }
      else res.write(': ping\n\n');
    } catch (e) { console.error(e); }
  };
  tick();
  const timer = setInterval(tick, 1000);
  req.on('close', () => clearInterval(timer));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > 2e6) { reject(Object.assign(new Error('內容太大'), { code: 413 })); req.destroy(); } });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

function isLocalOrigin(req, requireOrigin = false) {
  const host = String(req.headers.host || '');
  const okHost = host === `localhost:${PORT}` || host === `127.0.0.1:${PORT}`;
  const origin = req.headers.origin;
  const okOrigin = origin
    ? (origin === `http://localhost:${PORT}` || origin === `http://127.0.0.1:${PORT}`)
    : !requireOrigin;
  return okHost && okOrigin;
}

function allowAction(req) {
  const hdr = req.headers['x-session-mind'] === '1' || req.headers['x-claude-tree'] === '1';
  return req.method === 'POST' && isLocalOrigin(req, false) && hdr
    && String(req.headers['content-type'] || '').startsWith('application/json');
}

// 從群組中的某個節點開啟內嵌終端機（支援 Claude 與 Antigravity）
function openInGroup(key, body) {
  const { source, a, sts } = buildGroup(key);

  if (source === 'agy') {
    if (body.branch) throw Object.assign(new Error('Antigravity 對話暫不支援從歷史節點分岔，請直接接續對話'), { code: 400 });
    const s = sts[0];
    if (!s) throw Object.assign(new Error('找不到這個 Antigravity 對話'), { code: 404 });
    const existing = terminal.findBySession(s.id, true);
    if (existing) return { term: terminal.list().find(t => t.id === existing.id), reused: true, forked: false };
    const term = terminal.create({
      engine: 'agy',
      sessionId: s.id,
      resume: true,
      cwd: s.launchCwd,
      groupKey: key,
      label: `agy · ${(a.title || '').slice(0, 18)}`,
      cols: body.cols,
      rows: body.rows,
    });
    return { term, reused: false, forked: false };
  }

  const from = body.from || (a.latest && a.latest.leaf);
  if (!from || !a.turns.has(from)) throw Object.assign(new Error('找不到要接續的節點'), { code: 400 });
  if (from === 'root') throw Object.assign(new Error('要從頭開始請用「＋ 新對話」'), { code: 400 });

  const byRecent = [...sts].sort((x, y) => y.mtimeMs - x.mtimeMs);
  const atLeaf = byRecent.filter(s => s.leaf === from);
  const wantBranch = !!body.branch;
  const auto = !!body.auto;

  if (!wantBranch) {
    for (const s of atLeaf) {
      const existing = terminal.findBySession(s.id, true);
      if (existing) return { term: terminal.list().find(t => t.id === existing.id), reused: true, forked: false };
    }
  }

  const live = liveElsewhere();
  let target = !wantBranch ? atLeaf.find(s => !live.has(s.id)) : null;
  const reason = !target && !wantBranch && atLeaf.some(s => live.has(s.id)) ? 'external' : (!target ? 'branch' : null);

  // 自動載入（切換對話或點節點）時不自動複製分岔，避免瀏覽歷史或外部開啟的 session 時誤產多餘檔案
  if (auto && !target) {
    return { term: null, reused: false, forked: false, skipped: true, reason };
  }

  let forked = false;
  let cwd = target ? target.launchCwd : '';
  let sessionId = target ? target.id : '';

  if (!target) {
    const src = byRecent.find(s => s.records.has(from));
    if (!src) throw Object.assign(new Error('找不到包含這個節點的 session'), { code: 400 });
    const f = forkSession(src, from);
    getClaudeState(f.file);
    sessionId = f.id;
    cwd = src.launchCwd;
    forked = true;
  }

  const idx = sts.findIndex(s => s.id === sessionId);
  const label = forked ? `⑂ S${sts.length + 1}` : (idx >= 0 ? `S${idx + 1}` : sessionId.slice(0, 6));
  const term = terminal.create({
    engine: 'claude',
    sessionId,
    resume: true,
    cwd,
    groupKey: key,
    label: `${label} · ${(a.title || '').slice(0, 18)}`,
    cols: body.cols,
    rows: body.rows,
  });
  return { term, reused: false, forked, reason: forked ? reason : null };
}

// 原生修改 session 標題：
// - Claude Code：追加原生 `custom-title` 紀錄至群組內每個 .jsonl（並同步更新 sessions-index.json 若存在），與 `claude --resume` 完全同步
// - Antigravity (agy)：呼叫官方 `ConversationService/UpdateConversation` 同步修改 `annotations.title`
function appendClaudeCustomTitle(file, sessionId, title) {
  let prefix = '';
  try {
    const st = fs.statSync(file);
    if (st.size > 0) {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(1);
        fs.readSync(fd, buf, 0, 1, st.size - 1);
        if (buf[0] !== 0x0a) prefix = '\n';
      } finally { fs.closeSync(fd); }
    }
  } catch { /* ignore */ }
  const line = JSON.stringify({ type: 'custom-title', customTitle: title, sessionId });
  fs.appendFileSync(file, prefix + line + '\n', 'utf8');
}

function syncClaudeSessionsIndex(dir, updates) {
  const indexFile = path.join(dir, 'sessions-index.json');
  if (!fs.existsSync(indexFile)) return;
  try {
    const raw = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    const entries = Array.isArray(raw) ? raw : (Array.isArray(raw && raw.entries) ? raw.entries : null);
    if (!entries) return;
    let touched = false;
    for (const e of entries) {
      if (e && e.sessionId && updates.has(e.sessionId)) {
        e.customTitle = updates.get(e.sessionId);
        touched = true;
      }
    }
    if (touched) {
      const tmp = indexFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), 'utf8');
      fs.renameSync(tmp, indexFile);
    }
  } catch { /* 若索引檔格式不同或鎖定則略過，.jsonl 本身已寫入原生標題 */ }
}

async function renameGroup(key, body) {
  const title = String((body && body.title) || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
  if (!title) throw Object.assign(new Error('標題不可為空'), { code: 400 });

  if (key.startsWith('agy-')) {
    const convId = key.slice(4);
    const file = agyTranscriptPath(convId);
    if (!file) throw Object.assign(new Error('找不到這個 Antigravity 對話'), { code: 404 });
    if (!AGY_LS_ADDRESS || !AGY_CSRF_TOKEN) {
      throw Object.assign(new Error('Antigravity 原生改名需要連線環境變數（ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN）'), { code: 503 });
    }
    await callAgyService('UpdateConversation', { conversationId: convId, annotations: { title } });
    agyTitleCache.set(convId, title);
    const st = agyStates.get(file);
    if (st) st.title = title;
    titleRev++;
    return { key, source: 'agy', title, synced: true };
  }

  const sessions = listClaudeSessions().filter(s => s.group === key);
  if (!sessions.length) throw Object.assign(new Error('找不到這個 Claude 對話群組'), { code: 404 });
  const byDir = new Map();
  for (const s of sessions) {
    appendClaudeCustomTitle(s.file, s.id, title);
    metaCache.delete(s.file);
    getClaudeState(s.file);
    const dir = path.dirname(s.file);
    if (!byDir.has(dir)) byDir.set(dir, new Map());
    byDir.get(dir).set(s.id, title);
  }
  for (const [dir, updates] of byDir) syncClaudeSessionsIndex(dir, updates);
  titleRev++;
  return { key, source: 'claude', title, synced: true, filesUpdated: sessions.length };
}

async function handleAction(req, res, action, key) {
  if (!allowAction(req)) return json(res, 403, { error: 'forbidden' });
  let body;
  try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { error: String(e.message || e) }); }
  try {
    if (action === 'open') return json(res, 200, { ok: true, ...openInGroup(key, body) });
    if (action === 'rename') return json(res, 200, { ok: true, ...(await renameGroup(key, body)) });
    if (action === 'annotate') return json(res, 200, { ok: true, ann: annotations.set(String(body.id || ''), body) });
    if (action === 'term-new') {
      const engine = body.engine === 'agy' ? 'agy' : 'claude';
      const cwd = String(body.cwd || '').trim() || os.homedir();
      if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return json(res, 400, { error: '工作目錄不存在' });
      const sessionId = engine === 'claude' ? crypto.randomUUID() : null;
      const base = path.basename(cwd) || cwd;
      const term = terminal.create({
        engine,
        sessionId,
        resume: false,
        cwd,
        groupKey: null,
        label: engine === 'agy' ? `＋ agy · ${base}` : `＋ ${base}`,
        cols: body.cols,
        rows: body.rows,
      });
      return json(res, 200, { ok: true, term, engine, sessionId, startedAt: Date.now() });
    }
    if (action === 'term-close') {
      return json(res, 200, { ok: terminal.close(key) });
    }
    if (action === 'term-restart') {
      const t = terminal.get(key);
      if (!t) return json(res, 404, { error: '找不到這個終端機分頁' });
      const hasFile = t.engine === 'agy'
        ? !!(t.sessionId && agyTranscriptPath(t.sessionId))
        : !!listClaudeSessions().find(s => s.id === t.sessionId);
      return json(res, 200, { ok: true, term: terminal.restart(key, { resume: hasFile }) });
    }
  } catch (e) {
    return json(res, e.code || 500, { error: String(e.message || e) });
  }
  return json(res, 404, { error: 'unknown action' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (p === '/api/health') return json(res, 200, { ok: true, pid: process.pid, build: BUILD_STAMP });
    if (p === '/api/groups') {
      const src = url.searchParams.get('source') || '';
      const valid = (src === 'claude' || src === 'agy') ? src : '';
      return json(res, 200, listGroups(valid).slice(0, 300));
    }
    if (p === '/api/terminals') return json(res, 200, terminal.list());
    if (VENDOR[p]) return serveFile(res, VENDOR[p].file, VENDOR[p].type);
    if (p === '/api/annotate') return await handleAction(req, res, 'annotate');
    if (p === '/api/terminals/new') return await handleAction(req, res, 'term-new');
    if (p === '/api/tags') return json(res, 200, annotations.allTags());
    if (p === '/api/find') { // 由 session id（Claude）或啟動時間（agy）找新建立的群組
      const id = url.searchParams.get('session');
      if (id) {
        const s = listClaudeSessions().find(x => x.id === id);
        const ready = s && (s.group.startsWith('g-') || url.searchParams.get('any') === '1');
        if (ready) {
          const t = terminal.findBySession(id, false);
          if (t && !t.groupKey) terminal.updateMeta(t.id, { groupKey: s.group, label: `S1 · ${(s.title || '').slice(0, 18)}` });
          return json(res, 200, { group: s.group });
        }
        return json(res, 404, { error: 'not yet' });
      }
      const since = Number(url.searchParams.get('agySince') || 0);
      const termId = url.searchParams.get('termId') || '';
      if (since > 0) {
        const recent = listAgySessions().filter(x => x.mtime >= since).sort((a, b) => b.mtime - a.mtime)[0];
        if (recent) {
          if (termId) {
            const t = terminal.get(termId);
            if (t && !t.groupKey) {
              t.sessionId = recent.id;
              terminal.updateMeta(termId, { groupKey: recent.group, label: `agy · ${(recent.title || '').slice(0, 18)}` });
            }
          }
          return json(res, 200, { group: recent.group });
        }
      }
      return json(res, 404, { error: 'not yet' });
    }
    const tm = p.match(/^\/api\/terminals\/([^/]+)\/(close|restart)$/);
    if (tm) {
      const id = decodeURIComponent(tm[1]);
      if (!ID_RE.test(id)) return json(res, 400, { error: 'bad id' });
      return await handleAction(req, res, `term-${tm[2]}`, id);
    }
    const m = p.match(/^\/api\/group\/([^/]+)\/(stream|turn|open|rename)$/);
    if (m) {
      const key = decodeURIComponent(m[1]);
      if (!ID_RE.test(key)) return json(res, 400, { error: 'bad key' });
      if (m[2] === 'open') return await handleAction(req, res, 'open', key);
      if (m[2] === 'rename') return await handleAction(req, res, 'rename', key);
      if (m[2] === 'stream') return streamGroup(req, res, key);
      const { a } = buildGroup(key);
      const d = turnDetail(a.turns, url.searchParams.get('id') || 'root');
      return d ? json(res, 200, d) : json(res, 404, { error: 'turn not found' });
    }
    if (p.startsWith('/api/')) return json(res, 404, { error: 'unknown' });
    return serveStatic(req, res, p);
  } catch (e) {
    console.error(e);
    json(res, 500, { error: String(e.message || e) });
  }
});

// ---- WebSocket（內嵌終端機 I/O） ----------------------------------------------
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const m = url.pathname.match(/^\/ws\/term\/([^/]+)$/);
    if (!m || !ID_RE.test(m[1]) || !isLocalOrigin(req, true)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      terminal.attach(m[1], ws);
    });
  } catch {
    socket.destroy();
  }
});

const shutdown = () => {
  terminal.disposeAll();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Session Mind 已啟動：http://localhost:${PORT}`);
  console.log(`讀取 Claude：${CLAUDE_ROOT}`);
  console.log(`讀取 agy：${AGY_BRAIN_DIR}`);
  console.log(`claude：${terminal.CLAUDE_BIN}`);
  console.log(`agy：${terminal.AGY_BIN}`);
});
