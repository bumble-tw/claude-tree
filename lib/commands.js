// 「/」指令清單：以 Claude Code 啟動時回報的清單為準（每次執行時快取），
// 再從 SKILL.md、commands/*.md 讀出說明文字。
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const HOME_CLAUDE = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const CACHE_DIR = path.join(os.homedir(), '.claude-tree');
const CACHE_FILE = path.join(CACHE_DIR, 'commands-cache.json');

// 在介面（claude -p）中沒有意義的互動式內建指令
const INTERACTIVE_ONLY = new Set(['clear', 'exit', 'quit', 'resume', 'rewind', 'vim', 'theme', 'terminal-setup', 'login', 'logout',
  'ide', 'status', 'permissions', 'hooks', 'memory', 'agents', 'config', 'mcp', 'color', 'focus', 'doctor', 'reload-plugins',
  'heapdump', 'output-style', 'fast', 'model', 'effort', 'rename', 'auto-mode-setup', 'autocompact', 'import']);

// 只是查詢資訊的指令：結果用浮動視窗顯示，不寫進對話、不在樹上長節點
const INFO_COMMANDS = new Set(['usage', 'context', 'cost', 'stats', 'help', 'release-notes', 'usage-credits', 'extra-usage',
  'insights', 'list-agents']);

const BUILTIN_DESC = {
  compact: '壓縮對話內容（可加上要保留的重點）', context: '顯示目前的 context 使用量', init: '為專案建立 CLAUDE.md',
  usage: '顯示用量', 'security-review': '檢查目前分支的安全性問題', 'code-review': '檢查程式碼變更', simplify: '簡化程式碼',
  recap: '回顧這段對話', insights: '使用分析', goal: '設定目標', loop: '定期重複執行', schedule: '排程雲端代理',
};

let cache = { byCwd: {}, global: null };
try { cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { /* 第一次執行 */ }

function remember(cwd, init) {
  if (!init || !Array.isArray(init.slash_commands)) return;
  const entry = { at: Date.now(), slash: init.slash_commands, terminal: init.terminal_slash_commands || [], skills: init.skills || [] };
  cache.byCwd = cache.byCwd || {};
  if (cwd) cache.byCwd[cwd.toLowerCase()] = entry;
  cache.global = entry;
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));
  } catch (e) { console.error('無法寫入指令快取', e.message); }
}

// 讀 YAML frontmatter 的 description（只處理單行值）
function frontDesc(file) {
  let txt;
  try { txt = fs.readFileSync(file, 'utf8').slice(0, 8000); } catch { return null; }
  const fm = txt.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const pick = (k) => fm && (fm[1].match(new RegExp(`^${k}:\\s*(.+)$`, 'm')) || [])[1];
  let desc = pick('description');
  if (desc) desc = desc.replace(/^["']|["']$/g, '').trim();
  if (!desc) {
    const body = fm ? txt.slice(fm[0].length) : txt;
    desc = (body.split('\n').map(l => l.replace(/^#+\s*/, '').trim()).find(Boolean) || '');
  }
  return { name: pick('name') && pick('name').trim(), desc };
}

// 走訪目錄找 SKILL.md 與 commands/*.md（略過回收桶與暫存）
function scan(dir, out, depth = 0, local = false) {
  if (depth > 6) return;
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) scan(p, out, depth + 1, local && e.name !== 'synced');
    else if (e.name === 'SKILL.md') {
      const d = frontDesc(p);
      const name = (d && d.name) || path.basename(dir);
      if (d && !out.has(name)) out.set(name, { desc: d.desc, kind: 'skill', local });
    } else if (e.name.endsWith('.md') && path.basename(dir) === 'commands') {
      const d = frontDesc(p);
      const name = e.name.slice(0, -3);
      if (d && !out.has(name)) out.set(name, { desc: d.desc, kind: 'command', local });
    }
  }
}

let descCache = { at: 0, key: '', map: new Map() };
function descriptions(cwd) {
  const key = String(cwd || '').toLowerCase();
  if (descCache.key === key && Date.now() - descCache.at < 60000) return descCache.map;
  const map = new Map();
  if (cwd) { scan(path.join(cwd, '.claude', 'skills'), map, 0, true); scan(path.join(cwd, '.claude', 'commands'), map, 0, true); }
  scan(path.join(HOME_CLAUDE, 'skills'), map, 0, true);
  scan(path.join(HOME_CLAUDE, 'commands'), map, 0, true);
  scan(path.join(HOME_CLAUDE, 'plugins'), map);
  descCache = { at: Date.now(), key, map };
  return map;
}

function list(cwd) {
  const desc = descriptions(cwd);
  const entry = (cwd && cache.byCwd && cache.byCwd[String(cwd).toLowerCase()]) || cache.global;
  const terminal = new Set(entry ? entry.terminal : []);
  const skills = new Set(entry ? entry.skills || [] : []);
  const names = entry ? entry.slash : [...desc.keys()];
  const out = [];
  for (const name of names) {
    if (terminal.has(name) || INTERACTIVE_ONLY.has(name) || name.startsWith('__')) continue;
    const base = name.includes(':') ? name.split(':').pop() : name;
    const d = desc.get(name) || desc.get(base);
    const kind = d ? d.kind : (skills.has(name) || name.includes(':') ? 'skill' : 'builtin');
    out.push({ name, kind, local: !!(d && d.local), info: INFO_COMMANDS.has(name), desc: (d && d.desc) || BUILTIN_DESC[name] || '' });
  }
  const rank = (c) => (c.local ? 0 : c.kind === 'builtin' ? 2 : 1);
  out.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  return { commands: out, cached: !!entry, cachedAt: entry ? entry.at : null };
}

module.exports = { list, remember, INFO_COMMANDS };
