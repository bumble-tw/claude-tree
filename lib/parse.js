// 解析 Claude Code 的 session .jsonl，並把原始訊息鏈整理成「對話回合樹」。
//
// 原始紀錄每行一筆，用 uuid / parentUuid 串成樹。但平行工具呼叫也會造成
// 假分岔，所以這裡以「使用者真正輸入的提問」為節點重建邏輯樹：
// 提問節點的父節點 = 它在原始鏈上最近的上一個提問（或壓縮點）。
//
// 分岔出來的 session 檔會保留原本紀錄的 uuid，所以同一個根長出來的多個檔案
// 可以用 uuid 直接合併成一棵樹（assemble）。
'use strict';
const fs = require('fs');
const path = require('path');

// 單純查詢資訊的內建指令：不在樹狀圖上顯示成對話節點
const INFO_COMMANDS = new Set(['usage', 'context', 'cost', 'stats', 'help', 'release-notes', 'usage-credits', 'extra-usage',
  'insights', 'list-agents']);

const CLIP = 4000;

function clip(s, n = CLIP) {
  if (typeof s !== 'string') s = s == null ? '' : JSON.stringify(s);
  return s.length > n ? s.slice(0, n) + `…（已截斷，共 ${s.length} 字）` : s;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(b => b && b.type === 'text').map(b => b.text).join('\n');
}

// 判斷一筆 user 紀錄是不是人類輸入的提問。回傳 { kind, text } 或 null。
function classifyUser(r) {
  if (r.isMeta || r.isSidechain || r.isCompactSummary) return null;
  const c = r.message && r.message.content;
  if (Array.isArray(c) && c.some(b => b && b.type === 'tool_result')) return null;
  const text = textOf(c).trim();
  if (!text) return null;
  const cmd = text.match(/<command-name>([^<]*)<\/command-name>/);
  if (cmd) {
    const args = (text.match(/<command-args>([\s\S]*?)<\/command-args>/) || [])[1] || '';
    return { kind: 'command', text: `${cmd[1].trim()} ${args.trim()}`.trim() };
  }
  if (text.startsWith('<') || text.startsWith('[Request interrupted')) return null;
  return { kind: 'prompt', text };
}

function summarizeToolInput(name, input) {
  if (!input || typeof input !== 'object') return '';
  const pick = input.description || input.command || input.file_path || input.pattern ||
    input.url || input.query || input.prompt || input.skill || input.path;
  return clip(typeof pick === 'string' ? pick : JSON.stringify(input), 160).replace(/\s+/g, ' ');
}

// Claude Code 用啟動目錄命名專案資料夾（非英數字元換成 -）。
const slug = (cwd) => String(cwd || '').replace(/[^A-Za-z0-9]/g, '-');

// 每個檔案維持一份增量狀態：只讀取新增的位元組。
class SessionState {
  constructor(file) {
    this.file = file;
    this.id = path.basename(file, '.jsonl');
    this.offset = 0;
    this.rest = '';
    this.records = new Map(); // uuid -> record（精簡）
    this.order = [];          // uuid，依檔案順序
    this.title = '';
    this.customTitle = '';
    this.aiTitle = '';
    this.cwds = [];
    this.firstTs = '';
    this.mtimeMs = 0;
    this.hidden = new Set();  // 查詢類指令及其輸出的 uuid
  }

  // 用來 --resume 的工作目錄：必須對應到檔案所在的專案資料夾。
  get launchCwd() {
    const folder = path.basename(path.dirname(this.file));
    return this.cwds.find(c => slug(c) === folder) || this.cwds[0] || '';
  }

