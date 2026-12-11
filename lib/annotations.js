// 節點標註（標題、備註、tags）與對話群組整理狀態（釘選、封存），
// 存在 ~/.session-mind/annotations.json（若尚無新檔則自動相容讀取舊 ~/.claude-tree/annotations.json）。
// 以回合節點的 uuid 為 key：分岔出來的 session 保留原本的 uuid，所以同一個節點在各分支共用同一份標註。
// 格式：{ "version": 1, "nodes": { "<uuid>": { "title": "", "note": "", "tags": [], "pinned": true, "pinnedAt": "ISO", "groupKey": "", "concl": { "at": "ISO", "links": ["<targetUuid>"] }, "updatedAt": "ISO" } },
//   skills＝拖拉套用到此節點的技能名稱（依套用順序，見 docs/skills-design.md）；
//   pinned＝書籤（導航用）；concl＝放進「結論抽屜」的節點，links 為它以 Path 載入到的對話節點（摘要節點的載入連結仍存在 summaries.json） "groups": { "<groupKey>": { "pinned": false, "archived": false, "updatedAt": "ISO" } } }
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const CUSTOM_DIR = process.env.SESSION_MIND_DATA_DIR || '';
const DIR = CUSTOM_DIR ? path.resolve(CUSTOM_DIR) : path.join(os.homedir(), '.session-mind');
const FILE = path.join(DIR, 'annotations.json');
const LEGACY_FILE = CUSTOM_DIR ? FILE : path.join(os.homedir(), '.claude-tree', 'annotations.json');
const LIMITS = { title: 200, note: 20000, tags: 20, tag: 40, batch: 500, conclLinks: 24, skills: 6 };
const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
function normalizeSkills(arr) {
  const seen = new Set();
  return (Array.isArray(arr) ? arr : [])
    .map(String)
    .filter(n => SKILL_NAME_RE.test(n) && !seen.has(n) && seen.add(n))
    .slice(0, LIMITS.skills);
}
const NODE_ID_RE = /^[\w-]{8,64}$/;

function normalizeConcl(c) {
  if (!c || typeof c !== 'object') return null;
  const seen = new Set();
  const links = (Array.isArray(c.links) ? c.links : [])
    .map(String)
    .filter(id => NODE_ID_RE.test(id) && !seen.has(id) && seen.add(id))
    .slice(0, LIMITS.conclLinks);
  return { at: typeof c.at === 'string' && c.at ? c.at : new Date().toISOString(), links };
}
const GROUP_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;

let db = { version: 1, nodes: {}, groups: {} };
let rev = 0;  // 每次寫入 +1，讓即時串流與清單 ETag 知道要重送
const LOAD_FILE = fs.existsSync(FILE) ? FILE : (fs.existsSync(LEGACY_FILE) ? LEGACY_FILE : FILE);
try {
  const j = JSON.parse(fs.readFileSync(LOAD_FILE, 'utf8'));
  if (j && typeof j.nodes === 'object') {
    db = {
      version: j.version || 1,
      nodes: j.nodes || {},
      groups: (j.groups && typeof j.groups === 'object' && !Array.isArray(j.groups)) ? j.groups : {},
    };
  }
} catch (e) {
  if (e.code !== 'ENOENT') {
    // 檔案壞掉時先備份，不要直接覆蓋使用者的資料
    try { fs.copyFileSync(LOAD_FILE, LOAD_FILE + '.broken-' + Date.now()); } catch { /* 無法備份就算了 */ }
    console.error('annotations.json 讀取失敗，已備份並改用空白資料：', e.message);
  }
}

function save() {
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
  fs.renameSync(tmp, FILE);  // 先寫暫存檔再換名，中途當掉也不會留下半個檔案
}

const get = (id) => db.nodes[id] || null;

