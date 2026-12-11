// AI 節點摘要生成（自動對應 Claude Code / Antigravity CLI 無頭模式）與本地持久化儲存。
// 儲存位置：~/.session-mind/summaries.json（依原回合節點 uuid 綁定，不汙染原對話紀錄）。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const terminal = require('./terminal');
const wsl = require('./wsl');

const INTERNAL_MARKER = '[SESSION_MIND_INTERNAL_SUMMARY]';
const CUSTOM_DIR = process.env.SESSION_MIND_DATA_DIR || '';
const DIR = CUSTOM_DIR ? path.resolve(CUSTOM_DIR) : path.join(os.homedir(), '.session-mind');
const FILE = path.join(DIR, 'summaries.json');

const ALLOWED_ICONS = [
  'sparkles', 'lightbulb', 'check-circle', 'alert-triangle', 'zap',
  'mail', 'shield', 'layers', 'target', 'git-branch',
  'file-text', 'code', 'database', 'globe', 'clock',
  'wrench', 'users', 'trending-up', 'bookmark', 'flag',
  'send', 'list-checks', 'compass', 'key', 'package',
];
const ALLOWED_ICON_SET = new Set(ALLOWED_ICONS);
const ALLOWED_LAYOUTS = new Set(['list', 'steps', 'compare']);

const SUMMARY_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'layout', 'items'],
  properties: {
    title: { type: 'string', description: '精簡總結標題（6-24字，與原對話同語言）' },
    layout: { type: 'string', enum: ['list', 'steps', 'compare'], description: '最適合的精簡圖卡版型：list=條列重點、steps=步驟順序、compare=方案對比' },
    items: {
      type: 'array',
      minItems: 1,
      maxItems: 6,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['icon', 'label', 'detail'],
        properties: {
          icon: { type: 'string', enum: ALLOWED_ICONS },
          label: { type: 'string', description: '重點關鍵詞短標題（3-16字）' },
          detail: { type: 'string', description: '一句簡明補充說明（8-60字）' },
        },
      },
    },
  },
};

const LIMITS = {
  title: 120,
  label: 60,
  detail: 240,
  customPrompt: 500,
  maxItems: 6,
  transcriptChars: 14000,
  branchTranscriptChars: 24000,
  maxBranchTurns: 12,
  maxLinks: 24,
  timeoutMs: Number(process.env.SESSION_MIND_SUMMARY_TIMEOUT_MS) || 90000,
};

const CONV_TURN_KINDS = new Set(['prompt', 'command']);

// 與畫布（public/app.js assignMeta）一致的「分支起點」判定：
// 節點為明確「新分支」（forkedBranch），或在父節點的對話子節點中依「非 forkedBranch 優先、再依時間」排序後不是第一條（主幹）。
function isBranchStartTurn(turn, firstConvChildOf, forkedIds) {
  if (!turn || !CONV_TURN_KINDS.has(turn.kind)) return false;
  if (turn.forkedBranch || (forkedIds && forkedIds.has(turn.id))) return true;
  const first = firstConvChildOf.get(turn.parent);
  return !!first && first !== turn.id;
}

