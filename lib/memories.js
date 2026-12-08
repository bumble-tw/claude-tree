// 跨節點暫存記憶區（Working Memory）與最終定案總結（Synthesis）管理。
// 儲存位置：~/.session-mind/memories.json（依 groupKey 隔離，不汙染原對話紀錄）。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const summaries = require('./summaries');

const CUSTOM_DIR = process.env.SESSION_MIND_DATA_DIR || '';
const DIR = CUSTOM_DIR ? path.resolve(CUSTOM_DIR) : path.join(os.homedir(), '.session-mind');
const FILE = path.join(DIR, 'memories.json');

const GROUP_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;
const NODE_ID_RE = /^[\w-]{1,96}$/;
const ENTRY_STATUSES = new Set(['tentative', 'decided', 'discarded']);
const ENTRY_ORIGINS = new Set(['ai', 'selection', 'manual']);

const LIMITS = {
  workingItems: 40,
  synthesesPerGroup: 30,
  entryText: 2000,
  turnLabel: 120,
  title: 120,
  overview: 600,
  pointLabel: 80,
  pointDetail: 360,
  maxPoints: 8,
  maxQuestions: 5,
  questionText: 240,
  customPrompt: 500,
  timeoutMs: Number(process.env.SESSION_MIND_SUMMARY_TIMEOUT_MS) || 90000,
};

const EXTRACT_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['entries'],
  properties: {
    entries: {
      type: 'array',
      minItems: 1,
      maxItems: 3,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'status'],
        properties: {
          text: { type: 'string', description: '本回合確立、補充或修正的一條具體暫時定義或結論（12～140字）' },
          status: { type: 'string', enum: ['tentative', 'decided'], description: 'tentative=暫定/草案，decided=明確拍板定案' },
        },
      },
    },
  },
};

const SYNTHESIS_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'overview', 'points', 'openQuestions'],
  properties: {
    title: { type: 'string', description: '最終定案總結標題（6～24字，與原對話同語言）' },
    overview: { type: 'string', description: '1～2 句核心定義總綱，概括所有已收斂的最終共識' },
    points: {
      type: 'array',
      minItems: 1,
      maxItems: 8,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['label', 'detail'],
        properties: {
          label: { type: 'string', description: '要點短標題（3～20字）' },
          detail: { type: 'string', description: '明確且可直接執行的最新定案規則或結論（10～140字）' },
        },
      },
    },
    openQuestions: {
      type: 'array',
      maxItems: 5,
      items: { type: 'string', description: '若仍有衝突或尚未確認的缺口；沒有則為空陣列' },
    },
  },
};

let db = { version: 1, groups: {} };
let rev = 0;
// groupKey -> Map<jobId, { id, turnId, turnLabel, status: 'generating'|'error', error, startedAt }>
const extractingByGroup = new Map();
// groupKey -> { id, parent, source, status: 'generating'|'error', error, customPrompt, sourceTurnIds, startedAt }
const synthesizingByGroup = new Map();
let customRunner = null;

function loadFromDisk() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (raw && typeof raw.groups === 'object' && !Array.isArray(raw.groups)) {
      db = { version: raw.version || 1, groups: raw.groups };
    }
  } catch (e) {
    if (e.code !== 'ENOENT') {
      try { fs.copyFileSync(FILE, FILE + '.broken-' + Date.now()); } catch { /* ignore */ }
      console.error('memories.json 讀取失敗，已備份並改用空白資料：', e.message);
    }
  }
}
loadFromDisk();

function save() {
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1), 'utf8');
  fs.renameSync(tmp, FILE);
}

function assertGroupKey(groupKey) {
  const k = String(groupKey || '').trim();
  if (!GROUP_KEY_RE.test(k)) throw Object.assign(new Error('群組 key 不正確'), { code: 400 });
  return k;
}

function ensureGroup(groupKey) {
  const k = assertGroupKey(groupKey);
  if (!db.groups[k] || typeof db.groups[k] !== 'object') {
    db.groups[k] = { working: [], syntheses: [], updatedAt: new Date().toISOString() };
  }
  const g = db.groups[k];
  if (!Array.isArray(g.working)) g.working = [];
  if (!Array.isArray(g.syntheses)) g.syntheses = [];
  return g;
}

