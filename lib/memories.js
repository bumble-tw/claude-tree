// 跨對話／跨節點多暫存記憶區（Working Memory Slots）與最終定案總結（Synthesis）管理。
// 儲存位置：~/.session-mind/memories.json（暫存區跨 session 共用，定案總結依 groupKey 掛載於畫布，不汙染原對話紀錄）。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const summaries = require('./summaries');

const CUSTOM_DIR = process.env.SESSION_MIND_DATA_DIR || '';
const DIR = CUSTOM_DIR ? path.resolve(CUSTOM_DIR) : path.join(os.homedir(), '.session-mind');
const FILE = path.join(DIR, 'memories.json');

const GROUP_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SLOT_ID_RE = /^[\w-]{1,64}$/;
const NODE_ID_RE = /^[\w-]{1,96}$/;
const ENTRY_STATUSES = new Set(['tentative', 'decided', 'discarded']);
const ENTRY_ORIGINS = new Set(['ai', 'selection', 'manual']);

const DEFAULT_SLOT_ID = 'slot-default';
const DEFAULT_SLOT_NAME = '預設暫存區';

const LIMITS = {
  maxSlots: 20,
  slotName: 40,
  workingItems: 40,
  synthesesPerGroup: 30,
  entryText: 2000,
  turnLabel: 120,
  groupTitle: 120,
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

// 「AI 整理」：一次 AI 呼叫同時產出畫布摘要圖卡（card）與暫存記憶條目（entries），避免重複讀取同一份逐字稿。
const DIGEST_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['card', 'entries'],
  properties: {
    card: summaries.SUMMARY_JSON_SCHEMA,
    entries: EXTRACT_JSON_SCHEMA.properties.entries,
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

function makeDefaultSlot(now = new Date().toISOString()) {
  return {
    id: DEFAULT_SLOT_ID,
    name: DEFAULT_SLOT_NAME,
    working: [],
    createdAt: now,
    updatedAt: now,
  };
}

let db = { version: 2, activeSlotId: DEFAULT_SLOT_ID, slots: [makeDefaultSlot()], groups: {} };
let rev = 0;
// slotId -> Map<jobId, { id, slotId, groupKey, groupTitle, turnId, turnLabel, source, status: 'generating'|'error', error, startedAt }>
const extractingBySlot = new Map();
// groupKey -> { id, parent, groupKey, slotId, slotName, source, status: 'generating'|'error', error, customPrompt, sourceTurnIds, startedAt }
const synthesizingByGroup = new Map();
let customRunner = null;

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

function normalizeGroupKey(raw) {
  const s = String(raw || '').trim();
  return (s && GROUP_KEY_RE.test(s)) ? s : '';
}

function normalizeGroupTitle(raw) {
  return String(raw || '').replace(/[\r\n]+/g, ' ').trim().slice(0, LIMITS.groupTitle);
}

function normalizeSlotName(raw) {
  return String(raw || '').replace(/[\r\n]+/g, ' ').trim().slice(0, LIMITS.slotName);
}

function assertGroupKey(groupKey) {
  const k = String(groupKey || '').trim();
  if (!GROUP_KEY_RE.test(k)) throw Object.assign(new Error('群組 key 不正確'), { code: 400 });
  return k;
}

function normalizeLoadedEntry(e, fallbackGroupKey = '') {
  if (!e || typeof e !== 'object') return null;
  const text = String(e.text || '').replace(/\r\n/g, '\n').trim().slice(0, LIMITS.entryText);
  if (!text) return null;
  const now = new Date().toISOString();
  return {
    id: (typeof e.id === 'string' && e.id.trim()) ? e.id.trim() : genId('mem'),
    groupKey: normalizeGroupKey(e.groupKey || fallbackGroupKey),
    groupTitle: normalizeGroupTitle(e.groupTitle || ''),
    turnId: normalizeTurnId(e.turnId),
    turnLabel: normalizeTurnLabel(e.turnLabel),
    text,
    status: normalizeStatus(e.status, 'tentative'),
    origin: normalizeOrigin(e.origin, 'manual'),
    createdAt: e.createdAt || now,
    updatedAt: e.updatedAt || e.createdAt || now,
  };
}

function sanitizeLoadedSlots() {
  const now = new Date().toISOString();
  if (!Array.isArray(db.slots) || !db.slots.length) {
    db.slots = [makeDefaultSlot(now)];
  }
  const seen = new Set();
  const cleanSlots = [];
  for (const s of db.slots) {
    if (!s || typeof s !== 'object') continue;
    const id = (typeof s.id === 'string' && SLOT_ID_RE.test(s.id.trim()) && !seen.has(s.id.trim()))
      ? s.id.trim()
      : genId('slot');
    seen.add(id);
    const name = normalizeSlotName(s.name) || (cleanSlots.length === 0 ? DEFAULT_SLOT_NAME : `暫存區 ${cleanSlots.length + 1}`);
    const working = Array.isArray(s.working)
      ? s.working.map(e => normalizeLoadedEntry(e)).filter(Boolean).slice(0, LIMITS.workingItems)
      : [];
    cleanSlots.push({
      id,
      name,
      working,
      createdAt: s.createdAt || now,
      updatedAt: s.updatedAt || s.createdAt || now,
    });
    if (cleanSlots.length >= LIMITS.maxSlots) break;
  }
  if (!cleanSlots.length) cleanSlots.push(makeDefaultSlot(now));
  db.slots = cleanSlots;
  if (!db.slots.some(s => s.id === db.activeSlotId)) {
    db.activeSlotId = db.slots[0].id;
  }
  if (!db.groups || typeof db.groups !== 'object' || Array.isArray(db.groups)) {
    db.groups = {};
  }
  db.version = 2;
}

function ensureSlotIntegrity() {
  if (!Array.isArray(db.slots) || !db.slots.length) {
    db.slots = [makeDefaultSlot()];
  }
  if (!db.slots.some(s => s && s.id === db.activeSlotId)) {
    db.activeSlotId = db.slots[0].id;
  }
  if (!db.groups || typeof db.groups !== 'object' || Array.isArray(db.groups)) {
    db.groups = {};
  }
  db.version = 2;
}

function loadFromDisk() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (!raw || typeof raw !== 'object') return;
    const rawGroups = (raw.groups && typeof raw.groups === 'object' && !Array.isArray(raw.groups)) ? raw.groups : {};
    if (Array.isArray(raw.slots) && raw.slots.length) {
      db = {
        version: 2,
        activeSlotId: typeof raw.activeSlotId === 'string' ? raw.activeSlotId : DEFAULT_SLOT_ID,
        slots: raw.slots,
        groups: rawGroups,
      };
      sanitizeLoadedSlots();
      return;
    }
    // v1 -> v2 自動遷移：保留原定案總結，將既有群組暫存條目轉為跨 session 暫存區
    const now = new Date().toISOString();
    const migratedSlots = [];
    const nextGroups = {};
    const legacyWithWorking = [];
    for (const [gk, g] of Object.entries(rawGroups)) {
      if (!g || typeof g !== 'object') continue;
      const working = Array.isArray(g.working)
        ? g.working.map(e => normalizeLoadedEntry(e, gk)).filter(Boolean)
        : [];
      const syntheses = Array.isArray(g.syntheses) ? g.syntheses : [];
      if (working.length) legacyWithWorking.push({ gk, working, updatedAt: g.updatedAt || now });
      if (syntheses.length) {
        nextGroups[gk] = { syntheses, updatedAt: g.updatedAt || now };
      }
    }
    if (!legacyWithWorking.length) {
      migratedSlots.push(makeDefaultSlot(now));
    } else if (legacyWithWorking.length === 1) {
      const only = legacyWithWorking[0];
      migratedSlots.push({
        id: DEFAULT_SLOT_ID,
        name: DEFAULT_SLOT_NAME,
        working: only.working.slice(0, LIMITS.workingItems),
        createdAt: only.updatedAt || now,
        updatedAt: only.updatedAt || now,
      });
    } else {
      legacyWithWorking.slice(0, LIMITS.maxSlots).forEach((item, idx) => {
        migratedSlots.push({
          id: idx === 0 ? DEFAULT_SLOT_ID : genId('slot'),
          name: idx === 0 ? DEFAULT_SLOT_NAME : `暫存區 ${idx + 1}`,
          working: item.working.slice(0, LIMITS.workingItems),
          createdAt: item.updatedAt || now,
          updatedAt: item.updatedAt || now,
        });
      });
    }
    db = {
      version: 2,
      activeSlotId: migratedSlots[0].id,
      slots: migratedSlots,
      groups: nextGroups,
    };
    sanitizeLoadedSlots();
  } catch (e) {
    if (e.code !== 'ENOENT') {
      try { fs.copyFileSync(FILE, FILE + '.broken-' + Date.now()); } catch { /* ignore */ }
      console.error('memories.json 讀取失敗，已備份並改用空白資料：', e.message);
    }
  }
}
loadFromDisk();