function set(id, input) {
  if (!NODE_ID_RE.test(String(id))) throw Object.assign(new Error('節點 id 不正確'), { code: 400 });
  const title = String(input.title || '').trim().slice(0, LIMITS.title);
  const note = String(input.note || '').replace(/\r\n/g, '\n').trim().slice(0, LIMITS.note);
  const seen = new Set();
  const tags = (Array.isArray(input.tags) ? input.tags : [])
    .map(t => String(t).trim().replace(/^#/, '').slice(0, LIMITS.tag))
    .filter(t => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()))
    .slice(0, LIMITS.tags);
  const prev = db.nodes[id];
  const rawGk = input.groupKey !== undefined ? String(input.groupKey || '') : (prev && prev.groupKey ? String(prev.groupKey) : '');
  const groupKey = GROUP_KEY_RE.test(rawGk) ? rawGk : '';
  // 釘選狀態獨立於標題／備註編輯：未帶 pinned 欄位時沿用原值，避免儲存備註時把釘選洗掉
  const pinned = typeof input.pinned === 'boolean' ? input.pinned : !!(prev && prev.pinned);
  const pinnedAt = pinned ? ((prev && prev.pinned && prev.pinnedAt) || new Date().toISOString()) : '';
  // 結論抽屜狀態同樣獨立：未帶 concl 欄位時沿用原值；帶 null 代表移出抽屜
  const concl = input.concl !== undefined ? normalizeConcl(input.concl) : normalizeConcl(prev && prev.concl);
  // 套用的技能同樣獨立：未帶 skills 欄位時沿用原值
  const skills = input.skills !== undefined ? normalizeSkills(input.skills) : normalizeSkills(prev && prev.skills);
  if (!title && !note && !tags.length && !pinned && !concl && !skills.length) delete db.nodes[id];  // 全部清空就刪掉這筆
  else {
    const rec = { title, note, tags, updatedAt: new Date().toISOString() };
    if (pinned) { rec.pinned = true; rec.pinnedAt = pinnedAt; }
    if (concl) rec.concl = concl;
    if (skills.length) rec.skills = skills;
    if (groupKey) rec.groupKey = groupKey;
    db.nodes[id] = rec;
  }
  save();
  rev++;
  return get(id);
}

let derivedCache = { rev: -1, tags: null, groupKeys: null, nodeIds: null };
function syncDerivedCache() {
  if (derivedCache.rev === rev) return derivedCache;
  const count = new Map();
  const groupKeys = new Set();
  const nodeIds = new Set();
  for (const [id, a] of Object.entries(db.nodes)) {
    nodeIds.add(id);
    if (!a) continue;
    if (a.groupKey) groupKeys.add(a.groupKey);
    if (Array.isArray(a.tags)) {
      for (const t of a.tags) count.set(t, (count.get(t) || 0) + 1);
    }
  }
  const tags = [...count.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, n]) => ({ name, n }));
  derivedCache = { rev, tags, groupKeys, nodeIds };
  return derivedCache;
}

// 所有 tag 與使用次數（給自動完成與篩選，依 rev 快取避免輪詢重複配置）
function allTags() {
  return syncDerivedCache().tags;
}

function annotatedGroupKeys() {
  return syncDerivedCache().groupKeys;
}

function annotatedNodeIds() {
  return syncDerivedCache().nodeIds;
}

// 群組整理狀態（釘選 / 封存）
function getGroup(key) {
  return (db.groups && db.groups[key]) || null;
}

function applyGroupPatch(key, input) {
  const k = String(key || '');
  if (!GROUP_KEY_RE.test(k)) throw Object.assign(new Error('群組 key 不正確'), { code: 400 });
  if (!db.groups || typeof db.groups !== 'object') db.groups = {};
  const prev = db.groups[k] || {};
  let pinned = prev.pinned === true;
  let archived = prev.archived === true;
  let unarchived = prev.unarchived === true;

  if (typeof input.pinned === 'boolean') {
    pinned = input.pinned;
    if (pinned) { archived = false; unarchived = false; }
  }
  if (typeof input.archived === 'boolean') {
    archived = input.archived;
    if (archived) {
      pinned = false;
      unarchived = false;
    } else if (input.overrideNative) {
      unarchived = true;
    } else {
      unarchived = false;
    }
  }

  if (!pinned && !archived && !unarchived) {
    delete db.groups[k];
    return null;
  }
  const rec = { pinned, archived, updatedAt: new Date().toISOString() };
  if (unarchived) rec.unarchived = true;
  db.groups[k] = rec;
  return rec;
}

function setGroup(key, input) {
  const rec = applyGroupPatch(key, input || {});
  save();
  rev++;
  return rec;
}

function setGroupsBatch(keys, input) {
  if (!Array.isArray(keys) || !keys.length) throw Object.assign(new Error('未指定要更新的對話群組'), { code: 400 });
  const unique = [...new Set(keys.map(k => String(k || '')))].slice(0, LIMITS.batch);
  const updated = {};
  for (const k of unique) {
    updated[k] = applyGroupPatch(k, input || {});
  }
  save();
  rev++;
  return { count: unique.length, updated };
}

function allGroups() {
  return db.groups || {};
}

