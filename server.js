// Session Mind：把 Claude Code 與 Antigravity CLI (agy) 的對話投射成心智圖與分支樹，並透過內嵌終端機直接接續或開新分支。
// Claude 從同一個根分岔出來的多個 session 會合併成一個「群組」顯示；agy 每個對話為獨立群組。
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { SessionState, SubagentState, assemble, turnDetail, slug } = require('./lib/parse');
const { AgySessionState, assembleAgy, extractUserText } = require('./lib/parse-agy');
const { forkSession } = require('./lib/fork');
const prune = require('./lib/prune');
const { buildExportJson, sanitizeFilename } = require('./lib/export');
const terminal = require('./lib/terminal');
const { coldCheck, coldMessage, precompactMessage, postCompactMessage, compactThresholdOf, postCompactTurnOf, PRECOMPACT_WARN_RATIO } = require('./lib/cost-guard');
const annotations = require('./lib/annotations');
const skills = require('./lib/skills');
const skillDraft = require('./lib/skill-draft');
const agySkills = require('./lib/agy-skills');
const wsl = require('./lib/wsl');
const archify = require('./lib/archify');
const artifacts = require('./lib/artifacts');
const summaries = require('./lib/summaries');

const PORT = Number(process.env.PORT) || 4317;
const CLAUDE_ROOT = process.env.CLAUDE_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects');
const AGY_DATA_DIR = process.env.AGY_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity-cli');
const AGY_BRAIN_DIR = path.join(AGY_DATA_DIR, 'brain');
const ENABLE_WSL_CLAUDE = process.platform === 'win32'
  && process.env.CLAUDE_WSL !== '0'
  && (!process.env.CLAUDE_PROJECTS_DIR || process.env.CLAUDE_WSL === '1');
const ENABLE_WSL_AGY = process.platform === 'win32'
  && process.env.CLAUDE_WSL !== '0'
  && (!process.env.AGY_DATA_DIR || process.env.CLAUDE_WSL === '1');

async function getClaudeRoots({ force = false } = {}) {
  const roots = [{ root: CLAUDE_ROOT, wslDistro: '', wslUser: '' }];
  if (ENABLE_WSL_CLAUDE) {
    const wslRoots = await wsl.discoverWslClaudeRoots({ force });
    for (const r of wslRoots) roots.push(r);
  }
  return roots;
}

async function getAgyBrainDirs({ force = false } = {}) {
  const dirs = [{ brainDir: AGY_BRAIN_DIR, wslDistro: '', wslUser: '' }];
  if (ENABLE_WSL_AGY) {
    const wslDirs = await wsl.discoverWslAgyRoots({ force });
    for (const d of wslDirs) dirs.push(d);
  }
  return dirs;
}
const AGY_LS_ADDRESS = process.env.ANTIGRAVITY_LS_ADDRESS || '';
const AGY_CSRF_TOKEN = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
let titleRev = 0; // 原生改名後遞增，讓 SSE 立即推送新標題
let termRev = 0;  // 終端機列表變更版本號（供 /api/terminals ETag 與 SSE 立即通知）
terminal.onChange(() => { termRev++; });
// Claude Code 每個執行中的程序會在這裡留一個 <pid>.json（含 sessionId），用來判斷 session 是否在外部終端機開著
const LIVE_DIR = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions');

async function mapLimit(items, limit, fn) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let next = 0;
  const workerCount = Math.min(limit, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
let liveCache = { at: 0, map: new Map() };
let liveInFlight = null;
// 在別的終端機（WezTerm、VS Code…）開著的 Claude session：sessionId -> { pid, entrypoint, status }
async function liveElsewhere() {
  if (Date.now() - liveCache.at < 2000) return liveCache.map;
  if (liveInFlight) return liveInFlight;
  liveInFlight = (async () => {
    const map = new Map();
    const minePids = terminal.ownPids();
    const mineSessions = terminal.ownSessionIds();
    let files = [];
    try { files = (await fs.promises.readdir(LIVE_DIR)).filter(f => /^\d+\.json$/.test(f)); } catch { /* 沒有這個資料夾 */ }
    await mapLimit(files, 16, async (f) => {
      let j;
      try { j = JSON.parse(await fs.promises.readFile(path.join(LIVE_DIR, f), 'utf8')); } catch { return; }
      if (!j || !j.sessionId || !j.pid || minePids.has(j.pid) || mineSessions.has(j.sessionId) || !pidAlive(j.pid)) return;
      map.set(j.sessionId, { pid: j.pid, entrypoint: j.entrypoint || '', status: j.status || '' });
    });
    liveCache = { at: Date.now(), map };
    return map;
  })();
  try { return await liveInFlight; }
  finally { liveInFlight = null; }
}
const PUBLIC = path.join(__dirname, 'public');
const ID_RE = /^[A-Za-z0-9._-]+$/;

// 計算目前後端程式碼的修改時間戳，供 launch.js 偵測背景程序是否已過期並自動重啟
function codeStamp() {
  let max = 0;
  for (const f of ['server.js', 'lib/parse.js', 'lib/parse-agy.js', 'lib/archify.js', 'lib/artifacts.js', 'lib/summaries.js', 'lib/terminal.js', 'lib/fork.js', 'lib/prune.js', 'lib/annotations.js', 'lib/export.js', 'lib/wsl.js']) {
    try { max = Math.max(max, Math.floor(fs.statSync(path.join(__dirname, f)).mtimeMs)); } catch { /* ignore */ }
  }
  return max;
}
const BUILD_STAMP = codeStamp();

// ---- session 清單 / 群組（Claude + Antigravity） ------------------------------
const MAX_META_CACHE = 12000;
const MAX_STATE_CACHE = 16;
const MAX_SUBAGENT_CACHE = 80;
const MAX_ASSEMBLE_CACHE = 16;
const LIST_TTL_MS = 4500;
const GROUP_FILES_TTL_MS = 10000;
const INTERNAL_SUBAGENT_RE = /^agent-(?:aprompt_suggestion|acompact)-/;

function lruGet(map, key) {
  if (!map.has(key)) return undefined;
  const v = map.get(key);
  map.delete(key);
  map.set(key, v);
  return v;
}
function lruSet(map, key, val, max) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

const metaCache = new Map(); // file -> meta (LRU)
const projectDirCache = new Map(); // projectDir -> { mtimeMs, files }
let claudeListCache = { at: 0, list: null };
let claudeListInFlight = null;
let legacySubagentsBySession = new Map(); // sessionId -> [agent-*.jsonl]
let agyListCache = { at: 0, list: null };
let agyListInFlight = null;
const groupFilesCache = new Map(); // groupKey -> { at, files }
const subDirCache = new Map(); // subDir -> { at, parentMtimeMs, dirMtimeMs, files }

function invalidateListCaches(groupKey = null) {
  claudeListCache.at = 0;
  agyListCache.at = 0;
  projectDirCache.clear();
  if (groupKey) {
    groupFilesCache.delete(groupKey);
    groupPayloadCache.delete(groupKey);
  } else {
    groupFilesCache.clear();
    groupPayloadCache.clear();
  }
}

async function readChunkAsync(file, start, len) {
  if (len <= 0) return '';
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead: n } = await fh.read(buf, 0, len, start);
    return buf.toString('utf8', 0, n);
  } finally { await fh.close(); }
}

function detachStr(s) {
  return s ? Buffer.from(s, 'utf8').toString('utf8') : '';
}

function cleanPromptTitle(raw) {
  if (!raw) return '';
  const cleaned = String(raw)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !/^<\/?[a-zA-Z_-]+[^>]*>$/.test(l))
    .join(' ')
    .replace(/^#+\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return detachStr(cleaned.slice(0, 100));
}

function extractClaudePrompt(content) {
  if (typeof content === 'string') {
    const t = content.trim();
    if (!t || t.startsWith('<')) return '';
    return cleanPromptTitle(t);
  }
  if (Array.isArray(content)) {
    for (const b of content) {
      if (b && b.type === 'text' && typeof b.text === 'string') {
        const t = b.text.trim();
        if (t && !t.startsWith('<')) return cleanPromptTitle(t);
      }
    }
  }
  return '';
}

async function claudeSessionMeta(file, st) {
  const hit = lruGet(metaCache, file);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit;
  const headCap = 256 * 1024;
  const needHead = !hit || (!hit.headScanned && (!hit.root || !hit.cwd || !hit.firstPrompt));
  const meta = {
    mtimeMs: st.mtimeMs,
    customTitle: (hit && hit.customTitle) || '',
    aiTitle: (hit && hit.aiTitle) || '',
    title: '',
    cwd: (hit && hit.cwd) || '',
    firstPrompt: (hit && hit.firstPrompt) || '',
    root: (hit && hit.root) || '',
    headScanned: !!(hit && hit.headScanned),
  };
  const tailLen = Math.min(st.size, 64 * 1024);
  const tail = await readChunkAsync(file, st.size - tailLen, tailLen);
  let customTitle = '';
  let aiTitle = '';
  for (const line of tail.split('\n').reverse()) {
    if (!customTitle && line.includes('"custom-title"')) {
      try {
        const r = JSON.parse(line);
        if (r.type === 'custom-title' && typeof r.customTitle === 'string' && r.customTitle.trim()) {
          customTitle = detachStr(r.customTitle.trim());
        }
      } catch { /* 片段行 */ }
    }
    if (!aiTitle && line.includes('"ai-title"')) {
      try {
        const r = JSON.parse(line);
        if (r.type === 'ai-title' && r.aiTitle) aiTitle = detachStr(String(r.aiTitle));
      } catch { /* 片段行 */ }
    }
    if (customTitle && aiTitle) break;
  }
  if (customTitle) meta.customTitle = customTitle;
  if (aiTitle) meta.aiTitle = aiTitle;
  meta.title = meta.customTitle || meta.aiTitle;
  if (needHead) {
    const head = st.size <= tailLen ? tail : await readChunkAsync(file, 0, Math.min(st.size, headCap));
    for (const line of head.split('\n')) {
      if (!line) continue;
      let r; try { r = JSON.parse(line); } catch { continue; }
      if (!meta.cwd && r.cwd) meta.cwd = detachStr(String(r.cwd));
      if (!meta.root && r.type === 'user' && r.uuid && !r.isMeta && !r.isSidechain) meta.root = detachStr(String(r.uuid));
      if (!meta.firstPrompt && r.type === 'user' && !r.isMeta) {
        const prompt = extractClaudePrompt(r.message && r.message.content);
        if (prompt) meta.firstPrompt = prompt;
      }
      if (meta.cwd && meta.firstPrompt && meta.root) break;
    }
    if ((meta.cwd && meta.firstPrompt && meta.root) || st.size >= headCap) {
      meta.headScanned = true;
    }
  }
  lruSet(metaCache, file, meta, MAX_META_CACHE);
  return meta;
}

async function legacyAgentInfo(file, st) {
  const hit = lruGet(metaCache, file);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit;
  const info = { mtimeMs: st.mtimeMs, isSubagent: false, sessionId: '' };
  const head = await readChunkAsync(file, 0, Math.min(st.size, 16 * 1024));
  for (const line of head.split('\n')) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (r.isSidechain || r.agentId) info.isSubagent = true;
    if (r.sessionId) info.sessionId = detachStr(String(r.sessionId));
    if (info.isSubagent && info.sessionId) break;
  }
  lruSet(metaCache, file, info, MAX_META_CACHE);
  return info;
}

async function listClaudeProjectFiles(dir) {
  let dirSt;
  try { dirSt = await fs.promises.stat(dir); } catch { return []; }
  const cached = projectDirCache.get(dir);
  if (cached && cached.mtimeMs === dirSt.mtimeMs) return cached.files;
  let files = [];
  try { files = (await fs.promises.readdir(dir)).filter(f => f.endsWith('.jsonl')); } catch { return []; }
  projectDirCache.set(dir, { mtimeMs: dirSt.mtimeMs, files });
  return files;
}