function save() {
  ensureSlotIntegrity();
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1), 'utf8');
  fs.renameSync(tmp, FILE);
}

function getSlotById(slotId) {
  ensureSlotIntegrity();
  const id = String(slotId || '').trim();
  if (!id) return null;
  return db.slots.find(s => s.id === id) || null;
}

function getActiveSlot() {
  ensureSlotIntegrity();
  return db.slots.find(s => s.id === db.activeSlotId) || db.slots[0];
}

function resolveSlot(slotId, { strict = false } = {}) {
  ensureSlotIntegrity();
  const id = String(slotId || '').trim();
  if (!id) return getActiveSlot();
  const found = db.slots.find(s => s.id === id);
  if (!found && strict) throw Object.assign(new Error('找不到指定的暫存區'), { code: 404 });
  return found || getActiveSlot();
}

function nextDefaultSlotName() {
  const used = new Set(db.slots.map(s => s.name));
  for (let i = 2; i <= LIMITS.maxSlots + 5; i++) {
    const cand = `暫存區 ${i}`;
    if (!used.has(cand)) return cand;
  }
  return `暫存區 ${db.slots.length + 1}`;
}

function listSlots() {
  ensureSlotIntegrity();
  return db.slots.map(s => {
    const extMap = extractingBySlot.get(s.id);
    const extracting = extMap ? [...extMap.values()] : [];
    return {
      id: s.id,
      name: s.name,
      working: s.working,
      extracting,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    };
  });
}

