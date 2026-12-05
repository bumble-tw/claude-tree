// 節點標註（標題、備註、tags），存在 ~/.session-mind/annotations.json（若尚無新檔則自動相容讀取舊 ~/.claude-tree/annotations.json）。
// 以回合節點的 uuid 為 key：分岔出來的 session 保留原本的 uuid，所以同一個節點在各分支共用同一份標註。
// 格式：{ "version": 1, "nodes": { "<uuid>": { "title": "", "note": "", "tags": [], "updatedAt": "ISO" } } }
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const DIR = path.join(os.homedir(), '.session-mind');
const FILE = path.join(DIR, 'annotations.json');
const LEGACY_FILE = path.join(os.homedir(), '.claude-tree', 'annotations.json');
const LIMITS = { title: 200, note: 20000, tags: 20, tag: 40 };

let db = { version: 1, nodes: {} };
let rev = 0;  // 每次寫入 +1，讓即時串流知道要重送
const LOAD_FILE = fs.existsSync(FILE) ? FILE : (fs.existsSync(LEGACY_FILE) ? LEGACY_FILE : FILE);
try {
  const j = JSON.parse(fs.readFileSync(LOAD_FILE, 'utf8'));
  if (j && typeof j.nodes === 'object') db = j;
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
  if (!/^[\w-]{8,64}$/.test(String(id))) throw Object.assign(new Error('節點 id 不正確'), { code: 400 });
  const title = String(input.title || '').trim().slice(0, LIMITS.title);
  const note = String(input.note || '').replace(/\r\n/g, '\n').trim().slice(0, LIMITS.note);
  const seen = new Set();
  const tags = (Array.isArray(input.tags) ? input.tags : [])
    .map(t => String(t).trim().replace(/^#/, '').slice(0, LIMITS.tag))
    .filter(t => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()))
    .slice(0, LIMITS.tags);
  if (!title && !note && !tags.length) delete db.nodes[id];  // 全部清空就刪掉這筆
  else db.nodes[id] = { title, note, tags, updatedAt: new Date().toISOString() };
  save();
  rev++;
  return get(id);
}

// 所有 tag 與使用次數（給自動完成與篩選）
function allTags() {
  const count = new Map();
  for (const a of Object.values(db.nodes)) for (const t of a.tags || []) count.set(t, (count.get(t) || 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name, n]) => ({ name, n }));
}

module.exports = { get, set, allTags, rev: () => rev, FILE };