// 從目標節點往上回溯至所在支線的起點（分支起點）或壓縮點／根節點，
// 回傳依時間先後排列的支線回合 id 陣列（含目標節點本身，不含分岔父節點）。
// 主幹節點會越過分岔點繼續往上延伸；forkedIds 可補充 turnsMap 內缺少 forkedBranch 欄位的節點。
function collectBranchTurnIds(turnsMap, turnId, { maxTurns = LIMITS.maxBranchTurns, forkedIds = null } = {}) {
  const tid = String(turnId || '').trim();
  if (!turnsMap || !tid || !turnsMap.has(tid)) return tid ? [tid] : [];
  const isForked = (t) => !!(t.forkedBranch || (forkedIds && forkedIds.has(t.id)));
  const firstConvChildOf = new Map();
  for (const t of turnsMap.values()) {
    if (!t || !t.parent || !CONV_TURN_KINDS.has(t.kind)) continue;
    const prevId = firstConvChildOf.get(t.parent);
    const prev = prevId && turnsMap.get(prevId);
    if (!prev
      || ((isForked(t) ? 1 : 0) - (isForked(prev) ? 1 : 0)
        || String(t.ts || '').localeCompare(String(prev.ts || ''))) < 0) {
      firstConvChildOf.set(t.parent, t.id);
    }
  }
  const chain = [];
  const seen = new Set();
  let curId = tid;
  const limit = Math.max(1, Number(maxTurns) || LIMITS.maxBranchTurns);
  while (curId && !seen.has(curId) && chain.length < limit) {
    const cur = turnsMap.get(curId);
    if (!cur) break;
    seen.add(curId);
    chain.push(curId);
    if (isBranchStartTurn(cur, firstConvChildOf, forkedIds)) break;
    const pid = cur.parent;
    if (!pid || pid === 'root') break;
    const pTurn = turnsMap.get(pid);
    if (!pTurn || !CONV_TURN_KINDS.has(pTurn.kind)) break;
    curId = pid;
  }
  chain.reverse();
  return chain;
}

const GROUP_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;
const NODE_ID_RE = /^[\w-]{4,96}$/;

let db = { version: 1, items: {} };
let rev = 0;
const inFlight = new Map(); // parentTurnId -> { id, parent, groupKey, source, status: 'generating'|'error', error, startedAt }
const hiddenAgyIds = new Set(); // 記錄本次伺服器啟動後由 agy -p 產生的內部暫存對話 ID
let customRunner = null; // 供單元測試注入