function createSlot({ name = '', activate = true } = {}) {
  ensureSlotIntegrity();
  if (db.slots.length >= LIMITS.maxSlots) {
    throw Object.assign(new Error(`最多可建立 ${LIMITS.maxSlots} 個暫存區`), { code: 400 });
  }
  const now = new Date().toISOString();
  const cleanName = normalizeSlotName(name) || nextDefaultSlotName();
  const slot = {
    id: genId('slot'),
    name: cleanName,
    working: [],
    createdAt: now,
    updatedAt: now,
  };
  db.slots.push(slot);
  if (activate !== false) db.activeSlotId = slot.id;
  save();
  rev++;
  return slot;
}

function renameSlot(slotId, name) {
  const slot = resolveSlot(slotId, { strict: true });
  const cleanName = normalizeSlotName(name);
  if (!cleanName) throw Object.assign(new Error('暫存區名稱不能為空'), { code: 400 });
  slot.name = cleanName;
  slot.updatedAt = new Date().toISOString();
  save();
  rev++;
  return slot;
}

function deleteSlot(slotId) {
  ensureSlotIntegrity();
  if (db.slots.length <= 1) {
    throw Object.assign(new Error('至少需保留一個暫存區'), { code: 400 });
  }
  const id = String(slotId || '').trim();
  const idx = db.slots.findIndex(s => s.id === id);
  if (idx < 0) throw Object.assign(new Error('找不到指定的暫存區'), { code: 404 });
  db.slots.splice(idx, 1);
  extractingBySlot.delete(id);
  if (db.activeSlotId === id) {
    db.activeSlotId = db.slots[Math.max(0, idx - 1)].id;
  }
  save();
  rev++;
  return true;
}

function setActiveSlot(slotId) {
  const slot = resolveSlot(slotId, { strict: true });
  if (db.activeSlotId !== slot.id) {
    db.activeSlotId = slot.id;
    save();
    rev++;
  }
  return slot;
}

function ensureGroup(groupKey) {
  const k = assertGroupKey(groupKey);
  if (!db.groups[k] || typeof db.groups[k] !== 'object') {
    db.groups[k] = { syntheses: [], updatedAt: new Date().toISOString() };
  }
  const g = db.groups[k];
  if (!Array.isArray(g.syntheses)) g.syntheses = [];
  return g;
}

function pruneEmptyGroup(groupKey) {
  const g = db.groups[groupKey];
  if (!g) return;
  if (!g.syntheses || !g.syntheses.length) {
    delete db.groups[groupKey];
  }
}

function getGlobalState() {
  ensureSlotIntegrity();
  const slots = listSlots();
  const active = slots.find(s => s.id === db.activeSlotId) || slots[0];
  return {
    activeSlotId: active.id,
    slots,
    working: active.working,
    extracting: active.extracting,
    syntheses: [],
    synthesizing: null,
  };
}