function pruneEmptyGroup(groupKey) {
  const g = db.groups[groupKey];
  if (!g) return;
  if ((!g.working || !g.working.length) && (!g.syntheses || !g.syntheses.length)) {
    delete db.groups[groupKey];
  }
}

function genId(prefix) {
  return `${prefix}-${crypto.randomBytes(6).toString('hex')}`;
}

function normalizeStatus(raw, fallback = 'tentative') {
  const s = String(raw || '').trim().toLowerCase();
  return ENTRY_STATUSES.has(s) ? s : fallback;
}

function normalizeOrigin(raw, fallback = 'manual') {
  const s = String(raw || '').trim().toLowerCase();
  return ENTRY_ORIGINS.has(s) ? s : fallback;
}

function normalizeTurnId(raw) {
  const s = String(raw || '').trim();
  return (s && NODE_ID_RE.test(s)) ? s : '';
}

function normalizeTurnLabel(raw) {
  return String(raw || '').replace(/[\r\n]+/g, ' ').trim().slice(0, LIMITS.turnLabel);
}

function getGroupState(groupKey) {
  const k = String(groupKey || '').trim();
  if (!k) return { working: [], extracting: [], syntheses: [], synthesizing: null };
  const g = db.groups[k];
  const extMap = extractingByGroup.get(k);
  const extracting = extMap ? [...extMap.values()] : [];
  const synFlight = synthesizingByGroup.get(k) || null;
  return {
    working: g && Array.isArray(g.working) ? g.working : [],
    extracting,
    syntheses: g && Array.isArray(g.syntheses) ? g.syntheses : [],
    synthesizing: synFlight,
  };
}

function getSynthesisById(groupKey, synId) {
  const k = String(groupKey || '').trim();
  const id = String(synId || '').trim();
  if (!k || !id) return null;
  const g = db.groups[k];
  if (g && Array.isArray(g.syntheses)) {
    const found = g.syntheses.find(s => s.id === id);
    if (found) return found;
  }
  const fl = synthesizingByGroup.get(k);
  if (fl && fl.id === id) return fl;
  return null;
}

function addEntry(groupKey, input = {}) {
  const k = assertGroupKey(groupKey);
  const text = String(input.text || '').replace(/\r\n/g, '\n').trim().slice(0, LIMITS.entryText);
  if (!text) throw Object.assign(new Error('暫存內容不能為空'), { code: 400 });
  const g = ensureGroup(k);
  if (g.working.length >= LIMITS.workingItems) {
    throw Object.assign(new Error(`暫存記憶區最多保留 ${LIMITS.workingItems} 筆，請先總結或清理部分條目`), { code: 400 });
  }
  const now = new Date().toISOString();
  const entry = {
    id: genId('mem'),
    turnId: normalizeTurnId(input.turnId),
    turnLabel: normalizeTurnLabel(input.turnLabel),
    text,
    status: normalizeStatus(input.status, 'tentative'),
    origin: normalizeOrigin(input.origin, 'manual'),
    createdAt: now,
    updatedAt: now,
  };
  g.working.push(entry);
  g.updatedAt = now;
  save();
  rev++;
  return entry;
}

function updateEntry(groupKey, entryId, patch = {}) {
  const k = assertGroupKey(groupKey);
  const g = db.groups[k];
  if (!g || !Array.isArray(g.working)) throw Object.assign(new Error('找不到暫存條目'), { code: 404 });
  const entry = g.working.find(x => x.id === String(entryId || ''));
  if (!entry) throw Object.assign(new Error('找不到暫存條目'), { code: 404 });
  if (patch.text !== undefined) {
    const t = String(patch.text || '').replace(/\r\n/g, '\n').trim().slice(0, LIMITS.entryText);
    if (!t) throw Object.assign(new Error('暫存內容不能為空'), { code: 400 });
    entry.text = t;
  }
  if (patch.status !== undefined) {
    entry.status = normalizeStatus(patch.status, entry.status);
  }
  if (patch.turnLabel !== undefined) {
    entry.turnLabel = normalizeTurnLabel(patch.turnLabel);
  }
  entry.updatedAt = new Date().toISOString();
  g.updatedAt = entry.updatedAt;
  save();
  rev++;
  return entry;
}