function loadFromDisk() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (raw && typeof raw.items === 'object' && !Array.isArray(raw.items)) {
      db = { version: raw.version || 1, items: raw.items };
    }
  } catch (e) {
    if (e.code !== 'ENOENT') {
      try { fs.copyFileSync(FILE, FILE + '.broken-' + Date.now()); } catch { /* ignore */ }
      console.error('summaries.json 讀取失敗，已備份並改用空白資料：', e.message);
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

function summaryNodeId(parentTurnId) {
  return `sum-${String(parentTurnId)}`;
}

function normalizeIcon(raw) {
  const k = String(raw || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (ALLOWED_ICON_SET.has(k)) return k;
  // 常見別名對應
  const alias = {
    check: 'check-circle',
    done: 'check-circle',
    warning: 'alert-triangle',
    warn: 'alert-triangle',
    alert: 'alert-triangle',
    email: 'mail',
    message: 'mail',
    idea: 'lightbulb',
    tip: 'lightbulb',
    speed: 'zap',
    perf: 'zap',
    performance: 'zap',
    security: 'shield',
    lock: 'shield',
    auth: 'key',
    doc: 'file-text',
    markdown: 'file-text',
    list: 'list-checks',
    steps: 'list-checks',
    chart: 'trending-up',
    team: 'users',
    people: 'users',
    branch: 'git-branch',
    tool: 'wrench',
    time: 'clock',
    web: 'globe',
    db: 'database',
  };
  return alias[k] || 'sparkles';
}

function normalizeLayout(raw) {
  const k = String(raw || '').trim().toLowerCase();
  return ALLOWED_LAYOUTS.has(k) ? k : 'list';
}

function normalizeSummaryData(input, { fallbackTitle = 'AI 重點摘要' } = {}) {
  const src = (input && typeof input === 'object') ? input : {};
  const title = String(src.title || '').replace(/[\r\n]+/g, ' ').trim().slice(0, LIMITS.title) || fallbackTitle;
  const layout = normalizeLayout(src.layout);
  const rawItems = Array.isArray(src.items) ? src.items : [];
  const items = [];
  for (const it of rawItems) {
    if (!it || typeof it !== 'object') continue;
    const label = String(it.label || it.title || '').replace(/[\r\n]+/g, ' ').trim().slice(0, LIMITS.label);
    const detail = String(it.detail || it.desc || it.description || '').replace(/[\r\n]+/g, ' ').trim().slice(0, LIMITS.detail);
    if (!label && !detail) continue;
    items.push({
      icon: normalizeIcon(it.icon),
      label: label || detail.slice(0, 20),
      detail,
    });
    if (items.length >= LIMITS.maxItems) break;
  }
  if (!items.length) {
    throw Object.assign(new Error('摘要內容至少需要一項重點'), { code: 400 });
  }
  return { title, layout, items };
}

function get(parentTurnId) {
  return db.items[String(parentTurnId)] || null;
}

function getBySummaryId(sumId) {
  const s = String(sumId || '');
  if (!s.startsWith('sum-')) return null;
  const parentId = s.slice(4);
  return db.items[parentId] || inFlight.get(parentId) || null;
}

function getInFlight(parentTurnId) {
  return inFlight.get(String(parentTurnId)) || null;
}

function setManual(parentTurnId, input, { groupKey = '', source = '' } = {}) {
  const pid = String(parentTurnId || '');
  if (!NODE_ID_RE.test(pid)) throw Object.assign(new Error('節點 id 不正確'), { code: 400 });
  const prev = db.items[pid] || null;
  const norm = normalizeSummaryData(input, { fallbackTitle: (prev && prev.title) || '重點摘要' });
  const gk = GROUP_KEY_RE.test(String(groupKey || '')) ? String(groupKey) : ((prev && prev.groupKey) || '');
  const rec = {
    id: summaryNodeId(pid),
    parent: pid,
    groupKey: gk,
    source: source || (prev && prev.source) || 'claude',
    title: norm.title,
    layout: norm.layout,
    items: norm.items,
    customPrompt: input.customPrompt !== undefined
      ? String(input.customPrompt || '').trim().slice(0, LIMITS.customPrompt)
      : ((prev && prev.customPrompt) || ''),
    links: normalizeLinks(prev && prev.links),
    updatedAt: new Date().toISOString(),
  };
  db.items[pid] = rec;
  inFlight.delete(pid);
  save();
  rev++;
  return rec;
}

function remove(parentTurnId) {
  const pid = String(parentTurnId || '');
  let changed = false;
  if (db.items[pid]) { delete db.items[pid]; save(); changed = true; }
  if (inFlight.delete(pid)) changed = true;
  if (changed) rev++;
  return changed;
}

function normalizeLinks(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const v of raw) {
    const id = String(v || '');
    if (NODE_ID_RE.test(id) && !out.includes(id)) out.push(id);
    if (out.length >= LIMITS.maxLinks) break;
  }
  return out;
}

// 「載入」連結：把摘要節點以 Path 串到其他對話節點，於該節點接續／開分支時自動貼入終端機
function setLink(parentTurnId, targetTurnId, { unlink = false } = {}) {
  const pid = String(parentTurnId || '');
  const tid = String(targetTurnId || '');
  if (!NODE_ID_RE.test(pid) || !NODE_ID_RE.test(tid)) throw Object.assign(new Error('節點 id 不正確'), { code: 400 });
  const rec = db.items[pid];
  if (!rec) throw Object.assign(new Error('找不到這張摘要（可能仍在生成中）'), { code: 404 });
  if (pid === tid) throw Object.assign(new Error('不能把摘要載入到它自己的來源節點'), { code: 400 });
  const links = normalizeLinks(rec.links);
  const idx = links.indexOf(tid);
  if (unlink) {
    if (idx < 0) return { rec, changed: false };
    links.splice(idx, 1);
  } else {
    if (idx >= 0) return { rec, changed: false };
    if (links.length >= LIMITS.maxLinks) throw Object.assign(new Error(`每張摘要最多載入 ${LIMITS.maxLinks} 個節點`), { code: 400 });
    links.push(tid);
  }
  rec.links = links;
  save();
  rev++;
  return { rec, changed: true };
}

// 節點被刪除時，同步移除指向這些節點的載入連結
function removeLinksToTurns(turnIds) {
  const drop = new Set((turnIds || []).map(String));
  if (!drop.size) return 0;
  let removed = 0;
  for (const pid of Object.keys(db.items)) {
    const rec = db.items[pid];
    if (!rec || !Array.isArray(rec.links) || !rec.links.length) continue;
    const next = rec.links.filter(id => !drop.has(id));
    if (next.length !== rec.links.length) {
      removed += rec.links.length - next.length;
      rec.links = next;
    }
  }
  if (removed) { save(); rev++; }
  return removed;
}

// 取得某群組所有與既有回合節點對應的摘要（含進行中 / 失敗狀態）
function listForTurns(turnsMap) {
  const out = [];
  if (!turnsMap) return out;
  let seen = null;
  if (inFlight.size) {
    seen = new Set();
    for (const [pid, fl] of inFlight) {
      if (!turnsMap.has(pid)) continue;
      seen.add(pid);
      const saved = db.items[pid] || null;
      out.push({
        id: summaryNodeId(pid),
        parent: pid,
        source: fl.source || (saved && saved.source) || 'claude',
        status: fl.status, // 'generating' | 'error'
        error: fl.error || '',
        title: (saved && saved.title) || (fl.status === 'generating' ? '正在生成 AI 摘要…' : 'AI 摘要失敗'),
        layout: (saved && saved.layout) || 'list',
        items: (saved && saved.items) || [],
        customPrompt: fl.customPrompt || (saved && saved.customPrompt) || '',
        links: normalizeLinks(saved && saved.links).filter(id => turnsMap.has(id)),
        updatedAt: (saved && saved.updatedAt) || fl.startedAt || new Date().toISOString(),
      });
    }
  }
  for (const pid in db.items) {
    if (!Object.prototype.hasOwnProperty.call(db.items, pid)) continue;
    if ((seen && seen.has(pid)) || !turnsMap.has(pid)) continue;
    out.push({
      ...db.items[pid],
      links: normalizeLinks(db.items[pid].links).filter(id => turnsMap.has(id)),
      status: 'ready',
      error: '',
    });
  }
  return out;
}

function buildTurnTranscriptText(detail) {
  if (!detail) return '';
  const parts = [];
  if (detail.text) parts.push(`【使用者提問】\n${String(detail.text).trim()}`);
  const replies = [];
  const tools = [];
  if (Array.isArray(detail.items)) {
    for (const it of detail.items) {
      if (it.t === 'text' && it.text && it.text.trim()) {
        replies.push(it.text.trim());
      } else if (it.t === 'user' && it.text && it.text.trim()) {
        replies.push(`【補充提問】\n${it.text.trim()}`);
      } else if (it.t === 'tool' && it.name) {
        tools.push(`${it.name}: ${String(it.summary || '').slice(0, 120)}`);
      }
    }
  }
  if (replies.length) {
    parts.push(`【AI 回覆內容】\n${replies.join('\n\n')}`);
  }
  if (tools.length && replies.join('').length < 400) {
    parts.push(`【執行工具摘要】\n${tools.slice(0, 12).join('\n')}`);
  }
  const combined = parts.join('\n\n');
  if (combined.length <= LIMITS.transcriptChars) return combined;
  // 保留開頭與結尾（結尾通常是最終歸納結論）
  const head = Math.floor(LIMITS.transcriptChars * 0.45);
  const tail = LIMITS.transcriptChars - head - 40;
  return `${combined.slice(0, head)}\n\n…（中間省略）…\n\n${combined.slice(-tail)}`;
}

function buildBranchTranscriptText(details, maxChars = LIMITS.branchTranscriptChars) {
  const list = Array.isArray(details) ? details.filter(Boolean) : [];
  if (!list.length) return '';
  if (list.length === 1) return buildTurnTranscriptText(list[0]);
  const n = list.length;
  const perTurnBudget = Math.max(1200, Math.floor((maxChars - n * 32) / n));
  const sections = list.map((d, idx) => {
    const raw = buildTurnTranscriptText(d);
    let body = raw;
    // 最後一回合保留更多預算（往往包含最新決定），過長時保留頭尾
    const cap = idx === n - 1 ? Math.max(perTurnBudget, Math.floor(maxChars * 0.35)) : perTurnBudget;
    if (body.length > cap) {
      const head = Math.floor(cap * 0.4);
      const tail = cap - head - 20;
      body = `${body.slice(0, head)}\n…（中間省略）…\n${body.slice(-tail)}`;
    }
    return `=== 支線第 ${idx + 1}/${n} 回合 ===\n${body}`;
  });
  const combined = sections.join('\n\n');
  if (combined.length <= maxChars) return combined;
  const head = Math.floor(maxChars * 0.35);
  const tail = maxChars - head - 40;
  return `${combined.slice(0, head)}\n\n…（較早支線細節省略）…\n\n${combined.slice(-tail)}`;
}

function buildSummaryPrompt(detail, customPrompt = '', branchDetails = null) {
  const list = Array.isArray(branchDetails) && branchDetails.length > 1 ? branchDetails : null;
  const content = list ? buildBranchTranscriptText(list) : buildTurnTranscriptText(detail);
  const extra = String(customPrompt || '').trim().slice(0, LIMITS.customPrompt);
  const intro = list
    ? `你是 Session Mind 心智圖的精簡視覺摘要助手。請閱讀以下這條分支從分岔點到目前節點的連續 ${list.length} 個對話回合（依時間先後排列），以後面修正覆蓋前面草稿，將整條分支收斂出的核心重點與最終結論濃縮成一張可一眼掃讀的精簡圖卡 JSON。`
    : '你是 Session Mind 心智圖的精簡視覺摘要助手。請閱讀以下單一對話回合的提問與 AI 回覆，將其中的核心重點、歸納出的幾件事或關鍵概念，濃縮成一張可一眼掃讀的精簡圖卡 JSON。';
  return [
    INTERNAL_MARKER,
    intro,
    '規則：',
    '1. 只輸出純 JSON 物件，不要任何解釋、前言或 Markdown 圍欄。',
    '2. JSON 欄位必須為：{"title": string, "layout": "list"|"steps"|"compare", "items": [{"icon": string, "label": string, "detail": string}]}。',
    '3. title 為 6～20 字總結標題；items 抓出最核心的 2～5 個重點（若原文明確歸納為三件事／三個概念，請精準保留這 3 項）。',
    '4. 每個 item 的 label 必須精短（4～14 字），detail 為一句清楚說明（10～45 字），使用與原文相同的語言（繁體中文優先）。',
    `5. icon 必須從以下清單挑選最貼切的名稱：${ALLOWED_ICONS.join(', ')}。`,
    '6. layout 挑選原則：有先後流程選 "steps"、有方案比較選 "compare"、其餘並列重點選 "list"。',
    extra ? `7. 使用者額外指定重點方向：${extra}` : '',
    '',
    list ? `--- 分支對話內容（共 ${list.length} 回合） ---` : '--- 對話回合內容 ---',
    content,
  ].filter(Boolean).join('\n');
}

function tryParseJsonObject(str) {
  const s = String(str || '').trim();
  if (!s) return null;
  try {
    const v = JSON.parse(s);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch { /* try fallback */ }
  // 嘗試從 ```json ... ``` 區塊擷取
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    try {
      const v = JSON.parse(fence[1].trim());
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch { /* ignore */ }
  }
  // 嘗試擷取最外層 { ... }
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try {
      const v = JSON.parse(s.slice(first, last + 1));
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch { /* ignore */ }
  }
  return null;
}

// 解析 claude -p / agy -p 的輸出（支援 --output-format json 包裝與純文字 JSON）
function parseSummaryOutput(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) throw new Error('CLI 未回傳任何內容');

  let conversationId = '';
  const top = tryParseJsonObject(raw);
  if (top) {
    if (typeof top.session_id === 'string') conversationId = top.session_id;
    else if (typeof top.conversation_id === 'string') conversationId = top.conversation_id;
    else if (typeof top.conversationId === 'string') conversationId = top.conversationId;

    // 1) Claude / agy --json-schema 常見欄位：structured_output
    if (top.structured_output && typeof top.structured_output === 'object') {
      return { data: normalizeSummaryData(top.structured_output), conversationId };
    }
    // 2) 直接就是目標 schema 物件
    if (Array.isArray(top.items) && typeof top.title === 'string') {
      return { data: normalizeSummaryData(top), conversationId };
    }
    // 3) --output-format json 包裝在 result / response / text / content 裡
    for (const k of ['result', 'response', 'text', 'output', 'content']) {
      const val = top[k];
      if (!val) continue;
      if (typeof val === 'object' && Array.isArray(val.items)) {
        return { data: normalizeSummaryData(val), conversationId };
      }
      if (typeof val === 'string') {
        const inner = tryParseJsonObject(val);
        if (inner && Array.isArray(inner.items)) {
          return { data: normalizeSummaryData(inner), conversationId };
        }
      }
    }
    if (top.is_error && top.result) {
      throw new Error(String(top.result).slice(0, 240));
    }
  }

  // 最後嘗試逐行（NDJSON / stream-json 輸出）
  const lines = raw.split(/\r?\n/).reverse();
  for (const line of lines) {
    const obj = tryParseJsonObject(line);
    if (!obj) continue;
    if (obj.structured_output && Array.isArray(obj.structured_output.items)) {
      return { data: normalizeSummaryData(obj.structured_output), conversationId };
    }
    if (Array.isArray(obj.items) && typeof obj.title === 'string') {
      return { data: normalizeSummaryData(obj), conversationId };
    }
    if (typeof obj.result === 'string') {
      const inner = tryParseJsonObject(obj.result);
      if (inner && Array.isArray(inner.items)) {
        return { data: normalizeSummaryData(inner), conversationId };
      }
    }
  }

  throw new Error('無法解析 AI 回傳的摘要結構，請重試');
}

function cleanCliEnv() {
  const KEEP = new Set(['CLAUDE_CODE_GIT_BASH_PATH', 'CLAUDE_CONFIG_DIR']);
  const STRIP = new Set(['CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT']);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    KEEP.has(k) || (!/^CLAUDE_CODE_/.test(k) && !STRIP.has(k))
  ));
  env.NO_COLOR = '1';
  return env;
}

