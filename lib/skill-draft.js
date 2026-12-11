// 「存成技能」：從一條對話支線起草 Claude Code Skill（SKILL.md＋examples/ 樣本檔），使用者確認後寫入。
// 只會新建技能資料夾，絕不覆寫既有技能。設計見 docs/skills-design.md（第二階段）。
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const skills = require('./skills');

const CUSTOM_DIR = process.env.SESSION_MIND_DATA_DIR || '';
const DATA_DIR = CUSTOM_DIR ? path.resolve(CUSTOM_DIR) : path.join(os.homedir(), '.session-mind');
const META_FILE = path.join(DATA_DIR, 'skills-meta.json');

const NAME_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const LIMITS = {
  transcriptChars: 48000,
  replyChars: 6000,
  toolLines: 30,
  samplePreviewChars: 3500,
  maxSamples: 6,
  maxSampleBytes: 2 * 1024 * 1024,
  description: 1024,
  argumentHint: 120,
  body: 60000,
  hint: 500,
};
const DRAFT_MODEL = process.env.SESSION_MIND_SKILL_MODEL || 'sonnet';
const DRAFT_TIMEOUT_MS = Number(process.env.SESSION_MIND_SKILL_TIMEOUT_MS) || 240000;

const DRAFT_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'description', 'argument_hint', 'body'],
  properties: {
    name: { type: 'string', description: '英文小寫、以連字號分隔的技能名稱（2～48 字元），例如 pr-progress-report' },
    description: { type: 'string', description: '說明這個技能做什麼、在什麼情況下使用（第三人稱，具體，200 字以內）' },
    argument_hint: { type: 'string', description: '若技能需要參數，填寫提示，例如 "[日期範圍]"；不需要則為空字串' },
    body: { type: 'string', description: 'SKILL.md 的本文（Markdown，不含 frontmatter）' },
  },
};

// ---------- 支線內容 ----------
function clipMiddle(s, max) {
  const str = String(s || '');
  if (str.length <= max) return str;
  const head = Math.floor(max * 0.45);
  return `${str.slice(0, head)}\n…（中間省略）…\n${str.slice(-(max - head - 20))}`;
}

// 與 AI 摘要不同：這裡刻意保留工具與指令（例如 gh pr list …），它們往往就是技能的「步驟」
function turnText(detail, idx, total) {
  const parts = [`=== 第 ${idx + 1}/${total} 回合 ===`];
  if (detail.text) parts.push(`【使用者】\n${String(detail.text).trim()}`);
  const replies = [];
  const tools = [];
  for (const it of (Array.isArray(detail.items) ? detail.items : [])) {
    if (it.t === 'text' && it.text && it.text.trim()) replies.push(it.text.trim());
    else if (it.t === 'user' && it.text && it.text.trim()) replies.push(`【使用者補充】\n${it.text.trim()}`);
    else if (it.t === 'tool' && it.name) tools.push(`- ${it.name}: ${String(it.summary || '').replace(/\s+/g, ' ').slice(0, 200)}`);
  }
  if (tools.length) parts.push(`【使用的工具／指令】\n${tools.slice(0, LIMITS.toolLines).join('\n')}${tools.length > LIMITS.toolLines ? `\n…（另有 ${tools.length - LIMITS.toolLines} 個）` : ''}`);
  if (replies.length) parts.push(`【AI 回覆】\n${clipMiddle(replies.join('\n\n'), LIMITS.replyChars)}`);
  return parts.join('\n');
}

function buildTranscript(details) {
  const list = (details || []).filter(Boolean);
  const sections = list.map((d, i) => turnText(d, i, list.length));
  let out = sections.join('\n\n');
  if (out.length > LIMITS.transcriptChars) {
    // 保留第一回合（原始需求）與最後幾回合（最終定案），中間截斷
    out = clipMiddle(out, LIMITS.transcriptChars);
  }
  return out;
}

// 最後一個回合的 AI 回覆全文（選擇「把回覆存成樣本」時使用）
function finalReplyText(detail) {
  if (!detail || !Array.isArray(detail.items)) return '';
  return detail.items.filter(it => it.t === 'text' && it.text && it.text.trim()).map(it => it.text.trim()).join('\n\n');
}

function readSamplePreview(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > LIMITS.maxSampleBytes) return null;
    return fs.readFileSync(filePath, 'utf8').slice(0, LIMITS.samplePreviewChars);
  } catch { return null; }
}

