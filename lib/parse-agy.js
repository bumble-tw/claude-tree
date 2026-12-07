// 解析 Antigravity CLI (agy) 的 transcript.jsonl，轉成與 Session Mind 相同的「對話回合樹」結構。
// 檔案位置：~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/logs/transcript.jsonl
'use strict';
const fs = require('fs');
const path = require('path');
const { StringDecoder } = require('string_decoder');

const CLIP = 4000;

// 切斷 V8 SlicedString 對原始超大字串的參照，避免截斷後母字串仍常駐 Heap
function detach(s) {
  return s ? Buffer.from(s, 'utf8').toString('utf8') : '';
}

function noClip(s) {
  return typeof s === 'string' ? s : (s == null ? '' : JSON.stringify(s));
}

function clip(s, n = CLIP) {
  if (typeof s !== 'string') s = s == null ? '' : JSON.stringify(s);
  return s.length > n ? detach(s.slice(0, n)) + `…（已截斷，共 ${s.length} 字）` : s;
}

// 從 USER_INPUT 的 content 取出真正的使用者提問（剝掉 <USER_REQUEST> / <ADDITIONAL_METADATA> 包裝）
function extractUserText(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (m) return m[1].trim();
  // 去掉尾端系統附加標籤（若沒有 <USER_REQUEST> 包裝）
  return s.replace(/<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>[\s\S]*$/i, '').trim();
}

function unquoteArgs(args) {
  if (!args || typeof args !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string') {
      try { out[k] = JSON.parse(v); } catch { out[k] = v; }
    } else {
      out[k] = v;
    }
  }
  return out;
}

function summarizeToolInput(name, rawArgs) {
  const input = unquoteArgs(rawArgs);
  const pick = input.toolSummary || input.CommandLine || input.Path || input.Description ||
    input.query || input.Query || input.Prompt || input.Target || input.url || input.Action;
  const s = typeof pick === 'string' ? pick : JSON.stringify(input);
  return clip(s, 160).replace(/\s+/g, ' ');
}

// 從工具呼叫的路徑推斷工作目錄（供左側清單顯示專案路徑參考）
function inferDirFromPath(p) {
  if (typeof p !== 'string') return '';
  if (!p.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(p)) return '';
  // 忽略暫存、.gemini 內部與系統目錄
  if (/[\\/]\.gemini[\\/]|^\/(?:tmp|var|private|etc|usr|opt)\b/i.test(p)) return '';
  return path.dirname(p);
}

class AgySessionState {
  constructor(id, file, opts = {}) {
    this.id = id;
    this.file = file;
    this.full = !!opts.full;
    this._clip = this.full ? noClip : clip;
    this.source = 'agy';
    this.offset = 0;
    this.rest = '';
    this.steps = [];       // 精簡截斷後的步驟（不保存原始巨大 JSON）
    this.title = '';
    this.cwds = [];
    this.firstTs = '';
    this.mtimeMs = 0;
    this.leaf = 'root';
    this.version = 0;
    this._cacheKey = '';
    this._cacheVal = null;
  }

  get launchCwd() {
    return this.cwds[0] || '';
  }

  update() {
    let st;
    try { st = fs.statSync(this.file); } catch { return false; }
    this.mtimeMs = st.mtimeMs;
    if (st.size < this.offset) {
      Object.assign(this, new AgySessionState(this.id, this.file, { full: this.full }));
      this.mtimeMs = st.mtimeMs;
    }
    if (st.size === this.offset) return false;
    const fd = fs.openSync(this.file, 'r');
    const CHUNK = 1024 * 1024;
    const buf = Buffer.allocUnsafe(Math.min(CHUNK, st.size - this.offset));
    const decoder = new StringDecoder('utf8');
    try {
      while (this.offset < st.size) {
        const toRead = Math.min(buf.length, st.size - this.offset);
        const n = fs.readSync(fd, buf, 0, toRead, this.offset);
        if (n <= 0) break;
        this.offset += n;
        const chunk = this.rest + decoder.write(buf.subarray(0, n));
        const lines = chunk.split('\n');
        this.rest = lines.pop();
        for (const line of lines) this.ingest(line);
      }
      const tail = decoder.end();
      if (tail) this.rest += tail;
    } finally { fs.closeSync(fd); }
    return true;
  }

