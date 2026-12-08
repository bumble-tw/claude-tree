// Archify 說明圖偵測、檔案解析、安全 SVG 縮圖萃取與沙盒預覽處理。
// 支援標準 tt-a1i/archify 產出的自包含獨立 .html 檔（Claude Code 與 Antigravity CLI 皆適用）。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const wsl = require('./wsl');

const MAX_HTML_BYTES = 8 * 1024 * 1024; // 單張圖表 HTML 讀取上限（8 MB）
const MAX_CACHE_ENTRIES = 128;
const MAX_THUMB_CACHE = 48;
const MAX_CANDIDATE_CACHE = 512;
const MISSING_PATH_TTL_MS = 2000;
const fileMetaCache = new Map(); // resolvedPath -> { sig, meta }
const missingPathCache = new Map(); // normalizedPath -> checkedAt (僅快取非明確指令的 ENOENT，避免反覆 stat 對話文字裡的不存在路徑)
const turnCandidatesCache = new Map(); // turnSig -> { candidates, turnMentionsArchify }
const svgThumbCache = new Map(); // `${keyPath}:${mtimeMs}:${size}:${theme}` -> svg string

const DIAGRAM_TYPE_LABELS = {
  architecture: '架構圖',
  workflow: '工作流',
  sequence: '時序圖',
  'data-flow': '資料流',
  dataflow: '資料流',
  lifecycle: '生命週期',
  state: '狀態圖',
  compare: '架構比對',
  delta: '架構比對',
  er: '資料模型',
  erd: '資料模型',
  c4: 'C4 架構',
  flowchart: '流程圖',
  diagram: '說明圖',
};

const KNOWN_TYPE_ALIASES = new Map([
  ['architecture', 'architecture'],
  ['arch', 'architecture'],
  ['system', 'architecture'],
  ['workflow', 'workflow'],
  ['flow', 'workflow'],
  ['flowchart', 'flowchart'],
  ['sequence', 'sequence'],
  ['seq', 'sequence'],
  ['data-flow', 'data-flow'],
  ['dataflow', 'data-flow'],
  ['data_flow', 'data-flow'],
  ['lifecycle', 'lifecycle'],
  ['state', 'state'],
  ['state-machine', 'lifecycle'],
  ['compare', 'compare'],
  ['delta', 'compare'],
  ['er', 'er'],
  ['erd', 'er'],
  ['entity-relationship', 'er'],
  ['c4', 'c4'],
]);

function normalizeDiagramType(raw) {
  const k = String(raw || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (!k) return '';
  if (KNOWN_TYPE_ALIASES.has(k)) return KNOWN_TYPE_ALIASES.get(k);
  if (DIAGRAM_TYPE_LABELS[k]) return k;
  return '';
}

function diagramTypeLabel(type) {
  const norm = normalizeDiagramType(type);
  return DIAGRAM_TYPE_LABELS[norm] || '說明圖';
}

function lruGet(map, key) {
  if (!map.has(key)) return undefined;
  const v = map.get(key);
  map.delete(key);
  map.set(key, v);
  return v;
}

function lruSet(map, key, val, max = MAX_CACHE_ENTRIES) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > max) map.delete(map.keys().next().value);
}

function decodeHtmlEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const cp = parseInt(h, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : _;
    })
    .replace(/&#(\d+);/g, (_, d) => {
      const cp = parseInt(d, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : _;
    });
}

function stripArchifySuffix(title) {
  return String(title || '')
    .replace(/\s*[-–—|·•]\s*archify(?:\s+(?:diagram|viewer))?\s*$/i, '')
    .trim();
}

function humanizeFilename(filePath) {
  const base = path.basename(String(filePath || ''), path.extname(String(filePath || '')));
  return base.replace(/[-_]+/g, ' ').trim() || base || 'Archify 圖表';
}