  update() {
    let st;
    try { st = fs.statSync(this.file); } catch { return false; }
    this.mtimeMs = st.mtimeMs;
    if (st.size < this.offset) { Object.assign(this, new SessionState(this.file)); this.mtimeMs = st.mtimeMs; }
    if (st.size === this.offset) return false;
    const fd = fs.openSync(this.file, 'r');
    try {
      const len = st.size - this.offset;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, this.offset);
      this.offset = st.size;
      const chunk = this.rest + buf.toString('utf8');
      const lines = chunk.split('\n');
      this.rest = lines.pop();
      for (const line of lines) this.ingest(line);
    } finally { fs.closeSync(fd); }
    return true;
  }

  ingest(line) {
    if (!line.trim()) return;
    let r;
    try { r = JSON.parse(line); } catch { return; }
    if (r.type === 'custom-title' && typeof r.customTitle === 'string') {
      this.customTitle = r.customTitle.trim();
      this.title = this.customTitle || this.aiTitle;
    }
    if (r.type === 'ai-title' && r.aiTitle) {
      this.aiTitle = r.aiTitle;
      if (!this.customTitle) this.title = this.aiTitle;
    }
    if (r.cwd && !this.cwds.includes(r.cwd)) this.cwds.push(r.cwd);
    if (!r.uuid || r.isSidechain) return;
    if (!this.firstTs && r.timestamp) this.firstTs = r.timestamp;
    const rec = {
      uuid: r.uuid,
      parent: r.parentUuid || r.logicalParentUuid || null,
      type: r.type,
      ts: r.timestamp,
    };
    if (r.type === 'user') {
      const cls = classifyUser(r);
      if (cls && cls.kind === 'command' && INFO_COMMANDS.has(cls.text.split(/\s/)[0].replace(/^\//, ''))) {
        rec.skip = true;
        this.hidden.add(rec.uuid);
      } else if (cls) {
        rec.kind = cls.kind; rec.text = clip(cls.text);
        const c = r.message && r.message.content;
        if (Array.isArray(c)) {
          const imgs = c.filter(b => b && b.type === 'image' && b.source && b.source.type === 'base64')
            .map(b => `data:${b.source.media_type};base64,${b.source.data}`);
          if (imgs.length) rec.images = imgs;
        }
      }
      else {
        const c = r.message && r.message.content;
        if (Array.isArray(c)) {
          rec.results = c.filter(b => b && b.type === 'tool_result').map(b => ({
            id: b.tool_use_id,
            error: !!b.is_error,
            text: clip(Array.isArray(b.content) ? textOf(b.content) : b.content, 1500),
          }));
        }
        if (typeof c === 'string' && c.startsWith('[Request interrupted')) rec.note = '已中斷';
      }
    } else if (r.type === 'assistant') {
      const m = r.message || {};
      rec.msgId = m.id;
      rec.blocks = (Array.isArray(m.content) ? m.content : []).map(b => {
        if (b.type === 'text') return { t: 'text', text: clip(b.text) };
        if (b.type === 'tool_use') return {
          t: 'tool', id: b.id, name: b.name,
          summary: summarizeToolInput(b.name, b.input),
          input: clip(JSON.stringify(b.input, null, 2), 2000),
        };
        return null;
      }).filter(Boolean);
    }
    // 「/」指令的輸出：-p 模式存成 system/local_command，互動模式存成 user 字串
    const raw = r.type === 'system' && r.subtype === 'local_command' ? r.content
      : (r.type === 'user' && !rec.kind && typeof (r.message && r.message.content) === 'string' ? r.message.content : null);
    const out = typeof raw === 'string' && raw.match(/^<local-command-(stdout|stderr)>([\s\S]*?)(<\/local-command-\1>)?\s*$/);
    if (rec.parent && this.hidden.has(rec.parent) && (out || r.type === 'system' || (r.type === 'user' && !rec.kind))) {
      rec.skip = true;
      this.hidden.add(rec.uuid);
    }
    if (out && out[2].trim() && !rec.skip) rec.blocks = [{ t: 'text', raw: true, text: clip((out[1] === 'stderr' ? '⚠ ' : '') + out[2].trim()) }];
    if (r.type === 'system' && r.subtype === 'compact_boundary') {
      rec.kind = 'compact';
      rec.text = `對話已壓縮（${(r.compactMetadata && r.compactMetadata.trigger) === 'auto' ? '自動' : '手動'}）`;
    }
    // 其他類型（attachment 等）只保留 uuid/parent，用來串接父鏈。
    if (!this.records.has(rec.uuid)) this.order.push(rec.uuid);
    this.records.set(rec.uuid, rec);
  }

  // 從根到指定回合（含該回合全部內容）的所有原始紀錄 uuid，供分岔使用。
  pathRecords(turnId) {
    const { turns } = assemble([this]);
    if (!turns.has(turnId) || turnId === 'root') return null;
    const chain = [];
    for (let cur = turnId; cur; cur = turns.get(cur) && turns.get(cur).parent) {
      if (chain.includes(cur)) break;
      chain.push(cur);
    }
    const uuids = new Set();
    for (const id of chain) {
      if (id !== 'root') uuids.add(id);
      for (const it of turns.get(id).items) uuids.add(it.uuid);
    }
    const target = turns.get(turnId);
    const end = target.items.length ? target.items[target.items.length - 1].uuid : turnId;
    return { uuids, end };
  }
}

// 把一個或多個（同一個根的）session 合併成回合樹。
function assemble(states) {
  const sorted = [...states].sort((a, b) => String(a.firstTs).localeCompare(String(b.firstTs)));
  const recs = new Map();
  const order = [];
  for (const s of sorted) for (const u of s.order) {
    if (!recs.has(u)) { recs.set(u, s.records.get(u)); order.push(u); }
  }

  const anchorCache = new Map();
  const anchorOf = (uuid) => {
    const trail = [];
    let cur = uuid, found = 'root';
    while (cur) {
      if (anchorCache.has(cur)) { found = anchorCache.get(cur); break; }
      const r = recs.get(cur);
      if (!r) break;
      if (r.kind) { found = r.uuid; break; }
      trail.push(cur);
      cur = r.parent;
      if (trail.length > 200000) break;
    }
    for (const p of trail) anchorCache.set(p, found);
    return found;
  };

  const firstPrompt = order.map(u => recs.get(u)).find(r => r.kind === 'prompt' || r.kind === 'command');
  const byRecent = [...states].sort((a, b) => b.mtimeMs - a.mtimeMs);
  const custom = byRecent.find(s => s.customTitle);
  const title = (custom && custom.customTitle)
    || (sorted.find(s => s.title && !s.title.startsWith('⑂')) || {}).title
    || (firstPrompt && firstPrompt.text.split('\n')[0].slice(0, 60))
    || String((sorted[0] || {}).title || '對話開始').replace(/^(⑂\s*)+/, '');
  const turns = new Map();
  turns.set('root', { id: 'root', parent: null, kind: 'root', text: title, items: [] });
  for (const uuid of order) {
    const r = recs.get(uuid);
    if (r.kind) {
      turns.set(uuid, { id: uuid, parent: r.parent ? anchorOf(r.parent) : 'root', kind: r.kind, text: r.text, ts: r.ts, images: r.images, items: [] });
      anchorCache.set(uuid, uuid);
    }
  }
  for (const uuid of order) {
    const r = recs.get(uuid);
    if (r.kind || r.skip) continue;
    const t = turns.get(anchorOf(uuid)) || turns.get('root');
    t.items.push(r);
    if (r.ts && (!t.lastTs || r.ts > t.lastTs)) t.lastTs = r.ts;
  }

  // 每個 session 的最新位置（leaf）；最近更新的 session 決定「目前分支」。
  const leaves = new Map();
  let latest = null;
  for (const s of states) {
    if (!s.order.length) continue;
    s.leaf = anchorOf(s.order[s.order.length - 1]);
    if (!leaves.has(s.leaf)) leaves.set(s.leaf, []);
    leaves.get(s.leaf).push(s.id);
    if (!latest || s.mtimeMs > latest.mtimeMs) latest = s;
  }
  const active = new Set();
  for (let cur = latest ? latest.leaf : 'root'; cur; cur = turns.get(cur) && turns.get(cur).parent) {
    if (active.has(cur)) break;
    active.add(cur);
  }

  const out = [];
  for (const t of turns.values()) {
    let reply = '', tools = 0, errors = 0, interrupted = false;
    const toolNames = new Map();
    for (const it of t.items) {
      if (it.blocks) for (const b of it.blocks) {
        if (b.t === 'text' && b.text.trim()) reply = b.text;
        if (b.t === 'tool') { tools++; toolNames.set(b.name, (toolNames.get(b.name) || 0) + 1); }
      }
      if (it.results) errors += it.results.filter(x => x.error).length;
      if (it.note) interrupted = true;
    }
    out.push({
      id: t.id, parent: t.parent, kind: t.kind, text: clip(t.text || '', 600),
      ts: t.ts || null, lastTs: t.lastTs || t.ts || null,
      reply: clip(reply, 400), tools, errors, interrupted, images: (t.images || []).length,
      toolNames: [...toolNames.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4),
      active: active.has(t.id),
      current: !!latest && t.id === latest.leaf,
      leaves: leaves.get(t.id) || [],
    });
  }
  return { title, turns, out, latest };
}

// 單一回合的完整內容（點擊節點時才取）。
function turnDetail(turns, id) {
  const t = turns.get(id);
  if (!t) return null;
  const seen = new Set();
  const items = [];
  const resultById = new Map();
  for (const it of t.items) if (it.results) for (const res of it.results) resultById.set(res.id, res);
  for (const it of t.items) {
    if (it.blocks) for (const b of it.blocks) {
      const k = (it.msgId || it.uuid) + ':' + (b.id || b.text);
      if (seen.has(k)) continue;
      seen.add(k);
      if (b.t === 'text') { if (b.text.trim()) items.push({ t: 'text', text: b.text, raw: !!b.raw, ts: it.ts }); }
      else items.push({ ...b, result: resultById.get(b.id) || null, ts: it.ts });
    }
    if (it.note) items.push({ t: 'note', text: it.note, ts: it.ts });
  }
  return { id: t.id, kind: t.kind, text: t.text, ts: t.ts, images: t.images || [], items };
}

module.exports = { SessionState, assemble, turnDetail, slug };