function sampleFileName(filePath, used) {
  const base = path.basename(String(filePath || 'sample')).replace(/[^\w.\-一-鿿]/g, '_') || 'sample';
  let name = base;
  for (let i = 2; used.has(name.toLowerCase()); i++) {
    const ext = path.extname(base);
    name = `${path.basename(base, ext)}-${i}${ext}`;
  }
  used.add(name.toLowerCase());
  return name;
}

function buildDraftPrompt({ details, hint = '', samples = [], existingNames = [] }) {
  const extra = String(hint || '').trim().slice(0, LIMITS.hint);
  const sampleLines = samples.map(s => `--- examples/${s.as}（${s.type === 'html' ? 'HTML' : 'Markdown'}，節錄開頭） ---\n${s.preview}`);
  return [
    '你是 Claude Code Skill 的撰寫助手。以下是一段使用者覺得「這次做得很好、以後想重複使用」的對話支線（依時間先後）。',
    '請把它整理成一個可重複使用的技能（SKILL.md）。重點是寫出「為什麼這次做得好」，讓下次在不同情境、不同資料下也能重現同樣品質，而不是把這次的對話重寫一遍。',
    '',
    '撰寫規則：',
    '1. 從使用者的要求與中途的糾正中歸納出明確規則（例如使用者說「只要進度，不要分析細節」→ 寫成一條規則）。後面的修正優先於前面的草稿。',
    '2. 若對話中使用了特定工具或指令（例如 gh、git、資料查詢），而且它們是完成任務的必要步驟，請寫進「步驟」並保留關鍵參數。',
    '3. 把這次特有的細節（日期、PR 編號、人名、專案名稱等）改為參數：在本文中以 $ARGUMENTS 表示使用者呼叫時輸入的文字，並填寫 argument_hint。',
    '4. 若有提供樣本檔，請在本文中以相對路徑引用（例如 [examples/report.html](examples/report.html)），說明下次要沿用它的哪些部分（版面、樣式、段落結構），以及哪些部分每次要換成新內容。',
    '5. description 要具體寫出「做什麼」與「什麼時候用」，避免「寫報告」這種過於廣泛的說法，以免誤觸發；使用與對話相同的語言（繁體中文優先）。',
    '6. name 使用英文小寫與連字號（例如 pr-progress-report）。' + (existingNames.length ? `不可與既有技能重複：${existingNames.join(', ')}。` : ''),
    '7. body 使用 Markdown，建議包含：一級標題、## 何時使用、## 步驟、## 規則、## 輸出格式（有樣本時加上 ## 樣本）。保持精簡，150 行以內，不要寫一般常識。',
    '8. 只輸出符合 schema 的 JSON。',
    extra ? `\n使用者對這個技能的說明（優先遵守）：${extra}` : '',
    '',
    `--- 對話支線（共 ${details.length} 回合） ---`,
    buildTranscript(details),
    samples.length ? `\n--- 樣本檔（將放在技能資料夾的 examples/ 中，共 ${samples.length} 個） ---` : '',
    ...sampleLines,
  ].filter(s => s !== '').join('\n');
}