function normalizePathKey(resolvedPath) {
  const norm = path.normalize(String(resolvedPath || ''));
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function shortDiagramHash(str) {
  return crypto.createHash('sha1').update(String(str)).digest('hex').slice(0, 12);
}

function cleanCandidatePath(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  // 剝除前後常見標點、引號、反引號與括號
  s = s.replace(/^[`"'([{<]+/, '').replace(/[`"')\]}>,.;:!?。，；！？]+$/, '').trim();
  if (!s) return '';
  if (/^(?:https?|mailto|data|javascript):/i.test(s)) return '';
  if (/^file:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      s = decodeURIComponent(u.pathname || '');
      if (process.platform === 'win32' && /^\/[A-Za-z]:\//.test(s)) s = s.slice(1);
    } catch { return ''; }
  }
  if (!/\.html?$/i.test(s)) return '';
  // 排除含有換行或明顯非路徑語法（如 HTML 標籤）
  if (/[\r\n<>|*]/.test(s)) return '';
  return s;
}

function wslPosixToHostPath(posixPath, wslDistro) {
  if (process.platform !== 'win32' || !posixPath.startsWith('/')) return posixPath;
  const mnt = wsl.wslToWinPath(posixPath);
  if (mnt) return mnt;
  if (wslDistro) {
    const rest = posixPath.replace(/^\/+/, '').replace(/\//g, '\\');
    return `\\\\wsl.localhost\\${wslDistro}\\${rest}`;
  }
  return posixPath;
}

function resolveDiagramPath(rawPath, { cwd = '', wslDistro = '' } = {}) {
  const cleaned = cleanCandidatePath(rawPath);
  if (!cleaned) return '';

  // 展開家目錄 ~
  if (cleaned === '~' || cleaned.startsWith('~/') || cleaned.startsWith('~\\')) {
    const home = os.homedir();
    return path.normalize(path.join(home, cleaned.slice(2)));
  }

  // Windows 絕對路徑（如 C:\... 或 C:/...）或 UNC 路徑
  if (/^[A-Za-z]:[\\/]/.test(cleaned) || /^\\\\/.test(cleaned)) {
    return path.normalize(cleaned);
  }

  // POSIX 絕對路徑
  if (cleaned.startsWith('/')) {
    if (process.platform === 'win32') {
      const converted = wslPosixToHostPath(cleaned, wslDistro);
      if (converted !== cleaned) return path.normalize(converted);
      // Git Bash / MSYS 風格路徑：/c/Users/... -> C:\Users\...
      const msys = cleaned.match(/^\/([A-Za-z])\/(.*)$/);
      if (msys) {
        return path.normalize(`${msys[1].toUpperCase()}:\\${msys[2].replace(/\//g, '\\')}`);
      }
      // 檢查是否在 WSL 專案目錄下
      if (cwd && /^\\\\wsl/i.test(cwd)) {
        const d = wsl.detectWslDistroFromPath(cwd);
        if (d) return path.normalize(wslPosixToHostPath(cleaned, d));
      }
    }
    return path.normalize(cleaned);
  }

  // 相對路徑：以 cwd 為基準解析
  if (!cwd) return '';
  let baseDir = String(cwd).trim();
  if (process.platform === 'win32' && baseDir.startsWith('/')) {
    baseDir = wslPosixToHostPath(baseDir, wslDistro);
  }
  return path.normalize(path.resolve(baseDir, cleaned));
}

// 拆解 shell 指令為 token（保留引號內的空白，供擷取 archify CLI 的輸出路徑與圖表類型）
function tokenizeShell(cmd) {
  const tokens = [];
  let cur = '';
  let quote = '';
  let esc = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (esc) { cur += ch; esc = false; continue; }
    if (ch === '\\' && quote !== "'") {
      // Windows 路徑中的反斜線（例如 C:\foo\bar.html）在未引號狀態下若後面不是空白/引號，應保留
      const next = cmd[i + 1];
      if (next && /[\s"'`$&;|<>]/.test(next)) { esc = true; continue; }
      cur += ch;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = '';
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ''; }
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&') {
      if (cur) { tokens.push(cur); cur = ''; }
      tokens.push(ch);
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

// 從 shell 指令抽出 `cd <dir>`（若有），做為該指令內相對路徑的基準目錄
function extractShellCd(cmd, baseCwd, wslDistro) {
  const m = String(cmd || '').match(/(?:^|[;&|]\s*|\n\s*)cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|\n]+))/);
  if (!m) return baseCwd;
  const dir = (m[1] || m[2] || m[3] || '').trim();
  if (!dir || dir === '-') return baseCwd;
  if (/^[A-Za-z]:[\\/]/.test(dir) || /^\\\\/.test(dir)) return path.normalize(dir);
  if (dir.startsWith('/')) return wslPosixToHostPath(dir, wslDistro);
  if (baseCwd) return path.normalize(path.resolve(baseCwd, dir));
  return baseCwd;
}

// 從一段文字（工具結果或助理回覆）中抽出所有可能的 .html 路徑
function extractHtmlPathsFromText(text) {
  const s = String(text || '');
  if (!s || !/\.html?\b/i.test(s)) return [];
  const found = [];
  const seen = new Set();
  const push = (raw) => {
    const c = cleanCandidatePath(raw);
    if (c && !seen.has(c)) { seen.add(c); found.push(c); }
  };

  // 1) JSON 欄位（如 Archify --json 輸出的 outputPath / htmlPath / deliveredPath / output / file）
  const jsonFieldRe = /"(?:outputPath|htmlPath|deliveredPath|outputFile|output|artifact|file|path|target|renderedPath)"\s*:\s*"([^"\r\n]+\.html?)"/gi;
  let m;
  while ((m = jsonFieldRe.exec(s)) !== null) {
    push(m[1].replace(/\\\\/g, '\\'));
  }

  // 2) Markdown 連結 [label](path/to/file.html) 或 file:///...html
  const mdLinkRe = /\[[^\]]*\]\(([^)\r\n]+\.html?)\)/gi;
  while ((m = mdLinkRe.exec(s)) !== null) push(m[1]);

  // 3) 反引號或引號包起來的路徑（支援內含空白的路徑）
  const quotedRe = /[`"']([^`"'\r\n]{2,320}\.html?)[`"']/gi;
  while ((m = quotedRe.exec(s)) !== null) push(m[1]);

  // 4) Windows 絕對路徑（如 C:\Users\...\diagram.html）
  const winRe = /\b([A-Za-z]:[\\/][^\s`"')\]}>,;<>|*]+\.html?)\b/gi;
  while ((m = winRe.exec(s)) !== null) push(m[1]);

  // 5) POSIX 絕對路徑或相對路徑（如 /tmp/arch.html、./docs/arch.html、docs/diagrams/auth.html）
  const posixRe = /(?:^|[\s:(「【（])((?:~\/|\.{1,2}\/|\/|[A-Za-z0-9._-]+\/)[A-Za-z0-9._/@+\-\\]+\.html?)(?=$|[\s),.;:!?」】）])/gm;
  while ((m = posixRe.exec(s)) !== null) push(m[1]);

  return found;
}

// 從 Archify CLI 指令抽出目標 .html 路徑與圖表類型提示
function extractFromArchifyCommand(command) {
  const cmd = String(command || '');
  const isArchify = /\barchify(?:\.m?js)?\b/i.test(cmd);
  const tokens = tokenizeShell(cmd);
  const paths = [];
  const seenPaths = new Set();
  const pushPath = (raw) => {
    const c = cleanCandidatePath(raw);
    if (c && !seenPaths.has(c)) { seenPaths.add(c); paths.push(c); }
  };
  let typeHint = '';

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const low = tok.toLowerCase();
    // 擷取子命令後面的圖表類型（如 finalize architecture ... / deliver workflow ... / compare architecture ...）
    if (!typeHint && (low === 'finalize' || low === 'deliver' || low === 'render' || low === 'compare' || low === 'validate')) {
      const next = tokens[i + 1];
      const norm = normalizeDiagramType(next);
      if (norm) typeHint = norm;
      else if (low === 'compare') typeHint = 'compare';
    }
    if (!typeHint && (low === '--type' || low === '-t' || low === '--kind')) {
      const norm = normalizeDiagramType(tokens[i + 1]);
      if (norm) typeHint = norm;
    }
    // 支援 --out=foo.html / --output=foo.html
    const eq = tok.match(/^--?(?:out|output|html|file)=(.+\.html?)$/i);
    if (eq) {
      pushPath(eq[1]);
      continue;
    }
    // 支援 --out foo.html / -o foo.html / > foo.html
    if (low === '--out' || low === '-o' || low === '--output' || low === '--html') {
      pushPath(tokens[i + 1]);
      i++;
      continue;
    }
    if (/\.html?$/i.test(tok)) {
      pushPath(tok.replace(/^>+/, ''));
    }
  }
  return { isArchify, paths, typeHint };
}

// 判斷 HTML 內容是否為 Archify 產出的獨立圖表 HTML
function isArchifyHtml(html) {
  const s = String(html || '');
  if (!s || !/<svg\b/i.test(s)) return false;
  if (/\barchify\b|archify-|data-archify/i.test(s)) return true;
  // 結構特徵：內嵌 diagram-svg / data-diagram-type / trace-motion / source-evidence
  if (/(?:diagram-svg|data-diagram-type|trace-motion|source-evidence|archify-theme|archify-motion)/i.test(s)) {
    return true;
  }
  return false;
}

function extractHtmlTitle(html, fallbackPath) {
  const s = String(html || '');
  const titleM = s.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (titleM) {
    const t = stripArchifySuffix(decodeHtmlEntities(titleM[1]).replace(/\s+/g, ' ').trim());
    if (t && t.toLowerCase() !== 'document' && t.toLowerCase() !== 'archify') return t.slice(0, 120);
  }
  const h1M = s.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1M) {
    const t = stripArchifySuffix(decodeHtmlEntities(h1M[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim());
    if (t) return t.slice(0, 120);
  }
  return humanizeFilename(fallbackPath);
}

function extractHtmlDiagramType(html, hint = '') {
  const s = String(html || '');
  const metaM = s.match(/<meta\b[^>]*name=["'](?:archify:type|diagram-type)["'][^>]*content=["']([^"']+)["']/i)
    || s.match(/<meta\b[^>]*content=["']([^"']+)["'][^>]*name=["'](?:archify:type|diagram-type)["']/i);
  if (metaM) {
    const n = normalizeDiagramType(metaM[1]);
    if (n) return n;
  }
  const attrM = s.match(/data-(?:diagram-type|archify-type)=["']([^"']+)["']/i);
  if (attrM) {
    const n = normalizeDiagramType(attrM[1]);
    if (n) return n;
  }
  const jsonM = s.match(/"(?:diagramType|diagram_type)"\s*:\s*"([^"]+)"/i);
  if (jsonM) {
    const n = normalizeDiagramType(jsonM[1]);
    if (n) return n;
  }
  return normalizeDiagramType(hint) || 'diagram';
}

// 巢狀安全掃描 HTML 內所有頂層 <svg>...</svg> 區塊，避免內部巢狀 <svg> 提前截斷
function findTopLevelSvgs(html) {
  const s = String(html || '');
  // 去掉 <script> 區塊避免把 JS 字串中的 "<svg" 誤判為 DOM 節點
  const scrubbed = s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (m) => ' '.repeat(m.length));
  const tagRe = /<(\/?)svg\b[^>]*>/gi;
  const blocks = [];
  let depth = 0;
  let start = -1;
  let openTag = '';
  let m;
  while ((m = tagRe.exec(scrubbed)) !== null) {
    const isClose = m[1] === '/';
    const selfClose = !isClose && /\/\s*>$/.test(m[0]);
    if (!isClose) {
      if (depth === 0) {
        start = m.index;
        openTag = m[0];
      }
      if (!selfClose) depth++;
      else if (depth === 0) {
        blocks.push({ openTag, markup: s.slice(start, m.index + m[0].length) });
        start = -1;
      }
    } else if (depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        blocks.push({ openTag, markup: s.slice(start, m.index + m[0].length) });
        start = -1;
      }
    }
  }
  return blocks;
}

function scoreSvgCandidate(block) {
  const { openTag, markup } = block;
  let score = markup.length;
  if (/(?:id|class)=["'][^"']*(?:archify|diagram|canvas|stage|graph|scene|viewport)[^"']*["']/i.test(openTag)) {
    score += 200000;
  }
  const vb = openTag.match(/viewBox=["']\s*([-\d.]+)[\s,]+([-\d.]+)[\s,]+([-\d.]+)[\s,]+([-\d.]+)\s*["']/i);
  if (vb) {
    const w = Math.abs(parseFloat(vb[3]) || 0);
    const h = Math.abs(parseFloat(vb[4]) || 0);
    const area = w * h;
    if (w <= 32 && h <= 32 && markup.length < 1500) score -= 50000;
    else score += Math.min(100000, Math.round(Math.sqrt(area) * 20));
  }
  const wm = openTag.match(/\bwidth=["']\s*(\d+(?:\.\d+)?)(?:px)?\s*["']/i);
  const hm = openTag.match(/\bheight=["']\s*(\d+(?:\.\d+)?)(?:px)?\s*["']/i);
  if (wm && hm) {
    const w = parseFloat(wm[1]);
    const h = parseFloat(hm[1]);
    if (w <= 32 && h <= 32 && markup.length < 1500) score -= 50000;
  }
  return score;
}

function sanitizeSvgStyle(css) {
  return String(css || '')
    // 移除 @import 與外部 http(s) url，保留本地/內聯樣式與 CSS 變數
    .replace(/@import\b[^;]*;?/gi, '')
    .replace(/url\(\s*['"]?\s*(?:https?:|javascript:)[^)]*\)/gi, 'none')
    // 將針對 html/body 的 [data-theme=...] 選擇器同步對應到獨立 SVG 根元素
    .replace(/\b(?:html|body)(\[data-theme[^\]]*\])/gi, 'svg$1, :root$1')
    .replace(/\b(?:html|body)\.([A-Za-z0-9_-]+)/gi, 'svg.$1, :root.$1')
    .replace(/<\/style/gi, '<\\/style');
}

function extractInlineStyles(html) {
  const s = String(html || '').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  const styles = [];
  const re = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let m;
  while ((m = re.exec(s)) !== null) {
    const cleaned = sanitizeSvgStyle(m[1]).trim();
    if (cleaned) styles.push(cleaned);
  }
  return styles.join('\n');
}

// 萃取並淨化 Archify HTML 的主要 <svg> 作為獨立可快取的縮圖 SVG
function extractSvgThumbnail(html, { theme = '' } = {}) {
  const blocks = findTopLevelSvgs(html);
  if (!blocks.length) return '';
  let best = blocks[0];
  let bestScore = scoreSvgCandidate(best);
  for (let i = 1; i < blocks.length; i++) {
    const sc = scoreSvgCandidate(blocks[i]);
    if (sc > bestScore) { best = blocks[i]; bestScore = sc; }
  }

  let svg = best.markup
    // 移除所有 <script> 與事件屬性
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|xlink:href)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, '$1=$2#$2');

  const openM = svg.match(/^<svg\b([^>]*)>/i);
  if (!openM) return '';
  let attrs = openM[1];
  const inner = svg.slice(openM[0].length);

  if (!/\bxmlns\s*=/i.test(attrs)) {
    attrs += ' xmlns="http://www.w3.org/2000/svg"';
  }
  if (!/\bxmlns:xlink\s*=/i.test(attrs) && /xlink:href/i.test(inner)) {
    attrs += ' xmlns:xlink="http://www.w3.org/1999/xlink"';
  }
  // 若缺少 viewBox 但有數值 width/height，自動補上 viewBox 讓縮圖完整等比縮放
  if (!/\bviewBox\s*=/i.test(attrs)) {
    const wm = attrs.match(/\bwidth\s*=\s*["']\s*(\d+(?:\.\d+)?)(?:px)?\s*["']/i);
    const hm = attrs.match(/\bheight\s*=\s*["']\s*(\d+(?:\.\d+)?)(?:px)?\s*["']/i);
    if (wm && hm) {
      attrs += ` viewBox="0 0 ${wm[1]} ${hm[1]}"`;
    }
  }
  // 移除可能限制縮放的固定 width/height，改以 100% + preserveAspectRatio 完整置中呈現
  attrs = attrs
    .replace(/\b(?:width|height)\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/\bpreserveAspectRatio\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');
  attrs += ' width="100%" height="100%" preserveAspectRatio="xMidYMid meet"';

  const safeTheme = (theme === 'dark' || theme === 'light') ? theme : '';
  if (safeTheme) {
    if (/\bdata-theme\s*=/i.test(attrs)) {
      attrs = attrs.replace(/\bdata-theme\s*=\s*(?:"[^"]*"|'[^']*')/gi, `data-theme="${safeTheme}"`);
    } else {
      attrs += ` data-theme="${safeTheme}"`;
    }
  }

  const css = extractInlineStyles(html);
  const styleBlock = css ? `<defs><style><![CDATA[\n${css}\n]]></style></defs>` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg${attrs}>${styleBlock}${inner}`;
}

// 供 sandboxed iframe（無 allow-same-origin）使用的安全 localStorage 記憶體墊片，
// 讓 Archify 原生的主題切換（archify-theme）與動效設定（archify-motion）在完全隔離的沙盒中仍可無錯誤運作。
const SANDBOX_STORAGE_SHIM = `<script>(function(){try{void window.localStorage;}catch(_e){var s=Object.create(null);var m={getItem:function(k){return Object.prototype.hasOwnProperty.call(s,k)?s[k]:null;},setItem:function(k,v){s[String(k)]=String(v);},removeItem:function(k){delete s[String(k)];},clear:function(){s=Object.create(null);},key:function(i){return Object.keys(s)[i]||null;},get length(){return Object.keys(s).length;}};try{Object.defineProperty(window,'localStorage',{configurable:true,get:function(){return m;}});}catch(_e2){}}})();</script>`;

function prepareEmbedHtml(html) {
  const s = String(html || '');
  if (/<head\b[^>]*>/i.test(s)) {
    return s.replace(/<head\b[^>]*>/i, (m) => m + SANDBOX_STORAGE_SHIM);
  }
  if (/<html\b[^>]*>/i.test(s)) {
    return s.replace(/<html\b[^>]*>/i, (m) => m + '<head>' + SANDBOX_STORAGE_SHIM + '</head>');
  }
  return SANDBOX_STORAGE_SHIM + s;
}

function buildInspectResult(resolvedPath, base, { typeHint = '', explicitArchify = false } = {}) {
  // 非明確 Archify 指令時，必須通過 Archify HTML 特徵驗證，避免把一般網頁 index.html 誤判為說明圖
  if (!explicitArchify && !base.isArchify) return null;
  const finalType = (base.detectedType && base.detectedType !== 'diagram')
    ? base.detectedType
    : (normalizeDiagramType(typeHint) || base.detectedType || 'diagram');

  return {
    filePath: resolvedPath,
    exists: base.exists,
    isArchify: base.isArchify || explicitArchify,
    hasSvg: base.hasSvg,
    title: base.title,
    diagramType: finalType,
    diagramTypeLabel: diagramTypeLabel(finalType),
    mtimeMs: base.mtimeMs,
    size: base.size,
  };
}

function buildMissingInspectResult(resolvedPath, { typeHint = '', explicitArchify = false, exists = false, mtimeMs = 0, size = 0 } = {}) {
  if (!explicitArchify) return null;
  return {
    filePath: resolvedPath,
    exists,
    isArchify: true,
    hasSvg: false,
    title: humanizeFilename(resolvedPath),
    diagramType: normalizeDiagramType(typeHint) || 'diagram',
    diagramTypeLabel: diagramTypeLabel(typeHint),
    mtimeMs,
    size,
  };
}

function parseArchifyBaseMeta(resolvedPath, st, html) {
  return {
    filePath: resolvedPath,
    exists: true,
    isArchify: isArchifyHtml(html),
    hasSvg: /<svg\b/i.test(html),
    title: extractHtmlTitle(html, resolvedPath),
    detectedType: extractHtmlDiagramType(html, ''),
    mtimeMs: st.mtimeMs,
    size: st.size,
  };
}

// 檢查並快取單一 Archify HTML 檔案的詮釋資料（mtime + size 沒變時零磁碟 I/O）
function inspectArchifyFile(resolvedPath, { typeHint = '', explicitArchify = false } = {}) {
  if (!resolvedPath) return null;
  const keyPath = normalizePathKey(resolvedPath);
  if (!explicitArchify) {
    const missAt = missingPathCache.get(keyPath);
    if (missAt && (Date.now() - missAt < MISSING_PATH_TTL_MS)) return null;
  }
  let st;
  try { st = fs.statSync(resolvedPath); } catch {
    if (!explicitArchify) lruSet(missingPathCache, keyPath, Date.now(), 512);
    return buildMissingInspectResult(resolvedPath, { typeHint, explicitArchify });
  }
  if (!st.isFile() || st.size === 0 || st.size > MAX_HTML_BYTES) {
    return buildMissingInspectResult(resolvedPath, {
      typeHint, explicitArchify, exists: st.isFile(), mtimeMs: st.mtimeMs || 0, size: st.size || 0,
    });
  }
  missingPathCache.delete(keyPath);

  const sig = `${st.mtimeMs}:${st.size}`;
  const cached = lruGet(fileMetaCache, keyPath);
  let base;
  if (cached && cached.sig === sig) {
    base = cached.meta;
  } else {
    let html = '';
    try { html = fs.readFileSync(resolvedPath, 'utf8'); } catch { return null; }
    base = parseArchifyBaseMeta(resolvedPath, st, html);
    lruSet(fileMetaCache, keyPath, { sig, meta: base });
  }

  return buildInspectResult(resolvedPath, base, { typeHint, explicitArchify });
}

// 非同步版詮釋資料檢查：供 SSE 輪詢與 HTTP 請求使用，避免同步 stat/read 阻塞事件迴圈（特別是 WSL UNC 路徑）
async function inspectArchifyFileAsync(resolvedPath, { typeHint = '', explicitArchify = false } = {}) {
  if (!resolvedPath) return null;
  const keyPath = normalizePathKey(resolvedPath);
  if (!explicitArchify) {
    const missAt = missingPathCache.get(keyPath);
    if (missAt && (Date.now() - missAt < MISSING_PATH_TTL_MS)) return null;
  }
  let st;
  try { st = await fs.promises.stat(resolvedPath); } catch {
    if (!explicitArchify) lruSet(missingPathCache, keyPath, Date.now(), 512);
    return buildMissingInspectResult(resolvedPath, { typeHint, explicitArchify });
  }
  if (!st.isFile() || st.size === 0 || st.size > MAX_HTML_BYTES) {
    return buildMissingInspectResult(resolvedPath, {
      typeHint, explicitArchify, exists: st.isFile(), mtimeMs: st.mtimeMs || 0, size: st.size || 0,
    });
  }
  missingPathCache.delete(keyPath);

  const sig = `${st.mtimeMs}:${st.size}`;
  const cached = lruGet(fileMetaCache, keyPath);
  let base;
  if (cached && cached.sig === sig) {
    base = cached.meta;
  } else {
    let html = '';
    try { html = await fs.promises.readFile(resolvedPath, 'utf8'); } catch { return null; }
    base = parseArchifyBaseMeta(resolvedPath, st, html);
    lruSet(fileMetaCache, keyPath, { sig, meta: base });
  }

  return buildInspectResult(resolvedPath, base, { typeHint, explicitArchify });
}

function itemsFingerprint(items) {
  let blocks = 0;
  let results = 0;
  let textLen = 0;
  let lastId = '';
  let lastTs = '';
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it) continue;
    if (it.uuid) lastId = it.uuid;
    if (it.ts) lastTs = it.ts;
    if (Array.isArray(it.blocks)) {
      blocks += it.blocks.length;
      for (let j = 0; j < it.blocks.length; j++) {
        const b = it.blocks[j];
        if (b && b.text) textLen += b.text.length;
      }
    }
    if (Array.isArray(it.results)) {
      results += it.results.length;
      for (let j = 0; j < it.results.length; j++) {
        const r = it.results[j];
        if (r && r.text) textLen += r.text.length;
      }
    }
  }
  return `${items.length}:${blocks}:${results}:${textLen}:${lastId}:${lastTs}`;
}

// 讀取單一回合的標準化內容，偵測該回合產出或修改的所有 Archify 說明圖（同回合內同路徑去重）。
// turnCtx: { turnId, promptText, cwd, wslDistro, items }
// 其中 items 元素格式與 lib/parse.js / lib/parse-agy.js 的 t.items 相同：
//   - blocks: [{ t: 'tool', id, name, summary, input, rawInput }, { t: 'text', text }]
//   - results: [{ id, error, text }]
function detectTurnDiagrams(turnCtx) {
  const { turnId, promptText = '', cwd = '', wslDistro = '', items = [] } = turnCtx || {};
  if (!turnId || !Array.isArray(items) || !items.length) return [];

  const candKey = `${turnId}|${cwd}|${wslDistro}|${promptText.length}|${itemsFingerprint(items)}`;
  let cachedCand = lruGet(turnCandidatesCache, candKey);
  if (!cachedCand) {
    const resultById = new Map();
    for (const it of items) {
      if (Array.isArray(it.results)) {
        for (const r of it.results) {
          if (r && r.id) resultById.set(r.id, r);
        }
      }
    }

    let turnMentionsArchify = /\barchify\b/i.test(promptText);
    const candidates = []; // { rawPath, cwd, typeHint, explicitArchify, ts, failed, sourceTool }

    for (const it of items) {
      if (!Array.isArray(it.blocks)) continue;
      for (const b of it.blocks) {
        if (!b) continue;
        if (b.t === 'text' && b.text) {
          if (/\barchify\b/i.test(b.text)) turnMentionsArchify = true;
          const paths = extractHtmlPathsFromText(b.text);
          for (const p of paths) {
            candidates.push({
              rawPath: p,
              cwd,
              typeHint: '',
              explicitArchify: false, // 文字提及路徑一律經由磁碟 Archify HTML 驗證
              ts: it.ts || null,
              failed: false,
              sourceTool: 'reply',
            });
          }
          continue;
        }

        if (b.t !== 'tool') continue;
        const toolName = String(b.name || '');
        const toolLow = toolName.toLowerCase();
        const rawInput = (b.rawInput && typeof b.rawInput === 'object') ? b.rawInput : null;
        const res = b.id ? resultById.get(b.id) : null;
        const resText = res ? String(res.text || '') : '';
        const failed = !!(res && res.error);

        if (toolLow === 'skill' && rawInput && /\barchify\b/i.test(String(rawInput.skill || ''))) {
          turnMentionsArchify = true;
          continue;
        }
        if (/\barchify\b/i.test(b.summary || '') || /\barchify\b/i.test(resText)) {
          turnMentionsArchify = true;
        }

        // 1) Shell 指令工具（Claude Bash / agy run_command）
        if (toolLow === 'bash' || toolLow === 'run_command' || toolLow === 'shell') {
          const cmd = String((rawInput && (rawInput.command || rawInput.CommandLine)) || b.summary || '');
          const toolCwd = String((rawInput && (rawInput.cwd || rawInput.Cwd)) || '') || cwd;
          const cmdCwd = extractShellCd(cmd, toolCwd, wslDistro);
          const info = extractFromArchifyCommand(cmd);
          const resHasArchify = /\barchify\b/i.test(resText);
          const isArchify = info.isArchify || resHasArchify;
          if (isArchify) turnMentionsArchify = true;

          for (const p of info.paths) {
            candidates.push({
              rawPath: p,
              cwd: cmdCwd,
              typeHint: info.typeHint,
              explicitArchify: isArchify,
              ts: (res && res.ts) || it.ts || null,
              failed,
              sourceTool: toolName,
            });
          }
          // 也從 Archify CLI 的 stdout / --json 輸出擷取產生的 .html 路徑
          if (isArchify && resText) {
            const outPaths = extractHtmlPathsFromText(resText);
            for (const p of outPaths) {
              candidates.push({
                rawPath: p,
                cwd: cmdCwd,
                typeHint: info.typeHint,
                explicitArchify: true,
                ts: (res && res.ts) || it.ts || null,
                failed,
                sourceTool: toolName,
              });
            }
          }
          continue;
        }

        // 2) 檔案寫入／編輯工具（Claude Write/Edit / agy write_file/edit_file）
        if (toolLow === 'write' || toolLow === 'edit' || toolLow === 'multiedit'
          || toolLow === 'write_file' || toolLow === 'write_to_file'
          || toolLow === 'edit_file' || toolLow === 'replace_file_content' || toolLow === 'multi_replace_file_content') {
          const fp = String((rawInput && (rawInput.file_path || rawInput.Path || rawInput.TargetFile || rawInput.path)) || '');
          const c = cleanCandidatePath(fp);
          if (c) {
            candidates.push({
              rawPath: c,
              cwd,
              typeHint: '',
              explicitArchify: false,
              ts: (res && res.ts) || it.ts || null,
              failed,
              sourceTool: toolName,
            });
          }
        }
      }
    }

    // 同回合內依正規化路徑去重（保留最後一次成功的呼叫與最完整的類型提示）
    const mergedList = [];
    if (candidates.length) {
      const merged = new Map();
      for (const cand of candidates) {
        const resolved = resolveDiagramPath(cand.rawPath, { cwd: cand.cwd, wslDistro });
        if (!resolved) continue;
        const key = normalizePathKey(resolved);
        const prev = merged.get(key);
        if (!prev) {
          merged.set(key, { ...cand, resolved, normKey: key });
        } else {
          prev.explicitArchify = prev.explicitArchify || cand.explicitArchify;
          if (cand.typeHint) prev.typeHint = cand.typeHint;
          if (cand.ts && (!prev.ts || cand.ts > prev.ts)) prev.ts = cand.ts;
          if (!cand.failed) prev.failed = false;
          if (cand.sourceTool && cand.sourceTool !== 'reply') prev.sourceTool = cand.sourceTool;
        }
      }
      for (const item of merged.values()) mergedList.push(item);
    }
    cachedCand = { mergedList, turnMentionsArchify };
    lruSet(turnCandidatesCache, candKey, cachedCand, MAX_CANDIDATE_CACHE);
  }

  if (!cachedCand.mergedList.length) return [];
  const { mergedList, turnMentionsArchify } = cachedCand;

  const out = [];
  for (const cand of mergedList) {
    const inspected = inspectArchifyFile(cand.resolved, {
      typeHint: cand.typeHint,
      explicitArchify: cand.explicitArchify && !cand.failed,
    });
    if (!inspected) continue;
    if (cand.failed && !inspected.exists) continue;
    if (!cand.explicitArchify && !inspected.isArchify && !turnMentionsArchify) continue;

    out.push({
      id: `diag-${shortDiagramHash(`${turnId}:${cand.normKey}`)}`,
      parent: turnId,
      filePath: inspected.filePath,
      displayPath: formatDisplayPath(inspected.filePath, cwd),
      title: inspected.title,
      diagramType: inspected.diagramType,
      diagramTypeLabel: inspected.diagramTypeLabel,
      exists: inspected.exists,
      hasSvg: inspected.hasSvg,
      mtimeMs: inspected.mtimeMs,
      size: inspected.size,
      ts: cand.ts || null,
      sourceTool: cand.sourceTool || 'archify',
    });
  }
  return out;
}

function formatDisplayPath(filePath, cwd) {
  const fp = String(filePath || '');
  if (!fp) return '';
  if (cwd) {
    let base = String(cwd).trim();
    if (process.platform === 'win32' && base.startsWith('/')) {
      base = wsl.wslToWinPath(base) || base;
    }
    try {
      const rel = path.relative(base, fp);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        return rel.replace(/\\/g, '/');
      }
    } catch { /* ignore */ }
  }
  return fp
    .replace(/^[A-Za-z]:\\Users\\[^\\]+/, '~')
    .replace(/^\/Users\/[^/]+/, '~')
    .replace(/\\/g, '/');
}