function removeEntry(groupKey, entryId) {
  const k = assertGroupKey(groupKey);
  let changed = false;
  const g = db.groups[k];
  if (g && Array.isArray(g.working)) {
    const idx = g.working.findIndex(x => x.id === String(entryId || ''));
    if (idx >= 0) {
      g.working.splice(idx, 1);
      g.updatedAt = new Date().toISOString();
      pruneEmptyGroup(k);
      save();
      changed = true;
    }
  }
  const extMap = extractingByGroup.get(k);
  if (extMap && extMap.delete(String(entryId || ''))) {
    if (!extMap.size) extractingByGroup.delete(k);
    changed = true;
  }
  if (changed) rev++;
  return changed;
}

function clearWorking(groupKey) {
  const k = assertGroupKey(groupKey);
  let changed = false;
  const g = db.groups[k];
  if (g && Array.isArray(g.working) && g.working.length) {
    g.working = [];
    g.updatedAt = new Date().toISOString();
    pruneEmptyGroup(k);
    save();
    changed = true;
  }
  if (extractingByGroup.delete(k)) changed = true;
  if (changed) rev++;
  return changed;
}

function normalizeSynthesisData(input, { fallbackTitle = '最終定案總結' } = {}) {
  const src = (input && typeof input === 'object') ? input : {};
  const title = String(src.title || '').replace(/[\r\n]+/g, ' ').trim().slice(0, LIMITS.title) || fallbackTitle;
  const overview = String(src.overview || src.summary || '').replace(/\r\n/g, '\n').trim().slice(0, LIMITS.overview);
  const rawPoints = Array.isArray(src.points) ? src.points : (Array.isArray(src.items) ? src.items : []);
  const points = [];
  for (const it of rawPoints) {
    if (!it) continue;
    if (typeof it === 'string') {
      const s = it.replace(/[\r\n]+/g, ' ').trim();
      if (!s) continue;
      points.push({ label: s.slice(0, 24), detail: s.slice(0, LIMITS.pointDetail) });
    } else if (typeof it === 'object') {
      const label = String(it.label || it.title || '').replace(/[\r\n]+/g, ' ').trim().slice(0, LIMITS.pointLabel);
      const detail = String(it.detail || it.desc || it.description || '').replace(/[\r\n]+/g, ' ').trim().slice(0, LIMITS.pointDetail);
      if (!label && !detail) continue;
      points.push({ label: label || detail.slice(0, 24), detail });
    }
    if (points.length >= LIMITS.maxPoints) break;
  }
  if (!points.length && !overview) {
    throw Object.assign(new Error('總結內容至少需要總綱或一項定案要點'), { code: 400 });
  }
  const rawQs = Array.isArray(src.openQuestions) ? src.openQuestions : [];
  const openQuestions = [];
  for (const q of rawQs) {
    const s = String(q || '').replace(/[\r\n]+/g, ' ').trim().slice(0, LIMITS.questionText);
    if (s) openQuestions.push(s);
    if (openQuestions.length >= LIMITS.maxQuestions) break;
  }
  return { title, overview, points, openQuestions };
}

function updateSynthesis(groupKey, synId, patch = {}) {
  const k = assertGroupKey(groupKey);
  const g = db.groups[k];
  if (!g || !Array.isArray(g.syntheses)) throw Object.assign(new Error('找不到定案總結'), { code: 404 });
  const syn = g.syntheses.find(x => x.id === String(synId || ''));
  if (!syn) throw Object.assign(new Error('找不到定案總結'), { code: 404 });
  const norm = normalizeSynthesisData({
    title: patch.title !== undefined ? patch.title : syn.title,
    overview: patch.overview !== undefined ? patch.overview : syn.overview,
    points: patch.points !== undefined ? patch.points : syn.points,
    openQuestions: patch.openQuestions !== undefined ? patch.openQuestions : syn.openQuestions,
  }, { fallbackTitle: syn.title });
  syn.title = norm.title;
  syn.overview = norm.overview;
  syn.points = norm.points;
  syn.openQuestions = norm.openQuestions;
  if (patch.customPrompt !== undefined) {
    syn.customPrompt = String(patch.customPrompt || '').trim().slice(0, LIMITS.customPrompt);
  }
  syn.updatedAt = new Date().toISOString();
  g.updatedAt = syn.updatedAt;
  save();
  rev++;
  return syn;
}