async function listClaudeSessions({ fresh = false, forceWsl = false } = {}) {
  const now = Date.now();
  if (!fresh && claudeListCache.list && (now - claudeListCache.at < LIST_TTL_MS)) {
    return claudeListCache.list;
  }
  if (!fresh && claudeListInFlight) return claudeListInFlight;
  const task = (async () => {
    const out = [];
    const legacyMap = new Map();
    const roots = await getClaudeRoots({ force: forceWsl });
    const projectTasks = [];
    for (const r of roots) {
      let ents = [];
      try { ents = await fs.promises.readdir(r.root, { withFileTypes: true }); } catch { continue; }
      for (const d of ents) {
        if (d.isDirectory()) projectTasks.push({ root: r.root, project: d.name, wslDistro: r.wslDistro || '' });
      }
    }

    const fileTasks = [];
    await mapLimit(projectTasks, 16, async ({ root, project, wslDistro }) => {
      const dir = path.join(root, project);
      const files = await listClaudeProjectFiles(dir);
      for (const f of files) {
        if (f.startsWith('agent-') && INTERNAL_SUBAGENT_RE.test(f)) continue;
        fileTasks.push({ project, f, file: path.join(dir, f), wslDistro });
      }
    });

    await mapLimit(fileTasks, 24, async ({ project, f, file, wslDistro }) => {
      let st;
      try { st = await fs.promises.stat(file); } catch { return; }
      if (st.size === 0) return;
      // 舊版 Claude Code 會把子代理檔 agent-*.jsonl 放在專案根目錄：歸入父 session 而不單獨列在左側清單
      if (f.startsWith('agent-')) {
        const info = await legacyAgentInfo(file, st);
        if (info.isSubagent) {
          if (info.sessionId) {
            if (!legacyMap.has(info.sessionId)) legacyMap.set(info.sessionId, []);
            legacyMap.get(info.sessionId).push(file);
          }
          return;
        }
      }
      const meta = await claudeSessionMeta(file, st);
      const id = f.slice(0, -6);
      out.push({
        source: 'claude', project, id, file, mtime: st.mtimeMs, size: st.size,
        wslDistro: wslDistro || '',
        customTitle: meta.customTitle || '',
        title: meta.title || meta.firstPrompt || '(無標題)', cwd: meta.cwd,
        group: meta.root ? `g-${meta.root}` : `s-${id}`,
      });
    });

    // mapLimit 平行 stat 完成順序不固定：排序後群組檔案順序才穩定，
    // 否則 asmSig 會隨每次清單刷新而變動，造成未變動的分岔群組被整包重組並重推 SSE
    out.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    for (const list of legacyMap.values()) list.sort();
    legacySubagentsBySession = legacyMap;
    claudeListCache = { at: Date.now(), list: out };
    return out;
  })();
  if (!fresh) claudeListInFlight = task;
  try { return await task; }
  finally { if (claudeListInFlight === task) claudeListInFlight = null; }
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

async function agySessionMeta(file, st) {
  const hit = lruGet(metaCache, file);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit;
  // 檔案頭部的使用者首則提問與工作目錄一旦取得（或已掃過前 128KB），不需在對話進行中每次重讀 128KB
  if (hit && ((hit.hasUserInput && hit.cwd) || hit.headScanned)) {
    hit.mtimeMs = st.mtimeMs;
    return hit;
  }
  const headCap = 128 * 1024;
  const meta = { mtimeMs: st.mtimeMs, title: (hit && hit.title) || '', cwd: (hit && hit.cwd) || '', hasUserInput: !!(hit && hit.hasUserInput), isInternal: !!(hit && hit.isInternal), headScanned: false };
  const head = await readChunkAsync(file, 0, Math.min(st.size, headCap));
  for (const line of head.split('\n')) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (!meta.hasUserInput && r.type === 'USER_INPUT' && (!r.source || r.source === 'USER_EXPLICIT')) {
      const txt = extractUserText(r.content);
      if (txt) {
        meta.hasUserInput = true;
        meta.isInternal = summaries.isInternalAgyConversation('', txt);
        meta.title = cleanPromptTitle(txt);
      }
    }
    if (!meta.cwd && r.type === 'PLANNER_RESPONSE' && r.tool_calls) {
      meta.cwd = detachStr(inferDirFromAgyToolCalls(r.tool_calls));
    }
    if (meta.hasUserInput && meta.cwd) break;
  }
  if ((meta.hasUserInput && meta.cwd) || st.size >= headCap) meta.headScanned = true;
  lruSet(metaCache, file, meta, MAX_META_CACHE);
  return meta;
}

async function statAgyTranscriptInDir(brainDir, convId) {
  const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
  const compact = path.join(logsDir, 'transcript.jsonl');
  try {
    const st = await fs.promises.stat(compact);
    return { file: compact, st };
  } catch { /* fallback */ }
  const full = path.join(logsDir, 'transcript_full.jsonl');
  try {
    const st = await fs.promises.stat(full);
    return { file: full, st };
  } catch { return null; }
}

async function statAgyTranscript(convId) {
  const dirs = await getAgyBrainDirs();
  for (const { brainDir } of dirs) {
    const found = await statAgyTranscriptInDir(brainDir, convId);
    if (found) return found;
  }
  return null;
}

// Antigravity 原生標題與封存狀態同步（當伺服器具備 ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN 時）
const agyTitleCache = new Map(); // convId -> native title
const agyArchivedSet = new Set(); // convId -> natively archived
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
    const nextArchived = new Set();
    for (const c of (res.conversations || [])) {
      const t = (c.annotations && c.annotations.title) || (c.state && c.state.summary) || '';
      if (c.id && t && agyTitleCache.get(c.id) !== t) {
        agyTitleCache.set(c.id, t);
        changed = true;
      }
      if (c.id && (c.archived === true || (c.state && c.state.archived === true) || (c.annotations && c.annotations.archived === true))) {
        nextArchived.add(c.id);
      }
    }
    if (nextArchived.size !== agyArchivedSet.size || [...nextArchived].some(id => !agyArchivedSet.has(id))) {
      agyArchivedSet.clear();
      for (const id of nextArchived) agyArchivedSet.add(id);
      changed = true;
    }
    if (changed) titleRev++;
  } catch { /* 非 Antigravity 連線環境時靜默略過 */ }
  finally { agySyncInFlight = false; }
}
if (AGY_LS_ADDRESS && AGY_CSRF_TOKEN) {
  refreshAgyTitles();
  setInterval(refreshAgyTitles, 5000);
}

async function listAgySessions({ fresh = false, forceWsl = false } = {}) {
  const now = Date.now();
  if (!fresh && agyListCache.list && (now - agyListCache.at < LIST_TTL_MS)) {
    return agyListCache.list;
  }
  if (!fresh && agyListInFlight) return agyListInFlight;
  const task = (async () => {
    const out = [];
    const brainDirs = await getAgyBrainDirs({ force: forceWsl });
    const dirTasks = [];
    for (const { brainDir, wslDistro } of brainDirs) {
      let ents = [];
      try { ents = await fs.promises.readdir(brainDir, { withFileTypes: true }); } catch { continue; }
      for (const d of ents) {
        if (d.isDirectory() && ID_RE.test(d.name)) dirTasks.push({ brainDir, name: d.name, wslDistro: wslDistro || '' });
      }
    }

    await mapLimit(dirTasks, 24, async ({ brainDir, name, wslDistro }) => {
      const found = await statAgyTranscriptInDir(brainDir, name);
      if (!found || found.st.size === 0) return;
      const meta = await agySessionMeta(found.file, found.st);
      if (!meta.hasUserInput || meta.isInternal || summaries.isInternalAgyConversation(name)) return; // 略過沒有互動提問的子代理、空白目錄或內部摘要呼叫
      const nativeTitle = agyTitleCache.get(name);
      out.push({
        source: 'agy',
        project: 'agy',
        id: name,
        file: found.file,
        mtime: found.st.mtimeMs,
        size: found.st.size,
        wslDistro,
        title: nativeTitle || meta.title || '(Antigravity 對話)',
        cwd: meta.cwd,
        group: `agy-${name}`,
      });
    });

    agyListCache = { at: Date.now(), list: out };
    return out;
  })();
  if (!fresh) agyListInFlight = task;
  try { return await task; }
  finally { if (agyListInFlight === task) agyListInFlight = null; }
}

// 「存成技能」共用：目標回合（從產出物節點進入時改用產生它的回合）、支線回合內容與支線上的產出物
async function skillBranchContext(key, body) {
  const { source, a, sts } = await buildGroup(key, { includePayload: false });
  let turnId = String(body.turnId || '').trim();
  let preselect = '';
  let target = a.turns.get(turnId);
  if (target && target.kind === 'artifact') {
    preselect = target.id;
    turnId = target.parent;
    // 產出檔案之後常有修正（例如「改成 inline style」）：沿著沒有分岔的後續對話回合往下延伸，把修正一起讀進來
    const isConvKind = (t) => !!(t && (t.kind === 'prompt' || t.kind === 'command' || t.kind === 'compact'));
    for (let i = 0; i < 30; i++) {
      const kids = [...a.turns.values()].filter(t => isConvKind(t) && t.parent === turnId);
      if (kids.length !== 1) break;
      turnId = kids[0].id;
    }
    target = a.turns.get(turnId);
  }
  if (!target || !(target.kind === 'prompt' || target.kind === 'command' || target.kind === 'compact')) {
    throw Object.assign(new Error('只能從對話回合或其產出物存成技能'), { code: 400 });
  }
  const scope = body.scope === 'turn' ? 'turn' : 'branch';
  const forkedIds = new Set((a.out || []).filter(t => t && t.forkedBranch).map(t => t.id));
  const branchIds = scope === 'branch' ? summaries.collectBranchTurnIds(a.turns, turnId, { forkedIds }) : [turnId];
  const details = branchIds.map(bid => turnDetail(a.turns, bid, { includeChildren: false })).filter(Boolean);
  const targetDetail = turnDetail(a.turns, turnId, { includeChildren: false });
  const inBranch = new Set(branchIds);
  // 樣本檔名在 draft 與 create 兩次呼叫間必須一致：依同樣順序對全部產出物命名
  const used = new Set();
  const arts = [...a.turns.values()]
    .filter(t => t && t.kind === 'artifact' && inBranch.has(t.parent) && t.filePath && t.exists !== false)
    .sort((x, y) => String(x.ts || '').localeCompare(String(y.ts || '')))
    .map(t => ({
      id: t.id,
      title: t.title || '',
      displayPath: t.displayPath || t.filePath,
      type: t.artifactType === 'html' ? 'html' : 'md',
      filePath: t.filePath,
      as: skillDraft.sampleFileName(t.filePath, used),
      checked: preselect ? t.id === preselect : true,
    }));
  const latestSt = (a && a.latest) || (sts && sts[0]) || null;
  const cwd = (latestSt && latestSt.launchCwd) || '';
  const wslDistro = (latestSt && latestSt.file) ? wsl.detectWslDistroFromPath(latestSt.file) : '';
  let projectRoot = '';
  if (cwd && !wslDistro) {
    try { if (fs.statSync(cwd).isDirectory()) projectRoot = path.join(cwd, '.claude', 'skills'); } catch { /* 目錄不存在 */ }
  }
  return { source, turnId, scope, details, targetDetail, arts, cwd, wslDistro, projectRoot };
}

