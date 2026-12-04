// Claude Tree：把 Claude Code session 的對話投射成分支樹（唯讀）。
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { SessionState } = require('./lib/parse');
const { forkSession } = require('./lib/fork');
const wez = require('./lib/wez');
const { rewindBefore } = require('./lib/rewind');

function findClaude() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['claude'], { encoding: 'utf8', windowsHide: true });
    return out.split(/\r?\n/).find(Boolean) || 'claude';
  } catch { return 'claude'; }
}
const CLAUDE_BIN = findClaude();

// session id -> WezTerm pane id（手動指定或分岔時建立）
const paneBinding = new Map();

async function resolvePane(state, sessionId) {
  const panes = await wez.listPanes();
  let matched = null;
  const bound = paneBinding.get(sessionId);
  if (bound !== undefined && panes.some(p => p.paneId === bound)) matched = bound;
  if (matched === null && state.title) {
    const hits = panes.filter(p => p.cleanTitle && (p.cleanTitle === state.title ||
      p.cleanTitle.startsWith(state.title) || state.title.startsWith(p.cleanTitle)));
    const pick = hits.find(p => p.active) || hits[0];
    if (pick && hits.length === 1) matched = pick.paneId;
    else if (pick) matched = pick.paneId; // 多個同名時先選作用中的，介面上可再改
  }
  return { panes, matched };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

// 會執行終端機動作的 API 只接受本機介面發出的請求（防止其他網頁跨站呼叫）。
function allowAction(req) {
  const host = String(req.headers.host || '');
  const okHost = host === `localhost:${PORT}` || host === `127.0.0.1:${PORT}`;
  const origin = req.headers.origin;
  const okOrigin = !origin || origin === `http://localhost:${PORT}` || origin === `http://127.0.0.1:${PORT}`;
  return req.method === 'POST' && okHost && okOrigin && req.headers['x-claude-tree'] === '1'
    && String(req.headers['content-type'] || '').startsWith('application/json');
}

const PORT = Number(process.env.PORT) || 4317;
const ROOT = process.env.CLAUDE_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects');
const PUBLIC = path.join(__dirname, 'public');
const ID_RE = /^[A-Za-z0-9._-]+$/;

// ---- session 清單 ----------------------------------------------------------
const metaCache = new Map(); // file -> { mtimeMs, title, cwd, firstPrompt }

function readChunk(file, start, len) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, start);
    return buf.toString('utf8', 0, n);
  } finally { fs.closeSync(fd); }
}

function sessionMeta(file, st) {
  const hit = metaCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit;
  const meta = { mtimeMs: st.mtimeMs, title: '', cwd: '', firstPrompt: '' };
  const head = readChunk(file, 0, Math.min(st.size, 256 * 1024));
  const tail = st.size > 256 * 1024 ? readChunk(file, st.size - 256 * 1024, 256 * 1024) : head;
  for (const line of tail.split('\n').reverse()) {
    if (line.includes('"ai-title"')) {
      try { meta.title = JSON.parse(line).aiTitle || ''; break; } catch { /* 片段行 */ }
    }
  }
  for (const line of head.split('\n')) {
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (!meta.cwd && r.cwd) meta.cwd = r.cwd;
    if (!meta.firstPrompt && r.type === 'user' && !r.isMeta && typeof (r.message && r.message.content) === 'string'
      && !r.message.content.startsWith('<')) meta.firstPrompt = r.message.content.slice(0, 80);
    if (meta.cwd && meta.firstPrompt) break;
  }
  metaCache.set(file, meta);
  return meta;
}

