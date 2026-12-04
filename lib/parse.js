// 解析 Claude Code 的 session .jsonl，並把原始訊息鏈整理成「對話回合樹」。
//
// 原始紀錄每行一筆，用 uuid / parentUuid 串成樹。但平行工具呼叫也會造成
// 假分岔，所以這裡以「使用者真正輸入的提問」為節點重建邏輯樹：
// 提問節點的父節點 = 它在原始鏈上最近的上一個提問（或壓縮點）。
'use strict';
const fs = require('fs');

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

// 每個檔案維持一份增量狀態：只讀取新增的位元組。
class SessionState {
  constructor(file) {
    this.file = file;
    this.offset = 0;
    this.rest = '';
    this.records = new Map(); // uuid -> record（精簡）
    this.order = [];          // uuid，依檔案順序
    this.title = '';
    this.cwd = '';
    this.sessionId = '';
  }

  update() {
    let st;
    try { st = fs.statSync(this.file); } catch { return false; }
    if (st.size < this.offset) { Object.assign(this, new SessionState(this.file)); }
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
    if (r.type === 'ai-title' && r.aiTitle) this.title = r.aiTitle;
    if (r.sessionId && !this.sessionId) this.sessionId = r.sessionId;
    if (r.cwd) this.cwd = r.cwd;
    if (!r.uuid || r.isSidechain) return;
    const rec = {
      uuid: r.uuid,
      parent: r.parentUuid || r.logicalParentUuid || null,
      type: r.type,
      ts: r.timestamp,
      subtype: r.subtype,
    };
    if (r.type === 'user') {
      const cls = classifyUser(r);
      if (cls) { rec.kind = cls.kind; rec.text = clip(cls.text); }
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
    } else if (r.type === 'system') {
      if (r.subtype === 'compact_boundary') {
        rec.kind = 'compact';
        rec.text = `對話已壓縮（${(r.compactMetadata && r.compactMetadata.trigger) === 'auto' ? '自動' : '手動'}）`;
      }
    }
    // 其他類型（attachment 等）只保留 uuid/parent，用來串接父鏈。
    if (!this.records.has(rec.uuid)) this.order.push(rec.uuid);
    this.records.set(rec.uuid, rec);
  }

  // 建出回合樹。
  build() {
    const recs = this.records;
    const anchorCache = new Map();
    const anchorOf = (uuid) => {
      const path = [];
      let cur = uuid, found = 'root';
      while (cur) {
        if (anchorCache.has(cur)) { found = anchorCache.get(cur); break; }
        const r = recs.get(cur);
        if (!r) break;
        if (r.kind) { found = r.uuid; break; }
        path.push(cur);
        cur = r.parent;
        if (path.length > 100000) break;
      }
      for (const p of path) anchorCache.set(p, found);
      return found;
    };

    const turns = new Map();
    turns.set('root', { id: 'root', parent: null, kind: 'root', text: this.title || '對話開始', items: [] });
    for (const uuid of this.order) {
      const r = recs.get(uuid);
      if (r.kind) {
        const parentAnchor = r.parent ? anchorOf(r.parent) : 'root';
        turns.set(uuid, { id: uuid, parent: parentAnchor, kind: r.kind, text: r.text, ts: r.ts, items: [] });
        anchorCache.set(uuid, uuid);
      }
    }
    for (const uuid of this.order) {
      const r = recs.get(uuid);
      if (r.kind) continue;
      const a = anchorOf(uuid);
      const t = turns.get(a) || turns.get('root');
      t.items.push(r);
      if (r.ts && (!t.lastTs || r.ts > t.lastTs)) t.lastTs = r.ts;
    }

    // 目前分支：檔案中最後一筆紀錄所屬回合，往上到根。
    let lastAnchor = 'root';
    for (let i = this.order.length - 1; i >= 0; i--) { lastAnchor = anchorOf(this.order[i]); break; }
    const active = new Set();
    for (let cur = lastAnchor; cur; cur = turns.get(cur) && turns.get(cur).parent) {
      if (active.has(cur)) break;
      active.add(cur);
    }

    const out = [];
    for (const t of turns.values()) {
      if (t.id === 'root' && t.items.length === 0 && out.length) { /* keep root anyway */ }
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
        reply: clip(reply, 400), tools, errors, interrupted,
        toolNames: [...toolNames.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4),
        active: active.has(t.id),
        current: t.id === lastAnchor,
      });
    }
    this._turns = turns;
    return { sessionId: this.sessionId, title: this.title, cwd: this.cwd, turns: out };
  }

  // 從根到指定回合（含該回合全部內容）的所有原始紀錄 uuid，供分岔使用。
  pathRecords(turnId) {
    this.build();
    const turns = this._turns;
    if (!turns.has(turnId) || turnId === 'root') return null;
    const path = [];
    for (let cur = turnId; cur; cur = turns.get(cur) && turns.get(cur).parent) {
      if (path.includes(cur)) break;
      path.push(cur);
    }
    const uuids = new Set();
    for (const id of path) {
      if (id !== 'root') uuids.add(id);
      for (const it of turns.get(id).items) uuids.add(it.uuid);
    }
    const target = turns.get(turnId);
    const end = target.items.length ? target.items[target.items.length - 1].uuid : turnId;
    return { uuids, end, path: path.reverse() };
  }

  // 目前分支上、指定回合之後還有幾個提問（回溯選單要往上移幾格）。
  activePrompts() {
    const b = this.build();
    const byId = new Map(b.turns.map(t => [t.id, t]));
    let cur = b.turns.find(t => t.current);
    const chain = [];
    while (cur) { chain.push(cur); cur = byId.get(cur.parent); }
    return chain.reverse().filter(t => t.kind === 'prompt' || t.kind === 'command');
  }

  // 單一回合的完整內容（點擊節點時才取）。
  detail(id) {
    if (!this._turns) this.build();
    const t = this._turns.get(id);
    if (!t) return null;
    const seen = new Set();
    const items = [];
    const resultById = new Map();
    for (const it of t.items) if (it.results) for (const res of it.results) resultById.set(res.id, res);
    for (const it of t.items) {
      if (it.blocks) for (const b of it.blocks) {
        const key = (it.msgId || it.uuid) + ':' + (b.id || b.text);
        if (seen.has(key)) continue;
        seen.add(key);
        if (b.t === 'text') { if (b.text.trim()) items.push({ t: 'text', text: b.text, ts: it.ts }); }
        else items.push({ ...b, result: resultById.get(b.id) || null, ts: it.ts });
      }
      if (it.note) items.push({ t: 'note', text: it.note, ts: it.ts });
    }
    return { id: t.id, kind: t.kind, text: t.text, ts: t.ts, items };
  }
}

module.exports = { SessionState };