function removeSynthesis(groupKey, synId) {
  const k = assertGroupKey(groupKey);
  const id = String(synId || '').trim();
  let changed = false;
  const g = db.groups[k];
  if (g && Array.isArray(g.syntheses)) {
    const idx = g.syntheses.findIndex(x => x.id === id);
    if (idx >= 0) {
      g.syntheses.splice(idx, 1);
      g.updatedAt = new Date().toISOString();
      pruneEmptyGroup(k);
      save();
      changed = true;
    }
  }
  const fl = synthesizingByGroup.get(k);
  if (fl && fl.id === id) {
    synthesizingByGroup.delete(k);
    changed = true;
  }
  if (changed) rev++;
  return changed;
}

// 取得某群組對應到現有 turns 的所有定案總結節點（含進行中 / 失敗狀態）
function listSynthesesForTurns(groupKey, turnsMap) {
  const out = [];
  if (!groupKey || !turnsMap) return out;
  const g = db.groups[groupKey];
  const fl = synthesizingByGroup.get(groupKey) || null;
  const resolveParent = (pid) => {
    if (pid && turnsMap.has(pid)) return pid;
    return turnsMap.has('root') ? 'root' : null;
  };
  const seen = new Set();
  if (fl) {
    const parent = resolveParent(fl.parent);
    if (parent) {
      seen.add(fl.id);
      const saved = g && Array.isArray(g.syntheses) ? g.syntheses.find(x => x.id === fl.id) : null;
      out.push({
        id: fl.id,
        parent,
        groupKey,
        source: fl.source || (saved && saved.source) || 'claude',
        status: fl.status, // 'generating' | 'error'
        error: fl.error || '',
        title: (saved && saved.title) || (fl.status === 'generating' ? '正在彙整最終定案…' : '定案總結失敗'),
        overview: (saved && saved.overview) || '',
        points: (saved && saved.points) || [],
        openQuestions: (saved && saved.openQuestions) || [],
        sourceTurnIds: fl.sourceTurnIds || (saved && saved.sourceTurnIds) || [],
        sourceEntries: (saved && saved.sourceEntries) || [],
        customPrompt: fl.customPrompt || (saved && saved.customPrompt) || '',
        createdAt: (saved && saved.createdAt) || fl.startedAt || new Date().toISOString(),
        updatedAt: (saved && saved.updatedAt) || fl.startedAt || new Date().toISOString(),
      });
    }
  }
  if (g && Array.isArray(g.syntheses)) {
    for (const s of g.syntheses) {
      if (seen.has(s.id)) continue;
      const parent = resolveParent(s.parent);
      if (!parent) continue;
      out.push({
        ...s,
        parent,
        status: 'ready',
        error: '',
      });
    }
  }
  return out;
}

function buildExtractPrompt(detail, existingEntries = [], customPrompt = '') {
  const content = summaries.buildTurnTranscriptText(detail);
  const extra = String(customPrompt || '').trim().slice(0, LIMITS.customPrompt);
  const existingBlock = Array.isArray(existingEntries) && existingEntries.length
    ? existingEntries
        .filter(e => e && e.text)
        .map((e, i) => `M${i + 1} [${e.status === 'decided' ? '定案' : (e.status === 'discarded' ? '已作廢' : '暫定')}] ${e.text}`)
        .join('\n')
    : '（目前暫存記憶區尚無條目）';
  return [
    summaries.INTERNAL_MARKER,
    '你是 Session Mind 的暫存記憶擷取助手。請閱讀以下單一對話回合的討論內容，並參考目前已累積的暫存定義，只擷取出「本回合新確立、補充或修正」的重點定義／結論，加入暫存記憶區。',
    '規則：',
    '1. 只輸出純 JSON 物件，不要任何解釋、前言或 Markdown 圍欄。',
    '2. JSON 欄位必須為：{"entries": [{"text": string, "status": "tentative"|"decided"}]}。',
    '3. entries 輸出 1～3 條最關鍵的新增或修正結論；每條 12～140 字，精準保留具體規格、命名、邊界條件或決策理由，使用與原對話相同的語言（繁體中文優先）。',
    '4. 不要重複照抄暫存記憶區裡已存在且未改動的條目；若本回合推翻或調整了前面某條定義，請明確寫出「改為…」。',
    '5. status：若對話仍在草案/討論中標 "tentative"，若已明確拍板定案標 "decided"。',
    extra ? `6. 使用者額外指定擷取方向：${extra}` : '',
    '',
    '--- 目前暫存記憶區已有條目 ---',
    existingBlock,
    '',
    '--- 本回合對話內容 ---',
    content,
  ].filter(Boolean).join('\n');
}