function listSessions() {
  const out = [];
  let projects = [];
  try { projects = fs.readdirSync(ROOT, { withFileTypes: true }).filter(d => d.isDirectory()); } catch { return out; }
  for (const p of projects) {
    let files = [];
    try { files = fs.readdirSync(path.join(ROOT, p.name)).filter(f => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const file = path.join(ROOT, p.name, f);
      let st; try { st = fs.statSync(file); } catch { continue; }
      if (st.size === 0) continue;
      const meta = sessionMeta(file, st);
      out.push({
        project: p.name, id: f.slice(0, -6), mtime: st.mtimeMs, size: st.size,
        title: meta.title || meta.firstPrompt || '(無標題)', cwd: meta.cwd,
      });
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

function sessionFile(project, id) {
  if (!ID_RE.test(project || '') || !ID_RE.test(id || '')) return null;
  const file = path.join(ROOT, project, id + '.jsonl');
  return fs.existsSync(file) ? file : null;
}

// ---- 解析狀態快取（多個視窗共用） --------------------------------------------
const states = new Map();
function getState(file) {
  let s = states.get(file);
  if (!s) { s = new SessionState(file); states.set(file, s); }
  s.update();
  return s;
}

// ---- HTTP ------------------------------------------------------------------
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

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

// 即時推送：每個 SSE 連線輪詢自己的檔案（Windows 上 fs.watch 不可靠）。
function streamSession(req, res, file) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  const s = getState(file);
  const send = () => res.write(`event: tree\ndata: ${JSON.stringify(s.build())}\n\n`);
  send();
  const timer = setInterval(() => {
    try { if (s.update()) send(); else res.write(': ping\n\n'); } catch (e) { console.error(e); }
  }, 1000);
  req.on('close', () => clearInterval(timer));
}

async function handleAction(req, res, file, sessionId, action) {
  if (!allowAction(req)) return json(res, 403, { error: 'forbidden' });
  const body = await readBody(req);
  const s = getState(file);
  if (action === 'bind') {
    paneBinding.set(sessionId, Number(body.paneId));
    return json(res, 200, { ok: true });
  }
  if (action === 'send') {
    const text = String(body.text || '').replace(/\r\n/g, '\n').trim();
    if (!text) return json(res, 400, { error: '沒有內容' });
    await wez.sendText(Number(body.paneId), text);
    paneBinding.set(sessionId, Number(body.paneId));
    return json(res, 200, { ok: true });
  }
  if (action === 'fork') {
    const f = forkSession(s, String(body.turnId));
    let near = Number.isFinite(Number(body.paneId)) ? Number(body.paneId) : null;
    let windowId = null;
    try {
      const panes = await wez.listPanes();
      const ref = panes.find(p => p.paneId === near) || panes.find(p => p.active) || panes[0];
      if (ref) windowId = ref.windowId;
    } catch { /* 沒有 WezTerm 也照樣建立分岔檔 */ }
    const paneId = await wez.spawnTab({ windowId, cwd: s.cwd || undefined, prog: [CLAUDE_BIN, '--resume', f.id] });
    paneBinding.set(f.id, paneId);
    return json(res, 200, { ok: true, session: { project: f.project, id: f.id, title: f.title, cwd: s.cwd }, paneId });
  }
  if (action === 'rewind') {
    // mode=continue：從這個節點之後接續（回到「下一個提問」之前，清空輸入框）
    // mode=edit：重問這個提問（回到它之前，保留原文字讓你修改）
    const paneId = Number(body.paneId);
    const prompts = s.activePrompts().filter(t => t.kind === 'prompt');
    const chain = s.activePrompts();
    const at = chain.findIndex(t => t.id === body.turnId);
    if (at < 0) return json(res, 400, { error: '這個節點不在目前分支上，請改用「分岔到新分頁」' });
    if (body.mode === 'edit') {
      if (chain[at].kind !== 'prompt') return json(res, 400, { error: '斜線指令不能重問' });
      await rewindBefore(paneId, prompts, chain[at].id, true);
      return json(res, 200, { ok: true, message: '已回到這個提問之前，原文字已放回終端機輸入框，可直接修改' });
    }
    const next = chain.slice(at + 1).find(t => t.kind === 'prompt');
    if (!next) return json(res, 200, { ok: true, message: '這已經是最新的回合，直接輸入即可接續' });
    await rewindBefore(paneId, prompts, next.id, false);
    return json(res, 200, { ok: true, message: '已回到這個回合之後，請在下方輸入新的提問' });
  }
  return json(res, 404, { error: 'unknown action' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (p === '/api/sessions') return json(res, 200, listSessions().slice(0, 200));
    let m = p.match(/^\/api\/session\/([^/]+)\/([^/]+)\/(stream|tree|turn|panes|send|fork|rewind|bind)$/);
    if (m) {
      const sessionId = decodeURIComponent(m[2]);
      const file = sessionFile(decodeURIComponent(m[1]), sessionId);
      if (!file) return json(res, 404, { error: 'session not found' });
      if (['send', 'fork', 'rewind', 'bind'].includes(m[3])) return await handleAction(req, res, file, sessionId, m[3]);
      if (m[3] === 'panes') {
        try { return json(res, 200, await resolvePane(getState(file), sessionId)); }
        catch (e) { return json(res, 200, { panes: [], matched: null, error: String(e.message || e) }); }
      }
      if (m[3] === 'stream') return streamSession(req, res, file);
      const s = getState(file);
      if (m[3] === 'tree') return json(res, 200, s.build());
      const d = s.detail(url.searchParams.get('id') || 'root');
      return d ? json(res, 200, d) : json(res, 404, { error: 'turn not found' });
    }
    if (p.startsWith('/api/')) return json(res, 404, { error: 'unknown' });
    return serveStatic(req, res, p);
  } catch (e) {
    console.error(e);
    json(res, 500, { error: String(e.message || e) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Claude Tree 已啟動：http://localhost:${PORT}`);
  console.log(`讀取：${ROOT}`);
});