async function listGroups(sourceFilter = '') {
  const groups = new Map();
  const [claudeList, agyList, extLive] = await Promise.all([
    (!sourceFilter || sourceFilter === 'claude') ? listClaudeSessions() : Promise.resolve([]),
    (!sourceFilter || sourceFilter === 'agy') ? listAgySessions() : Promise.resolve([]),
    liveElsewhere(),
  ]);
  for (const s of claudeList) {
    let g = groups.get(s.group);
    if (!g) { g = { key: s.group, source: 'claude', sessions: [], mtime: 0, title: '', customTitle: '', customMtime: 0, cwd: s.cwd, wslDistro: s.wslDistro || '' }; groups.set(s.group, g); }
    if (!g.wslDistro && s.wslDistro) g.wslDistro = s.wslDistro;
    if (!g.cwd && s.cwd) g.cwd = s.cwd;
    g.sessions.push(s.id);
    g.mtime = Math.max(g.mtime, s.mtime);
    if (s.customTitle && s.mtime >= g.customMtime) {
      g.customTitle = s.customTitle.trim().split('\n')[0];
      g.customMtime = s.mtime;
    }
    const t = s.title.trim().split('\n')[0];
    if (!g.title || (g.title.startsWith('⑂') && !t.startsWith('⑂'))) g.title = t;
  }
  for (const s of agyList) {
    groups.set(s.group, {
      key: s.group,
      source: 'agy',
      sessions: [s.id],
      mtime: s.mtime,
      title: s.title.trim().split('\n')[0] || '(Antigravity 對話)',
      customTitle: agyTitleCache.has(s.id) ? s.title : '',
      cwd: s.cwd,
      wslDistro: s.wslDistro || '',
    });
  }

  const liveTermByGroup = new Map();
  const liveTermBySession = new Map();
  for (const t of terminal.list()) {
    if (!t.alive) continue;
    const info = { busy: !!t.busy };
    if (t.groupKey) {
      const prev = liveTermByGroup.get(t.groupKey);
      liveTermByGroup.set(t.groupKey, { busy: !!(prev && prev.busy) || info.busy });
    }
    if (t.sessionId) {
      const prev = liveTermBySession.get(t.sessionId);
      liveTermBySession.set(t.sessionId, { busy: !!(prev && prev.busy) || info.busy });
    }
  }
  const annGroupKeys = annotations.annotatedGroupKeys();
  const annNodeIds = annotations.annotatedNodeIds();

  const out = [];
  for (const g of groups.values()) {
    const title = (g.customTitle || g.title).replace(/^(⑂\s*)+/, '') || '(無標題)';
    const gMeta = annotations.getGroup(g.key);
    const nativeArchived = g.source === 'agy' && agyArchivedSet.has(g.sessions[0]);
    const archived = gMeta
      ? (gMeta.archived === true)
      : nativeArchived;
    const pinned = !archived && !!(gMeta && gMeta.pinned === true);
    let termInfo = liveTermByGroup.get(g.key) || null;
    if (!termInfo) {
      for (const sid of g.sessions) {
        if (liveTermBySession.has(sid)) { termInfo = liveTermBySession.get(sid); break; }
      }
    }
    const live = !!(termInfo || g.sessions.some(sid => extLive.has(sid)));
    const busy = !!(termInfo && termInfo.busy);
    const rootUuid = g.key.startsWith('g-') ? g.key.slice(2) : '';
    const hasAnnotations = annGroupKeys.has(g.key) || (rootUuid ? annNodeIds.has(rootUuid) : false);
    out.push({
      key: g.key,
      source: g.source,
      sessions: g.sessions,
      mtime: g.mtime,
      title,
      cwd: g.cwd,
      wslDistro: g.wslDistro || '',
      pinned,
      archived,
      live,
      busy,
      hasAnnotations,
      hasCustomTitle: !!g.customTitle,
    });
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

async function claudeGroupFiles(key, { fresh = false } = {}) {
  const now = Date.now();
  const hit = groupFilesCache.get(key);
  if (!fresh && hit && (now - hit.at < GROUP_FILES_TTL_MS)) {
    return hit.files;
  }
  const files = (await listClaudeSessions({ fresh })).filter(s => s.group === key).map(s => s.file);
  lruSet(groupFilesCache, key, { at: Date.now(), files }, 64);
  return files;
}

// ---- 解析狀態快取（動態防抖動 LRU，避免大群組自我驅逐與常駐記憶體膨脹） ------------
const claudeStates = new Map();
async function getClaudeState(file, minCap = MAX_STATE_CACHE) {
  const cap = Math.max(MAX_STATE_CACHE, minCap);
  let s = lruGet(claudeStates, file);
  if (!s) { s = new SessionState(file); lruSet(claudeStates, file, s, cap); }
  await s.updateAsync();
  return s;
}

const subagentStates = new Map();
async function getSubagentState(file, sessionId, minCap = MAX_SUBAGENT_CACHE) {
  const cap = Math.max(MAX_SUBAGENT_CACHE, minCap);
  let s = lruGet(subagentStates, file);
  if (!s) { s = new SubagentState(file, { sessionId }); lruSet(subagentStates, file, s, cap); }
  await s.updateAsync();
  return s;
}

async function listSubagentDirCached(subDir, parentMtimeMs) {
  const now = Date.now();
  const cached = subDirCache.get(subDir);
  if (cached) {
    if (cached.dirMtimeMs === -1 && cached.parentMtimeMs === parentMtimeMs && (now - cached.at < 2000)) {
      return cached.files;
    }
  }
  let dirSt;
  try {
    dirSt = await fs.promises.stat(subDir);
  } catch {
    lruSet(subDirCache, subDir, { at: now, parentMtimeMs, dirMtimeMs: -1, files: [] }, 256);
    return [];
  }
  if (cached && cached.dirMtimeMs === dirSt.mtimeMs) {
    cached.at = now;
    cached.parentMtimeMs = parentMtimeMs;
    return cached.files;
  }
  let files = [];
  try {
    files = (await fs.promises.readdir(subDir)).filter(f => f.endsWith('.jsonl') && !INTERNAL_SUBAGENT_RE.test(f));
  } catch { files = []; }
  lruSet(subDirCache, subDir, { at: now, parentMtimeMs, dirMtimeMs: dirSt.mtimeMs, files }, 256);
  return files;
}

async function discoverSubagentFilesForSessions(sts) {
  const out = [];
  const seen = new Set();
  for (const s of sts) {
    const subDir = path.join(path.dirname(s.file), s.id, 'subagents');
    const files = await listSubagentDirCached(subDir, s.mtimeMs);
    for (const f of files) {
      const full = path.join(subDir, f);
      if (seen.has(full)) continue;
      seen.add(full);
      out.push({ file: full, sessionId: s.id });
    }
    const legacy = legacySubagentsBySession.get(s.id);
    if (legacy) {
      for (const full of legacy) {
        if (seen.has(full)) continue;
        seen.add(full);
        out.push({ file: full, sessionId: s.id });
      }
    }
  }
  return out;
}

async function discoverSubagentsForSessions(sts) {
  const discovered = await discoverSubagentFilesForSessions(sts);
  const minCap = discovered.length + 16;
  return mapLimit(discovered, 16, ({ file, sessionId }) => getSubagentState(file, sessionId, minCap));
}

const agyStates = new Map();
async function getAgyState(convId, file) {
  let s = lruGet(agyStates, file);
  if (!s) { s = new AgySessionState(convId, file); lruSet(agyStates, file, s, MAX_STATE_CACHE); }
  await s.updateAsync();
  return s;
}

const groupAssembleCache = new Map(); // groupKey -> { sig, a }
const groupPayloadCache = new Map();  // groupKey -> { sig, payload, json, isActive }

async function withExternal(st, ids) {
  const live = await liveElsewhere();
  for (const id of ids) if (live.has(id)) st[id] = { ...(st[id] || { running: false }), external: live.get(id) };
  return st;
}

function statusSignature(status, ids) {
  let out = '';
  for (const id of ids) {
    const s = status[id];
    if (!s) continue;
    out += `${id}:${s.termId || ''}:${s.alive ? 1 : 0}:${s.running ? 1 : 0}:${s.external ? s.external.pid : 0}|`;
  }
  return out;
}

// 將已儲存或生成中的 AI 摘要節點非破壞性地附加至組裝好的樹狀結構（避免汙染底層組裝快取）
function withSummaries(assembled, source) {
  if (!assembled || !assembled.turns) return assembled;
  const list = summaries.listForTurns(assembled.turns);
  if (!list.length) return assembled;
  const turns = new Map(assembled.turns);
  const out = assembled.out.slice();
  const activeById = new Map();
  for (const n of out) activeById.set(n.id, !!n.active);
  for (const s of list) {
    const parentTurn = turns.get(s.parent);
    if (!parentTurn) continue;
    const nodeId = s.id;
    const parentActive = activeById.has(s.parent) ? activeById.get(s.parent) : true;
    const turnObj = {
      id: nodeId,
      parent: s.parent,
      kind: 'summary',
      text: s.title,
      summarySource: s.source || source || 'claude',
      summaryStatus: s.status || 'ready',
      summaryError: s.error || '',
      summaryLayout: s.layout || 'list',
      summaryItems: Array.isArray(s.items) ? s.items : [],
      customPrompt: s.customPrompt || '',
      summaryLinks: Array.isArray(s.links) ? s.links : [],
      updatedAt: s.updatedAt || null,
      ts: s.updatedAt || parentTurn.lastTs || parentTurn.ts || null,
      lastTs: s.updatedAt || parentTurn.lastTs || parentTurn.ts || null,
      images: [],
      items: [],
    };
    turns.set(nodeId, turnObj);
    out.push({
      id: nodeId,
      parent: s.parent,
      kind: 'summary',
      text: s.title,
      summarySource: turnObj.summarySource,
      summaryStatus: turnObj.summaryStatus,
      summaryError: turnObj.summaryError,
      summaryLayout: turnObj.summaryLayout,
      summaryItems: turnObj.summaryItems,
      customPrompt: turnObj.customPrompt,
      summaryLinks: turnObj.summaryLinks,
      updatedAt: turnObj.updatedAt,
      ts: turnObj.ts,
      lastTs: turnObj.lastTs,
      reply: '',
      tools: 0,
      errors: turnObj.summaryStatus === 'error' ? 1 : 0,
      interrupted: false,
      images: 0,
      toolNames: [],
      active: parentActive,
      current: false,
      leaves: [],
    });
  }
  return { ...assembled, turns, out };
}

function withOverlays(assembled, groupKey, source) {
  return withSummaries(assembled, source);
}

async function buildGroup(key, { includePayload = true, refreshFiles = includePayload } = {}) {
  if (key.startsWith('agy-')) {
    const convId = key.slice(4);
    const found = await statAgyTranscript(convId);
    if (!found) {
      const emptyPayload = { key, source: 'agy', canBranch: false, title: '找不到對話', cwd: '', sessions: [], latestSession: null, status: {}, turns: [] };
      return {
        source: 'agy', a: { title: '找不到對話', turns: new Map(), out: [], latest: null }, sts: [],
        sig: `missing:${key}`, isActive: false,
        payload: emptyPayload, json: includePayload ? JSON.stringify(emptyPayload) : '',
      };
    }
    const s = await getAgyState(convId, found.file);
    const cachedTitle = agyTitleCache.get(convId);
    if (cachedTitle) s.title = cachedTitle;
    const rawA = assembleAgy(s);
    let diagSig = '';
    let artSig = '';
    if (refreshFiles) {
      [diagSig, artSig] = await Promise.all([
        archify.refreshDiagramsSignatureAsync(rawA),
        artifacts.refreshArtifactsSignatureAsync(rawA),
      ]);
    }
    const ids = [s.id];
    const status = terminal.status(ids);
    const isActive = !!(status[s.id] && status[s.id].alive) || (Date.now() - s.mtimeMs < 15000);
    if (!includePayload) {
      const a = withOverlays(rawA, key, 'agy');
      return { source: 'agy', a, sts: [s], isActive };
    }
    const sig = `agy|${s.version}|${s.mtimeMs}|${s.title}|${diagSig}|${artSig}|${summaries.rev()}|${annotations.rev()}|${titleRev}|${statusSignature(status, ids)}`;
    const cached = lruGet(groupPayloadCache, key);
    if (cached && cached.sig === sig) {
      return { source: 'agy', a: cached.a, sts: [s], sig, isActive, payload: cached.payload, json: cached.json };
    }
    const a = withOverlays(rawA, key, 'agy');
    const payload = {
      key, source: 'agy', canBranch: false, title: a.title, cwd: s.launchCwd,
      wslDistro: wsl.detectWslDistroFromPath(s.file),
      sessions: [{ id: s.id, leaf: s.leaf, mtime: s.mtimeMs, title: a.title }],
      latestSession: s.id,
      status,
      turns: a.out.map(t => ({ ...t, ann: t.kind === 'root' ? null : annotations.get(t.id) })),
    };
    const jsonStr = JSON.stringify(payload);
    lruSet(groupPayloadCache, key, { sig, a, payload, json: jsonStr }, MAX_ASSEMBLE_CACHE);
    return { source: 'agy', a, sts: [s], sig, isActive, payload, json: jsonStr };
  }

  const files = await claudeGroupFiles(key);
  const minCap = files.length + 4;
  const sts = await mapLimit(files, 12, (f) => getClaudeState(f, minCap));
  const ids = sts.map(s => s.id);
  const status = await withExternal(terminal.status(ids), ids);
  const sessionLive = {};
  for (const id of ids) sessionLive[id] = !!(status[id] && (status[id].alive || status[id].external));
  const subagents = await discoverSubagentsForSessions(sts);
  const now = Date.now();
  const asmSig = [
    sts.map(s => `${s.file}:${s.version}:${s.mtimeMs}`).join('|'),
    subagents.map(s => `${s.file}:${s.version}:${s.mtimeMs}:${(now - s.mtimeMs < 8000) ? 1 : 0}`).join('|'),
    ids.map(id => (sessionLive[id] ? '1' : '0')).join(''),
  ].join('#');
  const hit = lruGet(groupAssembleCache, key);
  let rawA;
  if (hit && hit.sig === asmSig) {
    rawA = hit.a;
  } else {
    rawA = assemble(sts, { subagents, sessionLive, now });
    lruSet(groupAssembleCache, key, { sig: asmSig, a: rawA }, MAX_ASSEMBLE_CACHE);
  }
  let diagSig = '';
  let artSig = '';
  if (refreshFiles) {
    [diagSig, artSig] = await Promise.all([
      archify.refreshDiagramsSignatureAsync(rawA),
      artifacts.refreshArtifactsSignatureAsync(rawA),
    ]);
  }
  const isActive = ids.some(id => sessionLive[id])
    || sts.some(s => now - s.mtimeMs < 15000)
    || subagents.some(s => now - s.mtimeMs < 15000);
  if (!includePayload) {
    const a = withOverlays(rawA, key, 'claude');
    return { source: 'claude', a, sts, isActive };
  }
  const sig = `claude|${asmSig}|${diagSig}|${artSig}|${summaries.rev()}|${annotations.rev()}|${titleRev}|${statusSignature(status, ids)}`;
  const cached = lruGet(groupPayloadCache, key);
  if (cached && cached.sig === sig) {
    return { source: 'claude', a: cached.a, sts, sig, isActive, payload: cached.payload, json: cached.json };
  }
  const a = withOverlays(rawA, key, 'claude');
  const payload = {
    key, source: 'claude', canBranch: true, title: a.title, cwd: a.latest ? a.latest.launchCwd : '',
    wslDistro: a.latest ? wsl.detectWslDistroFromPath(a.latest.file) : '',
    sessions: sts.map(s => ({ id: s.id, leaf: s.leaf, mtime: s.mtimeMs, title: s.title })),
    latestSession: a.latest ? a.latest.id : null,
    status,
    // 檔案有內容卻完全辨識不出對話紀錄：多半是 Claude Code 改了 log 格式
    formatWarning: sts.some(s => s.lineCount >= 5 && s.knownRecs === 0),
    turns: a.out.map(t => ({ ...t, ann: t.kind === 'root' ? null : annotations.get(t.id) })),
  };
  const jsonStr = JSON.stringify(payload);
  lruSet(groupPayloadCache, key, { sig, a, payload, json: jsonStr }, MAX_ASSEMBLE_CACHE);
  return { source: 'claude', a, sts, sig, isActive, payload, json: jsonStr };
}

// 以獨立 full 模式非同步解析整個群組（不汙染常駐快取的記憶體上限，用完即丟）。
// fullTools=true 時連工具輸入／結果也不截斷，供右滑窗「載入全文」按需使用。
async function assembleGroupFull(key, { fullTools = false } = {}) {
  if (key.startsWith('agy-')) {
    const convId = key.slice(4);
    const found = await statAgyTranscript(convId);
    if (!found) return null;
    const s = new AgySessionState(convId, found.file, { full: true, fullTools });
    await s.updateAsync();
    const cachedTitle = agyTitleCache.get(convId);
    if (cachedTitle) s.title = cachedTitle;
    return { source: 'agy', s, a: withOverlays(assembleAgy(s), key, 'agy') };
  }

  const files = await claudeGroupFiles(key);
  if (!files.length) return null;
  const sts = await mapLimit(files, 8, async (f) => {
    const s = new SessionState(f, { full: true, fullTools });
    await s.updateAsync();
    return s;
  });
  const subFiles = await discoverSubagentFilesForSessions(sts);
  const subagents = await mapLimit(subFiles, 12, async ({ file, sessionId }) => {
    const s = new SubagentState(file, { sessionId, full: true, fullTools });
    await s.updateAsync();
    return s;
  });
  return { source: 'claude', sts, a: withOverlays(assemble(sts, { subagents }), key, 'claude') };
}

// 詳情內容是否帶有截斷標記（決定右滑窗是否顯示「載入全文」）
const CLIP_MARK_RE = /…（已截斷，共 \d+ 字）|…（共 \d+ 項）/;
function detailHasClip(d) {
  if (!d || !Array.isArray(d.items)) return false;
  if (CLIP_MARK_RE.test(d.text || '')) return true;
  return d.items.some(it => CLIP_MARK_RE.test(it.text || '') || CLIP_MARK_RE.test(it.input || '')
    || (it.result && CLIP_MARK_RE.test(it.result.text || '')));
}

// 匯出完整未截斷的樹狀 JSON
async function exportGroup(key) {
  const full = await assembleGroupFull(key);
  if (!full) return null;
  if (full.source === 'agy') {
    const { s, a } = full;
    return buildExportJson({
      key, source: 'agy', title: a.title, cwd: s.launchCwd,
      sessions: [{ id: s.id, leafId: s.leaf || 'root' }], turns: a.turns, getAnnotation: annotations.get,
    });
  }
  const { sts, a } = full;
  const sessions = [...sts]
    .sort((x, y) => (x.mtimeMs || 0) - (y.mtimeMs || 0))
    .map(s => ({ id: s.id, leafId: s.leaf || 'root' }));
  return buildExportJson({
    key, source: 'claude', title: a.title, cwd: a.latest ? a.latest.launchCwd : '',
    sessions, turns: a.turns, getAnnotation: annotations.get,
  });
}

// ---- HTTP ------------------------------------------------------------------
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

// 前端用的函式庫直接從 node_modules 提供（不需建置、不需連外網）。
// 以 Node 的模組搜尋路徑定位套件目錄，而非寫死 __dirname/node_modules：
// npx 或某些全域安裝會把相依套件提升（hoist）到上層 node_modules。
function vendorFile(pkgName, ...rest) {
  const dirs = require.resolve.paths(pkgName) || [];
  for (const d of dirs) {
    const pkgDir = path.join(d, pkgName);
    if (fs.existsSync(path.join(pkgDir, 'package.json'))) return path.join(pkgDir, ...rest);
  }
  return path.join(__dirname, 'node_modules', pkgName, ...rest);
}
const VENDOR = {
  '/vendor/marked.js': { file: vendorFile('marked', 'lib', 'marked.umd.js'), type: 'text/javascript' },
  '/vendor/purify.js': { file: vendorFile('dompurify', 'dist', 'purify.min.js'), type: 'text/javascript' },
  '/vendor/xterm.js': { file: vendorFile('@xterm/xterm', 'lib', 'xterm.js'), type: 'text/javascript' },
  '/vendor/xterm.css': { file: vendorFile('@xterm/xterm', 'css', 'xterm.css'), type: 'text/css' },
  '/vendor/xterm-fit.js': { file: vendorFile('@xterm/addon-fit', 'lib', 'addon-fit.js'), type: 'text/javascript' },
  '/vendor/xterm-links.js': { file: vendorFile('@xterm/addon-web-links', 'lib', 'addon-web-links.js'), type: 'text/javascript' },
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

// 共享 SSE 群組輪詢中心：多個分頁開啟同一群組時共用一次非同步掃描與 JSON 序列化，並依活躍度自適應調整頻率
const groupStreams = new Map(); // key -> { clients: Set<client>, timer, running, lastSig, lastJson, isActive }

function scheduleGroupHub(key, hub, delayMs) {
  if (hub.timer) clearTimeout(hub.timer);
  hub.timer = setTimeout(() => runGroupHub(key, hub), delayMs);
}

async function runGroupHub(key, hub) {
  if (hub.running || !hub.clients.size) return;
  hub.running = true;
  if (hub.timer) { clearTimeout(hub.timer); hub.timer = null; }
  try {
    const res = await buildGroup(key, { includePayload: true });
    hub.isActive = res.isActive;
    hub.lastSig = res.sig;
    hub.lastJson = res.json;
    const frame = `event: tree\ndata: ${res.json}\n\n`;
    for (const c of [...hub.clients]) {
      if (c.closed || c.res.writableEnded || c.res.destroyed) {
        c.stop();
        continue;
      }
      if (c.lastSig !== res.sig) {
        c.lastSig = res.sig;
        c.res.write(frame);
      } else {
        c.res.write(': ping\n\n');
      }
    }
  } catch (e) {
    console.error(e);
  } finally {
    hub.running = false;
    if (hub.clients.size) {
      // 執行中或最近 15 秒內有變動的對話每 1 秒更新，靜態歷史對話退避至 2 秒
      scheduleGroupHub(key, hub, hub.isActive ? 1000 : 2000);
    } else {
      groupStreams.delete(key);
    }
  }
}

function notifyGroupStreams(key = null) {
  if (key) {
    const hub = groupStreams.get(key);
    if (hub && hub.clients.size && !hub.running) scheduleGroupHub(key, hub, 20);
    return;
  }
  for (const [k, hub] of groupStreams) {
    if (hub.clients.size && !hub.running) scheduleGroupHub(k, hub, 50);
  }
}

terminal.onChange(() => { notifyGroupStreams(); });

function streamGroup(req, res, key) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  let hub = groupStreams.get(key);
  if (!hub) {
    hub = { clients: new Set(), timer: null, running: false, lastSig: '', lastJson: '', isActive: true };
    groupStreams.set(key, hub);
  }
  const client = {
    res,
    lastSig: '',
    closed: false,
    stop() {
      if (client.closed) return;
      client.closed = true;
      hub.clients.delete(client);
      if (!hub.clients.size) {
        if (hub.timer) { clearTimeout(hub.timer); hub.timer = null; }
        groupStreams.delete(key);
      }
    },
  };
  hub.clients.add(client);
  req.on('close', client.stop);
  res.on('close', client.stop);
  if (hub.lastSig && hub.lastJson) {
    client.lastSig = hub.lastSig;
    res.write(`event: tree\ndata: ${hub.lastJson}\n\n`);
  }
  if (!hub.running) runGroupHub(key, hub);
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

// 自動休眠的對話活動探針：以 session 檔最後寫入時間判斷是否真的在對話（終端機重繪不算）
terminal.setActivityProbe(async (items) => {
  const out = new Map();
  const list = await listClaudeSessions();
  const byId = new Map(list.map(s => [s.id, s]));
  for (const it of items) {
    const s = byId.get(it.sessionId);
    if (!s) continue;
    try { out.set(it.id, (await fs.promises.stat(s.file)).mtimeMs); } catch { /* ignore */ }
  }
  return out;
});

// 從群組中的某個節點開啟內嵌終端機（支援 Claude 與 Antigravity）
async function openInGroup(key, body) {
  const { source, a, sts } = await buildGroup(key, { includePayload: false });

  if (source === 'agy') {
    if (body.branch) throw Object.assign(new Error('Antigravity 對話暫不支援從歷史節點分岔，請直接接續對話'), { code: 400 });
    const s = sts[0];
    if (!s) throw Object.assign(new Error('找不到這個 Antigravity 對話'), { code: 404 });
    const existing = terminal.findBySession(s.id, true);
    if (existing) return { term: terminal.list().find(t => t.id === existing.id), reused: true, forked: false };
    const srcTurn = a.turns.get(from);
    const srcAnn = annotations.get(from);
    const anchorLabel = ((srcAnn && srcAnn.title) || (srcTurn && srcTurn.text) || a.title || '').replace(/\s+/g, ' ').trim().slice(0, 36);
    const term = terminal.create({
      engine: 'agy',
      sessionId: s.id,
      resume: true,
      cwd: s.launchCwd,
      wslDistro: wsl.detectWslDistroFromPath(s.file),
      groupKey: key,
      label: `接續 · ${(anchorLabel || a.title || '').slice(0, 16)}`,
      anchorTurnId: from,
      anchorLabel,
      mode: 'resume',
      cols: body.cols,
      rows: body.rows,
    });
    return { term, reused: false, forked: false };
  }

  const from = body.from || (a.latest && a.latest.leaf);
  if (!from || !a.turns.has(from)) throw Object.assign(new Error('找不到要接續的節點'), { code: 400 });
  const confirmed = !!body.confirmed;
  if (from === 'root') throw Object.assign(new Error('要從頭開始請用「＋ 新對話」'), { code: 400 });
  const fromTurn = a.turns.get(from);
  if (fromTurn && (fromTurn.kind === 'subagent' || fromTurn.kind === 'diagram' || fromTurn.kind === 'artifact' || fromTurn.kind === 'summary')) {
    throw Object.assign(new Error('此支線節點無法直接分岔或接續，請從上層對話節點操作'), { code: 400 });
  }

  const byRecent = [...sts].sort((x, y) => y.mtimeMs - x.mtimeMs);
  const atLeaf = byRecent.filter(s => s.leaf === from);
  const wantBranch = !!body.branch;
  const auto = !!body.auto;

  if (!wantBranch) {
    for (const s of atLeaf) {
      const existing = terminal.findBySession(s.id, true);
      if (existing) return { term: terminal.list().find(t => t.id === existing.id), reused: true, forked: false };
    }
    if (!auto) {
      for (const s of atLeaf) {
        const hib = terminal.findBySession(s.id, false);
        if (hib && !hib.alive && hib.hibernated) {
          const cold = !confirmed && !(Array.isArray(body.ack) && body.ack.includes('cold')) && coldCheck(s.lastCtx, s.lastCallTs);
          if (cold) return { term: null, reused: false, forked: false, needConfirm: coldMessage(cold, '喚醒續聊') };
          const woke = terminal.restart(hib.id, { resume: true });
          if (woke) return { term: woke, reused: true, woke: true, forked: false };
        }
      }
    }
  }

  const live = await liveElsewhere();
  let target = !wantBranch ? atLeaf.find(s => !live.has(s.id)) : null;
  const reason = !target && !wantBranch && atLeaf.some(s => live.has(s.id)) ? 'external' : (!target ? 'branch' : null);

  // 自動載入（切換對話或點節點）時不自動複製分岔，避免瀏覽歷史或外部開啟的 session 時誤產多餘檔案
  if (auto && !target) {
    return { term: null, reused: false, forked: false, skipped: true, reason };
  }

  // 分岔前的 Token 成本防呆（不強制，使用者確認後可照原意繼續）：
  // 節點後已有壓縮 → 建議改從「對話已壓縮」節點分岔；接近自動壓縮門檻 → 建議先 /compact；冷快取 → 提示重寫成本
  const acked = new Set(Array.isArray(body.ack) ? body.ack.map(String) : []);
  if (body.confirmed) acked.add('all');
  const need = (type) => !acked.has('all') && !acked.has(type);
  const ft = a.turns.get(from) || {};
  const threshold = compactThresholdOf(a.turns);
  if (!target && need('postcompact') && !body.skipPostCompactHint) {
    const post = postCompactTurnOf(a.turns, from);
    if (post) return { term: null, reused: false, forked: false, needConfirm: postCompactMessage(ft.ctx || 0, threshold, post) };
  }
  if (need('cold')) {
    const cold = coldCheck(ft.ctx || 0, ft.lastCallTs);
    if (cold) return { term: null, reused: false, forked: false, needConfirm: coldMessage(cold, target ? '續聊' : '分岔') };
  }
  if (!target && need('precompact') && !postCompactTurnOf(a.turns, from) && (ft.ctx || 0) >= threshold * PRECOMPACT_WARN_RATIO) {
    return { term: null, reused: false, forked: false, needConfirm: precompactMessage(ft.ctx, threshold) };
  }

  let forked = false;
  let cwd = target ? target.launchCwd : '';
  let sessionId = target ? target.id : '';
  let wslDistro = target ? wsl.detectWslDistroFromPath(target.file) : '';

  if (!target) {
    const src = byRecent.find(s => s.records.has(from));
    if (!src) throw Object.assign(new Error('找不到包含這個節點的 session'), { code: 400 });
    const f = await forkSession(src, from, a.turns);
    await getClaudeState(f.file, sts.length + 5);
    invalidateListCaches(key);
    groupAssembleCache.delete(key);
    sessionId = f.id;
    cwd = src.launchCwd;
    wslDistro = wsl.detectWslDistroFromPath(src.file);
    forked = true;
  }

  const srcTurn = a.turns.get(from);
  const srcAnn = annotations.get(from);
  const anchorLabel = ((srcAnn && srcAnn.title) || (srcTurn && srcTurn.text) || a.title || '').replace(/\s+/g, ' ').trim().slice(0, 36);
  const prefix = forked ? '⑂ 分支' : '接續';
  const term = terminal.create({
    engine: 'claude',
    sessionId,
    resume: true,
    cwd,
    wslDistro,
    groupKey: key,
    label: `${prefix} · ${(anchorLabel || a.title || '').slice(0, 16)}`,
    anchorTurnId: from,
    anchorLabel,
    mode: forked ? 'branch' : 'resume',
    cols: body.cols,
    rows: body.rows,
  });
  notifyGroupStreams(key);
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
    const found = await statAgyTranscript(convId);
    if (!found) throw Object.assign(new Error('找不到這個 Antigravity 對話'), { code: 404 });
    if (!AGY_LS_ADDRESS || !AGY_CSRF_TOKEN) {
      throw Object.assign(new Error('Antigravity 原生改名需要連線環境變數（ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN）'), { code: 503 });
    }
    await callAgyService('UpdateConversation', { conversationId: convId, annotations: { title } });
    agyTitleCache.set(convId, title);
    const st = agyStates.get(found.file);
    if (st) st.title = title;
    invalidateListCaches(key);
    titleRev++;
    notifyGroupStreams(key);
    return { key, source: 'agy', title, synced: true };
  }

  const sessions = (await listClaudeSessions({ fresh: true })).filter(s => s.group === key);
  if (!sessions.length) throw Object.assign(new Error('找不到這個 Claude 對話群組'), { code: 404 });
  const byDir = new Map();
  for (const s of sessions) {
    appendClaudeCustomTitle(s.file, s.id, title);
    metaCache.delete(s.file);
    await getClaudeState(s.file, sessions.length + 4);
    const dir = path.dirname(s.file);
    if (!byDir.has(dir)) byDir.set(dir, new Map());
    byDir.get(dir).set(s.id, title);
  }
  for (const [dir, updates] of byDir) syncClaudeSessionsIndex(dir, updates);
  invalidateListCaches(key);
  groupAssembleCache.delete(key);
  titleRev++;
  notifyGroupStreams(key);
  return { key, source: 'claude', title, synced: true, filesUpdated: sessions.length };
}

async function handleAction(req, res, action, key) {
  if (!allowAction(req)) return json(res, 403, { error: 'forbidden' });
  let body;
  try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { error: String(e.message || e) }); }
  try {
    if (action === 'open') return json(res, 200, { ok: true, ...(await openInGroup(key, body)) });
    if (action === 'delete-turn') {
      const turnId = String((body && body.turnId) || '').trim();
      const cleanMeta = body && body.cleanMeta !== undefined ? !!body.cleanMeta : true;
      if (!turnId || !ID_RE.test(turnId)) throw Object.assign(new Error('節點 id 不正確'), { code: 400 });
      if (key.startsWith('agy-')) {
        throw Object.assign(new Error('目前僅支援刪除 Claude Code 對話節點；Antigravity 雲端對話記憶無法從本地截斷'), { code: 400 });
      }
      const { a, sts } = await buildGroup(key, { includePayload: false });
      const pruned = await prune.pruneClaudeTurnSubtree({
        states: sts,
        turns: a.turns,
        turnId,
      });
      // 清除被刪除節點對應的標註、AI 摘要與指向它們的摘要載入連結
      let removedAnnotations = 0;
      let removedSummaries = 0;
      summaries.removeLinksToTurns(pruned.deletedTurnIds);
      annotations.removeConclusionLinksTo(pruned.deletedTurnIds);
      if (cleanMeta) {
        removedAnnotations = annotations.removeNodes(pruned.deletedTurnIds);
        for (const tid of pruned.deletedTurnIds) {
          if (summaries.remove(tid)) removedSummaries++;
        }
      }
      // 同步處理受影響的內嵌終端機：已移除的分岔檔關閉分頁；已改寫的 session 重啟以清除 CLI 記憶體中的舊回合
      const removedSet = new Set(pruned.removedSessions);
      const rewrittenSet = new Set(pruned.rewrittenSessions);
      const closedTerms = [];
      const restartedTerms = [];
      for (const t of terminal.list()) {
        if (!t.sessionId) continue;
        if (removedSet.has(t.sessionId)) {
          if (terminal.close(t.id)) closedTerms.push(t.id);
        } else if (rewrittenSet.has(t.sessionId) && t.alive) {
          if (terminal.restart(t.id, { resume: true, force: true, reason: '已刪除節點，重新載入對話記憶' })) {
            restartedTerms.push(t.id);
          }
        }
      }
      for (const f of pruned.affectedFiles) {
        claudeStates.delete(f);
        metaCache.delete(f);
      }
      groupAssembleCache.delete(key);
      groupPayloadCache.clear();
      invalidateListCaches(key);
      notifyGroupStreams();
      return json(res, 200, {
        ok: true,
        deletedTurnIds: pruned.deletedTurnIds,
        parentTurnId: pruned.parentTurnId,
        removedSessions: pruned.removedSessions,
        rewrittenSessions: pruned.rewrittenSessions,
        closedTerms,
        restartedTerms,
        removedAnnotations,
        removedSummaries,
      });
    }
    if (action === 'rename') return json(res, 200, { ok: true, ...(await renameGroup(key, body)) });
    if (action === 'summarize') {
      const turnId = String((body && body.turnId) || '').trim();
      const customPrompt = String((body && body.customPrompt) || '').trim();
      const { source, a, sts } = await buildGroup(key, { includePayload: false });
      const target = a.turns.get(turnId);
      if (!target) throw Object.assign(new Error('找不到要摘要的對話節點'), { code: 404 });
      if (target.kind === 'root' || target.kind === 'diagram' || target.kind === 'artifact' || target.kind === 'summary') {
        throw Object.assign(new Error('只能對對話回合節點生成 AI 摘要'), { code: 400 });
      }
      const detail = turnDetail(a.turns, turnId);
      const scope = (body && body.scope === 'turn') ? 'turn' : 'branch';
      // a.turns 為內部 Map 不含 forkedBranch，需從輸出用的 a.out 補上，才能與畫布的分支起點判定一致
      const forkedIds = new Set((a.out || []).filter(t => t && t.forkedBranch).map(t => t.id));
      const branchIds = scope === 'branch' ? summaries.collectBranchTurnIds(a.turns, turnId, { forkedIds }) : [turnId];
      const branchDetails = branchIds.length > 1
        ? branchIds.map(bid => turnDetail(a.turns, bid, { includeChildren: false })).filter(Boolean)
        : null;
      const latestSt = (a && a.latest) || (sts && sts[0]) || null;
      const cwd = (latestSt && latestSt.launchCwd) || '';
      const wslDistro = (latestSt && latestSt.file) ? wsl.detectWslDistroFromPath(latestSt.file) : '';
      const summary = await summaries.generate({
        parentTurnId: turnId,
        groupKey: key,
        source,
        detail,
        branchDetails,
        customPrompt,
        cwd,
        wslDistro,
        onStateChange: () => {
          groupPayloadCache.delete(key);
          notifyGroupStreams(key);
        },
      });
      return json(res, 200, { ok: true, summary, scope, turnCount: branchDetails ? branchDetails.length : 1 });
    }
    if (action === 'summary') {
      const turnId = String((body && body.turnId) || '').trim();
      if (!turnId) throw Object.assign(new Error('未指定目標節點'), { code: 400 });
      if (body && body.delete) {
        const removed = summaries.remove(turnId);
        groupPayloadCache.delete(key);
        notifyGroupStreams(key);
        return json(res, 200, { ok: true, removed });
      }
      if (body && (body.link || body.unlink)) {
        const targetId = String(body.link || body.unlink || '').trim();
        const { a } = await buildGroup(key, { includePayload: false });
        const tgt = a.turns.get(targetId);
        if (!tgt || tgt.kind === 'root' || tgt.kind === 'summary' || tgt.kind === 'diagram' || tgt.kind === 'artifact' || tgt.kind === 'subagent') {
          throw Object.assign(new Error('只能把摘要載入到對話回合節點'), { code: 400 });
        }
        const out = summaries.setLink(turnId, targetId, { unlink: !body.link });
        groupPayloadCache.delete(key);
        notifyGroupStreams(key);
        return json(res, 200, { ok: true, changed: out.changed, summary: out.rec });
      }
      const source = key.startsWith('agy-') ? 'agy' : 'claude';
      const summary = summaries.setManual(turnId, body || {}, { groupKey: key, source });
      groupPayloadCache.delete(key);
      notifyGroupStreams(key);
      return json(res, 200, { ok: true, summary });
    }
    if (action === 'conclusion') {
      // 結論抽屜：{ turnId, on } 放進／移出；{ turnId, link | unlink } 建立／解除載入連結（僅限一般對話節點來源）
      const turnId = String((body && body.turnId) || '').trim();
      if (!turnId || !ID_RE.test(turnId)) throw Object.assign(new Error('節點 id 不正確'), { code: 400 });
      const { a } = await buildGroup(key, { includePayload: false });
      const out = Array.isArray(a.out) ? a.out : [];
      const byId = new Map(out.map(t => [t.id, t]));
      const isConv = (t) => !!(t && (t.kind === 'prompt' || t.kind === 'command' || t.kind === 'compact'));
      const src = byId.get(turnId);
      if (!src || !(isConv(src) || src.kind === 'summary')) {
        throw Object.assign(new Error('只有對話節點或 AI 摘要節點可以放進結論抽屜'), { code: 400 });
      }
      let payload;
      if (body && (body.link || body.unlink)) {
        if (src.kind === 'summary') throw Object.assign(new Error('AI 摘要節點請使用摘要載入連結'), { code: 400 });
        const targetId = String(body.link || body.unlink || '').trim();
        if (body.link && !isConv(byId.get(targetId))) throw Object.assign(new Error('只能把結論載入到對話回合節點'), { code: 400 });
        const r = annotations.setConclusionLink(turnId, targetId, { unlink: !body.link });
        payload = { ok: true, changed: r.changed, ann: r.ann };
      } else {
        payload = { ok: true, ann: annotations.setConclusion(turnId, !!(body && body.on), key) };
      }
      groupPayloadCache.delete(key);
      notifyGroupStreams(key);
      return json(res, 200, payload);
    }
    if (action === 'skill') {
      // 技能套用：{ turnId, skill, unlink? }，存在目標對話節點的標註上（見 docs/skills-design.md）
      const turnId = String((body && body.turnId) || '').trim();
      if (!turnId || !ID_RE.test(turnId)) throw Object.assign(new Error('節點 id 不正確'), { code: 400 });
      const name = String((body && body.skill) || '').trim();
      const unlink = !!(body && body.unlink);
      const { a } = await buildGroup(key, { includePayload: false });
      const t = (Array.isArray(a.out) ? a.out : []).find(x => x.id === turnId);
      if (!t || !(t.kind === 'prompt' || t.kind === 'command' || t.kind === 'compact')) {
        throw Object.assign(new Error('只能把技能套用到對話回合節點'), { code: 400 });
      }
      // 解除時不要求 skill 仍存在（可能已被刪除或改名）
      if (!unlink && !skills.get(name)) throw Object.assign(new Error(`找不到技能「${name}」`), { code: 404 });
      const r = annotations.setSkillLink(turnId, name, { unlink, groupKey: key });
      groupPayloadCache.delete(key);
      notifyGroupStreams(key);
      return json(res, 200, { ok: true, changed: r.changed, ann: r.ann });
    }
    if (action === 'agy-skill-link') {
      // 使用者在畫面上確認後才會呼叫；寫入前備份 agy 的 skills.json
      return json(res, 200, { ok: true, ...agySkills.setLinked(!!(body && body.link)) });
    }
    if (action === 'skill-draft' || action === 'skill-create' || action === 'skill-update') {
      // 「存成技能」：draft＝以 AI 起草 SKILL.md（帶 updateName 時為修訂既有技能）；
      // create＝確認後新建；update＝確認後更新既有個人技能（見 docs/skills-design.md 第二、三階段）
      const ctx = await skillBranchContext(key, body || {});
      const updateName = String((body && body.updateName) || '').trim();
      let existing = null;
      if (updateName) {
        existing = skills.get(updateName);
        if (!existing || !skills.list().some(s => s.name === updateName)) throw Object.assign(new Error(`找不到個人技能「${updateName}」`), { code: 404 });
      }
      if (action === 'skill-draft') {
        const draftSamples = ctx.arts.filter(t => t.checked)
          .map(t => ({ as: t.as, type: t.type, preview: skillDraft.readSamplePreview(t.filePath) }))
          .filter(s => s.preview != null);
        const hint = String((body && body.hint) || '');
        const prompt = existing
          ? skillDraft.buildUpdatePrompt({ details: ctx.details, hint, samples: draftSamples, existing })
          : skillDraft.buildDraftPrompt({ details: ctx.details, hint, samples: draftSamples, existingNames: skills.list().map(s => s.name) });
        const mock = process.env.SESSION_MIND_SUMMARY_MOCK === '1';
        const out = mock
          ? (existing ? skillDraft.mockUpdateDraft({ existing, hint }) : skillDraft.mockDraft({ hint, samples: draftSamples }))
          : await summaries.spawnStructuredCli({
            source: ctx.source, prompt, cwd: ctx.cwd, wslDistro: ctx.wslDistro,
            schema: existing ? skillDraft.DRAFT_UPDATE_SCHEMA : skillDraft.DRAFT_JSON_SCHEMA,
            parse: (stdout) => (existing
              ? skillDraft.parseUpdateOutput(stdout, summaries.tryParseJsonObject)
              : skillDraft.parseDraftOutput(stdout, summaries.tryParseJsonObject)),
            label: existing ? '技能修訂' : '技能起草', model: skillDraft.DRAFT_MODEL, timeoutMs: skillDraft.DRAFT_TIMEOUT_MS,
          });
        if (existing) out.data.name = existing.name; // 更新模式名稱固定
        return json(res, 200, {
          ok: true,
          turnId: ctx.turnId,
          turnCount: ctx.details.length,
          update: existing ? {
            name: existing.name, description: existing.description, argumentHint: existing.argumentHint,
            manualOnly: !existing.modelInvocable, body: existing.body,
          } : null,
          draft: out.data,
          samples: ctx.arts.map(({ filePath, ...rest }) => rest),
          replyAvailable: !!skillDraft.finalReplyText(ctx.targetDetail),
          locations: { personal: skills.personalDir(), project: ctx.projectRoot },
          model: ctx.source === 'claude' ? skillDraft.DRAFT_MODEL : 'agy',
        });
      }
      const wanted = new Set((Array.isArray(body && body.sampleIds) ? body.sampleIds : []).map(String));
      if (action === 'skill-update') {
        if (!existing) throw Object.assign(new Error('未指定要更新的技能'), { code: 400 });
        const updated = skillDraft.updateSkill({
          name: existing.name,
          description: String((body && body.description) || ''),
          argumentHint: String((body && body.argumentHint) || '').trim().slice(0, skillDraft.LIMITS.argumentHint),
          manualOnly: !!(body && body.manualOnly),
          body: String((body && body.body) || ''),
          samples: ctx.arts.filter(t => wanted.has(t.id)).map(t => ({ filePath: t.filePath, as: t.as })),
          replyText: body && body.includeReply ? skillDraft.finalReplyText(ctx.targetDetail) : '',
          personalRoot: skills.personalDir(),
          source: { groupKey: key, turnId: ctx.turnId, location: 'personal' },
        });
        return json(res, 200, { ok: true, location: 'personal', updated: true, ...updated });
      }
      const location = body && body.location === 'project' ? 'project' : 'personal';
      if (location === 'project' && !ctx.projectRoot) throw Object.assign(new Error('找不到這個對話的專案目錄（WSL 或未知目錄的對話請存到個人技能）'), { code: 400 });
      const created = skillDraft.createSkill({
        name: String((body && body.name) || '').trim(),
        description: String((body && body.description) || ''),
        argumentHint: String((body && body.argumentHint) || '').trim().slice(0, skillDraft.LIMITS.argumentHint),
        manualOnly: !!(body && body.manualOnly),
        body: String((body && body.body) || ''),
        samples: ctx.arts.filter(t => wanted.has(t.id)).map(t => ({ filePath: t.filePath, as: t.as })),
        replyText: body && body.includeReply ? skillDraft.finalReplyText(ctx.targetDetail) : '',
        rootDir: location === 'project' ? ctx.projectRoot : skills.personalDir(),
        source: { groupKey: key, turnId: ctx.turnId, location },
      });
      return json(res, 200, { ok: true, location, ...created });
    }
    if (action === 'group-meta') {
      const overrideNative = body && body.archived === false && key.startsWith('agy-') && agyArchivedSet.has(key.slice(4));
      const meta = annotations.setGroup(key, { ...(body || {}), overrideNative });
      return json(res, 200, { ok: true, key, meta });
    }
    if (action === 'groups-batch') {
      const patch = {};
      if (typeof body.pinned === 'boolean') patch.pinned = body.pinned;
      if (typeof body.archived === 'boolean') {
        patch.archived = body.archived;
        if (body.archived === false) patch.overrideNative = true;
      }
      const result = annotations.setGroupsBatch(body.keys, patch);
      return json(res, 200, { ok: true, ...result });
    }
    if (action === 'annotate-pin') {
      const ann = annotations.setPinned(String(body.id || ''), body.pinned === true, body.groupKey);
      notifyGroupStreams();
      return json(res, 200, { ok: true, ann });
    }
    if (action === 'annotate') {
      const ann = annotations.set(String(body.id || ''), body);
      notifyGroupStreams();
      return json(res, 200, { ok: true, ann });
    }
    if (action === 'term-new') {
      const engine = terminal.normalizeEngine(body.engine);
      let cwd = String(body.cwd || '').trim() || os.homedir();
      if (process.platform === 'win32' && cwd.startsWith('/mnt/')) {
        const converted = wsl.wslToWinPath(cwd);
        if (converted) cwd = converted;
      }
      try {
        if (!(await fs.promises.stat(cwd)).isDirectory()) return json(res, 400, { error: '工作目錄不存在' });
      } catch {
        return json(res, 400, { error: '工作目錄不存在' });
      }
      const sessionId = engine === 'claude' ? crypto.randomUUID() : null;
      const base = path.basename(cwd) || cwd;
      const label = engine === 'agy'
        ? `＋ agy · ${base}`
        : (engine === 'shell' ? base : `＋ ${base}`);
      const term = terminal.create({
        engine,
        sessionId,
        resume: false,
        cwd,
        groupKey: null,
        label,
        cols: body.cols,
        rows: body.rows,
      });
      if (engine === 'shell' || engine === 'agy') {
        const liveTerm = terminal.get(term.id);
        if (liveTerm) {
          const [claudeExisting, agyExisting] = await Promise.all([
            engine === 'shell' ? listClaudeSessions() : Promise.resolve([]),
            listAgySessions(),
          ]);
          if (engine === 'shell') liveTerm._knownClaude = new Set(claudeExisting.map(s => s.id));
          liveTerm._knownAgy = new Set(agyExisting.map(s => s.id));
        }
      }
      return json(res, 200, { ok: true, term, engine, sessionId, startedAt: Date.now() });
    }
    if (action === 'term-close') {
      return json(res, 200, { ok: terminal.close(key) });
    }
    if (action === 'term-close-idle') {
      const keepActiveId = typeof body.keepActiveId === 'string' ? body.keepActiveId.trim() : '';
      const includeOthers = !!body.includeOthers;
      const minIdleMs = Number.isFinite(Number(body.minIdleMs)) && Number(body.minIdleMs) >= 0
        ? Number(body.minIdleMs)
        : terminal.IDLE_WARN_MS;
      const engines = Array.isArray(body.engines) && body.engines.length
        ? body.engines.map(e => terminal.normalizeEngine(e))
        : ['claude'];
      const resIdle = terminal.closeIdle({ minIdleMs, keepActiveId, includeOthers, engines });
      return json(res, 200, { ok: true, ...resIdle });
    }
    if (action === 'term-auto-hibernate') {
      const patch = {};
      if (body.enabled !== undefined) patch.enabled = !!body.enabled;
      if (body.ms !== undefined && Number.isFinite(Number(body.ms))) patch.ms = Number(body.ms);
      const cfg = terminal.setAutoHibernate(patch);
      return json(res, 200, { ok: true, ...cfg });
    }
    if (action === 'term-restart') {
      const t = terminal.get(key);
      if (!t) return json(res, 404, { error: '找不到這個終端機分頁' });
      const claudeSess = t.engine === 'claude' ? (await listClaudeSessions()).find(s => s.id === t.sessionId) : null;
      const hasFile = t.engine === 'shell'
        ? false
        : (t.engine === 'agy'
          ? !!(t.sessionId && (await statAgyTranscript(t.sessionId)))
          : !!claudeSess);
      if (claudeSess && !(body && body.confirmed)) {
        try {
          const st = await getClaudeState(claudeSess.file);
          const cold = st && coldCheck(st.lastCtx, st.lastCallTs);
          if (cold) return json(res, 200, { ok: true, term: null, needConfirm: coldMessage(cold, t.hibernated ? '喚醒續聊' : '重新啟動續聊') });
        } catch { /* 讀不到就不提示 */ }
      }
      return json(res, 200, { ok: true, term: terminal.restart(key, { resume: hasFile }) });
    }
  } catch (e) {
    return json(res, e.code || 500, { error: String(e.message || e) });
  }
  return json(res, 404, { error: 'unknown action' });
}