// 以精簡 system prompt 取代 Claude Code 預設的大型 agent system prompt（實測輸入 6.0k → 2.8k token），
// 結構化輸出仍由 --json-schema 約束、具體規則由 stdin 的使用者 prompt 提供。
const CLI_SYSTEM_PROMPT = '你是 Session Mind 的結構化輸出助手：只依照使用者訊息中的指示整理內容，並以指定的 JSON schema 回傳結果，不執行其他任務。';
// 摘要不需要專案的 CLAUDE.md / auto memory：Claude 改在獨立空目錄執行，避免把對話所在專案的上下文帶進 Haiku。
const CLI_SANDBOX_DIR = path.join(DIR, 'cli-sandbox');

function claudeHeadlessArgs(schemaStr, model = '') {
  return [
    '-p', '--no-session-persistence', '--tools', '', '--output-format', 'json', '--json-schema', schemaStr,
    '--system-prompt', CLI_SYSTEM_PROMPT,
    '--model', model || process.env.SESSION_MIND_SUMMARY_MODEL || 'haiku',
  ];
}

function ensureSandboxDir() {
  try {
    fs.mkdirSync(CLI_SANDBOX_DIR, { recursive: true });
    return CLI_SANDBOX_DIR;
  } catch {
    return os.homedir();
  }
}