function buildSynthesisPrompt(entries, customPrompt = '') {
  const extra = String(customPrompt || '').trim().slice(0, LIMITS.customPrompt);
  const listBlock = entries.map((e, i) => {
    const st = e.status === 'decided' ? '已定案' : (e.status === 'discarded' ? '已作廢／被推翻' : '暫定');
    const src = e.turnLabel ? `（來源：${e.turnLabel}）` : '';
    return `${i + 1}. [M${i + 1} · ${st}]${src} ${e.text}`;
  }).join('\n');
  return [
    summaries.INTERNAL_MARKER,
    '你是 Session Mind 的跨節點定案總結助手。使用者在多個對話節點間逐步討論並累積了以下暫存定義，請將它們融合成一份乾淨、無矛盾、可直接作為後續實作依據的最終定案總結 JSON。',
    '規則：',
    '1. 只輸出純 JSON 物件，不要任何解釋、前言或 Markdown 圍欄。',
    '2. JSON 欄位必須為：{"title": string, "overview": string, "points": [{"label": string, "detail": string}], "openQuestions": [string]}。',
    '3. 時間演進優先：越後面的條目代表越新的討論結果，若後面補充或推翻了前面的暫定內容，以最新決定為準；標記為「已作廢／被推翻」的條目不得當成現行定案保留。',
    '4. title 為 6～24 字總結標題；overview 用 1～2 句精準概括最終核心定義。',
    '5. points 整理 2～8 條結構化定案要點，label 簡短（3～20字），detail 明確具體（10～140字），使用與原文相同語言（繁體中文優先）。',
    '6. openQuestions 只在條目間仍有未解矛盾或明確標記待確認時列出（最多 4 條），否則回傳空陣列 []。',
    extra ? `7. 使用者額外指定總結方向：${extra}` : '',
    '',
    '--- 依時間順序累積的暫存定義 ---',
    listBlock,
  ].filter(Boolean).join('\n');
}

function extractPayloadFromParsedObj(obj, predicate) {
  if (!obj || typeof obj !== 'object') return null;
  if (obj.structured_output && predicate(obj.structured_output)) return obj.structured_output;
  if (predicate(obj)) return obj;
  for (const k of ['result', 'response', 'text', 'output', 'content']) {
    const val = obj[k];
    if (!val) continue;
    if (typeof val === 'object' && predicate(val)) return val;
    if (typeof val === 'string') {
      const inner = summaries.tryParseJsonObject(val);
      if (inner && predicate(inner)) return inner;
    }
  }
  return null;
}

function parseStructuredOutput(stdout, predicate, errorMsg) {
  const raw = String(stdout || '').trim();
  if (!raw) throw new Error('CLI 未回傳任何內容');
  let conversationId = '';
  const top = summaries.tryParseJsonObject(raw);
  if (top) {
    if (typeof top.session_id === 'string') conversationId = top.session_id;
    else if (typeof top.conversation_id === 'string') conversationId = top.conversation_id;
    else if (typeof top.conversationId === 'string') conversationId = top.conversationId;
    const hit = extractPayloadFromParsedObj(top, predicate);
    if (hit) return { data: hit, conversationId };
    if (top.is_error && top.result) throw new Error(String(top.result).slice(0, 240));
  }
  const lines = raw.split(/\r?\n/).reverse();
  for (const line of lines) {
    const obj = summaries.tryParseJsonObject(line);
    if (!obj) continue;
    const hit = extractPayloadFromParsedObj(obj, predicate);
    if (hit) return { data: hit, conversationId };
  }
  throw new Error(errorMsg);
}