function sendJsonWithEtag(req, res, etag, obj) {
  const tag = `"${etag}"`;
  if (req.headers['if-none-match'] === tag) {
    res.writeHead(304, { ETag: tag, 'Cache-Control': 'no-cache' });
    return res.end();
  }
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', ETag: tag });
  res.end(JSON.stringify(obj));
}

async function findClaudeSessionDirect(id) {
  const t = terminal.findBySession(id, false);
  if (!t || !t.cwd) return null;
  return findClaudeSessionInCwd(id, t.cwd);
}

async function findClaudeSessionInCwd(id, cwd) {
  if (!id || !cwd) return null;
  const t = { cwd };
  const roots = await getClaudeRoots();
  const winSlug = slug(t.cwd);
  const wslCwd = wsl.winToWslPath(t.cwd);
  const wslSlug = wslCwd ? slug(wslCwd) : '';
  for (const r of roots) {
    const project = r.wslDistro ? (wslSlug || winSlug) : winSlug;
    if (!project) continue;
    const file = path.join(r.root, project, `${id}.jsonl`);
    let st;
    try { st = await fs.promises.stat(file); } catch { continue; }
    if (!st || st.size === 0) continue;
    const meta = await claudeSessionMeta(file, st);
    return {
      source: 'claude', project, id, file, mtime: st.mtimeMs, size: st.size,
      wslDistro: r.wslDistro || '',
      customTitle: meta.customTitle || '',
      title: meta.title || meta.firstPrompt || '(無標題)', cwd: meta.cwd,
      group: meta.root ? `g-${meta.root}` : `s-${id}`,
    };
  }
  return null;
}