// model：選填，覆寫 Claude 使用的模型（例如「存成技能」用 sonnet）；agy 沿用其預設模型
function buildCliInvocation({ source = 'claude', cwd = '', wslDistro = '', schema = SUMMARY_JSON_SCHEMA, model = '' } = {}) {
  const eng = source === 'agy' ? 'agy' : 'claude';
  const schemaStr = JSON.stringify(schema || SUMMARY_JSON_SCHEMA);

  if (process.platform === 'win32' && wslDistro) {
    const cliName = eng === 'agy' ? 'agy' : 'claude';
    const cliArgs = eng === 'agy'
      ? ['-p', '--disable-slash-commands', '--output-format', 'json', '--json-schema', schemaStr, '--effort', 'low']
      : claudeHeadlessArgs(schemaStr, model);
    const wslArgs = ['-d', wslDistro];
    // Claude 在 WSL 家目錄執行（不讀專案 CLAUDE.md）；agy 維持原工作目錄
    const wslCwd = eng === 'claude' ? '~' : (cwd ? (cwd.startsWith('/') ? cwd : wsl.winToWslPath(cwd)) : '');
    if (wslCwd) wslArgs.push('--cd', wslCwd);
    wslArgs.push('--exec', 'bash', '-lc', `export PATH="$HOME/.local/bin:$HOME/.claude/local:$PATH"; exec ${cliName} "$@"`, '_', ...cliArgs);
    return { bin: 'wsl.exe', args: wslArgs, cwd: os.homedir(), shell: false };
  }

  const bin = eng === 'agy' ? terminal.AGY_BIN : terminal.CLAUDE_BIN;
  const isBatch = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin);
  const args = eng === 'agy'
    ? (isBatch
      ? ['-p', '--disable-slash-commands', '--output-format', 'json', '--effort', 'low']
      : ['-p', '--disable-slash-commands', '--output-format', 'json', '--json-schema', schemaStr, '--effort', 'low'])
    : (isBatch
      ? ['-p', '--no-session-persistence', '--output-format', 'json', '--model', model || process.env.SESSION_MIND_SUMMARY_MODEL || 'haiku']
      : claudeHeadlessArgs(schemaStr, model));

  if (eng === 'claude') return { bin, args, cwd: ensureSandboxDir(), shell: isBatch };

  let safeCwd = os.homedir();
  if (cwd && fs.existsSync(cwd)) {
    try { if (fs.statSync(cwd).isDirectory()) safeCwd = cwd; } catch { /* ignore */ }
  }
  return { bin, args, cwd: safeCwd, shell: isBatch };
}