// ---------- 解析與正規化 ----------
function slugifyName(raw) {
  const s = String(raw || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return NAME_RE.test(s) ? s : '';
}

function normalizeDraft(input) {
  const d = input && typeof input === 'object' ? input : {};
  return {
    name: slugifyName(d.name),
    description: String(d.description || '').replace(/\s+/g, ' ').trim().slice(0, LIMITS.description),
    argumentHint: String(d.argument_hint || d.argumentHint || '').trim().slice(0, LIMITS.argumentHint),
    body: String(d.body || '').replace(/\r\n/g, '\n').trim().slice(0, LIMITS.body),
  };
}

function parseDraftOutput(stdout, tryParseJsonObject) {
  const raw = String(stdout || '').trim();
  if (!raw) throw new Error('CLI 未回傳任何內容');
  const isDraft = (o) => o && typeof o === 'object' && typeof o.body === 'string' && typeof o.description === 'string';
  const candidates = [];
  const top = tryParseJsonObject(raw);
  if (top) {
    if (top.is_error && top.result) throw new Error(String(top.result).slice(0, 240));
    candidates.push(top.structured_output, top);
    for (const k of ['result', 'response', 'text', 'output', 'content']) {
      const v = top[k];
      candidates.push(typeof v === 'string' ? tryParseJsonObject(v) : v);
    }
  }
  for (const line of raw.split(/\r?\n/).reverse()) {
    const o = tryParseJsonObject(line);
    if (o) candidates.push(o.structured_output, o, typeof o.result === 'string' ? tryParseJsonObject(o.result) : null);
  }
  const hit = candidates.find(isDraft);
  if (!hit) throw new Error('無法解析 AI 回傳的技能草稿，請重試');
  return { data: normalizeDraft(hit) };
}

function mockDraft({ hint = '', samples = [] } = {}) {
  return {
    data: normalizeDraft({
      name: 'mock-progress-report',
      description: '依指定期間整理工作進度報告，只摘要進度、不深入分析細節。當使用者要求產生期間進度報告時使用。',
      argument_hint: '[日期範圍]',
      body: `# 進度報告\n\n## 何時使用\n使用者要求整理 $ARGUMENTS 期間的進度時。\n\n## 規則\n- 只摘要進度\n${hint ? `- ${hint}\n` : ''}${samples.length ? `\n## 樣本\n${samples.map(s => `- [examples/${s.as}](examples/${s.as})`).join('\n')}\n` : ''}`,
    }),
  };
}

// ---------- 寫入 ----------
function yamlString(s) {
  // JSON 字串是合法的 YAML 雙引號純量，可安全處理冒號、引號與換行
  return JSON.stringify(String(s || ''));
}

function buildSkillMd({ name, description, argumentHint, manualOnly, body }) {
  const fm = ['---', `name: ${name}`, `description: ${yamlString(description)}`];
  if (argumentHint) fm.push(`argument-hint: ${yamlString(argumentHint)}`);
  if (manualOnly) fm.push('disable-model-invocation: true');
  fm.push('---', '');
  return fm.join('\n') + String(body || '').trim() + '\n';
}

function readMeta() {
  try { return JSON.parse(fs.readFileSync(META_FILE, 'utf8')) || {}; } catch { return {}; }
}
function writeMeta(meta) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = META_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 1));
  fs.renameSync(tmp, META_FILE);
}
// 技能來源（哪個對話的哪個節點）：存在 Session Mind 自己的資料，不寫進 SKILL.md，分享技能時不會帶出 session id
function sourceOf(name) {
  const m = readMeta();
  return (m.skills && m.skills[name]) || null;
}

/**
 * 建立技能資料夾。samples：[{ filePath, as }]（路徑由伺服器從產出物節點解析，不接受前端傳入的任意路徑）
 * 回傳 { dir, files }；資料夾已存在時丟出 409，絕不覆寫。
 */
function createSkill({ name, description, argumentHint = '', manualOnly = false, body, samples = [], replyText = '', rootDir, source = null }) {
  if (!NAME_RE.test(String(name || ''))) throw Object.assign(new Error('技能名稱只能使用英文小寫、數字與連字號（2～48 字元）'), { code: 400 });
  const desc = String(description || '').replace(/\s+/g, ' ').trim();
  if (!desc) throw Object.assign(new Error('請填寫技能描述（Claude 依描述判斷何時使用）'), { code: 400 });
  if (desc.length > LIMITS.description) throw Object.assign(new Error(`描述請在 ${LIMITS.description} 字以內`), { code: 400 });
  const text = String(body || '').replace(/\r\n/g, '\n').trim();
  if (!text) throw Object.assign(new Error('SKILL.md 本文不可為空'), { code: 400 });
  if (text.length > LIMITS.body) throw Object.assign(new Error('SKILL.md 本文過長'), { code: 400 });
  if (!rootDir) throw Object.assign(new Error('找不到技能存放目錄'), { code: 400 });

  const dir = path.join(rootDir, name);
  if (fs.existsSync(dir)) throw Object.assign(new Error(`已經有名為「${name}」的技能，請換一個名稱（不會覆寫既有技能）`), { code: 409 });

  const files = [];
  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(dir);
  try {
    const list = samples.slice(0, LIMITS.maxSamples);
    if (list.length || replyText) fs.mkdirSync(path.join(dir, 'examples'));
    for (const s of list) {
      const st = fs.statSync(s.filePath);
      if (!st.isFile() || st.size > LIMITS.maxSampleBytes) continue;
      fs.copyFileSync(s.filePath, path.join(dir, 'examples', s.as));
      files.push(`examples/${s.as}`);
    }
    if (replyText) {
      fs.writeFileSync(path.join(dir, 'examples', 'sample-output.md'), String(replyText).trim() + '\n');
      files.push('examples/sample-output.md');
    }
    fs.writeFileSync(path.join(dir, 'SKILL.md'), buildSkillMd({ name, description: desc, argumentHint, manualOnly, body: text }));
    files.unshift('SKILL.md');
  } catch (err) {
    // 寫到一半失敗：移除剛建立的資料夾，不留半成品
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
    throw err;
  }
  if (source) {
    const meta = readMeta();
    meta.skills = meta.skills || {};
    meta.skills[name] = { ...source, dir, createdAt: new Date().toISOString() };
    try { writeMeta(meta); } catch { /* 來源紀錄失敗不影響技能本身 */ }
  }
  skills.invalidate();
  return { dir, files };
}

