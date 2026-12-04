// Claude Tree：把 Claude Code session 投射成分支樹，並直接在介面上接續對話。
// 從同一個根分岔出來的多個 session 會合併成一個「群組」顯示。
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { SessionState, assemble, turnDetail } = require('./lib/parse');
const { forkSession } = require('./lib/fork');
const runner = require('./lib/runner');
const commands = require('./lib/commands');
const annotations = require('./lib/annotations');

const PORT = Number(process.env.PORT) || 4317;
const ROOT = process.env.CLAUDE_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects');
// Claude Code 每個執行中的程序會在這裡留一個 <pid>.json（含 sessionId），用來判斷 session 是否在別處開著
const LIVE_DIR = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions');

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
let liveCache = { at: 0, map: new Map() };
// 在別的終端機（WezTerm、VS Code…）開著的 session：sessionId -> { pid, entrypoint, status }
function liveElsewhere() {
  if (Date.now() - liveCache.at < 2000) return liveCache.map;
  const map = new Map();
  const mine = runner.ownPids();
  let files = [];
  try { files = fs.readdirSync(LIVE_DIR).filter(f => /^\d+\.json$/.test(f)); } catch { /* 沒有這個資料夾 */ }
  for (const f of files) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(LIVE_DIR, f), 'utf8')); } catch { continue; }
    if (!j || !j.sessionId || !j.pid || mine.has(j.pid) || runner.isRunning(j.sessionId) || !pidAlive(j.pid)) continue;
    map.set(j.sessionId, { pid: j.pid, entrypoint: j.entrypoint || '', status: j.status || '' });
  }
  liveCache = { at: Date.now(), map };
  return map;
}
const PUBLIC = path.join(__dirname, 'public');
const ID_RE = /^[A-Za-z0-9._-]+$/;

// ---- session 清單 / 群組 -----------------------------------------------------
const metaCache = new Map(); // file -> { mtimeMs, title, cwd, firstPrompt, root }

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
  const meta = { mtimeMs: st.mtimeMs, title: '', cwd: '', firstPrompt: '', root: (hit && hit.root) || '' };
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
    // 群組鍵：第一個使用者訊息的 uuid（分岔檔會保留相同的 uuid）
    if (!meta.root && r.type === 'user' && r.uuid && !r.isMeta && !r.isSidechain) meta.root = r.uuid;
    if (!meta.firstPrompt && r.type === 'user' && !r.isMeta && typeof (r.message && r.message.content) === 'string'
      && !r.message.content.startsWith('<')) meta.firstPrompt = r.message.content.slice(0, 80);
    if (meta.cwd && meta.firstPrompt && meta.root) break;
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
      const id = f.slice(0, -6);
      out.push({
        project: p.name, id, file, mtime: st.mtimeMs, size: st.size,
        title: meta.title || meta.firstPrompt || '(無標題)', cwd: meta.cwd,
        group: meta.root ? `g-${meta.root}` : `s-${id}`,
      });
    }
  }
  return out;
}

function listGroups() {
  const groups = new Map();
  for (const s of listSessions()) {
    let g = groups.get(s.group);
    if (!g) { g = { key: s.group, sessions: [], mtime: 0, title: '', cwd: s.cwd }; groups.set(s.group, g); }
    g.sessions.push(s.id);
    g.mtime = Math.max(g.mtime, s.mtime);
    const t = s.title.trim().split('\n')[0];
    if (!g.title || (g.title.startsWith('⑂') && !t.startsWith('⑂'))) g.title = t;
  }
  for (const g of groups.values()) g.title = g.title.replace(/^(⑂\s*)+/, '') || '(無標題)';
  return [...groups.values()].sort((a, b) => b.mtime - a.mtime);
}

function groupFiles(key) {
  return listSessions().filter(s => s.group === key).map(s => s.file);
}

// ---- 解析狀態快取 -------------------------------------------------------------
const states = new Map();
function getState(file) {
  let s = states.get(file);
  if (!s) { s = new SessionState(file); states.set(file, s); }
  s.update();
  return s;
}

