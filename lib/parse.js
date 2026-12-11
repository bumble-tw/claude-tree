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
const { StringDecoder } = require('string_decoder');
const archify = require('./archify');
const artifacts = require('./artifacts');
const wsl = require('./wsl');

// 單純查詢資訊的內建指令：不在樹狀圖上顯示成對話節點
const INFO_COMMANDS = new Set(['usage', 'context', 'cost', 'stats', 'help', 'release-notes', 'usage-credits', 'extra-usage',
  'insights', 'list-agents']);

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

// 在 JSON.stringify 之前就預先截斷超大字串與過長陣列，避免對數十萬字工具輸入（如 Write/Edit）做完整排版序列化
function clipJson(val, maxLen = 2000, space = 2) {
  if (val == null) return '';
  if (typeof val === 'string') return clip(val, maxLen);
  const strCap = Math.min(maxLen, 1600);
  const replacer = (_k, v) => {
    if (typeof v === 'string' && v.length > strCap) {
      return detach(v.slice(0, strCap)) + `…（已截斷，共 ${v.length} 字）`;
    }
    if (Array.isArray(v) && v.length > 60) {
      return [...v.slice(0, 60), `…（共 ${v.length} 項）`];
    }
    return v;
  };
  let s;
  try { s = JSON.stringify(val, replacer, space); } catch { s = String(val); }
  return clip(s, maxLen);
}

// 不截斷的工具輸入 JSON（僅供「載入全文」按需解析使用，不進常駐快取）
function fullJson(val, space = 2) {
  if (val == null) return '';
  if (typeof val === 'string') return val;
  try { return JSON.stringify(val, null, space); } catch { return String(val); }
}

// 以 O(L) 掃描換行字元，避免單行超大紀錄（例如多 MB base64 截圖）跨塊時反覆對累積緩衝執行 split('\n')
function feedDecodedChunk(state, decoded) {
  if (!decoded) return;
  let nl = decoded.indexOf('\n');
  if (nl === -1) {
    state._restParts.push(decoded);
    return;
  }
  const first = state._restParts.length
    ? state._restParts.join('') + decoded.slice(0, nl)
    : decoded.slice(0, nl);
  state._restParts.length = 0;
  if (first) state.ingest(first);
  let pos = nl + 1;
  while ((nl = decoded.indexOf('\n', pos)) !== -1) {
    if (nl > pos) state.ingest(decoded.slice(pos, nl));
    pos = nl + 1;
  }
  if (pos < decoded.length) state._restParts.push(detach(decoded.slice(pos)));
}

function finalizeRest(state, tail) {
  if (tail) state._restParts.push(tail);
  if (state._restParts.length > 1) {
    const joined = state._restParts.join('');
    state._restParts.length = 0;
    if (joined) state._restParts.push(joined);
  }
}

function readIncrementalSync(state, st) {
  const fd = fs.openSync(state.file, 'r');
  const CHUNK = 1024 * 1024;
  const buf = Buffer.allocUnsafe(Math.min(CHUNK, st.size - state.offset));
  const decoder = new StringDecoder('utf8');
  try {
    while (state.offset < st.size) {
      const toRead = Math.min(buf.length, st.size - state.offset);
      const n = fs.readSync(fd, buf, 0, toRead, state.offset);
      if (n <= 0) break;
      state.offset += n;
      feedDecodedChunk(state, decoder.write(buf.subarray(0, n)));
    }
    finalizeRest(state, decoder.end());
  } finally { fs.closeSync(fd); }
}

async function readIncrementalAsync(state, st) {
  const fh = await fs.promises.open(state.file, 'r');
  const CHUNK = 1024 * 1024;
  const buf = Buffer.allocUnsafe(Math.min(CHUNK, st.size - state.offset));
  const decoder = new StringDecoder('utf8');
  try {
    while (state.offset < st.size) {
      const toRead = Math.min(buf.length, st.size - state.offset);
      const { bytesRead: n } = await fh.read(buf, 0, toRead, state.offset);
      if (n <= 0) break;
      state.offset += n;
      feedDecodedChunk(state, decoder.write(buf.subarray(0, n)));
    }
    finalizeRest(state, decoder.end());
  } finally { await fh.close(); }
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
  const raw = typeof pick === 'string' ? clip(pick, 160) : clipJson(input, 160, 0);
  return raw.replace(/\s+/g, ' ');
}