function runCliSummary({ source = 'claude', prompt, cwd = '', wslDistro = '' }) {
  // 支援環境變數模擬模式（供 Playwright UI 測試使用，免消耗外部模型額度）
  if (process.env.SESSION_MIND_SUMMARY_MOCK === '1') {
    return new Promise((resolve) => {
      setTimeout(() => {
        resolve({
          data: {
            title: source === 'agy' ? 'Antigravity 重點歸納' : '核心結論三重點',
            layout: 'list',
            items: [
              { icon: 'target', label: '核心目標確認', detail: '釐清主要問題範圍與最終交付標準' },
              { icon: 'zap', label: '關鍵效能優化', detail: '透過快取與增量更新降低重複運算成本' },
              { icon: 'check-circle', label: '驗證與下一步', detail: '補齊自動化測試並維持原有介面相容' },
            ],
          },
          conversationId: '',
        });
      }, 120);
    });
  }

  if (typeof customRunner === 'function') {
    return Promise.resolve(customRunner({ source, prompt, cwd, wslDistro }));
  }

  return spawnStructuredCli({ source, prompt, cwd, wslDistro, schema: SUMMARY_JSON_SCHEMA, parse: parseSummaryOutput, label: 'AI 摘要' });
}

// 共用的無頭 CLI 執行器：摘要圖卡、暫存擷取、AI 整理與定案總結皆透過此函式 spawn claude/agy -p，
// 以 stdin 傳入 prompt、依 schema 要求結構化輸出，並交由 parse 解析 stdout。
function spawnStructuredCli({ source = 'claude', prompt, cwd = '', wslDistro = '', schema = SUMMARY_JSON_SCHEMA, parse = parseSummaryOutput, label = 'AI 執行', model = '', timeoutMs = 0 }) {
  const inv = buildCliInvocation({ source, cwd, wslDistro, schema, model });
  const limitMs = timeoutMs || LIMITS.timeoutMs;
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(inv.bin, inv.args, {
      cwd: inv.cwd,
      env: cleanCliEnv(),
      shell: inv.shell,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
      reject(Object.assign(new Error(`${label}逾時（超過 ${Math.round(limitMs / 1000)} 秒）`), { code: 504 }));
    }, limitMs);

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
        return reject(Object.assign(new Error(`${label}失敗：${msg}`), { code: 502 }));
      }
      try {
        const parsed = parse(stdout);
        if (source === 'agy' && parsed.conversationId) {
          hiddenAgyIds.add(parsed.conversationId);
        }
        resolve(parsed);
      } catch (e) {
        reject(Object.assign(new Error(e.message || `無法解析${label}輸出`), { code: 502 }));
      }
    });

    try {
      child.stdin.write(prompt, 'utf8');
      child.stdin.end();
    } catch { /* ignore */ }
  });
}