function withExternal(st, ids) {
  const live = liveElsewhere();
  for (const id of ids) if (live.has(id)) st[id] = { ...(st[id] || { running: false }), external: live.get(id) };
  for (const id of ids) {
    const q = queues.get(id);
    if (q && q.length) st[id] = { ...(st[id] || { running: false }), queue: q.map(it => ({ id: it.id, text: it.text.slice(0, 300) })) };
  }
  return st;
}

function buildGroup(key) {
  const files = groupFiles(key);
  const sts = files.map(getState);
  const a = assemble(sts);
  const ids = sts.map(s => s.id);
  return {
    a, sts,
    payload: {
      key, title: a.title, cwd: a.latest ? a.latest.launchCwd : '',
      sessions: sts.map(s => ({ id: s.id, leaf: s.leaf, mtime: s.mtimeMs, title: s.title })),
      latestSession: a.latest ? a.latest.id : null,
      status: withExternal(runner.status(ids), ids),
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

// 前端用的函式庫直接從 node_modules 提供（不需連外網）
const VENDOR = {
  '/vendor/marked.js': path.join(__dirname, 'node_modules', 'marked', 'lib', 'marked.umd.js'),
  '/vendor/purify.js': path.join(__dirname, 'node_modules', 'dompurify', 'dist', 'purify.min.js'),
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

// 即時推送：輪詢群組內所有檔案（含新長出來的分岔檔）與執行狀態。
function streamGroup(req, res, key) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  let last = '';
  const tick = () => {
    try {
      const { payload } = buildGroup(key);
      const sig = JSON.stringify([annotations.rev(), payload.sessions, payload.status, payload.turns.length,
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
    // 貼上的圖片會以 base64 夾帶，所以上限放寬到 60 MB
    req.on('data', (c) => { s += c; if (s.length > 60e6) { reject(Object.assign(new Error('內容太大'), { code: 413 })); req.destroy(); } });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

// 會執行 claude 的 API 只接受本機介面發出的請求（防止其他網頁跨站呼叫）。
function allowAction(req) {
  const host = String(req.headers.host || '');
  const okHost = host === `localhost:${PORT}` || host === `127.0.0.1:${PORT}`;
  const origin = req.headers.origin;
  const okOrigin = !origin || origin === `http://localhost:${PORT}` || origin === `http://127.0.0.1:${PORT}`;
  return req.method === 'POST' && okHost && okOrigin && req.headers['x-claude-tree'] === '1'
    && String(req.headers['content-type'] || '').startsWith('application/json');
}

const runOpts = (body) => ({
  model: body.model ? String(body.model) : undefined,
  permissionMode: body.permissionMode ? String(body.permissionMode) : undefined,
  effort: body.effort ? String(body.effort) : undefined,
  images: cleanImages(body.images),
});

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
function cleanImages(list) {
  if (!Array.isArray(list)) return [];
  if (list.length > 20) throw Object.assign(new Error('一次最多 20 張圖片'), { code: 400 });
  return list.map((im) => {
    const mediaType = String(im && im.mediaType || '');
    const data = String(im && im.data || '');
    if (!IMAGE_TYPES.has(mediaType) || !/^[A-Za-z0-9+/=]+$/.test(data)) throw Object.assign(new Error('不支援的圖片格式'), { code: 400 });
    return { mediaType, data };
  });
}

// 從某個回合接續：若它剛好是某個 session 的最新位置就直接接續，否則先分岔出新 session。
// 排隊中的訊息：某條分支正在回覆時送出的內容，等回合結束後自動送出（和 Claude Code CLI 一樣）
// sessionId -> [{ id, text, images, opts, file, at }]
const queues = new Map();
let queueSeq = 0;

function enqueue(s, text, opts) {
  const q = queues.get(s.id) || [];
  const item = { id: String(++queueSeq), text, opts, file: s.file, at: Date.now() };
  q.push(item);
  queues.set(s.id, q);
  return item;
}

// 回合結束：被使用者停止就保留佇列（由停止動作取回），否則把排隊的訊息合併成一則送出
runner.onFinish((sessionId, result) => {
  const q = queues.get(sessionId);
  if (!q || !q.length || (result && result.stopped)) return;
  queues.delete(sessionId);
  const s = getState(q[0].file);
  const last = q[q.length - 1];
  const opts = { ...last.opts, images: q.flatMap(it => it.opts.images || []) };
  setTimeout(() => {  // 等 claude 把檔案寫完、程序完全結束
    try { runner.start({ sessionId, resume: true, cwd: s.launchCwd, text: q.map(it => it.text).join('\n\n'), ...opts }); }
    catch (e) { console.error('送出排隊訊息失敗', e.message); }
  }, 300);
});

const recentSends = new Map();  // 防止重複送出：`${群組}|${節點}|${內容}` -> 時間

async function sendInGroup(key, body) {
  const text = String(body.text || '').replace(/\r\n/g, '\n').trim();
  if (!text) throw Object.assign(new Error('沒有內容'), { code: 400 });
  const opts = runOpts(body);  // 先驗證，避免分岔後才發現圖片格式不對
  const { a, sts } = buildGroup(key);
  const from = body.from || (a.latest && a.latest.leaf);
  if (!from || !a.turns.has(from)) throw Object.assign(new Error('找不到要接續的節點'), { code: 400 });
  if (from === 'root') throw Object.assign(new Error('要從頭開始請用「新對話」'), { code: 400 });

  // 同一段內容短時間內又送一次（連按 Enter、重複點擊）就擋下，避免一次開出兩個節點
  const dupKey = `${key}|${from}|${text}`;
  const lastAt = recentSends.get(dupKey);
  if (lastAt && Date.now() - lastAt < 10000) throw Object.assign(new Error('剛剛已經送出相同的內容'), { code: 409 });

  const byRecent = [...sts].sort((x, y) => y.mtimeMs - x.mtimeMs);
  const atLeaf = byRecent.filter(s => s.leaf === from);
  // 這條分支正在回覆中：先排隊，回合結束後自動送出（要另開分支請用節點上的「⑂ 新分支」）
  if (!body.branch && atLeaf.length && atLeaf.every(s => runner.isRunning(s.id))) {
    recentSends.set(dupKey, Date.now());
    const item = enqueue(atLeaf[0], text, opts);
    return { sessionId: atLeaf[0].id, forked: false, queued: true, queueId: item.id };
  }
  // 在終端機開著的 session 不能同時從這裡寫入，否則兩邊會各自接在自己記得的位置，檔案裡憑空長出分支
  const live = liveElsewhere();
  let target = atLeaf.find(s => !runner.isRunning(s.id) && !live.has(s.id));
  const reason = !target && atLeaf.some(s => live.has(s.id)) ? 'external' : (!target ? 'branch' : null);
  recentSends.set(dupKey, Date.now());
  for (const [k, t] of recentSends) if (Date.now() - t > 60000) recentSends.delete(k);
  let forked = false;
  if (!target) {
    const src = byRecent.find(s => s.records.has(from));
    if (!src) throw Object.assign(new Error('找不到包含這個節點的 session'), { code: 400 });
    const f = forkSession(src, from);
    target = getState(f.file);
    forked = true;
  }
  try {
    runner.start({ sessionId: target.id, resume: true, cwd: target.launchCwd, text, ...opts });
  } catch (e) { recentSends.delete(dupKey); throw e; }
  return { sessionId: target.id, forked, reason: forked ? reason : null };
}

// 查詢類指令（/usage、/context…）：在不存檔的分身裡執行，只回傳輸出文字。
async function runInfo(key, body) {
  const text = String(body.text || '').trim();
  const m = text.match(/^\/([\w:.-]+)(\s[\s\S]*)?$/);
  if (!m || !commands.INFO_COMMANDS.has(m[1])) throw Object.assign(new Error('不是查詢類指令'), { code: 400 });
  let cwd = String(body.cwd || '').trim(), resumeId = null;
  if (key) {
    const { a, sts } = buildGroup(key);
    const from = body.from || (a.latest && a.latest.leaf);
    const byRecent = [...sts].sort((x, y) => y.mtimeMs - x.mtimeMs);
    const s = byRecent.find(x => x.leaf === from) || byRecent.find(x => x.records.has(from)) || byRecent[0];
    if (s) { resumeId = s.id; cwd = s.launchCwd; }
  }
  if (cwd && !(fs.existsSync(cwd) && fs.statSync(cwd).isDirectory())) cwd = '';
  return runner.runOnce({ cwd: cwd || os.homedir(), resumeId, text });
}

async function handleAction(req, res, action, key) {
  if (!allowAction(req)) return json(res, 403, { error: 'forbidden' });
  let body;
  try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { error: String(e.message || e) }); }
  try {
    if (action === 'send') return json(res, 200, { ok: true, ...(await sendInGroup(key, body)) });
    if (action === 'stop') {
      // 停止時取回排隊中的訊息，讓介面放回輸入框
      const id = String(body.sessionId || '');
      const q = queues.get(id) || [];
      queues.delete(id);
      return json(res, 200, { ok: runner.stop(id), returned: q.map(it => it.text) });
    }
    if (action === 'unqueue') {
      const id = String(body.sessionId || '');
      const q = (queues.get(id) || []).filter(it => it.id !== String(body.queueId || ''));
      if (q.length) queues.set(id, q); else queues.delete(id);
      return json(res, 200, { ok: true });
    }
    if (action === 'info') return json(res, 200, await runInfo(key, body));
    if (action === 'annotate') return json(res, 200, { ok: true, ann: annotations.set(String(body.id || ''), body) });
    if (action === 'new') {
      const cwd = String(body.cwd || '').trim();
      const text = String(body.text || '').trim();
      if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return json(res, 400, { error: '工作目錄不存在' });
      if (!text) return json(res, 400, { error: '沒有內容' });
      const sessionId = crypto.randomUUID();
      runner.start({ sessionId, resume: false, cwd, text, ...runOpts(body) });
      return json(res, 200, { ok: true, sessionId });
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
    if (p === '/api/groups') return json(res, 200, listGroups().slice(0, 200));
    if (p === '/api/commands') return json(res, 200, commands.list(url.searchParams.get('cwd') || ''));
    if (VENDOR[p]) return serveFile(res, VENDOR[p], 'text/javascript');
    if (p === '/api/new') return await handleAction(req, res, 'new');
    if (p === '/api/info') return await handleAction(req, res, 'info');
    if (p === '/api/annotate') return await handleAction(req, res, 'annotate');
    if (p === '/api/tags') return json(res, 200, annotations.allTags());
    if (p === '/api/find') { // 由 session id 找群組（新對話建立後用）
      const id = url.searchParams.get('session');
      const s = listSessions().find(x => x.id === id);
      // 第一個提問還沒寫入前，群組代號是暫時的 s-…（之後會變成 g-…），先不要回傳；any=1 時接受暫時代號
      const ready = s && (s.group.startsWith('g-') || url.searchParams.get('any') === '1');
      return ready ? json(res, 200, { group: s.group }) : json(res, 404, { error: 'not yet' });
    }
    const m = p.match(/^\/api\/group\/([^/]+)\/(stream|turn|send|stop|info|unqueue)$/);
    if (m) {
      const key = decodeURIComponent(m[1]);
      if (!ID_RE.test(key)) return json(res, 400, { error: 'bad key' });
      if (['send', 'stop', 'info', 'unqueue'].includes(m[2])) return await handleAction(req, res, m[2], key);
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

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Claude Tree 已啟動：http://localhost:${PORT}`);
  console.log(`讀取：${ROOT}`);
  console.log(`claude：${runner.CLAUDE_BIN}`);
});