// 精簡萃取工具輸入中與 Archify 偵測相關的欄位（避免把大型 Write 內容常駐在記憶體中）
function extractToolHint(name, input) {
  if (!input || typeof input !== 'object') return null;
  const low = String(name || '').toLowerCase();
  if (low === 'skill') {
    const skill = typeof input.skill === 'string' ? input.skill.trim() : '';
    return /\barchify\b/i.test(skill) ? { skill } : null;
  }
  if (low === 'bash' || low === 'run_command' || low === 'shell') {
    const cmd = String(input.command || input.CommandLine || '');
    if (!cmd || (!/\barchify\b/i.test(cmd) && !/\.(?:html?|md|markdown)\b/i.test(cmd))) return null;
    const cwd = typeof (input.cwd || input.Cwd) === 'string' ? (input.cwd || input.Cwd) : '';
    return { command: cmd.length > 2400 ? cmd.slice(0, 2400) : cmd, cwd };
  }
  if (low === 'write' || low === 'edit' || low === 'multiedit'
    || low === 'write_file' || low === 'write_to_file'
    || low === 'edit_file' || low === 'replace_file_content' || low === 'multi_replace_file_content') {
    const fp = String(input.file_path || input.Path || input.TargetFile || input.path || '');
    if (!fp || !/\.(?:html?|md|markdown)$/i.test(fp.trim())) return null;
    return { file_path: fp.trim() };
  }
  return null;
}