function normalizeExtractedEntries(raw) {
  const list = raw && Array.isArray(raw.entries) ? raw.entries : [];
  const out = [];
  for (const it of list) {
    if (!it) continue;
    const text = typeof it === 'string'
      ? it.replace(/\r\n/g, '\n').trim().slice(0, LIMITS.entryText)
      : String(it.text || it.content || it.definition || '').replace(/\r\n/g, '\n').trim().slice(0, LIMITS.entryText);
    if (!text) continue;
    const status = (typeof it === 'object' && it.status === 'decided') ? 'decided' : 'tentative';
    out.push({ text, status });
    if (out.length >= 3) break;
  }
  if (!out.length) throw new Error('AI 未回傳有效的暫存重點');
  return out;
}

function runCliStructured({ kind, source = 'claude', prompt, schema, cwd = '', wslDistro = '', predicate, errorMsg, turnLabel = '' }) {
  if (process.env.SESSION_MIND_MEMORY_MOCK === '1' || process.env.SESSION_MIND_SUMMARY_MOCK === '1') {
    return new Promise((resolve) => {
      setTimeout(() => {
        if (kind === 'extract') {
          const shortLbl = turnLabel ? `「${turnLabel.slice(0, 18)}」` : '本回合';
          resolve({
            data: {
              entries: [
                { text: `${shortLbl}確立暫時定義：採用模組化設計並保留原有介面相容`, status: 'tentative' },
              ],
            },
            conversationId: '',
          });
        } else {
          resolve({
            data: {
              title: '跨節點最終定案總結',
              overview: '整合各節點討論與修正後的最新共識，可直接作為實作依據。',
              points: [
                { label: '核心架構拍板', detail: '採用非破壞性資料儲存與即時同步機制' },
                { label: '互動流程統一', detail: '支援 AI 自動擷取與反白手動收錄雙軌並行' },
                { label: '落地執行方式', detail: '定案結果保留於畫布並可一鍵貼入終端機接續實作' },
              ],
              openQuestions: [],
            },
            conversationId: '',
          });
        }
      }, 100);
    });
  }

  if (typeof customRunner === 'function') {
    return Promise.resolve(customRunner({ kind, source, prompt, schema, cwd, wslDistro }));
  }

  const inv = summaries.buildCliInvocation({ source, cwd, wslDistro, schema });
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(inv.bin, inv.args, {
      cwd: inv.cwd,
      env: summaries.cleanCliEnv(),
      shell: inv.shell,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
      reject(Object.assign(new Error(`AI 執行逾時（超過 ${Math.round(LIMITS.timeoutMs / 1000)} 秒）`), { code: 504 }));
    }, LIMITS.timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const hint = source === 'agy'
        ? '無法執行 Antigravity CLI (`agy`)，請確認已安裝或設定 AGY_BIN'
        : '無法執行 Claude Code CLI (`claude`)，請確認已安裝或設定 CLAUDE_BIN';
      reject(Object.assign(new Error(`${hint}（${err.message}）`), { code: 502 }));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0 && !stdout.trim()) {
        const msg = (stderr || `CLI 結束碼 ${code}`).trim().slice(0, 240);
        return reject(Object.assign(new Error(`AI 執行失敗：${msg}`), { code: 502 }));
      }
      try {
        const parsed = parseStructuredOutput(stdout, predicate, errorMsg);
        if (source === 'agy' && parsed.conversationId) {
          summaries.recordHiddenAgyId(parsed.conversationId);
        }
        resolve(parsed);
      } catch (e) {
        reject(Object.assign(new Error(e.message || errorMsg), { code: 502 }));
      }
    });

    try {
      child.stdin.write(prompt, 'utf8');
      child.stdin.end();
    } catch { /* ignore */ }
  });
}