// run：選填，自訂 AI 呼叫（例如「AI 整理」一次產出圖卡＋暫存條目），需回傳 { data: 圖卡資料 }。
async function generate({ parentTurnId, groupKey = '', source = 'claude', detail, branchDetails = null, customPrompt = '', cwd = '', wslDistro = '', onStateChange = null, run = null }) {
  const pid = String(parentTurnId || '');
  if (!NODE_ID_RE.test(pid)) throw Object.assign(new Error('節點 id 不正確'), { code: 400 });
  if (!detail) throw Object.assign(new Error('找不到目標回合內容'), { code: 404 });

  const existingFlight = inFlight.get(pid);
  if (existingFlight && existingFlight.status === 'generating') {
    throw Object.assign(new Error('這個節點正在生成摘要中，請稍候'), { code: 409 });
  }

  const prompt = typeof run === 'function' ? '' : buildSummaryPrompt(detail, customPrompt, branchDetails);
  const normSource = source === 'agy' ? 'agy' : 'claude';

  inFlight.set(pid, {
    id: summaryNodeId(pid),
    parent: pid,
    groupKey,
    source: normSource,
    status: 'generating',
    error: '',
    customPrompt: String(customPrompt || '').trim().slice(0, LIMITS.customPrompt),
    startedAt: new Date().toISOString(),
  });
  rev++;
  if (typeof onStateChange === 'function') onStateChange();

  try {
    const { data } = typeof run === 'function'
      ? await run({ source: normSource })
      : await runCliSummary({ source: normSource, prompt, cwd, wslDistro });
    const saved = setManual(pid, { ...data, customPrompt }, { groupKey, source: normSource });
    if (typeof onStateChange === 'function') onStateChange();
    return saved;
  } catch (err) {
    inFlight.set(pid, {
      id: summaryNodeId(pid),
      parent: pid,
      groupKey,
      source: normSource,
      status: 'error',
      error: String(err.message || err).slice(0, 260),
      customPrompt: String(customPrompt || '').trim().slice(0, LIMITS.customPrompt),
      startedAt: new Date().toISOString(),
    });
    rev++;
    if (typeof onStateChange === 'function') onStateChange();
    throw err;
  }
}

function recordHiddenAgyId(convId) {
  if (convId) hiddenAgyIds.add(String(convId));
}

function isInternalAgyConversation(convId, firstPromptText = '') {
  if (convId && hiddenAgyIds.has(String(convId))) return true;
  if (firstPromptText && String(firstPromptText).includes(INTERNAL_MARKER)) return true;
  return false;
}

function setRunner(fn) { customRunner = fn; }

module.exports = {
  INTERNAL_MARKER,
  ALLOWED_ICONS,
  SUMMARY_JSON_SCHEMA,
  FILE,
  get,
  getBySummaryId,
  getInFlight,
  setManual,
  remove,
  setLink,
  removeLinksToTurns,
  listForTurns,
  generate,
  collectBranchTurnIds,
  buildTurnTranscriptText,
  buildBranchTranscriptText,
  buildSummaryPrompt,
  buildCliInvocation,
  spawnStructuredCli,
  cleanCliEnv,
  tryParseJsonObject,
  parseSummaryOutput,
  normalizeSummaryData,
  normalizeIcon,
  normalizeLayout,
  recordHiddenAgyId,
  isInternalAgyConversation,
  setRunner,
  rev: () => rev,
};