  ingest(line) {
    if (!line.trim()) return;
    let r;
    try { r = JSON.parse(line); } catch { return; }
    if (!this.firstTs && r.created_at) this.firstTs = r.created_at;
    const idx = this.steps.length;
    const step_index = r.step_index != null ? r.step_index : null;
    const created_at = r.created_at || null;

    if (r.type === 'USER_INPUT') {
      const text = extractUserText(r.content);
      if (!text) return;
      this.steps.push({
        type: 'USER_INPUT',
        step_index,
        created_at,
        text: this._clip(text),
        firstLine: detach(text.split('\n')[0].slice(0, 60)),
      });
      this.version++;
      return;
    }

    if (r.type === 'PLANNER_RESPONSE') {
      const blocks = [];
      const toolIds = [];
      if (Array.isArray(r.tool_calls)) {
        r.tool_calls.forEach((tc, ti) => {
          const cleanArgs = unquoteArgs(tc.args);
          const dir = inferDirFromPath(cleanArgs.Path || cleanArgs.Cwd);
          if (dir && !this.cwds.includes(dir)) this.cwds.push(dir);
          const toolId = `agy-tc-${idx}-${ti}`;
          const pick = cleanArgs.toolSummary || cleanArgs.CommandLine || cleanArgs.Path || cleanArgs.Description ||
            cleanArgs.query || cleanArgs.Query || cleanArgs.Prompt || cleanArgs.Target || cleanArgs.url || cleanArgs.Action;
          const summary = clip(typeof pick === 'string' ? pick : JSON.stringify(cleanArgs), 160).replace(/\s+/g, ' ');
          blocks.push({
            t: 'tool',
            id: toolId,
            name: tc.name || 'tool',
            summary,
            input: clip(JSON.stringify(cleanArgs, null, 2), 2000),
          });
          toolIds.push(toolId);
        });
      }
      if (typeof r.content === 'string' && r.content.trim()) {
        blocks.push({ t: 'text', text: this._clip(r.content) });
      }
      this.steps.push({ type: 'PLANNER_RESPONSE', step_index, created_at, blocks, toolIds });
      this.version++;
      return;
    }

    if (r.type === 'GENERIC' && r.source === 'MODEL') {
      const rawText = typeof r.content === 'string' ? r.content : '';
      const isErr = r.status === 'ERROR' || /Command exited with code [1-9]/.test(rawText);
      this.steps.push({
        type: 'GENERIC_MODEL',
        step_index,
        created_at,
        error: isErr,
        text: clip(rawText, 1500),
      });
      this.version++;
      return;
    }

    if (r.type === 'SYSTEM_MESSAGE' && typeof r.content === 'string' && r.content.includes('canceled')) {
      this.steps.push({ type: 'CANCELED', step_index, created_at });
      this.version++;
      return;
    }

    if (step_index != null || created_at) {
      this.steps.push({ type: 'OTHER', step_index, created_at });
      this.version++;
    }
  }
}