function getGroupState(groupKey) {
  const base = getGlobalState();
  const k = String(groupKey || '').trim();
  if (!k) return base;
  const g = db.groups[k];
  const synFlight = synthesizingByGroup.get(k) || null;
  return {
    ...base,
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

function findEntryLocation(entryId, preferredSlotId = '') {
  ensureSlotIntegrity();
  const id = String(entryId || '').trim();
  if (!id) return null;
  if (preferredSlotId) {
    const pref = getSlotById(preferredSlotId);
    if (pref) {
      const idx = pref.working.findIndex(x => x.id === id);
      if (idx >= 0) return { slot: pref, idx, entry: pref.working[idx] };
    }
  }
  for (const s of db.slots) {
    const idx = s.working.findIndex(x => x.id === id);
    if (idx >= 0) return { slot: s, idx, entry: s.working[idx] };
  }
  return null;
}

function addEntry(groupKey, input = {}) {
  // 支援 addEntry(groupKey, input) 與 addEntry(input) 兩種呼叫形式
  let gkRaw = groupKey;
  let opts = input;
  if (groupKey && typeof groupKey === 'object') {
    opts = groupKey;
    gkRaw = opts.groupKey || '';
  }
  const k = normalizeGroupKey(gkRaw || (opts && opts.groupKey) || '');
  const text = String((opts && opts.text) || '').replace(/\r\n/g, '\n').trim().slice(0, LIMITS.entryText);
  if (!text) throw Object.assign(new Error('暫存內容不能為空'), { code: 400 });

  let slot;
  if (opts && opts.newSlotName) {
    slot = createSlot({ name: opts.newSlotName, activate: opts.activate !== false });
  } else {
    slot = resolveSlot(opts && opts.slotId, { strict: Boolean(opts && opts.slotId) });
    if (opts && opts.activate && db.activeSlotId !== slot.id) {
      db.activeSlotId = slot.id;
    }
  }

  if (slot.working.length >= LIMITS.workingItems) {
    throw Object.assign(new Error(`暫存區「${slot.name}」最多保留 ${LIMITS.workingItems} 筆，請先總結、清理或改存其他暫存區`), { code: 400 });
  }
  const now = new Date().toISOString();
  const entry = {
    id: genId('mem'),
    groupKey: k,
    groupTitle: normalizeGroupTitle(opts && opts.groupTitle),
    turnId: normalizeTurnId(opts && opts.turnId),
    turnLabel: normalizeTurnLabel(opts && opts.turnLabel),
    text,
    status: normalizeStatus(opts && opts.status, 'tentative'),
    origin: normalizeOrigin(opts && opts.origin, 'manual'),
    createdAt: now,
    updatedAt: now,
  };
  slot.working.push(entry);
  slot.updatedAt = now;
  save();
  rev++;
  return entry;
}

function updateEntry(groupKey, entryId, patch = {}) {
  const loc = findEntryLocation(entryId, patch && patch.slotId);
  if (!loc) throw Object.assign(new Error('找不到暫存條目'), { code: 404 });
  const { slot, entry } = loc;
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
  if (patch.groupTitle !== undefined) {
    entry.groupTitle = normalizeGroupTitle(patch.groupTitle);
  }
  entry.updatedAt = new Date().toISOString();
  slot.updatedAt = entry.updatedAt;
  save();
  rev++;
  return entry;
}

function moveEntry(entryId, targetSlotId, { fromSlotId = '', newSlotName = '', activate = false } = {}) {
  const loc = findEntryLocation(entryId, fromSlotId);
  if (!loc) throw Object.assign(new Error('找不到暫存條目'), { code: 404 });
  const target = newSlotName
    ? createSlot({ name: newSlotName, activate })
    : resolveSlot(targetSlotId, { strict: true });
  if (loc.slot.id === target.id) {
    if (activate && db.activeSlotId !== target.id) {
      db.activeSlotId = target.id;
      save();
      rev++;
    }
    return loc.entry;
  }
  if (target.working.length >= LIMITS.workingItems) {
    throw Object.assign(new Error(`目標暫存區「${target.name}」已達上限 ${LIMITS.workingItems} 筆`), { code: 400 });
  }
  const now = new Date().toISOString();
  const [item] = loc.slot.working.splice(loc.idx, 1);
  item.updatedAt = now;
  target.working.push(item);
  loc.slot.updatedAt = now;
  target.updatedAt = now;
  if (activate) db.activeSlotId = target.id;
  save();
  rev++;
  return item;
}

function removeEntry(groupKey, entryId, slotId = '') {
  const id = String(entryId || '').trim();
  let changed = false;
  const loc = findEntryLocation(id, slotId);
  if (loc) {
    loc.slot.working.splice(loc.idx, 1);
    loc.slot.updatedAt = new Date().toISOString();
    save();
    changed = true;
  }
  for (const [sid, extMap] of extractingBySlot.entries()) {
    if (slotId && sid !== slotId) continue;
    if (extMap.delete(id)) {
      if (!extMap.size) extractingBySlot.delete(sid);
      changed = true;
    }
  }
  if (changed) rev++;
  return changed;
}

function clearWorking(groupKey, slotId = '') {
  const slot = resolveSlot(slotId, { strict: Boolean(slotId) });
  let changed = false;
  if (slot.working.length) {
    slot.working = [];
    slot.updatedAt = new Date().toISOString();
    save();
    changed = true;
  }
  if (extractingBySlot.delete(slot.id)) changed = true;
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
        slotId: fl.slotId || (saved && saved.slotId) || '',
        slotName: fl.slotName || (saved && saved.slotName) || '',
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

function formatExistingEntriesBlock(existingEntries) {
  return Array.isArray(existingEntries) && existingEntries.length
    ? existingEntries
        .filter(e => e && e.text)
        .map((e, i) => `M${i + 1} [${e.status === 'decided' ? '定案' : (e.status === 'discarded' ? '已作廢' : '暫定')}] ${e.text}`)
        .join('\n')
    : '（目前此暫存記憶區尚無條目）';
}

// 「AI 整理」合併提示詞：同一份逐字稿一次產出精簡圖卡（card）與暫存條目（entries）。
function buildDigestPrompt(detail, existingEntries = [], customPrompt = '', slotName = '', branchDetails = null) {
  const list = Array.isArray(branchDetails) && branchDetails.length > 1 ? branchDetails : null;
  const content = list
    ? summaries.buildBranchTranscriptText(list)
    : summaries.buildTurnTranscriptText(detail);
  const extra = String(customPrompt || '').trim().slice(0, LIMITS.customPrompt);
  const slotTitle = normalizeSlotName(slotName);
  const scopeText = list
    ? `以下這條分支從分岔點到目前節點的連續 ${list.length} 個對話回合（依時間先後排列，以後面修正覆蓋前面草稿）`
    : '以下單一對話回合的提問與 AI 回覆';
  return [
    summaries.INTERNAL_MARKER,
    `你是 Session Mind 的 AI 整理助手。請閱讀${scopeText}，一次完成兩件事：(A) 濃縮成一張可一眼掃讀的精簡圖卡 card；(B) 參考暫存區${slotTitle ? `「${slotTitle}」` : ''}已累積的暫存定義，擷取新確立、補充或修正的結論 entries 加入暫存記憶區。`,
    '規則：',
    '1. 只輸出純 JSON 物件，不要任何解釋、前言或 Markdown 圍欄。',
    '2. JSON 欄位必須為：{"card": {"title": string, "layout": "list"|"steps"|"compare", "items": [{"icon": string, "label": string, "detail": string}]}, "entries": [{"text": string, "status": "tentative"|"decided"}]}。',
    '3. card.title 為 6～20 字總結標題；card.items 抓出最核心的 2～5 個重點（若原文明確歸納為三件事／三個概念，請精準保留這 3 項）；label 4～14 字、detail 一句 10～45 字。',
    `4. card.items 的 icon 必須從以下清單挑選最貼切的名稱：${summaries.ALLOWED_ICONS.join(', ')}。`,
    '5. card.layout 挑選原則：有先後流程選 "steps"、有方案比較選 "compare"、其餘並列重點選 "list"。',
    '6. entries 輸出 1～3 條最關鍵的新增或修正結論；每條 12～140 字，精準保留具體規格、命名、邊界條件或決策理由（圖卡求精簡易讀，entries 求完整可執行，兩者不必逐字相同）。',
    '7. 不要重複照抄暫存記憶區裡已存在且未改動的條目；若推翻或調整了前面某條定義，請明確寫出「改為…」。status：仍在草案/討論中標 "tentative"，已明確拍板標 "decided"。',
    '8. 使用與原對話相同的語言（繁體中文優先）。',
    extra ? `9. 使用者額外指定重點方向：${extra}` : '',
    '',
    '--- 目前暫存記憶區已有條目 ---',
    formatExistingEntriesBlock(existingEntries),
    '',
    list ? `--- 分支對話內容（共 ${list.length} 回合） ---` : '--- 對話回合內容 ---',
    content,
  ].filter(Boolean).join('\n');
}

function buildExtractPrompt(detail, existingEntries = [], customPrompt = '', slotName = '', branchDetails = null) {
  const list = Array.isArray(branchDetails) && branchDetails.length > 1 ? branchDetails : null;
  const content = list
    ? summaries.buildBranchTranscriptText(list)
    : summaries.buildTurnTranscriptText(detail);
  const extra = String(customPrompt || '').trim().slice(0, LIMITS.customPrompt);
  const slotTitle = normalizeSlotName(slotName);
  const existingBlock = formatExistingEntriesBlock(existingEntries);
  const intro = list
    ? `你是 Session Mind 的暫存記憶擷取助手。請閱讀以下這條分支從分岔點到目前節點的連續 ${list.length} 個對話回合（依時間先後排列），並參考目前暫存區${slotTitle ? `「${slotTitle}」` : ''}已累積的暫存定義，以後面修正覆蓋前面草稿，擷取出這條分支最終確立、補充或修正的核心結論，加入暫存記憶區。`
    : `你是 Session Mind 的暫存記憶擷取助手。請閱讀以下單一對話回合的討論內容，並參考目前暫存區${slotTitle ? `「${slotTitle}」` : ''}已累積的暫存定義，只擷取出「本回合新確立、補充或修正」的重點定義／結論，加入暫存記憶區。`;
  return [
    summaries.INTERNAL_MARKER,
    intro,
    '規則：',
    '1. 只輸出純 JSON 物件，不要任何解釋、前言或 Markdown 圍欄。',
    '2. JSON 欄位必須為：{"entries": [{"text": string, "status": "tentative"|"decided"}]}。',
    '3. entries 輸出 1～3 條最關鍵的新增或修正結論；每條 12～140 字，精準保留具體規格、命名、邊界條件或決策理由，使用與原對話相同的語言（繁體中文優先）。',
    '4. 不要重複照抄暫存記憶區裡已存在且未改動的條目；若本分支／本回合推翻或調整了前面某條定義，請明確寫出「改為…」。',
    '5. status：若對話仍在草案/討論中標 "tentative"，若已明確拍板定案標 "decided"。',
    extra ? `6. 使用者額外指定擷取方向：${extra}` : '',
    '',
    '--- 目前暫存記憶區已有條目 ---',
    existingBlock,
    '',
    list ? `--- 分支對話內容（共 ${list.length} 回合） ---` : '--- 本回合對話內容 ---',
    content,
  ].filter(Boolean).join('\n');
}

function buildSynthesisPrompt(entries, customPrompt = '', slotName = '') {
  const extra = String(customPrompt || '').trim().slice(0, LIMITS.customPrompt);
  const slotTitle = normalizeSlotName(slotName);
  const listBlock = entries.map((e, i) => {
    const st = e.status === 'decided' ? '已定案' : (e.status === 'discarded' ? '已作廢／被推翻' : '暫定');
    const srcParts = [e.groupTitle, e.turnLabel].filter(Boolean);
    const src = srcParts.length ? `（來源：${srcParts.join(' · ')}）` : '';
    return `${i + 1}. [M${i + 1} · ${st}]${src} ${e.text}`;
  }).join('\n');
  return [
    summaries.INTERNAL_MARKER,
    `你是 Session Mind 的跨對話／跨節點定案總結助手。使用者在多個對話與節點間逐步討論並在暫存區${slotTitle ? `「${slotTitle}」` : ''}累積了以下暫存定義，請將它們融合成一份乾淨、無矛盾、可直接作為後續實作依據的最終定案總結 JSON。`,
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
        if (kind === 'digest') {
          const shortLbl = turnLabel ? `「${turnLabel.slice(0, 18)}」` : '本回合';
          resolve({
            data: {
              card: {
                title: source === 'agy' ? 'Antigravity 重點歸納' : '核心結論三重點',
                layout: 'list',
                items: [
                  { icon: 'target', label: '核心目標確認', detail: '釐清主要問題範圍與最終交付標準' },
                  { icon: 'zap', label: '關鍵效能優化', detail: '透過快取與增量更新降低重複運算成本' },
                  { icon: 'check-circle', label: '驗證與下一步', detail: '補齊自動化測試並維持原有介面相容' },
                ],
              },
              entries: [
                { text: `${shortLbl}確立暫時定義：採用模組化設計並保留原有介面相容`, status: 'tentative' },
              ],
            },
            conversationId: '',
          });
        } else if (kind === 'extract') {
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

  return summaries.spawnStructuredCli({
    source,
    prompt,
    cwd,
    wslDistro,
    schema,
    label: 'AI 執行',
    parse: (stdout) => parseStructuredOutput(stdout, predicate, errorMsg),
  });
}

async function extractFromTurn({
  groupKey,
  groupTitle = '',
  slotId = '',
  newSlotName = '',
  activate = true,
  turnId,
  turnLabel = '',
  source = 'claude',
  detail,
  branchDetails = null,
  customPrompt = '',
  cwd = '',
  wslDistro = '',
  onStateChange = null,
}) {
  const k = assertGroupKey(groupKey);
  const tid = normalizeTurnId(turnId);
  if (!tid) throw Object.assign(new Error('節點 id 不正確'), { code: 400 });
  if (!detail) throw Object.assign(new Error('找不到目標回合內容'), { code: 404 });

  const slot = newSlotName
    ? createSlot({ name: newSlotName, activate })
    : resolveSlot(slotId, { strict: Boolean(slotId) });
  if (activate && db.activeSlotId !== slot.id) {
    db.activeSlotId = slot.id;
    save();
  }
  const sid = slot.id;

  let extMap = extractingBySlot.get(sid);
  if (!extMap) {
    extMap = new Map();
    extractingBySlot.set(sid, extMap);
  }
  for (const job of extMap.values()) {
    if (job.groupKey === k && job.turnId === tid && job.status === 'generating') {
      throw Object.assign(new Error(`這個節點正在由 AI 擷取暫存重點至「${slot.name}」中，請稍候`), { code: 409 });
    }
  }

  const existing = Array.isArray(slot.working) ? slot.working : [];
  const prompt = buildExtractPrompt(detail, existing, customPrompt, slot.name, branchDetails);
  const normSource = source === 'agy' ? 'agy' : 'claude';
  const lbl = normalizeTurnLabel(turnLabel || detail.text || '');
  const gTitle = normalizeGroupTitle(groupTitle);
  const jobId = genId('ext');

  extMap.set(jobId, {
    id: jobId,
    slotId: sid,
    groupKey: k,
    groupTitle: gTitle,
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
    if (!extMap.size) extractingBySlot.delete(sid);

    const targetSlot = getSlotById(sid) || getActiveSlot();
    const added = [];
    for (const item of extracted) {
      added.push(addEntry(k, {
        slotId: targetSlot.id,
        groupTitle: gTitle,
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
      slotId: sid,
      groupKey: k,
      groupTitle: gTitle,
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

// 「AI 整理」：一次 AI 呼叫同時生成畫布摘要圖卡並把擷取的重點收入指定暫存區。
// 圖卡的 generating/error 狀態沿用 summaries.generate，暫存區擷取中徽章沿用 extractingBySlot。
async function digestTurn({
  groupKey,
  groupTitle = '',
  slotId = '',
  newSlotName = '',
  activate = true,
  turnId,
  turnLabel = '',
  source = 'claude',
  detail,
  branchDetails = null,
  customPrompt = '',
  cwd = '',
  wslDistro = '',
  onStateChange = null,
}) {
  const k = assertGroupKey(groupKey);
  const tid = normalizeTurnId(turnId);
  if (!tid) throw Object.assign(new Error('節點 id 不正確'), { code: 400 });
  if (!detail) throw Object.assign(new Error('找不到目標回合內容'), { code: 404 });

  const flight = summaries.getInFlight(tid);
  if (flight && flight.status === 'generating') {
    throw Object.assign(new Error('這個節點正在 AI 整理中，請稍候'), { code: 409 });
  }

  const slot = newSlotName
    ? createSlot({ name: newSlotName, activate })
    : resolveSlot(slotId, { strict: Boolean(slotId) });
  if (activate && db.activeSlotId !== slot.id) {
    db.activeSlotId = slot.id;
    save();
  }
  const sid = slot.id;
  let extMap = extractingBySlot.get(sid);
  if (!extMap) {
    extMap = new Map();
    extractingBySlot.set(sid, extMap);
  }
  for (const job of extMap.values()) {
    if (job.groupKey === k && job.turnId === tid && job.status === 'generating') {
      throw Object.assign(new Error(`這個節點正在由 AI 擷取暫存重點至「${slot.name}」中，請稍候`), { code: 409 });
    }
  }

  const existing = Array.isArray(slot.working) ? slot.working : [];
  const prompt = buildDigestPrompt(detail, existing, customPrompt, slot.name, branchDetails);
  const normSource = source === 'agy' ? 'agy' : 'claude';
  const lbl = normalizeTurnLabel(turnLabel || detail.text || '');
  const gTitle = normalizeGroupTitle(groupTitle);
  const jobId = genId('ext');
  const jobBase = { id: jobId, slotId: sid, groupKey: k, groupTitle: gTitle, turnId: tid, turnLabel: lbl, source: normSource };
  extMap.set(jobId, { ...jobBase, status: 'generating', error: '', startedAt: new Date().toISOString() });
  rev++;

  let extracted = [];
  let summary;
  try {
    summary = await summaries.generate({
      parentTurnId: tid,
      groupKey: k,
      source: normSource,
      detail,
      branchDetails,
      customPrompt,
      cwd,
      wslDistro,
      onStateChange,
      run: async () => {
        const { data } = await runCliStructured({
          kind: 'digest',
          source: normSource,
          prompt,
          schema: DIGEST_JSON_SCHEMA,
          cwd,
          wslDistro,
          turnLabel: lbl,
          predicate: (v) => v && typeof v === 'object' && v.card && typeof v.card === 'object' && Array.isArray(v.entries),
          errorMsg: '無法解析 AI 整理的圖卡與暫存重點，請重試',
        });
        try { extracted = normalizeExtractedEntries(data); } catch { extracted = []; }
        return { data: data.card };
      },
    });
  } catch (err) {
    extMap.set(jobId, { ...jobBase, status: 'error', error: String(err.message || err).slice(0, 260), startedAt: new Date().toISOString() });
    rev++;
    if (typeof onStateChange === 'function') onStateChange();
    throw err;
  }

  extMap.delete(jobId);
  if (!extMap.size) extractingBySlot.delete(sid);
  const targetSlot = getSlotById(sid) || getActiveSlot();
  const added = [];
  for (const item of extracted) {
    if (targetSlot.working.length >= LIMITS.workingItems) break;
    added.push(addEntry(k, {
      slotId: targetSlot.id,
      groupTitle: gTitle,
      turnId: tid,
      turnLabel: lbl,
      text: item.text,
      status: item.status,
      origin: 'ai',
    }));
  }
  rev++;
  if (typeof onStateChange === 'function') onStateChange();
  return { summary, entries: added, slotId: targetSlot.id, slotName: targetSlot.name };
}

async function synthesize({
  groupKey,
  slotId = '',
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
  const slot = resolveSlot(slotId || (existingSyn && existingSyn.slotId) || '', { strict: Boolean(slotId) });
  const entries = (existingSyn && (!slot.working.length || synthesisId))
    ? (Array.isArray(existingSyn.sourceEntries) && existingSyn.sourceEntries.length ? existingSyn.sourceEntries : slot.working)
    : slot.working;

  const activeEntries = entries.filter(e => e && e.text && e.status !== 'discarded');
  if (!activeEntries.length) {
    throw Object.assign(new Error(`暫存區「${slot.name}」目前沒有有效的暫時定義可供總結`), { code: 400 });
  }

  const sourceTurnIds = [];
  const seenTurn = new Set();
  for (const e of activeEntries) {
    if (e.turnId && (!e.groupKey || e.groupKey === k) && !seenTurn.has(e.turnId)) {
      seenTurn.add(e.turnId);
      sourceTurnIds.push(e.turnId);
    }
  }
  const resolvedAnchor = normalizeTurnId(anchorTurnId)
    || (existingSyn && normalizeTurnId(existingSyn.parent))
    || (sourceTurnIds.length ? sourceTurnIds[sourceTurnIds.length - 1] : 'root');
  const targetId = existingSyn ? existingSyn.id : genId('syn');
  const normSource = source === 'agy' ? 'agy' : 'claude';
  const resolvedSlotName = (existingSyn && existingSyn.slotName) || slot.name;
  const prompt = buildSynthesisPrompt(entries, customPrompt, resolvedSlotName);
  const startedAt = new Date().toISOString();

  synthesizingByGroup.set(k, {
    id: targetId,
    parent: resolvedAnchor,
    groupKey: k,
    slotId: slot.id,
    slotName: resolvedSlotName,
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
      slotId: slot.id,
      slotName: resolvedSlotName,
      source: normSource,
      title: norm.title,
      overview: norm.overview,
      points: norm.points,
      openQuestions: norm.openQuestions,
      sourceTurnIds,
      sourceEntries: entries.map(e => ({
        id: e.id,
        groupKey: e.groupKey || '',
        groupTitle: e.groupTitle || '',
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
      slotId: slot.id,
      slotName: resolvedSlotName,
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

function removeEntriesByTurns(groupKey, turnIds) {
  const k = normalizeGroupKey(groupKey);
  const idSet = new Set(Array.isArray(turnIds) ? turnIds.filter(Boolean) : []);
  if (!idSet.size) return { removedEntries: 0, removedSyntheses: 0 };
  let removedEntries = 0;
  let removedSyntheses = 0;
  const now = new Date().toISOString();
  for (const s of db.slots) {
    if (!Array.isArray(s.working) || !s.working.length) continue;
    const before = s.working.length;
    s.working = s.working.filter(e => {
      if (!e || !e.turnId || !idSet.has(e.turnId)) return true;
      if (k && e.groupKey && e.groupKey !== k) return true;
      return false;
    });
    const diff = before - s.working.length;
    if (diff > 0) {
      removedEntries += diff;
      s.updatedAt = now;
    }
  }
  if (k && db.groups[k] && Array.isArray(db.groups[k].syntheses)) {
    const g = db.groups[k];
    const before = g.syntheses.length;
    g.syntheses = g.syntheses.filter(s => !(s && s.parent && idSet.has(s.parent)));
    removedSyntheses = before - g.syntheses.length;
    if (removedSyntheses > 0) {
      g.updatedAt = now;
      pruneEmptyGroup(k);
    }
  }
  if (removedEntries > 0 || removedSyntheses > 0) {
    save();
    rev++;
  }
  return { removedEntries, removedSyntheses };
}

function setRunner(fn) { customRunner = fn; }

module.exports = {
  FILE,
  DEFAULT_SLOT_ID,
  DEFAULT_SLOT_NAME,
  EXTRACT_JSON_SCHEMA,
  DIGEST_JSON_SCHEMA,
  SYNTHESIS_JSON_SCHEMA,
  listSlots,
  createSlot,
  renameSlot,
  deleteSlot,
  setActiveSlot,
  getGlobalState,
  getGroupState,
  getSynthesisById,
  listSynthesesForTurns,
  addEntry,
  updateEntry,
  moveEntry,
  removeEntry,
  clearWorking,
  extractFromTurn,
  digestTurn,
  synthesize,
  updateSynthesis,
  removeSynthesis,
  removeEntriesByTurns,
  buildExtractPrompt,
  buildDigestPrompt,
  buildSynthesisPrompt,
  formatSynthesisMarkdown,
  setRunner,
  reloadFromDisk: loadFromDisk,
  rev: () => rev,
};