// ---------- 更新既有技能（第三階段） ----------
const DRAFT_UPDATE_SCHEMA = {
  ...DRAFT_JSON_SCHEMA,
  required: [...DRAFT_JSON_SCHEMA.required, 'changes'],
  properties: {
    ...DRAFT_JSON_SCHEMA.properties,
    changes: { type: 'string', description: '以條列（每行以 - 開頭）說明這次修訂改了什麼、為什麼' },
  },
};

function buildUpdatePrompt({ details, hint = '', samples = [], existing }) {
  const extra = String(hint || '').trim().slice(0, LIMITS.hint);
  const sampleLines = samples.map(s => `--- 新樣本 examples/${s.as}（${s.type === 'html' ? 'HTML' : 'Markdown'}，節錄開頭） ---\n${s.preview}`);
  return [
    '你是 Claude Code Skill 的維護助手。使用者有一個既有技能，現在又有一段「這次做得更好」的新對話，請據此修訂技能。',
    '',
    '修訂規則：',
    '1. 保留既有技能中仍然適用的規則、步驟與格式；只有與新對話衝突時才以新對話為準。',
    '2. 把新對話中使用者的糾正與做得好的地方，歸納成新的規則或步驟加進去。',
    '3. 不要刪除與新對話無關、但仍然有效的內容；也不要把這次特有的細節（日期、編號、人名）寫死，改用 $ARGUMENTS。',
    `4. name 必須維持「${existing.name}」。description 視需要更新，保持具體。`,
    '5. 若有新樣本，以相對路徑 examples/<檔名> 引用並說明用途；既有的樣本引用保留。',
    '6. changes 用條列說明改了什麼與原因，讓使用者能快速確認。',
    '7. 只輸出符合 schema 的 JSON；body 為不含 frontmatter 的 Markdown 本文。',
    extra ? `\n使用者對這次修訂的說明（優先遵守）：${extra}` : '',
    '',
    '--- 既有技能 SKILL.md（含 frontmatter） ---',
    String(existing.raw || '').slice(0, 30000),
    '',
    `--- 新的對話支線（共 ${details.length} 回合） ---`,
    buildTranscript(details),
    samples.length ? `\n--- 這次要加入的樣本檔（共 ${samples.length} 個） ---` : '',
    ...sampleLines,
  ].filter(s => s !== '').join('\n');
}

function mockUpdateDraft({ existing, hint = '' }) {
  return {
    data: {
      ...normalizeDraft({
        name: existing.name,
        description: existing.description || '（模擬）更新後的描述',
        argument_hint: existing.argumentHint || '',
        body: `${String(existing.body || '').trim()}\n\n## 新增規則（模擬）\n- ${hint || '依新對話補充的規則'}\n`,
      }),
      changes: `- 新增規則：${hint || '依新對話補充'}`,
    },
  };
}

function parseUpdateOutput(stdout, tryParseJsonObject) {
  const raw = String(stdout || '');
  const { data } = parseDraftOutput(raw, tryParseJsonObject);
  // changes 不在 normalizeDraft 中，另外從原始輸出撈
  let changes = '';
  const pick = (o) => (o && typeof o.changes === 'string' ? o.changes : '');
  const top = tryParseJsonObject(raw.trim());
  if (top) changes = pick(top.structured_output) || pick(top) || pick(typeof top.result === 'string' ? tryParseJsonObject(top.result) : top.result);
  if (!changes) {
    for (const line of raw.split(/\r?\n/).reverse()) {
      const o = tryParseJsonObject(line);
      changes = pick(o && o.structured_output) || pick(o);
      if (changes) break;
    }
  }
  return { data: { ...data, changes: String(changes || '').trim().slice(0, 4000) } };
}

// 只改寫我們管理的欄位，保留 allowed-tools、context、model 等其他 frontmatter
const MANAGED_KEYS = new Set(['description', 'when_to_use', 'argument-hint', 'disable-model-invocation']);
function mergeFrontmatter(raw, { description, argumentHint, manualOnly }) {
  const src = String(raw || '').replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const m = src.match(/^---\n([\s\S]*?)\n---\n?/);
  const lines = m ? m[1].split('\n') : [];
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([A-Za-z][\w-]*):/);
    if (kv && MANAGED_KEYS.has(kv[1])) {
      // 一併略過屬於這個欄位的縮排續行（例如 >- 多行描述）
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === '')) i++;
      continue;
    }
    kept.push(lines[i]);
  }
  const nameIdx = kept.findIndex(l => /^name:/.test(l));
  const add = [`description: ${yamlString(description)}`];
  if (argumentHint) add.push(`argument-hint: ${yamlString(argumentHint)}`);
  if (manualOnly) add.push('disable-model-invocation: true');
  if (nameIdx >= 0) kept.splice(nameIdx + 1, 0, ...add);
  else kept.unshift(...add);
  return ['---', ...kept.filter((l, i, arr) => !(l.trim() === '' && i === arr.length - 1)), '---', ''].join('\n');
}

