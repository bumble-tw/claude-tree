// 讓 Antigravity CLI（agy）直接讀取 Claude Code 的個人技能資料夾：
// 在 agy 的全域 skills.json（~/.gemini/config/skills.json）加一筆 entries 指向 ~/.claude/skills。
// agy 會掃描該目錄下一層的 <name>/SKILL.md，格式與 Claude Code 相同，因此一份技能庫兩個引擎共用。
// 只在使用者確認後寫入；寫入前備份；只新增／移除我們這一筆，不動其他設定；原檔格式有誤時拒絕修改。
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const skills = require('./skills');

function configDir() {
  return process.env.AGY_CONFIG_DIR ? path.resolve(process.env.AGY_CONFIG_DIR) : path.join(os.homedir(), '.gemini', 'config');
}
function configFile() { return path.join(configDir(), 'skills.json'); }

function expandHome(p) {
  const s = String(p || '');
  return s === '~' || s.startsWith('~/') || s.startsWith('~\\') ? path.join(os.homedir(), s.slice(1)) : s;
}
function samePath(a, b) {
  const norm = (p) => path.resolve(expandHome(p)).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

function readConfig() {
  const file = configFile();
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { exists: false, data: {} };
    throw Object.assign(new Error(`無法讀取 ${file}：${e.message}`), { code: 500 });
  }
  let data;
  try { data = JSON.parse(text.replace(/^﻿/, '') || '{}'); } catch {
    throw Object.assign(new Error(`${file} 不是合法的 JSON，為避免破壞你的設定，不會自動修改`), { code: 409 });
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw Object.assign(new Error(`${file} 格式不符預期，不會自動修改`), { code: 409 });
  }
  if (data.entries !== undefined && !Array.isArray(data.entries)) {
    throw Object.assign(new Error(`${file} 的 entries 不是陣列，不會自動修改`), { code: 409 });
  }
  return { exists: true, data, text };
}

// agy 是否安裝過（有 ~/.gemini 目錄）：沒有就不顯示連結選項
function agyAvailable() {
  try { return fs.statSync(path.dirname(configDir())).isDirectory(); } catch { return false; }
}

function status() {
  const target = skills.personalDir();
  const out = { available: agyAvailable(), linked: false, file: configFile(), target };
  if (!out.available) return out;
  try {
    const { data } = readConfig();
    out.linked = (data.entries || []).some(e => e && typeof e.path === 'string' && samePath(e.path, target));
  } catch (e) {
    out.error = e.message;
  }
  return out;
}

function writeConfig(data, prevText) {
  const file = configFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let backup = '';
  if (prevText !== undefined) {
    backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.writeFileSync(backup, prevText);
  }
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file);
  return backup;
}

function setLinked(on) {
  if (!agyAvailable()) throw Object.assign(new Error('找不到 Antigravity CLI 的設定目錄（~/.gemini），請先安裝並執行過 agy'), { code: 404 });
  const target = skills.personalDir();
  const { exists, data, text } = readConfig();
  const entries = Array.isArray(data.entries) ? data.entries.slice() : [];
  const has = entries.some(e => e && typeof e.path === 'string' && samePath(e.path, target));
  if (on === has) return { ...status(), changed: false, backup: '' };
  const next = { ...data };
  next.entries = on
    ? entries.concat([{ path: target }])
    : entries.filter(e => !(e && typeof e.path === 'string' && samePath(e.path, target)));
  const backup = writeConfig(next, exists ? text : undefined);
  return { ...status(), changed: true, backup };
}

module.exports = { status, setLinked, configFile };
