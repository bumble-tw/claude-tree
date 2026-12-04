// Claude Tree：把 Claude Code session 的對話投射成分支樹（唯讀）。
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { SessionState } = require('./lib/parse');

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

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (p === '/api/sessions') return json(res, 200, listSessions().slice(0, 200));
    let m = p.match(/^\/api\/session\/([^/]+)\/([^/]+)\/(stream|tree|turn)$/);
    if (m) {
      const file = sessionFile(decodeURIComponent(m[1]), decodeURIComponent(m[2]));
      if (!file) return json(res, 404, { error: 'session not found' });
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