// 把 AgySessionState 組裝成與 lib/parse.js assemble() 完全相容的 { title, turns, out, latest }
function assembleAgy(state) {
  const cacheKey = `${state.version}:${state.title}`;
  if (state._cacheKey === cacheKey && state._cacheVal) return state._cacheVal;

  const turns = new Map();
  let firstPromptLine = '';
  const stepTurns = []; // 依檔案出現順序記錄每個提問回合
  const seenStepCount = new Map(); // stepNo -> 出現次數（避免雙進程寫入同一個 step_index 時撞 ID）
  let curTurn = null;
  let pendingTools = []; // 等候後續 GENERIC 結果配對的 tool_calls

  // 依據 stepNo 找最合理的父回合：
  // 1) 優先找 endStep === stepNo - 1 的連續接續回合（支援兩條進度交替寫入同一個 transcript）
  // 2) 否則找 endStep < stepNo 中最接近 stepNo 的回合（處理系統訊息造成的編號間隔或回溯分岔）
  // 3) 若都不存在則掛在 root
  function findParentTurn(stepNo) {
    for (let i = stepTurns.length - 1; i >= 0; i--) {
      if (stepTurns[i].endStep === stepNo - 1) return stepTurns[i];
    }
    let best = null;
    for (let i = stepTurns.length - 1; i >= 0; i--) {
      const t = stepTurns[i];
      if (t.startStep < stepNo && t.endStep < stepNo) {
        if (!best || t.endStep > best.endStep) best = t;
      }
    }
    return best;
  }

  for (let idx = 0; idx < state.steps.length; idx++) {
    const r = state.steps[idx];
    const stepNo = r.step_index != null ? r.step_index : idx;

    if (r.type === 'USER_INPUT') {
      if (!r.text) continue;
      if (!firstPromptLine) firstPromptLine = r.firstLine || r.text.split('\n')[0].slice(0, 60);
      const parentTurn = findParentTurn(stepNo);
      const parent = parentTurn ? parentTurn.id : 'root';
      const nth = (seenStepCount.get(stepNo) || 0) + 1;
      seenStepCount.set(stepNo, nth);
      const turnId = nth === 1 ? `agy-${state.id}-${stepNo}` : `agy-${state.id}-${stepNo}-b${nth}`;
      const isCmd = /^\/[\w:.-]+/.test(r.text);
      curTurn = {
        id: turnId,
        parent,
        startStep: stepNo,
        endStep: stepNo,
        kind: isCmd ? 'command' : 'prompt',
        text: r.text,
        ts: r.created_at || null,
        lastTs: r.created_at || null,
        images: [],
        items: [],
      };
      turns.set(turnId, curTurn);
      stepTurns.push(curTurn);
      pendingTools = [];
      continue;
    }

    if (!curTurn) continue;
    if (stepNo > curTurn.endStep) curTurn.endStep = stepNo;
    if (r.created_at && (!curTurn.lastTs || r.created_at > curTurn.lastTs)) curTurn.lastTs = r.created_at;

    if (r.type === 'PLANNER_RESPONSE') {
      if (r.blocks && r.blocks.length) {
        curTurn.items.push({ uuid: `agy-s-${idx}`, ts: r.created_at || null, blocks: r.blocks });
      }
      if (r.toolIds && r.toolIds.length) pendingTools = pendingTools.concat(r.toolIds);
    } else if (r.type === 'GENERIC_MODEL') {
      const toolId = pendingTools.shift();
      if (toolId) {
        curTurn.items.push({
          uuid: `agy-s-${idx}`,
          ts: r.created_at || null,
          results: [{ id: toolId, error: r.error, text: r.text }],
        });
      }
    } else if (r.type === 'CANCELED') {
      curTurn.items.push({ uuid: `agy-s-${idx}`, ts: r.created_at || null, note: '部分任務已取消' });
    }
  }

  const title = state.title || firstPromptLine || 'Antigravity 對話';
  const rootTurn = { id: 'root', parent: null, kind: 'root', text: title, items: [] };
  const orderedTurns = new Map([['root', rootTurn], ...turns.entries()]);

  const leaf = stepTurns.length ? stepTurns[stepTurns.length - 1].id : 'root';
  state.leaf = leaf;

  // 從最新節點一路回溯到 root 標記主線 active，讓分岔出去的歷史支線能清楚區分顏色與層次
  const activeSet = new Set(['root']);
  let cur = orderedTurns.get(leaf);
  while (cur) {
    activeSet.add(cur.id);
    if (!cur.parent || activeSet.has(cur.parent)) break;
    cur = orderedTurns.get(cur.parent);
  }

  const out = [];
  for (const t of orderedTurns.values()) {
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
      id: t.id,
      parent: t.parent,
      kind: t.kind,
      text: clip(t.text || '', 600),
      ts: t.ts || null,
      lastTs: t.lastTs || t.ts || null,
      reply: clip(reply, 400),
      tools,
      errors,
      interrupted,
      images: 0,
      toolNames: [...toolNames.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4),
      active: activeSet.has(t.id),
      current: t.id === leaf,
      leaves: t.id === leaf ? [state.id] : [],
    });
  }

  const result = { title, turns: orderedTurns, out, latest: state };
  state._cacheKey = cacheKey;
  state._cacheVal = result;
  return result;
}

module.exports = { AgySessionState, assembleAgy, extractUserText };