// 內嵌 Claude 終端機內執行 /clear（或 /resume 切換）後，Claude Code 會改寫新的 sessionId 與 jsonl，
// 但終端機仍綁著舊 session / 群組，畫布因此抓不到新節點。這裡比對 ~/.claude/sessions/<pid>.json 重新綁定。
// 本機：先比 pid，再以「cwd 相同 + 程序啟動時間相近」補判（經由 cmd.exe 啟動 claude.cmd 時 pid 不同）。
// WSL：Linux pid 無法由 Windows 比對或判斷存活，只用 cwd + 啟動時間（放寬到 60 秒容忍 VM 時鐘偏移）。
function normRebindCwd(p, isWsl) {
  let v = String(p || '').trim();
  if (isWsl && /^[A-Za-z]:[\\/]/.test(v)) v = wsl.winToWslPath(v) || v;
  v = v.replace(/[\\/]+$/, '');
  return isWsl ? v : v.toLowerCase();
}

function pickRebindCandidate(t, entries, ownedByOthers) {
  if (entries.some(j => j.sessionId === t.sessionId)) return null; // 仍是原 session，無需處理
  const isWsl = !!t.wslDistro;
  const tol = isWsl ? 60_000 : 20_000;
  const cwd = normRebindCwd(t.cwd, isWsl);
  const cands = entries.filter(j => {
    if (!j.sessionId || ownedByOthers.has(j.sessionId)) return false;
    if (!isWsl && t.pid && j.pid === t.pid) return true;
    return normRebindCwd(j.cwd, isWsl) === cwd && Math.abs(Number(j.startedAt || 0) - Number(t.startedAt || 0)) < tol;
  });
  if (!isWsl) {
    const byPid = cands.filter(j => t.pid && j.pid === t.pid);
    if (byPid.length === 1) return byPid[0];
  }
  return cands.length === 1 ? cands[0] : null;
}

