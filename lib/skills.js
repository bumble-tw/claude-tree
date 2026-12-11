// 技能（Claude Code Skill）清單：唯讀掃描個人 skill 目錄，供結論抽屜的「技能」頁籤拖拉套用。
// 只讀取、不修改任何 SKILL.md，以免影響 CLI 原本的行為。設計見 docs/skills-design.md。
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_SKILL_BYTES = 256 * 1024;
const CACHE_MS = 3000;

function configDir() {
  return process.env.CLAUDE_CONFIG_DIR ? path.resolve(process.env.CLAUDE_CONFIG_DIR) : path.join(os.homedir(), '.claude');
}
function personalDir() {
  return process.env.SESSION_MIND_SKILLS_DIR ? path.resolve(process.env.SESSION_MIND_SKILLS_DIR) : path.join(configDir(), 'skills');
}

// 精簡 YAML frontmatter 解析：只處理 skill 會用到的「key: 純量值」與 >-、| 多行區塊。
function parseFrontmatter(text) {
  const src = String(text || '').replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const m = src.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { meta: {}, body: src };
  const meta = {};
  const lines = m[1].split('\n');
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();
    if (/^[>|][-+]?$/.test(val)) {
      const folded = val[0] === '>';
      const block = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        block.push(lines[++i].trim());
      }
      val = folded ? block.join(' ').replace(/\s+/g, ' ').trim() : block.join('\n').trim();
    } else if (/^".*"$/.test(val)) {
      // YAML 雙引號字串與 JSON 字串相容（「存成技能」寫入時用 JSON.stringify 跳脫引號與換行）
      try { val = JSON.parse(val); } catch { val = val.slice(1, -1); }
    } else if (/^'.*'$/.test(val)) {
      val = val.slice(1, -1).replace(/''/g, "'");
    }
    meta[key] = val;
  }
  return { meta, body: src.slice(m[0].length) };
}

const truthy = (v) => /^(true|yes|on)$/i.test(String(v || '').trim());
const falsy = (v) => /^(false|no|off)$/i.test(String(v || '').trim());

function readSkill(dir, dirName) {
  const file = path.join(dir, 'SKILL.md');
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  if (!st.isFile() || st.size > MAX_SKILL_BYTES) return null;
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const { meta, body } = parseFrontmatter(text);
  const name = String(meta.name || dirName).trim();
  if (!NAME_RE.test(name)) return null;
  let extraFiles = 0;
  try { extraFiles = fs.readdirSync(dir).filter(f => f !== 'SKILL.md' && !f.startsWith('.')).length; } catch { /* 忽略 */ }
  const description = [meta.description, meta.when_to_use].filter(Boolean).join(' ').trim();
  return {
    name,
    dirName,
    description: description.slice(0, 1536),
    argumentHint: String(meta['argument-hint'] || '').slice(0, 120),
    userInvocable: !falsy(meta['user-invocable']),
    modelInvocable: !truthy(meta['disable-model-invocation']),
    fork: String(meta.context || '').trim() === 'fork',
    hasFiles: extraFiles > 0,
    mtimeMs: st.mtimeMs,
    body,
    dir,
    raw: text,
  };
}

let cache = { at: 0, dir: '', list: [] };
function scan() {
  const root = personalDir();
  const now = Date.now();
  if (cache.dir === root && now - cache.at < CACHE_MS) return cache.list;
  const list = [];
  let ents = [];
  try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch { /* 目錄不存在＝沒有 skill */ }
  for (const d of ents) {
    if (!d.isDirectory() || d.name.startsWith('.')) continue;
    const s = readSkill(path.join(root, d.name), d.name);
    if (s) list.push(s);
  }
  list.sort((a, b) => a.name.localeCompare(b.name));
  cache = { at: now, dir: root, list };
  return list;
}

// 給前端的清單：不含本文；不能用斜線呼叫的 skill（user-invocable: false）不列出
function list() {
  return scan().filter(s => s.userInvocable).map(({ body, raw, dir, ...rest }) => rest);
}

function get(name) {
  return scan().find(s => s.name === name) || null;
}

function invalidate() { cache = { at: 0, dir: '', list: [] }; }

module.exports = { list, get, invalidate, parseFrontmatter, personalDir, NAME_RE };