// 技能實際被使用的痕跡：
// - 技能內容載入時插入的「Base directory for this skill: <路徑>」（手動 /技能、連續載入多個、Claude 自動呼叫都會出現）
// - Claude 自動呼叫的 Skill 工具（input.skill）
const SKILL_BASE_RE = /Base directory for this skill:\s*([^\n\r"]+)/g;
const SKILL_USED_NAME_RE = /^[\w.:-]{1,64}$/;
function detectSkillsUsed(r) {
  const out = new Set();
  const c = r && r.message && r.message.content;
  if (r.type === 'user') {
    const txt = typeof c === 'string'
      ? c
      : (Array.isArray(c) ? c.map(b => (b && typeof b.text === 'string') ? b.text : (b && typeof b.content === 'string' ? b.content : '')).join('\n') : '');
    if (txt && txt.includes('Base directory for this skill')) {
      for (const m of txt.matchAll(SKILL_BASE_RE)) {
        const name = m[1].trim().replace(/[\\/]+$/, '').split(/[\\/]/).pop();
        if (name && SKILL_USED_NAME_RE.test(name)) out.add(name);
      }
    }
  } else if (r.type === 'assistant' && Array.isArray(c)) {
    for (const b of c) {
      if (b && b.type === 'tool_use' && b.name === 'Skill' && b.input && typeof b.input.skill === 'string') {
        const name = b.input.skill.trim();
        if (SKILL_USED_NAME_RE.test(name)) out.add(name);
      }
    }
  }
  return [...out];
}

// Claude Code 用啟動目錄命名專案資料夾（非英數字元換成 -）。
const slug = (cwd) => String(cwd || '').replace(/[^A-Za-z0-9]/g, '-');

const MAX_SESSION_IMAGE_BYTES = 16 * 1024 * 1024; // 單一 session 記憶體內圖片快取上限
const SUBAGENT_TOOLS = new Set(['Agent', 'Task']);

// 每個檔案維持一份增量狀態：只讀取新增的位元組。
class SessionState {
  constructor(file, opts = {}) {
    this.file = file;
    this.full = !!opts.full;
    this.fullTools = this.full && !!opts.fullTools; // 連工具輸入／結果都不截斷（按需載入全文）
    this._clip = this.full ? noClip : clip;
    this.id = path.basename(file, '.jsonl');
    this.offset = 0;
    this._restParts = [];
    this.records = new Map(); // uuid -> record（精簡）
    this.order = [];          // uuid，依檔案順序
    this.title = '';
    this.customTitle = '';
    this.aiTitle = '';
    this.cwds = [];
    this.firstTs = '';
    this.mtimeMs = 0;
    // 格式健康度：非空行數 vs. 可辨識的對話紀錄數（Claude Code 改 log 格式時用來提示使用者）
    this.lineCount = 0;
    this.knownRecs = 0;
    this.hidden = new Set();  // 查詢類指令及其輸出的 uuid
    this.subagentCalls = new Map(); // toolUseId -> 子代理呼叫摘要
    this.toolToAgent = new Map();   // toolUseId -> agentId
    this.completedAgents = new Map(); // agentId -> { status, ts }（背景任務完成通知）
    this.version = 0;
    this.imageBytes = 0;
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
    if (st.size < this.offset) { Object.assign(this, new SessionState(this.file, { full: this.full, fullTools: this.fullTools })); this.mtimeMs = st.mtimeMs; this.version++; }
    if (st.size === this.offset) return false;
    readIncrementalSync(this, st);
    return true;
  }

  async updateAsync() {
    if (this._updating) return this._updating;
    this._updating = (async () => {
      let st;
      try { st = await fs.promises.stat(this.file); } catch { return false; }
      this.mtimeMs = st.mtimeMs;
      if (st.size < this.offset) {
        const curUpdating = this._updating;
        Object.assign(this, new SessionState(this.file, { full: this.full, fullTools: this.fullTools }));
        this._updating = curUpdating;
        this.mtimeMs = st.mtimeMs;
        this.version++;
      }
      if (st.size === this.offset) return false;
      await readIncrementalAsync(this, st);
      return true;
    })();
    try { return await this._updating; }
    finally { this._updating = null; }
  }

  ingest(line) {
    if (!line.trim()) return;
    this.lineCount++;
    let r;
    try { r = JSON.parse(line); } catch { return; }
    if (r && r.uuid && (r.type === 'user' || r.type === 'assistant') && r.message) this.knownRecs++;
    if (r.type === 'custom-title' && typeof r.customTitle === 'string') {
      const next = r.customTitle.trim();
      if (next !== this.customTitle) {
        this.customTitle = next;
        this.title = this.customTitle || this.aiTitle;
        this.version++;
      }
    }
    if (r.type === 'ai-title' && r.aiTitle) {
      if (r.aiTitle !== this.aiTitle) {
        this.aiTitle = r.aiTitle;
        if (!this.customTitle) this.title = this.aiTitle;
        this.version++;
      }
    }
    if (r.cwd && !this.cwds.includes(r.cwd)) this.cwds.push(r.cwd);
    if (!r.uuid || r.isSidechain) return;
    let touched = false;
    if (!this.firstTs && r.timestamp) this.firstTs = r.timestamp;
    const rec = {
      uuid: r.uuid,
      parent: r.parentUuid || r.logicalParentUuid || null,
      type: r.type,
      ts: r.timestamp,
    };
    const usedSkills = detectSkillsUsed(r);
    if (usedSkills.length) rec.skillsUsed = usedSkills;
    if (r.type === 'user') {
      const cls = classifyUser(r);
      if (cls && cls.kind === 'command' && INFO_COMMANDS.has(cls.text.split(/\s/)[0].replace(/^\//, ''))) {
        rec.skip = true;
        this.hidden.add(rec.uuid);
      } else if (cls) {
        rec.kind = cls.kind; rec.text = this._clip(cls.text);
        const c = r.message && r.message.content;
        if (Array.isArray(c)) {
          const rawImgs = c.filter(b => b && b.type === 'image' && b.source && b.source.type === 'base64');
          if (rawImgs.length) {
            rec.imageCount = rawImgs.length;
            const imgs = [];
            for (const b of rawImgs) {
              const dataUrl = `data:${b.source.media_type};base64,${b.source.data}`;
              if (this.imageBytes + dataUrl.length <= MAX_SESSION_IMAGE_BYTES) {
                imgs.push(dataUrl);
                this.imageBytes += dataUrl.length;
              }
            }
            if (imgs.length) rec.images = imgs;
          }
        }
      }
      else {
        const c = r.message && r.message.content;
        if (Array.isArray(c)) {
          rec.results = c.filter(b => b && b.type === 'tool_result').map(b => {
            const rawRes = Array.isArray(b.content) ? textOf(b.content) : b.content;
            return {
              id: b.tool_use_id,
              error: !!b.is_error,
              text: (this.fullTools || (this.full && this.subagentCalls.has(b.tool_use_id))) ? noClip(rawRes) : clip(rawRes, 1500),
            };
          });
          for (const res of rec.results) {
            const call = this.subagentCalls.get(res.id);
            if (!call) continue;
            const tur = r.toolUseResult;
            if (tur && typeof tur === 'object') {
              if (tur.agentId) {
                call.agentId = detach(String(tur.agentId));
                this.toolToAgent.set(res.id, call.agentId);
              }
              if (tur.status) call.resultStatus = detach(String(tur.status));
              if (tur.totalToolUseCount) call.totalToolUseCount = Number(tur.totalToolUseCount) || 0;
            }
            if (!call.agentId) {
              const am = String(res.text || '').match(/agentId:\s*([A-Za-z0-9._-]+)/);
              if (am) {
                call.agentId = detach(am[1]);
                this.toolToAgent.set(res.id, call.agentId);
              }
            }
            call.result = { error: res.error, text: res.text, ts: r.timestamp || null };
            if (r.timestamp && (!call.lastTs || r.timestamp > call.lastTs)) call.lastTs = r.timestamp;
          }
        }
        if (typeof c === 'string' && c.startsWith('[Request interrupted')) rec.note = '已中斷';
        // 背景子代理完成通知（<task-notification>）
        const rawTxt = typeof c === 'string' ? c : (Array.isArray(c) ? textOf(c) : '');
        if (rawTxt && rawTxt.includes('<task-notification>')) {
          const tid = (rawTxt.match(/<task-id>\s*([^<\s]+)\s*<\/task-id>/) || [])[1];
          const st = (rawTxt.match(/<status>\s*([^<\s]+)\s*<\/status>/) || [])[1] || 'completed';
          if (tid) {
            this.completedAgents.set(detach(tid), { status: detach(st), ts: r.timestamp || null });
            touched = true;
          }
        }
      }
    } else if (r.type === 'assistant') {
      const m = r.message || {};
      rec.msgId = m.id;
      // 記錄此次 API 呼叫的上下文大小（輸入＋快取寫入＋快取讀取），供分岔／續聊成本提示使用
      const u = m.usage;
      if (u && typeof u === 'object') {
        const ctx = (Number(u.input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0);
        if (ctx > 0) {
          rec.ctx = ctx;
          rec.outTok = Number(u.output_tokens) || 0;
          if (rec.ts && (!this.lastCallTs || rec.ts >= this.lastCallTs)) {
            this.lastCallTs = rec.ts;
            this.lastCtx = ctx + rec.outTok;
          }
        }
      }
      rec.blocks = (Array.isArray(m.content) ? m.content : []).map(b => {
        if (b.type === 'text') return { t: 'text', text: this._clip(b.text) };
        if (b.type === 'tool_use') {
          if (SUBAGENT_TOOLS.has(b.name) && b.id) {
            const inp = (b.input && typeof b.input === 'object') ? b.input : {};
            const resumeId = typeof inp.resume === 'string' && inp.resume.trim() ? detach(inp.resume.trim()) : null;
            const agentId = this.toolToAgent.get(b.id) || resumeId || null;
            if (agentId) this.toolToAgent.set(b.id, agentId);
            this.subagentCalls.set(b.id, {
              toolUseId: b.id,
              sessionId: this.id,
              parentUuid: rec.uuid,
              toolName: b.name,
              description: detach(String(inp.description || '').trim().slice(0, 160)),
              subagentType: detach(String(inp.subagent_type || inp.subagentType || '').trim().slice(0, 60)),
              prompt: this._clip(String(inp.prompt || '')),
              runInBackground: !!inp.run_in_background,
              ts: r.timestamp || null,
              lastTs: r.timestamp || null,
              agentId,
              result: null,
              resultStatus: '',
              totalToolUseCount: 0,
            });
          }
          const archifyHint = archify.extractToolHint(b.name, b.input);
          const toolBlock = {
            t: 'tool', id: b.id, name: b.name,
            summary: summarizeToolInput(b.name, b.input),
            input: this.fullTools ? fullJson(b.input) : clipJson(b.input, 2000, 2),
          };
          if (archifyHint) toolBlock.rawInput = archifyHint;
          return toolBlock;
        }
        return null;
      }).filter(Boolean);
    } else if (r.type === 'progress' && r.data && r.data.type === 'agent_progress') {
      const toolUseId = r.parentToolUseID || r.toolUseID || '';
      const agentId = r.data.agentId ? detach(String(r.data.agentId)) : '';
      if (toolUseId && agentId) {
        const prevAgent = this.toolToAgent.get(toolUseId);
        if (prevAgent !== agentId) {
          this.toolToAgent.set(toolUseId, agentId);
          touched = true;
        }
        const call = this.subagentCalls.get(toolUseId);
        if (call) {
          if (call.agentId !== agentId) { call.agentId = agentId; touched = true; }
          if (r.timestamp && (!call.lastTs || r.timestamp > call.lastTs)) call.lastTs = r.timestamp;
        }
      }
    }
    // 「/」指令的輸出：-p 模式存成 system/local_command，互動模式存成 user 字串
    const raw = r.type === 'system' && r.subtype === 'local_command' ? r.content
      : (r.type === 'user' && !rec.kind && typeof (r.message && r.message.content) === 'string' ? r.message.content : null);
    const out = typeof raw === 'string' && raw.match(/^<local-command-(stdout|stderr)>([\s\S]*?)(<\/local-command-\1>)?\s*$/);
    if (rec.parent && this.hidden.has(rec.parent) && (out || r.type === 'system' || (r.type === 'user' && !rec.kind))) {
      rec.skip = true;
      this.hidden.add(rec.uuid);
    }
    if (out && out[2].trim() && !rec.skip) rec.blocks = [{ t: 'text', raw: true, text: this._clip((out[1] === 'stderr' ? '⚠ ' : '') + out[2].trim()) }];
    if (r.type === 'system' && r.subtype === 'compact_boundary') {
      rec.kind = 'compact';
      rec.text = `對話已壓縮（${(r.compactMetadata && r.compactMetadata.trigger) === 'auto' ? '自動' : '手動'}）`;
      const cm = r.compactMetadata || {};
      if (Number(cm.preTokens) > 0) rec.preTokens = Number(cm.preTokens);
      if (Number(cm.postTokens) > 0) rec.postTokens = Number(cm.postTokens);
      rec.compactTrigger = cm.trigger === 'auto' ? 'auto' : 'manual';
    }
    if (touched || rec.kind || (rec.blocks && rec.blocks.length) || (rec.results && rec.results.length) || rec.note) {
      this.version++;
    }
    // 其他類型（progress/attachment 等）只保留 uuid/parent，用來串接父鏈，不觸發樹重算。
    if (!this.records.has(rec.uuid)) this.order.push(rec.uuid);
    this.records.set(rec.uuid, rec);
  }

  // 從根到指定回合（含該回合全部內容）的所有原始紀錄 uuid，供分岔使用。
  // 若呼叫端已有組裝好的 turns，可直接傳入避免重跑 assemble([this])。
  pathRecords(turnId, existingTurns = null) {
    const turns = existingTurns || assemble([this]).turns;
    if (!turns.has(turnId) || turnId === 'root') return null;
    if (turns.get(turnId).kind === 'subagent' || turns.get(turnId).kind === 'diagram' || turns.get(turnId).kind === 'artifact' || turns.get(turnId).kind === 'summary') return null;
    const chain = [];
    for (let cur = turnId; cur; cur = turns.get(cur) && turns.get(cur).parent) {
      if (chain.includes(cur)) break;
      chain.push(cur);
    }
    const chainSet = new Set(chain);
    const anchorCache = new Map();
    const anchorOf = (uuid) => {
      const trail = [];
      let cur = uuid, found = 'root';
      while (cur) {
        if (anchorCache.has(cur)) { found = anchorCache.get(cur); break; }
        const rec = this.records.get(cur);
        if (!rec) break;
        if (rec.kind) { found = rec.uuid; break; }
        trail.push(cur);
        cur = rec.parent;
        if (trail.length > 200000) break;
      }
      for (const p of trail) anchorCache.set(p, found);
      return found;
    };
    const uuids = new Set();
    let end = null;
    for (const u of this.order) {
      const rec = this.records.get(u);
      if (!rec || rec.skip) continue;
      const anc = rec.kind ? rec.uuid : anchorOf(u);
      if (!chainSet.has(anc)) continue;
      if (anc !== 'root' || u !== 'root') uuids.add(u);
      if (anc === turnId) end = u;
    }
    if (!end) return null;
    return { uuids, end };
  }
}

// 解析單一 Claude Code 子代理（subagent）的 agent-*.jsonl，維持增量讀取與低記憶體占用。
class SubagentState {
  constructor(file, { sessionId = '', agentId = '', full = false, fullTools = false } = {}) {
    this.file = file;
    this.full = !!full;
    this.fullTools = this.full && !!fullTools;
    this._clip = this.full ? noClip : clip;
    const base = path.basename(file, '.jsonl');
    this.agentId = agentId || base.replace(/^agent-/, '');
    this.sessionId = sessionId || '';
    this.agentType = '';
    this.description = '';
    this.offset = 0;
    this._restParts = [];
    this.prompt = '';
    this.firstTs = '';
    this.lastTs = '';
    this.mtimeMs = 0;
    this.records = [];
    this.tools = 0;
    this.errors = 0;
    this.lastReply = '';
    this.toolNames = new Map();
    this.pendingTools = new Set();
    this.metaLoaded = false;
    this.version = 0;
  }

  loadMetaOnce() {
    if (this.metaLoaded) return;
    this.metaLoaded = true;
    const metaFile = this.file.replace(/\.jsonl$/, '.meta.json');
    try {
      const m = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      if (m && typeof m === 'object') {
        if (m.agentType) this.agentType = detach(String(m.agentType).slice(0, 60));
        if (m.description) this.description = detach(String(m.description).slice(0, 160));
      }
    } catch { /* 沒有 meta.json 就從主檔或首則提問推斷 */ }
  }

  async loadMetaOnceAsync() {
    if (this.metaLoaded) return;
    this.metaLoaded = true;
    const metaFile = this.file.replace(/\.jsonl$/, '.meta.json');
    try {
      const m = JSON.parse(await fs.promises.readFile(metaFile, 'utf8'));
      if (m && typeof m === 'object') {
        if (m.agentType) this.agentType = detach(String(m.agentType).slice(0, 60));
        if (m.description) this.description = detach(String(m.description).slice(0, 160));
      }
    } catch { /* 沒有 meta.json 就從主檔或首則提問推斷 */ }
  }

  update() {
    this.loadMetaOnce();
    let st;
    try { st = fs.statSync(this.file); } catch { return false; }
    this.mtimeMs = st.mtimeMs;
    if (st.size < this.offset) {
      const keep = { sessionId: this.sessionId, agentId: this.agentId, full: this.full, fullTools: this.fullTools };
      Object.assign(this, new SubagentState(this.file, keep));
      this.mtimeMs = st.mtimeMs;
      this.loadMetaOnce();
      this.version++;
    }
    if (st.size === this.offset) return false;
    readIncrementalSync(this, st);
    return true;
  }

  async updateAsync() {
    if (this._updating) return this._updating;
    this._updating = (async () => {
      await this.loadMetaOnceAsync();
      let st;
      try { st = await fs.promises.stat(this.file); } catch { return false; }
      this.mtimeMs = st.mtimeMs;
      if (st.size < this.offset) {
        const curUpdating = this._updating;
        const keep = { sessionId: this.sessionId, agentId: this.agentId, full: this.full, fullTools: this.fullTools };
        Object.assign(this, new SubagentState(this.file, keep));
        this._updating = curUpdating;
        this.mtimeMs = st.mtimeMs;
        await this.loadMetaOnceAsync();
        this.version++;
      }
      if (st.size === this.offset) return false;
      await readIncrementalAsync(this, st);
      return true;
    })();
    try { return await this._updating; }
    finally { this._updating = null; }
  }

  ingest(line) {
    if (!line.trim()) return;
    let r;
    try { r = JSON.parse(line); } catch { return; }
    if (!this.sessionId && r.sessionId) this.sessionId = detach(String(r.sessionId));
    if (!this.agentId && r.agentId) this.agentId = detach(String(r.agentId));
    if (r.timestamp) {
      if (!this.firstTs) this.firstTs = r.timestamp;
      if (!this.lastTs || r.timestamp > this.lastTs) this.lastTs = r.timestamp;
    }
    if (r.type === 'user') {
      const c = r.message && r.message.content;
      if (Array.isArray(c) && c.some(b => b && b.type === 'tool_result')) {
        const results = c.filter(b => b && b.type === 'tool_result').map(b => {
          if (b.tool_use_id) this.pendingTools.delete(b.tool_use_id);
          if (b.is_error) this.errors++;
          return {
            id: b.tool_use_id,
            error: !!b.is_error,
            text: this.fullTools ? noClip(Array.isArray(b.content) ? textOf(b.content) : b.content) : clip(Array.isArray(b.content) ? textOf(b.content) : b.content, 1500),
          };
        });
        this.records.push({ uuid: r.uuid || `sr-${this.records.length}`, ts: r.timestamp || null, results });
        this.version++;
        return;
      }
      const txt = textOf(c).trim();
      if (!txt || r.isMeta) return;
      if (txt.startsWith('[Request interrupted')) {
        this.records.push({ uuid: r.uuid || `sn-${this.records.length}`, ts: r.timestamp || null, note: '已中斷' });
        this.version++;
        return;
      }
      if (!this.prompt) {
        this.prompt = this._clip(txt);
      } else {
        this.records.push({ uuid: r.uuid || `su-${this.records.length}`, ts: r.timestamp || null, userText: this._clip(txt) });
      }
      this.version++;
    } else if (r.type === 'assistant') {
      const m = r.message || {};
      const blocks = (Array.isArray(m.content) ? m.content : []).map(b => {
        if (b.type === 'text') {
          const text = this._clip(b.text);
          if (text.trim()) this.lastReply = text;
          return { t: 'text', text };
        }
        if (b.type === 'tool_use') {
          this.tools++;
          if (b.id) this.pendingTools.add(b.id);
          this.toolNames.set(b.name, (this.toolNames.get(b.name) || 0) + 1);
          const archifyHint = archify.extractToolHint(b.name, b.input);
          const toolBlock = {
            t: 'tool', id: b.id, name: b.name,
            summary: summarizeToolInput(b.name, b.input),
            input: this.fullTools ? fullJson(b.input) : clipJson(b.input, 2000, 2),
          };
          if (archifyHint) toolBlock.rawInput = archifyHint;
          return toolBlock;
        }
        return null;
      }).filter(Boolean);
      if (blocks.length) {
        this.records.push({ uuid: r.uuid || `sa-${this.records.length}`, msgId: m.id, ts: r.timestamp || null, blocks });
        this.version++;
      }
    }
  }
}

function normPrefix(s) {
  return String(s || '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

// 把一個或多個（同一個根的）session 合併成回合樹（含子代理分支節點）。
function assemble(states, { subagents = [], sessionLive = {}, now = Date.now() } = {}) {
  const isForkedTitle = (s) => /^⑂/.test(String((s && (s.aiTitle || s.title)) || '').trim());
  const sorted = [...states].sort((a, b) =>
    String(a.firstTs).localeCompare(String(b.firstTs)) ||
    ((isForkedTitle(a) ? 1 : 0) - (isForkedTitle(b) ? 1 : 0)) ||
    ((a.mtimeMs || 0) - (b.mtimeMs || 0)) ||
    String(a.id || '').localeCompare(String(b.id || ''))
  );
  const recs = new Map();
  const order = [];
  const sessionsByTurn = new Map(); // turnId -> Set<SessionState>
  for (const s of sorted) for (const u of s.order) {
    const rec = s.records.get(u);
    if (!recs.has(u)) { recs.set(u, rec); order.push(u); }
    if (rec && rec.kind) {
      let set = sessionsByTurn.get(u);
      if (!set) { set = new Set(); sessionsByTurn.set(u, set); }
      set.add(s);
    }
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

  let firstPrompt = null;
  for (const u of order) {
    const r = recs.get(u);
    if (r.kind === 'prompt' || r.kind === 'command') { firstPrompt = r; break; }
  }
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
      turns.set(uuid, { id: uuid, parent: r.parent ? anchorOf(r.parent) : 'root', kind: r.kind, text: r.text, ts: r.ts, images: r.images, imageCount: r.imageCount || 0, items: [], preTokens: r.preTokens || 0, postTokens: r.postTokens || 0, compactTrigger: r.compactTrigger || '' });
      anchorCache.set(uuid, uuid);
    }
  }
  for (const uuid of order) {
    const r = recs.get(uuid);
    if (r.kind || r.skip) continue;
    if (r.ctx && r.ts) {
      const ct = turns.get(anchorOf(uuid)) || turns.get('root');
      if (!ct.lastCallTs || r.ts >= ct.lastCallTs) {
        ct.lastCallTs = r.ts;
        ct.ctx = r.ctx + (r.outTok || 0);
      }
    }
    if (r.skillsUsed) {
      const st = turns.get(anchorOf(uuid)) || turns.get('root');
      if (!st.skillsUsed) st.skillsUsed = new Set();
      for (const n of r.skillsUsed) st.skillsUsed.add(n);
    }
    // 只收集具實質顯示內容的紀錄，避免大量 progress/attachment 空殼灌爆 t.items 與誤改 lastTs
    if (!((r.blocks && r.blocks.length) || (r.results && r.results.length) || r.note || r.userText)) continue;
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
    // 判斷是否為由「新分支」分岔出來的首個節點（即使父節點目前只有這 1 個子節點，也能以分支樣式呈現）
    let forkedBranch = false;
    if (t.parent && t.parent !== 'root') {
      const pSess = sessionsByTurn.get(t.parent);
      const tSess = sessionsByTurn.get(t.id);
      if (pSess && tSess && tSess.size) {
        const tIds = new Set([...tSess].map(s => s.id));
        const parentLeaves = leaves.get(t.parent) || [];
        const parentHasStoppedOrigin = parentLeaves.some(sid => !tIds.has(sid));
        const parentHasNonFork = [...pSess].some(s => !isForkedTitle(s));
        const childOnlyForked = [...tSess].every(s => isForkedTitle(s));
        if (parentHasStoppedOrigin || (parentHasNonFork && childOnlyForked)) {
          forkedBranch = true;
        }
      }
    }
    out.push({
      id: t.id, parent: t.parent, kind: t.kind, text: clip(t.text || '', 600),
      ts: t.ts || null, lastTs: t.lastTs || t.ts || null,
      reply: clip(reply, 400), tools, errors, interrupted, images: t.imageCount || (t.images || []).length,
      toolNames: [...toolNames.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4),
      active: active.has(t.id),
      current: !!latest && t.id === latest.leaf,
      leaves: leaves.get(t.id) || [],
      forkedBranch,
      ctx: t.ctx || 0,
      lastCallTs: t.lastCallTs || null,
      preTokens: t.preTokens || 0,
      compactTrigger: t.compactTrigger || '',
      skillsUsed: t.skillsUsed ? [...t.skillsUsed] : [],
    });
  }

  // ---- 合併子代理（subagent）分支節點 ------------------------------------------
  const calls = [];
  const seenCallIds = new Set();
  const completedAgents = new Map();
  const sessionById = new Map();
  for (const s of sorted) {
    sessionById.set(s.id, s);
    if (s.completedAgents) {
      for (const [aid, info] of s.completedAgents) completedAgents.set(aid, info);
    }
    if (s.subagentCalls) {
      for (const call of s.subagentCalls.values()) {
        if (seenCallIds.has(call.toolUseId)) continue;
        seenCallIds.add(call.toolUseId);
        calls.push(call);
      }
    }
  }

  const subByAgentId = new Map();
  const matchedSubs = new Set();
  for (const sub of subagents) {
    if (sub && sub.agentId) subByAgentId.set(sub.agentId, sub);
  }

  const findMatchingSub = (call) => {
    if (call.agentId && subByAgentId.has(call.agentId)) {
      const s = subByAgentId.get(call.agentId);
      matchedSubs.add(s);
      return s;
    }
    const pfx = normPrefix(call.prompt);
    if (pfx) {
      const byPrompt = subagents.find(s => !matchedSubs.has(s) && (!s.sessionId || s.sessionId === call.sessionId) && normPrefix(s.prompt) === pfx);
      if (byPrompt) { matchedSubs.add(byPrompt); return byPrompt; }
    }
    if (call.ts) {
      const cMs = Date.parse(call.ts);
      if (Number.isFinite(cMs)) {
        let best = null, bestDiff = 60_000;
        for (const s of subagents) {
          if (matchedSubs.has(s)) continue;
          if (s.sessionId && s.sessionId !== call.sessionId) continue;
          const sMs = Date.parse(s.firstTs || '');
          if (!Number.isFinite(sMs)) continue;
          const diff = sMs - cMs;
          if (diff >= -2000 && diff < bestDiff) { best = s; bestDiff = diff; }
        }
        if (best) { matchedSubs.add(best); return best; }
      }
    }
    return null;
  };

  const addSubNode = ({ rawId, parentId, sessionId, call, sub }) => {
    const safeId = `sub-${String(rawId).replace(/[^A-Za-z0-9._-]/g, '_')}`;
    let nodeId = safeId;
    for (let n = 2; turns.has(nodeId); n++) nodeId = `${safeId}-${n}`;

    const pid = (parentId && turns.has(parentId)) ? parentId : 'root';
    const agentId = (sub && sub.agentId) || (call && call.agentId) || '';
    const subagentType = (call && call.subagentType) || (sub && sub.agentType) || 'Subagent';
    const prompt = (call && call.prompt) || (sub && sub.prompt) || '';
    const displayTitle = (call && call.description)
      || (sub && sub.description)
      || (prompt ? detach(prompt.split('\n')[0].trim().slice(0, 120)) : '')
      || (agentId ? `子代理 ${agentId.slice(0, 8)}` : '子代理');

    const comp = agentId ? completedAgents.get(agentId) : null;
    const isBgLaunched = !!(call && (call.resultStatus === 'async_launched' || call.runInBackground));
    const isParentLive = !!(sessionId && sessionLive[sessionId]);
    const recentSubWrite = !!(sub && sub.mtimeMs && (now - sub.mtimeMs < 8000));

    let running = false;
    if (recentSubWrite) {
      running = true;
    } else if (call && !call.result) {
      running = isParentLive;
    } else if (isBgLaunched && !comp) {
      running = isParentLive && (!sub || sub.pendingTools.size > 0 || !sub.lastReply);
    } else if (sub && sub.pendingTools.size > 0 && isParentLive) {
      running = true;
    }

    const errors = (sub ? sub.errors : 0) + (call && call.result && call.result.error ? 1 : 0)
      + (comp && comp.status === 'failed' ? 1 : 0);
    const tools = sub ? sub.tools : ((call && call.totalToolUseCount) || 0);
    const ts = (call && call.ts) || (sub && sub.firstTs) || null;
    const tsCandidates = [ts, call && call.lastTs, call && call.result && call.result.ts, sub && sub.lastTs, comp && comp.ts].filter(Boolean);
    const lastTs = tsCandidates.length ? tsCandidates.sort().pop() : null;
    const reply = (sub && sub.lastReply) || (call && call.result && call.result.text) || '';
    const subagentStatus = running ? 'running' : (errors > 0 ? 'error' : 'done');

    const items = sub ? sub.records : [];
    const fallbackResult = (!sub && call && call.result && call.result.text) ? call.result : null;
    const turnObj = {
      id: nodeId,
      parent: pid,
      kind: 'subagent',
      text: displayTitle,
      prompt: prompt || displayTitle,
      subagentType,
      agentId,
      sessionId,
      subagentStatus,
      running,
      ts,
      lastTs,
      images: [],
      items,
      fallbackResult,
    };
    turns.set(nodeId, turnObj);
    out.push({
      id: nodeId,
      parent: pid,
      kind: 'subagent',
      text: clip(displayTitle, 600),
      subagentType,
      subagentStatus,
      running,
      sessionId,
      ts,
      lastTs,
      reply: clip(reply, 400),
      tools,
      errors,
      interrupted: false,
      images: 0,
      toolNames: sub ? [...sub.toolNames.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4) : [],
      active: active.has(pid),
      current: false,
      leaves: [],
    });
  };

  for (const call of calls) {
    const sub = findMatchingSub(call);
    const parentId = call.parentUuid ? anchorOf(call.parentUuid) : 'root';
    addSubNode({
      rawId: (sub && sub.agentId) || call.agentId || call.toolUseId,
      parentId,
      sessionId: call.sessionId,
      call,
      sub,
    });
  }

  // 尚未配對到主檔 Agent/Task 工具呼叫的子代理檔案（例如舊版 agent-*.jsonl 或剛啟動尚未寫入）
  let turnTsList = null;
  for (const sub of subagents) {
    if (matchedSubs.has(sub)) continue;
    if (!sub.prompt && !sub.records.length) continue;
    let parentId = 'root';
    const parentSess = sub.sessionId ? sessionById.get(sub.sessionId) : null;
    if (sub.firstTs) {
      const sMs = Date.parse(sub.firstTs);
      if (Number.isFinite(sMs)) {
        if (!turnTsList) {
          turnTsList = [];
          for (const t of turns.values()) {
            if (t.kind === 'root' || t.kind === 'subagent' || !t.ts) continue;
            const tMs = Date.parse(t.ts);
            if (Number.isFinite(tMs)) turnTsList.push({ id: t.id, ms: tMs });
          }
        }
        let bestId = null, bestMs = -Infinity;
        for (const t of turnTsList) {
          if (t.ms <= sMs + 2000 && t.ms > bestMs) {
            bestMs = t.ms;
            bestId = t.id;
          }
        }
        if (bestId) parentId = bestId;
      }
    }
    if (parentId === 'root' && parentSess && parentSess.leaf) parentId = parentSess.leaf;
    addSubNode({
      rawId: sub.agentId || path.basename(sub.file, '.jsonl'),
      parentId,
      sessionId: sub.sessionId || (latest && latest.id) || '',
      call: null,
      sub,
    });
  }

  // ---- 偵測並掛載 Archify 說明圖與一般 .md / .html 文件產出支線節點（同回合去重） ----
  const baseCwd = (latest && latest.launchCwd) || (sorted[0] && sorted[0].launchCwd) || '';
  const wslDistro = wsl.detectWslDistroFromPath((latest && latest.file) || (sorted[0] && sorted[0].file) || '');
  const turnSnapshot = [...turns.values()];
  for (const t of turnSnapshot) {
    if (t.kind === 'root' || t.kind === 'diagram' || t.kind === 'artifact' || t.kind === 'summary' || !t.items || !t.items.length) continue;
    const diagrams = archify.detectTurnDiagrams({
      turnId: t.id,
      promptText: t.prompt || t.text || '',
      cwd: baseCwd,
      wslDistro,
      items: t.items,
    });
    const diagPathKeys = new Set();
    for (const d of diagrams) {
      if (d.filePath) diagPathKeys.add(archify.normalizePathKey(d.filePath));
      let nodeId = d.id;
      for (let n = 2; turns.has(nodeId); n++) nodeId = `${d.id}-${n}`;
      const parentActive = t.kind === 'subagent' ? active.has(t.parent) : active.has(t.id);
      const turnObj = {
        id: nodeId,
        parent: t.id,
        kind: 'diagram',
        text: d.title,
        filePath: d.filePath,
        displayPath: d.displayPath,
        diagramType: d.diagramType,
        diagramTypeLabel: d.diagramTypeLabel,
        exists: d.exists,
        hasSvg: d.hasSvg,
        mtimeMs: d.mtimeMs,
        size: d.size,
        sourceTool: d.sourceTool,
        ts: d.ts || t.lastTs || t.ts || null,
        lastTs: d.ts || t.lastTs || t.ts || null,
        images: [],
        items: [],
      };
      turns.set(nodeId, turnObj);
      out.push({
        id: nodeId,
        parent: t.id,
        kind: 'diagram',
        text: clip(d.title, 200),
        filePath: d.filePath,
        displayPath: d.displayPath,
        diagramType: d.diagramType,
        diagramTypeLabel: d.diagramTypeLabel,
        exists: d.exists,
        hasSvg: d.hasSvg,
        mtimeMs: d.mtimeMs,
        size: d.size,
        ts: turnObj.ts,
        lastTs: turnObj.lastTs,
        reply: '',
        tools: 0,
        errors: 0,
        interrupted: false,
        images: 0,
        toolNames: [],
        active: parentActive,
        current: false,
        leaves: [],
      });
    }

    const turnArtifacts = artifacts.detectTurnArtifacts({
      turnId: t.id,
      cwd: baseCwd,
      wslDistro,
      items: t.items,
      excludePathKeys: diagPathKeys,
    });
    for (const art of turnArtifacts) {
      let nodeId = art.id;
      for (let n = 2; turns.has(nodeId); n++) nodeId = `${art.id}-${n}`;
      const parentActive = t.kind === 'subagent' ? active.has(t.parent) : active.has(t.id);
      const turnObj = {
        id: nodeId,
        parent: t.id,
        kind: 'artifact',
        text: art.title,
        filePath: art.filePath,
        displayPath: art.displayPath,
        artifactType: art.artifactType,
        previewText: art.previewText,
        exists: art.exists,
        mtimeMs: art.mtimeMs,
        size: art.size,
        sourceTool: art.sourceTool,
        ts: art.ts || t.lastTs || t.ts || null,
        lastTs: art.ts || t.lastTs || t.ts || null,
        images: [],
        items: [],
      };
      turns.set(nodeId, turnObj);
      out.push({
        id: nodeId,
        parent: t.id,
        kind: 'artifact',
        text: clip(art.title, 200),
        filePath: art.filePath,
        displayPath: art.displayPath,
        artifactType: art.artifactType,
        previewText: art.previewText,
        exists: art.exists,
        mtimeMs: art.mtimeMs,
        size: art.size,
        ts: turnObj.ts,
        lastTs: turnObj.lastTs,
        reply: '',
        tools: 0,
        errors: 0,
        interrupted: false,
        images: 0,
        toolNames: [],
        active: parentActive,
        current: false,
        leaves: [],
      });
    }
  }

  return { title, turns, out, latest };
}

// 單一回合的完整內容（點擊節點時才取；匯出整棵樹時可設 includeChildren=false 避免 O(N^2) 掃描）。
function turnDetail(turns, id, { includeChildren = true } = {}) {
  const t = turns.get(id);
  if (!t) return null;
  if (t.kind === 'diagram') {
    return {
      id: t.id,
      kind: 'diagram',
      parent: t.parent || null,
      text: t.text,
      title: t.text,
      filePath: t.filePath || '',
      displayPath: t.displayPath || '',
      diagramType: t.diagramType || 'diagram',
      diagramTypeLabel: t.diagramTypeLabel || '說明圖',
      exists: !!t.exists,
      hasSvg: !!t.hasSvg,
      mtimeMs: t.mtimeMs || 0,
      size: t.size || 0,
      sourceTool: t.sourceTool || 'archify',
      ts: t.ts || null,
      images: [],
      items: [],
    };
  }
  if (t.kind === 'artifact') {
    return {
      id: t.id,
      kind: 'artifact',
      parent: t.parent || null,
      text: t.text,
      title: t.text,
      filePath: t.filePath || '',
      displayPath: t.displayPath || '',
      artifactType: t.artifactType || 'md',
      previewText: t.previewText || '',
      exists: !!t.exists,
      mtimeMs: t.mtimeMs || 0,
      size: t.size || 0,
      sourceTool: t.sourceTool || 'write',
      ts: t.ts || null,
      images: [],
      items: [],
    };
  }
  if (t.kind === 'summary') {
    return {
      id: t.id,
      kind: 'summary',
      parent: t.parent || null,
      text: t.text,
      title: t.text,
      summarySource: t.summarySource || 'claude',
      summaryStatus: t.summaryStatus || 'ready',
      summaryError: t.summaryError || '',
      summaryLayout: t.summaryLayout || 'list',
      summaryItems: Array.isArray(t.summaryItems) ? t.summaryItems : [],
      customPrompt: t.customPrompt || '',
      summaryLinks: Array.isArray(t.summaryLinks) ? t.summaryLinks : [],
      updatedAt: t.updatedAt || t.ts || null,
      ts: t.ts || null,
      images: [],
      items: [],
    };
  }
  const seen = new Set();
  const items = [];
  const resultById = new Map();
  for (const it of t.items) if (it.results) for (const res of it.results) resultById.set(res.id, res);
  for (const it of t.items) {
    if (it.userText) items.push({ t: 'user', text: it.userText, ts: it.ts });
    if (it.blocks) for (const b of it.blocks) {
      const k = (it.msgId || it.uuid) + ':' + (b.id || b.text);
      if (seen.has(k)) continue;
      seen.add(k);
      if (b.t === 'text') { if (b.text.trim()) items.push({ t: 'text', text: b.text, raw: !!b.raw, ts: it.ts }); }
      else {
        const { rawInput: _omit, ...cleanBlock } = b;
        items.push({ ...cleanBlock, result: resultById.get(b.id) || null, ts: it.ts });
      }
    }
    if (it.note) items.push({ t: 'note', text: it.note, ts: it.ts });
  }
  if (t.kind === 'subagent' && !items.length && t.fallbackResult && t.fallbackResult.text) {
    items.push({ t: 'text', text: t.fallbackResult.text, raw: false, ts: t.fallbackResult.ts || t.lastTs });
  }
  // 附帶該回合產出的 Archify 圖表、MD/HTML 文件與 AI 摘要，供詳情面板快速跳轉
  const diagrams = [];
  const turnArtifacts = [];
  let summary = null;
  if (includeChildren) {
    for (const child of turns.values()) {
      if (child.parent !== t.id) continue;
      if (child.kind === 'diagram') {
        diagrams.push({
          id: child.id,
          title: child.text,
          diagramType: child.diagramType || 'diagram',
          diagramTypeLabel: child.diagramTypeLabel || '說明圖',
          displayPath: child.displayPath || '',
          exists: !!child.exists,
          hasSvg: !!child.hasSvg,
          mtimeMs: child.mtimeMs || 0,
        });
      } else if (child.kind === 'artifact') {
        turnArtifacts.push({
          id: child.id,
          title: child.text,
          artifactType: child.artifactType || 'md',
          displayPath: child.displayPath || '',
          exists: !!child.exists,
          mtimeMs: child.mtimeMs || 0,
        });
      } else if (child.kind === 'summary') {
        summary = {
          id: child.id,
          title: child.text,
          status: child.summaryStatus || 'ready',
          source: child.summarySource || 'claude',
          layout: child.summaryLayout || 'list',
          itemCount: Array.isArray(child.summaryItems) ? child.summaryItems.length : 0,
        };
      }
    }
  }
  return {
    id: t.id,
    kind: t.kind,
    text: t.kind === 'subagent' ? (t.prompt || t.text) : t.text,
    title: t.text,
    subagentType: t.subagentType || null,
    subagentStatus: t.subagentStatus || null,
    agentId: t.agentId || null,
    ts: t.ts,
    images: t.images || [],
    diagrams,
    artifacts: turnArtifacts,
    summary,
    items,
  };
}

module.exports = { SessionState, SubagentState, assemble, turnDetail, slug, clipJson, fullJson };