async function readLiveSessionEntries(dir, { checkPid }) {
  let files = [];
  try { files = (await fs.promises.readdir(dir)).filter(f => /^\d+\.json$/.test(f)); } catch { return []; }
  const entries = [];
  await mapLimit(files, 16, async (f) => {
    try {
      const j = JSON.parse(await fs.promises.readFile(path.join(dir, f), 'utf8'));
      if (j && j.sessionId && j.pid && (!checkPid || pidAlive(j.pid))) entries.push(j);
    } catch { /* 寫入中或格式錯誤，下次再試 */ }
  });
  return entries;
}

let rebindInFlight = false;
async function syncClearedClaudeSessions() {
  if (rebindInFlight) return;
  const terms = terminal.list().filter(t => t.alive && t.engine === 'claude' && t.sessionId);
  if (!terms.length) return;
  rebindInFlight = true;
  try {
    // 依來源分組讀取 sessions 目錄：'' 為本機，其餘為 WSL 發行版名稱（同發行版可能有多個使用者 home）
    const byDistro = new Map();
    const needDistros = new Set(terms.map(t => t.wslDistro || ''));
    if (needDistros.has('')) byDistro.set('', await readLiveSessionEntries(LIVE_DIR, { checkPid: true }));
    const wslNeeded = [...needDistros].filter(Boolean);
    if (wslNeeded.length) {
      const roots = (await getClaudeRoots()).filter(r => r.wslDistro && needDistros.has(r.wslDistro));
      for (const r of roots) {
        const list = await readLiveSessionEntries(path.join(path.dirname(r.root), 'sessions'), { checkPid: false });
        byDistro.set(r.wslDistro, (byDistro.get(r.wslDistro) || []).concat(list));
      }
    }
    for (const summary of terms) {
      const t = terminal.get(summary.id);
      if (!t || !t.alive || !t.sessionId) continue;
      const entries = byDistro.get(t.wslDistro || '') || [];
      if (!entries.length) continue;
      const ownedByOthers = new Set(terms.filter(x => x.id !== t.id).map(x => x.sessionId));
      const j = pickRebindCandidate(t, entries, ownedByOthers);
      if (!j) continue;
      const s = await findClaudeSessionInCwd(j.sessionId, t.cwd);
      if (!s || !s.group.startsWith('g-')) continue; // 新 session 尚未產生第一則提問，下次再綁
      const prevGroup = t.groupKey;
      t.sessionId = j.sessionId;
      invalidateListCaches(s.group);
      if (prevGroup) invalidateListCaches(prevGroup);
      terminal.updateMeta(t.id, { groupKey: s.group, label: `S1 · ${(s.title || '').slice(0, 18)}` });
    }
  } finally { rebindInFlight = false; }
}
setInterval(() => { syncClearedClaudeSessions().catch(() => {}); }, 2000).unref();