async function extractFromTurn({
  groupKey,
  turnId,
  turnLabel = '',
  source = 'claude',
  detail,
  customPrompt = '',
  cwd = '',
  wslDistro = '',
  onStateChange = null,
}) {
  const k = assertGroupKey(groupKey);
  const tid = normalizeTurnId(turnId);
  if (!tid) throw Object.assign(new Error('節點 id 不正確'), { code: 400 });
  if (!detail) throw Object.assign(new Error('找不到目標回合內容'), { code: 404 });

  let extMap = extractingByGroup.get(k);
  if (!extMap) {
    extMap = new Map();
    extractingByGroup.set(k, extMap);
  }
  for (const job of extMap.values()) {
    if (job.turnId === tid && job.status === 'generating') {
      throw Object.assign(new Error('這個節點正在由 AI 擷取暫存重點中，請稍候'), { code: 409 });
    }
  }

  const existing = (db.groups[k] && Array.isArray(db.groups[k].working)) ? db.groups[k].working : [];
  const prompt = buildExtractPrompt(detail, existing, customPrompt);
  const normSource = source === 'agy' ? 'agy' : 'claude';
  const lbl = normalizeTurnLabel(turnLabel || detail.text || '');
  const jobId = genId('ext');

  extMap.set(jobId, {
    id: jobId,
    turnId: tid,
    turnLabel: lbl,
    source: normSource,
    status: 'generating',
    error: '',
    startedAt: new Date().toISOString(),
  });
  rev++;
  if (typeof onStateChange === 'function') onStateChange();

  try {
    const { data } = await runCliStructured({
      kind: 'extract',
      source: normSource,
      prompt,
      schema: EXTRACT_JSON_SCHEMA,
      cwd,
      wslDistro,
      turnLabel: lbl,
      predicate: (v) => v && typeof v === 'object' && Array.isArray(v.entries),
      errorMsg: '無法解析 AI 擷取的暫存重點，請重試',
    });
    const extracted = normalizeExtractedEntries(data);
    extMap.delete(jobId);
    if (!extMap.size) extractingByGroup.delete(k);

    const added = [];
    for (const item of extracted) {
      added.push(addEntry(k, {
        turnId: tid,
        turnLabel: lbl,
        text: item.text,
        status: item.status,
        origin: 'ai',
      }));
    }
    if (typeof onStateChange === 'function') onStateChange();
    return added;
  } catch (err) {
    extMap.set(jobId, {
      id: jobId,
      turnId: tid,
      turnLabel: lbl,
      source: normSource,
      status: 'error',
      error: String(err.message || err).slice(0, 260),
      startedAt: new Date().toISOString(),
    });
    rev++;
    if (typeof onStateChange === 'function') onStateChange();
    throw err;
  }
}