/**
 * 以新內容更新個人技能：先把原 SKILL.md 備份到 ~/.session-mind/skill-backups/<name>/，
 * 保留未管理的 frontmatter 欄位；新樣本加入 examples/，與既有檔名衝突時自動改名，不覆蓋。
 */
function updateSkill({ name, description, argumentHint = '', manualOnly = false, body, samples = [], replyText = '', personalRoot, source = null }) {
  const s = skills.get(String(name || ''));
  if (!s) throw Object.assign(new Error(`找不到技能「${name}」`), { code: 404 });
  const rel = path.relative(path.resolve(personalRoot), path.resolve(s.dir));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw Object.assign(new Error('只能更新個人技能資料夾中的技能'), { code: 400 });
  const desc = String(description || '').replace(/\s+/g, ' ').trim();
  if (!desc) throw Object.assign(new Error('請填寫技能描述'), { code: 400 });
  const text = String(body || '').replace(/\r\n/g, '\n').trim();
  if (!text) throw Object.assign(new Error('SKILL.md 本文不可為空'), { code: 400 });
  if (text.length > LIMITS.body || desc.length > LIMITS.description) throw Object.assign(new Error('內容過長'), { code: 400 });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(DATA_DIR, 'skill-backups', s.name);
  fs.mkdirSync(backupDir, { recursive: true });
  const backup = path.join(backupDir, `${stamp}.SKILL.md`);
  fs.writeFileSync(backup, s.raw);

  const files = [];
  const exDir = path.join(s.dir, 'examples');
  const uniqueTarget = (base) => {
    const ext = path.extname(base);
    let n = base;
    for (let i = 2; fs.existsSync(path.join(exDir, n)); i++) n = `${path.basename(base, ext)}-${i}${ext}`;
    return n;
  };
  if (samples.length || replyText) fs.mkdirSync(exDir, { recursive: true });
  for (const smp of samples.slice(0, LIMITS.maxSamples)) {
    const st = fs.statSync(smp.filePath);
    if (!st.isFile() || st.size > LIMITS.maxSampleBytes) continue;
    const target = uniqueTarget(smp.as);
    fs.copyFileSync(smp.filePath, path.join(exDir, target));
    files.push(`examples/${target}`);
  }
  if (replyText) {
    const target = uniqueTarget('sample-output.md');
    fs.writeFileSync(path.join(exDir, target), String(replyText).trim() + '\n');
    files.push(`examples/${target}`);
  }
  const content = mergeFrontmatter(s.raw, { description: desc, argumentHint, manualOnly }) + text + '\n';
  const tmp = path.join(s.dir, 'SKILL.md.tmp');
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, path.join(s.dir, 'SKILL.md'));
  files.unshift('SKILL.md');
  if (source) {
    const meta = readMeta();
    meta.skills = meta.skills || {};
    const prev = meta.skills[s.name] || {};
    const history = Array.isArray(prev.updates) ? prev.updates.slice(-19) : [];
    history.push({ ...source, at: new Date().toISOString(), backup });
    meta.skills[s.name] = { ...prev, dir: s.dir, updates: history, ...(prev.groupKey ? {} : source) };
    try { writeMeta(meta); } catch { /* 來源紀錄失敗不影響技能本身 */ }
  }
  skills.invalidate();
  return { dir: s.dir, files, backup };
}

module.exports = {
  DRAFT_UPDATE_SCHEMA,
  buildUpdatePrompt,
  mockUpdateDraft,
  parseUpdateOutput,
  mergeFrontmatter,
  updateSkill,
  NAME_RE,
  LIMITS,
  DRAFT_MODEL,
  DRAFT_TIMEOUT_MS,
  DRAFT_JSON_SCHEMA,
  buildTranscript,
  buildDraftPrompt,
  finalReplyText,
  readSamplePreview,
  sampleFileName,
  parseDraftOutput,
  normalizeDraft,
  slugifyName,
  mockDraft,
  buildSkillMd,
  createSkill,
  sourceOf,
  META_FILE,
};