// 僅檢查不在 knownIds / ownedIds 中的新建 agy 對話目錄，避免每 1.5 秒輪詢時重掃全部歷史對話與呼叫 wsl.exe
async function findNewAgySession({ minMtime = 0, knownIds = null, ownedIds = null } = {}) {
  const brainDirs = await getAgyBrainDirs();
  const candidates = [];
  for (const { brainDir, wslDistro } of brainDirs) {
    let ents = [];
    try { ents = await fs.promises.readdir(brainDir, { withFileTypes: true }); } catch { continue; }
    for (const d of ents) {
      if (!d.isDirectory() || !ID_RE.test(d.name)) continue;
      if (knownIds && knownIds.has(d.name)) continue;
      if (ownedIds && ownedIds.has(d.name)) continue;
      if (summaries.isInternalAgyConversation(d.name)) continue;
      candidates.push({ brainDir, name: d.name, wslDistro: wslDistro || '' });
    }
  }
  let best = null;
  await mapLimit(candidates, 16, async ({ brainDir, name, wslDistro }) => {
    const found = await statAgyTranscriptInDir(brainDir, name);
    if (!found || found.st.size === 0 || found.st.mtimeMs < minMtime) return;
    const meta = await agySessionMeta(found.file, found.st);
    if (!meta.hasUserInput || meta.isInternal || summaries.isInternalAgyConversation(name)) return;
    if (!best || found.st.mtimeMs > best.mtime) {
      best = {
        source: 'agy',
        id: name,
        group: `agy-${name}`,
        title: agyTitleCache.get(name) || meta.title || '(Antigravity 對話)',
        mtime: found.st.mtimeMs,
        wslDistro,
      };
    }
  });
  return best;
}

async function findNewSessionForShell(termId, since) {
  const t = termId ? terminal.get(termId) : null;
  if (!t) return null;
  const owned = terminal.ownSessionIds();
  const knownClaude = t._knownClaude || new Set();
  const knownAgy = t._knownAgy || new Set();
  // 預留 60 秒時鐘誤差容忍，避免 WSL2 VM 與 Windows 主機時鐘微幅偏移造成新建紀錄檔被過濾
  const minMtime = since - 60_000;
  let best = null;

  // 優先 O(1) 直查 shell 初始工作目錄對應的本機與 WSL Claude 專案目錄
  if (t.cwd) {
    const roots = await getClaudeRoots();
    const winSlug = slug(t.cwd);
    const wslCwd = wsl.winToWslPath(t.cwd);
    const wslSlug = wslCwd ? slug(wslCwd) : '';
    for (const r of roots) {
      const project = r.wslDistro ? (wslSlug || winSlug) : winSlug;
      if (!project) continue;
      const dir = path.join(r.root, project);
      const files = await listClaudeProjectFiles(dir);
      for (const f of files) {
        if (f.startsWith('agent-')) continue;
        const id = f.slice(0, -6);
        if (knownClaude.has(id) || owned.has(id)) continue;
        const file = path.join(dir, f);
        let st;
        try { st = await fs.promises.stat(file); } catch { continue; }
        if (!st || st.size === 0 || st.mtimeMs < minMtime) continue;
        const meta = await claudeSessionMeta(file, st);
        if (!meta.root) continue;
        if (!best || st.mtimeMs > best.mtime) {
          best = {
            source: 'claude',
            id,
            group: `g-${meta.root}`,
            title: meta.title || meta.firstPrompt || '(無標題)',
            mtime: st.mtimeMs,
          };
        }
      }
    }
  }

  // 若使用者在 shell / WSL 內 cd 到其他目錄（或剛喚醒未啟動的 WSL 發行版）才啟動 claude，透過節流全盤掃描補捉
  if (!best && (Date.now() - lastFindFallbackScanAt > 3000)) {
    lastFindFallbackScanAt = Date.now();
    const recentClaude = (await listClaudeSessions({ fresh: true }))
      .filter(s => s.mtime >= minMtime && s.group.startsWith('g-') && !knownClaude.has(s.id) && !owned.has(s.id))
      .sort((a, b) => b.mtime - a.mtime)[0];
    if (recentClaude) best = recentClaude;
  }

  // 僅針對不在 knownAgy 清單中的新目錄檢查是否在 shell / WSL 內手動啟動 agy
  const recentAgy = await findNewAgySession({ minMtime, knownIds: knownAgy, ownedIds: owned });
  if (recentAgy && (!best || recentAgy.mtime > best.mtime)) {
    best = recentAgy;
  }

  if (best) {
    invalidateListCaches(best.group);
    if (!t.groupKey) {
      t.sessionId = best.id;
      terminal.updateMeta(termId, {
        groupKey: best.group,
        label: (best.title || '').slice(0, 20) || t.label,
      });
    }
  }
  return best;
}