// 只切換節點釘選，保留既有標題／備註／tags
function setPinned(id, pinned, groupKey) {
  const prev = get(id) || {};
  return set(id, {
    title: prev.title || '',
    note: prev.note || '',
    tags: prev.tags || [],
    groupKey: groupKey !== undefined ? groupKey : prev.groupKey,
    pinned: !!pinned,
  });
}

// 放進／移出結論抽屜，保留其他標註欄位
function setConclusion(id, on, groupKey) {
  const prev = get(id) || {};
  return set(id, {
    title: prev.title || '',
    note: prev.note || '',
    tags: prev.tags || [],
    groupKey: groupKey !== undefined ? groupKey : prev.groupKey,
    concl: on ? (prev.concl || { at: new Date().toISOString(), links: [] }) : null,
  });
}

// 結論 → 對話節點的載入連結；來源必須已在抽屜中
function setConclusionLink(id, targetId, { unlink = false } = {}) {
  const tid = String(targetId || '');
  if (!NODE_ID_RE.test(String(id)) || !NODE_ID_RE.test(tid)) throw Object.assign(new Error('節點 id 不正確'), { code: 400 });
  if (String(id) === tid) throw Object.assign(new Error('不能把結論載入到它自己'), { code: 400 });
  const prev = get(id);
  if (!prev || !prev.concl) throw Object.assign(new Error('這個節點不在結論抽屜中'), { code: 404 });
  const links = normalizeConcl(prev.concl).links;
  const idx = links.indexOf(tid);
  if (unlink) {
    if (idx < 0) return { ann: prev, changed: false };
    links.splice(idx, 1);
  } else {
    if (idx >= 0) return { ann: prev, changed: false };
    if (links.length >= LIMITS.conclLinks) throw Object.assign(new Error(`每個結論最多載入 ${LIMITS.conclLinks} 個節點`), { code: 400 });
    links.push(tid);
  }
  const ann = set(id, { ...prev, concl: { at: prev.concl.at, links } });
  return { ann, changed: true };
}

// 技能 → 對話節點的套用連結（存在目標節點上，陣列順序＝套用順序）
function setSkillLink(id, name, { unlink = false, groupKey } = {}) {
  if (!NODE_ID_RE.test(String(id))) throw Object.assign(new Error('節點 id 不正確'), { code: 400 });
  const skill = String(name || '');
  if (!SKILL_NAME_RE.test(skill)) throw Object.assign(new Error('技能名稱不正確'), { code: 400 });
  const prev = get(id) || {};
  const skills = normalizeSkills(prev.skills);
  const idx = skills.indexOf(skill);
  if (unlink) {
    if (idx < 0) return { ann: get(id), changed: false };
    skills.splice(idx, 1);
  } else {
    if (idx >= 0) return { ann: get(id), changed: false };
    if (skills.length >= LIMITS.skills) throw Object.assign(new Error(`每個節點最多套用 ${LIMITS.skills} 個技能（Claude Code 一次最多連續載入 6 個）`), { code: 400 });
    skills.push(skill);
  }
  const ann = set(id, {
    title: prev.title || '', note: prev.note || '', tags: prev.tags || [],
    groupKey: groupKey !== undefined ? groupKey : prev.groupKey,
    skills,
  });
  return { ann, changed: true };
}

// 節點被刪除時，移除指向它們的結論載入連結
function removeConclusionLinksTo(ids) {
  const drop = new Set((ids || []).map(String));
  if (!drop.size) return 0;
  let removed = 0;
  for (const rec of Object.values(db.nodes)) {
    if (!rec || !rec.concl || !Array.isArray(rec.concl.links) || !rec.concl.links.length) continue;
    const next = rec.concl.links.filter(x => !drop.has(x));
    if (next.length !== rec.concl.links.length) {
      removed += rec.concl.links.length - next.length;
      rec.concl.links = next;
    }
  }
  if (removed) { save(); rev++; }
  return removed;
}

function removeNodes(ids) {
  const list = Array.isArray(ids) ? ids : [];
  let removed = 0;
  for (const raw of list) {
    const id = String(raw || '').trim();
    if (id && db.nodes[id]) {
      delete db.nodes[id];
      removed++;
    }
  }
  if (removed > 0) {
    save();
    rev++;
  }
  return removed;
}

module.exports = {
  get,
  set,
  setPinned,
  setConclusion,
  setConclusionLink,
  setSkillLink,
  removeConclusionLinksTo,
  removeNodes,
  allTags,
  annotatedGroupKeys,
  annotatedNodeIds,
  getGroup,
  setGroup,
  setGroupsBatch,
  allGroups,
  rev: () => rev,
  FILE,
};