async function synthesize({
  groupKey,
  source = 'claude',
  anchorTurnId = '',
  synthesisId = '',
  customPrompt = '',
  cwd = '',
  wslDistro = '',
  onStateChange = null,
}) {
  const k = assertGroupKey(groupKey);
  const existingFlight = synthesizingByGroup.get(k);
  if (existingFlight && existingFlight.status === 'generating') {
    throw Object.assign(new Error('這個對話正在生成最終定案總結中，請稍候'), { code: 409 });
  }

  const g = ensureGroup(k);
  const existingSyn = synthesisId ? g.syntheses.find(x => x.id === String(synthesisId)) : null;
  const entries = (existingSyn && (!g.working.length || synthesisId))
    ? (Array.isArray(existingSyn.sourceEntries) && existingSyn.sourceEntries.length ? existingSyn.sourceEntries : g.working)
    : g.working;

  const activeEntries = entries.filter(e => e && e.text && e.status !== 'discarded');
  if (!activeEntries.length) {
    throw Object.assign(new Error('暫存記憶區目前沒有有效的暫時定義可供總結'), { code: 400 });
  }

  const sourceTurnIds = [];
  const seenTurn = new Set();
  for (const e of activeEntries) {
    if (e.turnId && !seenTurn.has(e.turnId)) {
      seenTurn.add(e.turnId);
      sourceTurnIds.push(e.turnId);
    }
  }
  const resolvedAnchor = normalizeTurnId(anchorTurnId)
    || (existingSyn && normalizeTurnId(existingSyn.parent))
    || (sourceTurnIds.length ? sourceTurnIds[sourceTurnIds.length - 1] : 'root');
  const targetId = existingSyn ? existingSyn.id : genId('syn');
  const normSource = source === 'agy' ? 'agy' : 'claude';
  const prompt = buildSynthesisPrompt(entries, customPrompt);
  const startedAt = new Date().toISOString();

  synthesizingByGroup.set(k, {
    id: targetId,
    parent: resolvedAnchor,
    groupKey: k,
    source: normSource,
    status: 'generating',
    error: '',
    customPrompt: String(customPrompt || '').trim().slice(0, LIMITS.customPrompt),
    sourceTurnIds,
    startedAt,
  });
  rev++;
  if (typeof onStateChange === 'function') onStateChange();

  try {
    const { data } = await runCliStructured({
      kind: 'synthesize',
      source: normSource,
      prompt,
      schema: SYNTHESIS_JSON_SCHEMA,
      cwd,
      wslDistro,
      predicate: (v) => v && typeof v === 'object' && typeof v.title === 'string' && (Array.isArray(v.points) || typeof v.overview === 'string'),
      errorMsg: '無法解析 AI 產出的定案總結，請重試',
    });
    const norm = normalizeSynthesisData(data);
    const now = new Date().toISOString();
    const rec = {
      id: targetId,
      parent: resolvedAnchor,
      groupKey: k,
      source: normSource,
      title: norm.title,
      overview: norm.overview,
      points: norm.points,
      openQuestions: norm.openQuestions,
      sourceTurnIds,
      sourceEntries: entries.map(e => ({
        id: e.id,
        turnId: e.turnId || '',
        turnLabel: e.turnLabel || '',
        text: e.text,
        status: e.status || 'tentative',
      })),
      customPrompt: String(customPrompt || '').trim().slice(0, LIMITS.customPrompt),
      createdAt: (existingSyn && existingSyn.createdAt) || now,
      updatedAt: now,
    };
    const groupObj = ensureGroup(k);
    const idx = groupObj.syntheses.findIndex(x => x.id === targetId);
    if (idx >= 0) groupObj.syntheses[idx] = rec;
    else {
      groupObj.syntheses.push(rec);
      if (groupObj.syntheses.length > LIMITS.synthesesPerGroup) {
        groupObj.syntheses.splice(0, groupObj.syntheses.length - LIMITS.synthesesPerGroup);
      }
    }
    groupObj.updatedAt = now;
    synthesizingByGroup.delete(k);
    save();
    rev++;
    if (typeof onStateChange === 'function') onStateChange();
    return rec;
  } catch (err) {
    synthesizingByGroup.set(k, {
      id: targetId,
      parent: resolvedAnchor,
      groupKey: k,
      source: normSource,
      status: 'error',
      error: String(err.message || err).slice(0, 260),
      customPrompt: String(customPrompt || '').trim().slice(0, LIMITS.customPrompt),
      sourceTurnIds,
      startedAt,
    });
    rev++;
    if (typeof onStateChange === 'function') onStateChange();
    throw err;
  }
}

function formatSynthesisMarkdown(syn) {
  if (!syn) return '';
  const lines = [`## ${syn.title || '最終定案總結'}`];
  if (syn.overview) lines.push('', syn.overview);
  if (Array.isArray(syn.points) && syn.points.length) {
    lines.push('', '### 已確認定案要點');
    for (const p of syn.points) {
      lines.push(`- **${p.label}**：${p.detail}`);
    }
  }
  if (Array.isArray(syn.openQuestions) && syn.openQuestions.length) {
    lines.push('', '### 待確認項目');
    for (const q of syn.openQuestions) lines.push(`- ${q}`);
  }
  return lines.join('\n');
}

function setRunner(fn) { customRunner = fn; }

module.exports = {
  FILE,
  EXTRACT_JSON_SCHEMA,
  SYNTHESIS_JSON_SCHEMA,
  getGroupState,
  getSynthesisById,
  listSynthesesForTurns,
  addEntry,
  updateEntry,
  removeEntry,
  clearWorking,
  extractFromTurn,
  synthesize,
  updateSynthesis,
  removeSynthesis,
  buildExtractPrompt,
  buildSynthesisPrompt,
  formatSynthesisMarkdown,
  setRunner,
  rev: () => rev,
};