let lastFindFallbackScanAt = 0;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (p === '/api/health') return json(res, 200, { ok: true, pid: process.pid, build: BUILD_STAMP });
    if (p === '/api/shutdown') {
      if (!allowAction(req)) return json(res, 403, { error: 'forbidden' });
      json(res, 200, { ok: true, pid: process.pid });
      setImmediate(shutdown);
      return;
    }
    if (p === '/api/skills') {
      if (!isLocalOrigin(req, false)) return json(res, 403, { error: 'forbidden' });
      // 附上技能來源（由「存成技能」建立者），供技能卡跳回原節點
      return json(res, 200, {
        dir: skills.personalDir(),
        skills: skills.list().map(s => ({ ...s, source: skillDraft.sourceOf(s.name) })),
        agy: agySkills.status(),
      });
    }
    if (p === '/api/skills/agy-link') return await handleAction(req, res, 'agy-skill-link');
    if (p === '/api/skills/content') {
      // agy 尚未連結 skill 目錄時，接續會把 SKILL.md 本文嵌入貼上的文字
      if (!isLocalOrigin(req, false)) return json(res, 403, { error: 'forbidden' });
      const s = skills.get(url.searchParams.get('name') || '');
      if (!s) return json(res, 404, { error: 'skill not found' });
      return json(res, 200, { name: s.name, description: s.description, hasFiles: s.hasFiles, body: s.body });
    }
    if (p === '/api/groups') {
      const src = url.searchParams.get('source') || '';
      const valid = (src === 'claude' || src === 'agy') ? src : '';
      const all = await listGroups(valid);
      const active = all.filter(g => !g.archived);
      const archived = all.filter(g => g.archived);
      const list = active.concat(archived).slice(0, 500);
      const sig = crypto.createHash('sha1').update(
        `${valid}|${titleRev}|${termRev}|${annotations.rev()}|` + list.map(g =>
          `${g.key}:${g.mtime}:${g.sessions.length}:${g.title}:${g.pinned ? 1 : 0}${g.archived ? 1 : 0}${g.live ? 1 : 0}${g.busy ? 1 : 0}${g.hasAnnotations ? 1 : 0}`
        ).join('\n')
      ).digest('base64url');
      return sendJsonWithEtag(req, res, sig, list);
    }
    if (p === '/api/groups/batch') return await handleAction(req, res, 'groups-batch');
    if (p === '/api/terminals') {
      const list = terminal.list();
      const hib = terminal.getAutoHibernateConfig();
      const rawSig = `${termRev}|${hib.enabled ? 1 : 0}:${hib.ms}|` + list.map(t => `${t.id}:${t.alive ? 1 : 0}:${t.hibernated ? 1 : 0}:${t.busy ? 1 : 0}:${t.groupKey || ''}:${t.label}:${Math.floor((t.lastActivityAt || 0) / 60000)}`).join('|');
      const sig = crypto.createHash('sha1').update(rawSig).digest('base64url');
      return sendJsonWithEtag(req, res, sig, list);
    }
    if (VENDOR[p]) return serveFile(res, VENDOR[p].file, VENDOR[p].type);
    if (p === '/api/annotate') return await handleAction(req, res, 'annotate');
    if (p === '/api/annotate-pin') return await handleAction(req, res, 'annotate-pin');
    if (p === '/api/terminals/new') return await handleAction(req, res, 'term-new');
    if (p === '/api/terminals/close-idle') return await handleAction(req, res, 'term-close-idle');
    if (p === '/api/terminals/auto-hibernate') return await handleAction(req, res, 'term-auto-hibernate');
    if (p === '/api/tags') return json(res, 200, annotations.allTags());
    if (p === '/api/find') { // 由 session id（Claude）或啟動時間（agy / shell）找新建立的群組
      const id = url.searchParams.get('session');
      if (id) {
        // 優先 O(1) 直查已知終端機 cwd 對應的目標檔案，避免每 1.5 秒全盤掃描所有專案
        let s = await findClaudeSessionDirect(id);
        if (!s && (Date.now() - lastFindFallbackScanAt > 3000)) {
          lastFindFallbackScanAt = Date.now();
          s = (await listClaudeSessions({ fresh: true })).find(x => x.id === id) || null;
        }
        const ready = s && (s.group.startsWith('g-') || url.searchParams.get('any') === '1');
        if (ready) {
          invalidateListCaches(s.group);
          const t = terminal.findBySession(id, false);
          if (t && !t.groupKey) terminal.updateMeta(t.id, { groupKey: s.group, label: `S1 · ${(s.title || '').slice(0, 18)}` });
          return json(res, 200, { group: s.group });
        }
        return json(res, 404, { error: 'not yet' });
      }
      const since = Number(url.searchParams.get('agySince') || 0);
      const termId = url.searchParams.get('termId') || '';
      if (since > 0) {
        const t = termId ? terminal.get(termId) : null;
        const recent = await findNewAgySession({
          minMtime: since,
          knownIds: (t && t._knownAgy) || null,
          ownedIds: terminal.ownSessionIds(),
        });
        if (recent) {
          invalidateListCaches(recent.group);
          if (t && !t.groupKey) {
            t.sessionId = recent.id;
            terminal.updateMeta(termId, { groupKey: recent.group, label: `agy · ${(recent.title || '').slice(0, 18)}` });
          }
          return json(res, 200, { group: recent.group });
        }
      }
      const shellSince = Number(url.searchParams.get('shellSince') || 0);
      if (shellSince > 0 && termId) {
        const found = await findNewSessionForShell(termId, shellSince);
        if (found) return json(res, 200, { group: found.group, source: found.source });
      }
      return json(res, 404, { error: 'not yet' });
    }
    const tm = p.match(/^\/api\/terminals\/([^/]+)\/(close|restart)$/);
    if (tm) {
      const id = decodeURIComponent(tm[1]);
      if (!ID_RE.test(id)) return json(res, 400, { error: 'bad id' });
      return await handleAction(req, res, `term-${tm[2]}`, id);
    }
    const m = p.match(/^\/api\/group\/([^/]+)\/(stream|turn|open|rename|export|meta|diagram|artifact|summarize|summary|conclusion|skill|skill-draft|skill-create|skill-update|delete-turn)$/);
    if (m) {
      const key = decodeURIComponent(m[1]);
      if (!ID_RE.test(key)) return json(res, 400, { error: 'bad key' });
      if (m[2] === 'open') return await handleAction(req, res, 'open', key);
      if (m[2] === 'delete-turn') return await handleAction(req, res, 'delete-turn', key);
      if (m[2] === 'rename') return await handleAction(req, res, 'rename', key);
      if (m[2] === 'meta') return await handleAction(req, res, 'group-meta', key);
      if (m[2] === 'summarize') return await handleAction(req, res, 'summarize', key);
      if (m[2] === 'summary') return await handleAction(req, res, 'summary', key);
      if (m[2] === 'conclusion') return await handleAction(req, res, 'conclusion', key);
      if (m[2] === 'skill') return await handleAction(req, res, 'skill', key);
      if (m[2] === 'skill-draft') return await handleAction(req, res, 'skill-draft', key);
      if (m[2] === 'skill-create') return await handleAction(req, res, 'skill-create', key);
      if (m[2] === 'skill-update') return await handleAction(req, res, 'skill-update', key);
      if (m[2] === 'stream') return streamGroup(req, res, key);
      if (m[2] === 'artifact') {
        if (!isLocalOrigin(req, false)) return json(res, 403, { error: 'forbidden' });
        const artId = url.searchParams.get('id') || '';
        const mode = url.searchParams.get('mode') || 'embed';
        if (!artId || !ID_RE.test(artId)) return json(res, 400, { error: 'bad artifact id' });
        const { a } = await buildGroup(key, { includePayload: false });
        const node = a.turns.get(artId);
        if (!node || node.kind !== 'artifact' || !node.filePath) {
          return json(res, 404, { error: 'artifact not found' });
        }
        let st;
        try { st = await fs.promises.stat(node.filePath); } catch {
          return json(res, 404, { error: 'artifact file missing' });
        }
        if (!st.isFile() || !/\.(?:html?|md|markdown)$/i.test(node.filePath) || st.size > artifacts.MAX_ARTIFACT_BYTES) {
          return json(res, 404, { error: 'invalid artifact file' });
        }
        const rawText = await fs.promises.readFile(node.filePath, 'utf8');
        if (mode === 'raw' || mode === 'text') {
          res.writeHead(200, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          return res.end(rawText);
        }
        if (node.artifactType === 'md') {
          return json(res, 200, {
            id: node.id,
            title: node.text,
            artifactType: 'md',
            displayPath: node.displayPath || '',
            filePath: node.filePath,
            mtimeMs: st.mtimeMs,
            size: st.size,
            content: rawText,
          });
        }
        if (mode === 'open') {
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          return res.end(rawText);
        }
        const embedHtml = artifacts.prepareArtifactEmbedHtml(rawText);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': 'sandbox allow-popups',
        });
        return res.end(embedHtml);
      }
      if (m[2] === 'diagram') {
        if (!isLocalOrigin(req, false)) return json(res, 403, { error: 'forbidden' });
        const diagId = url.searchParams.get('id') || '';
        const mode = url.searchParams.get('mode') || 'embed';
        const theme = url.searchParams.get('theme') || '';
        if (!diagId || !ID_RE.test(diagId)) return json(res, 400, { error: 'bad diagram id' });
        const { a } = await buildGroup(key, { includePayload: false });
        const node = a.turns.get(diagId);
        if (!node || node.kind !== 'diagram' || !node.filePath) {
          return json(res, 404, { error: 'diagram not found' });
        }
        let st;
        try { st = await fs.promises.stat(node.filePath); } catch {
          return json(res, 404, { error: 'diagram file missing' });
        }
        if (!st.isFile() || !/\.html?$/i.test(node.filePath) || st.size > 8 * 1024 * 1024) {
          return json(res, 404, { error: 'invalid diagram file' });
        }
        if (mode === 'thumb') {
          const safeTheme = (theme === 'dark' || theme === 'light') ? theme : '';
          const etag = `"diag-${Math.floor(st.mtimeMs)}-${st.size}-${safeTheme}"`;
          if (req.headers['if-none-match'] === etag) {
            res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
            return res.end();
          }
          const svg = await archify.getSvgThumbnailCached(node.filePath, st, { theme: safeTheme });
          if (!svg) return json(res, 404, { error: 'no svg thumbnail' });
          res.writeHead(200, {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Cache-Control': 'no-cache',
            ETag: etag,
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
          });
          return res.end(svg);
        }
        const rawHtml = await fs.promises.readFile(node.filePath, 'utf8');
        if (mode === 'open') {
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          return res.end(rawHtml);
        }
        const embedHtml = archify.prepareEmbedHtml(rawHtml);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': 'sandbox allow-scripts allow-downloads allow-popups allow-forms allow-modals',
        });
        return res.end(embedHtml);
      }
      if (m[2] === 'export') {
        const data = await exportGroup(key);
        if (!data) return json(res, 404, { error: '找不到這個對話群組' });
        const base = sanitizeFilename(data.group.title, key);
        const filename = `${base}.json`;
        const headers = {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Export-Node-Count': String((data.group && data.group.nodeCount) || 0),
          'X-Export-Filename': encodeURIComponent(filename),
        };
        if (url.searchParams.get('download') === '1') {
          const ascii = base.replace(/[^\x20-\x7e]+/g, '_').replace(/["\\]/g, '_') || 'session-mind';
          headers['Content-Disposition'] = `attachment; filename="${ascii}.json"; filename*=UTF-8''${encodeURIComponent(filename)}`;
        }
        res.writeHead(200, headers);
        return res.end(JSON.stringify(data, null, 2));
      }
      const turnId = url.searchParams.get('id') || 'root';
      if (url.searchParams.get('full') === '1') {
        // 按需重新解析原始 JSONL（含工具輸入／結果全文），回應後即釋放，不寫入 LRU 快取
        const full = await assembleGroupFull(key, { fullTools: true });
        const fd = full && turnDetail(full.a.turns, turnId);
        if (!fd) return json(res, 404, { error: 'turn not found' });
        fd.full = true;
        return json(res, 200, fd);
      }
      const { a } = await buildGroup(key, { includePayload: false });
      const d = turnDetail(a.turns, turnId);
      if (d) d.truncated = detailHasClip(d);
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

// 防止 Windows ConPTY 管道結束或延遲 resize 拋出的非致命例外直接弄垮背景伺服器
const RECOVERABLE_ERR_CODES = new Set(['EPIPE', 'ECONNRESET', 'EOF', 'EBADF', 'EIO', 'ESRCH']);
process.on('uncaughtException', (err) => {
  const code = err && err.code;
  const msg = String((err && err.message) || err || '');
  console.error(`[${new Date().toISOString()}] uncaughtException:`, err && err.stack ? err.stack : err);
  if (RECOVERABLE_ERR_CODES.has(code) || /Cannot resize a pty that has already exited|write EOF|This socket has been ended/i.test(msg)) {
    return;
  }
  terminal.disposeAll();
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error(`[${new Date().toISOString()}] unhandledRejection:`, reason);
});

const PID_DIR = path.join(os.homedir(), '.session-mind');
const PID_FILE = path.join(PID_DIR, `server-${PORT}.pid`);

function writePidFile() {
  try {
    fs.mkdirSync(PID_DIR, { recursive: true });
    fs.writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, port: PORT, build: BUILD_STAMP, startedAt: Date.now() }), 'utf8');
  } catch { /* ignore */ }
}

function removePidFile() {
  try {
    const cur = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
    if (cur && cur.pid === process.pid) fs.unlinkSync(PID_FILE);
  } catch { /* ignore */ }
}

let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  setTimeout(() => process.exit(0), 600).unref();
  removePidFile();
  for (const hub of groupStreams.values()) {
    if (hub.timer) clearTimeout(hub.timer);
    for (const c of hub.clients) { try { c.res.end(); } catch { /* ignore */ } }
  }
  groupStreams.clear();
  try { server.close(); } catch { /* ignore */ }
  try { wss.close(); } catch { /* ignore */ }
  try { terminal.disposeAll(); } catch { /* ignore */ }
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', removePidFile);

server.on('error', (err) => {
  console.error(`[${new Date().toISOString()}] 伺服器啟動失敗（port ${PORT}）：`, err.message || err);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  writePidFile();
  console.log(`Session Mind 已啟動：http://localhost:${PORT}`);
  console.log(`讀取 Claude：${CLAUDE_ROOT}`);
  console.log(`讀取 agy：${AGY_BRAIN_DIR}`);
  console.log(`claude：${terminal.CLAUDE_BIN}`);
  console.log(`agy：${terminal.AGY_BIN}`);
  console.log(`shell：${terminal.SHELL_BIN}`);
  if (ENABLE_WSL_CLAUDE) {
    wsl.discoverWslClaudeRoots().then((roots) => {
      for (const r of roots) console.log(`讀取 WSL Claude (${r.wslDistro})：${r.root}`);
    }).catch(() => { /* ignore */ });
  }
});