function applyDiagramMeta(assembled, node, meta) {
  if (!meta) return;
  node.exists = meta.exists;
  node.hasSvg = meta.hasSvg;
  node.mtimeMs = meta.mtimeMs;
  node.size = meta.size;
  if (meta.exists && meta.title) node.text = meta.title;
  if (meta.diagramType) {
    node.diagramType = meta.diagramType;
    node.diagramTypeLabel = meta.diagramTypeLabel;
  }
  const turn = assembled.turns && assembled.turns.get(node.id);
  if (turn) {
    turn.exists = node.exists;
    turn.hasSvg = node.hasSvg;
    turn.mtimeMs = node.mtimeMs;
    turn.size = node.size;
    turn.text = node.text;
    turn.diagramType = node.diagramType;
    turn.diagramTypeLabel = node.diagramTypeLabel;
  }
}

// 依據磁碟最新狀態即時刷新圖表節點的 mtime / exists / title / hasSvg，並回傳簽章供 SSE 增量比對
function refreshDiagramsSignature(assembled) {
  if (!assembled || !Array.isArray(assembled.out)) return '';
  const parts = [];
  for (const node of assembled.out) {
    if (node.kind !== 'diagram' || !node.filePath) continue;
    const meta = inspectArchifyFile(node.filePath, {
      typeHint: node.diagramType || '',
      explicitArchify: true,
    });
    applyDiagramMeta(assembled, node, meta);
    parts.push(`${node.id}:${node.exists ? 1 : 0}:${node.hasSvg ? 1 : 0}:${node.mtimeMs || 0}:${node.size || 0}`);
  }
  return parts.join('|');
}

// 非同步並行版圖表狀態刷新：供 server.js SSE 輪詢使用，不阻塞事件迴圈
async function refreshDiagramsSignatureAsync(assembled) {
  if (!assembled || !Array.isArray(assembled.out)) return '';
  const targets = assembled.out.filter(node => node.kind === 'diagram' && node.filePath);
  if (!targets.length) return '';
  const metas = await Promise.all(targets.map(node => inspectArchifyFileAsync(node.filePath, {
    typeHint: node.diagramType || '',
    explicitArchify: true,
  })));
  const parts = [];
  for (let i = 0; i < targets.length; i++) {
    const node = targets[i];
    applyDiagramMeta(assembled, node, metas[i]);
    parts.push(`${node.id}:${node.exists ? 1 : 0}:${node.hasSvg ? 1 : 0}:${node.mtimeMs || 0}:${node.size || 0}`);
  }
  return parts.join('|');
}

async function getSvgThumbnailCached(filePath, st, { theme = '' } = {}) {
  const safeTheme = (theme === 'dark' || theme === 'light') ? theme : '';
  const key = `${normalizePathKey(filePath)}:${st.mtimeMs}:${st.size}:${safeTheme}`;
  const hit = lruGet(svgThumbCache, key);
  if (hit !== undefined) return hit;
  const html = await fs.promises.readFile(filePath, 'utf8');
  const svg = extractSvgThumbnail(html, { theme: safeTheme });
  lruSet(svgThumbCache, key, svg, MAX_THUMB_CACHE);
  return svg;
}

function clearArchifyCache() {
  fileMetaCache.clear();
  missingPathCache.clear();
  turnCandidatesCache.clear();
  svgThumbCache.clear();
}

module.exports = {
  detectTurnDiagrams,
  extractToolHint,
  refreshDiagramsSignature,
  refreshDiagramsSignatureAsync,
  inspectArchifyFile,
  inspectArchifyFileAsync,
  getSvgThumbnailCached,
  itemsFingerprint,
  isArchifyHtml,
  extractSvgThumbnail,
  prepareEmbedHtml,
  extractFromArchifyCommand,
  extractHtmlPathsFromText,
  resolveDiagramPath,
  formatDisplayPath,
  normalizePathKey,
  decodeHtmlEntities,
  humanizeFilename,
  extractShellCd,
  tokenizeShell,
  diagramTypeLabel,
  normalizeDiagramType,
  clearArchifyCache,
};
