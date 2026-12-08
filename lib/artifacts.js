// 一般 Markdown (.md) 與 HTML (.html) 產出檔案偵測、雜訊過濾、內容預覽萃取與快取。
// 用於把對話回合中 AI 整理好的信件草稿、HTML 排版文件或 MD 報告自動掛載為畫布支線節點。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const wsl = require('./wsl');
const archify = require('./archify');

const MAX_ARTIFACT_BYTES = 4 * 1024 * 1024; // 單檔讀取上限（4 MB）
const MAX_CACHE_ENTRIES = 192;
const MAX_CANDIDATE_CACHE = 512;
const fileMetaCache = new Map();
const turnCandidatesCache = new Map();

// 常見專案雜訊目錄（不應當作使用者閱讀用文件／信件產出掛上畫布）
const NOISE_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  'coverage',
  'test-results',
  'playwright-report',
  '.cache',
  '.system_generated',
  '__pycache__',
]);

// 常見專案設定／說明檔案（避免寫程式時改 README.md、CLAUDE.md、index.html 塞滿畫布）
const NOISE_FILENAMES = new Set([
  'readme.md',
  'claude.md',
  'agents.md',
  'todo.md',
  'changelog.md',
  'license.md',
  'contributing.md',
  'code_of_conduct.md',
  'security.md',
  'skill.md',
  'index.html',
  'index.htm',
  '404.html',
  '500.html',
]);

const WRITE_TOOLS = new Set([
  'write', 'edit', 'multiedit',
  'write_file', 'write_to_file',
  'edit_file', 'replace_file_content', 'multi_replace_file_content',
]);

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

function shortHash(str) {
  return crypto.createHash('sha1').update(String(str)).digest('hex').slice(0, 12);
}

function cleanCandidatePath(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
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
  if (!/\.(?:html?|md|markdown)$/i.test(s)) return '';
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

function resolveArtifactPath(rawPath, { cwd = '', wslDistro = '' } = {}) {
  const cleaned = cleanCandidatePath(rawPath);
  if (!cleaned) return '';
  if (cleaned === '~' || cleaned.startsWith('~/') || cleaned.startsWith('~\\')) {
    return path.normalize(path.join(os.homedir(), cleaned.slice(2)));
  }
  if (/^[A-Za-z]:[\\/]/.test(cleaned) || /^\\\\/.test(cleaned)) {
    return path.normalize(cleaned);
  }
  if (cleaned.startsWith('/')) {
    if (process.platform === 'win32') {
      const converted = wslPosixToHostPath(cleaned, wslDistro);
      if (converted !== cleaned) return path.normalize(converted);
      const msys = cleaned.match(/^\/([A-Za-z])\/(.*)$/);
      if (msys) return path.normalize(`${msys[1].toUpperCase()}:\\${msys[2].replace(/\//g, '\\')}`);
      if (cwd && /^\\\\wsl/i.test(cwd)) {
        const d = wsl.detectWslDistroFromPath(cwd);
        if (d) return path.normalize(wslPosixToHostPath(cleaned, d));
      }
    }
    return path.normalize(cleaned);
  }
  if (!cwd) return '';
  let baseDir = String(cwd).trim();
  if (process.platform === 'win32' && baseDir.startsWith('/')) {
    baseDir = wslPosixToHostPath(baseDir, wslDistro);
  }
  return path.normalize(path.resolve(baseDir, cleaned));
}

function artifactTypeFromPath(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext === '.md' || ext === '.markdown') return 'md';
  if (ext === '.html' || ext === '.htm') return 'html';
  return '';
}

function isNoiseArtifactPath(resolvedPath) {
  const norm = String(resolvedPath || '').replace(/\\/g, '/');
  if (!norm) return true;
  const parts = norm.split('/').filter(Boolean);
  if (!parts.length) return true;
  const base = parts[parts.length - 1].toLowerCase();
  if (NOISE_FILENAMES.has(base)) return true;
  // 排除任何位在雜訊目錄中的檔案（檢查父目錄各層）
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i].toLowerCase();
    if (NOISE_DIRS.has(seg)) return true;
  }
  return false;
}

// 從 shell 指令擷取明確輸出重導向或寫出的 .md / .html（例如 cat > mail.html / > draft.md）
function extractShellOutputArtifacts(command) {
  const cmd = String(command || '');
  if (!cmd || !/\.(?:html?|md|markdown)\b/i.test(cmd)) return [];
  if (/\barchify(?:\.m?js)?\b/i.test(cmd)) return [];
  const found = [];
  const seen = new Set();
  const push = (raw) => {
    const c = cleanCandidatePath(raw);
    if (c && !seen.has(c)) { seen.add(c); found.push(c); }
  };
  // 重導向 > file.md / >> file.html / Out-File / Set-Content / tee
  const redirRe = /(?:>{1,2}|\btee\s+(?:-a\s+)?|\b(?:Out-File|Set-Content)\s+(?:-[A-Za-z]+\s+)*)\s*(?:"([^"\r\n]+\.(?:html?|md|markdown))"|'([^'\r\n]+\.(?:html?|md|markdown))'|([^\s;&|"'<>]+\.(?:html?|md|markdown)))/gi;
  let m;
  while ((m = redirRe.exec(cmd)) !== null) {
    push(m[1] || m[2] || m[3]);
  }
  return found;
}

function extractMdMeta(content, fallbackPath) {
  const text = String(content || '').replace(/\r\n/g, '\n');
  // 去除 YAML frontmatter
  const body = text.replace(/^---\n[\s\S]*?\n---\n?/, '');
  const lines = body.split('\n');
  let title = '';
  const previewLines = [];
  let inCode = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('```')) { inCode = !inCode; continue; }
    if (inCode) continue;
    if (!line || /^[-*_]{3,}$/.test(line)) continue;

    // 優先抓 # 標題或信件主旨（Subject: / 主旨：）
    if (!title) {
      const h = line.match(/^#{1,3}\s+(.+?)\s*#*$/);
      if (h) {
        title = h[1].replace(/[*_`[\]()]/g, '').trim().slice(0, 120);
        continue;
      }
      const subj = line.match(/^(?:\*\*)?(?:subject|主旨|標題)(?:\*\*)?\s*[:：]\s*(.+)$/i);
      if (subj) {
        title = subj[1].replace(/\*\*/g, '').trim().slice(0, 120);
      }
    }

    const cleaned = line
      .replace(/^#{1,6}\s+/, '')
      .replace(/^>\s?/, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/[*_`~]/g, '')
      .trim();
    if (cleaned) {
      previewLines.push(cleaned);
      if (previewLines.join('\n').length >= 260 || previewLines.length >= 6) break;
    }
  }

  return {
    title: title || archify.humanizeFilename(fallbackPath),
    previewText: previewLines.join('\n').slice(0, 280),
  };
}

function extractHtmlMeta(html, fallbackPath) {
  const s = String(html || '');
  let title = '';
  const titleM = s.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (titleM) {
    const t = archify.decodeHtmlEntities(titleM[1]).replace(/\s+/g, ' ').trim();
    if (t && t.toLowerCase() !== 'document') title = t.slice(0, 120);
  }
  if (!title) {
    const h1M = s.match(/<h[12]\b[^>]*>([\s\S]*?)<\/h[12]>/i);
    if (h1M) {
      const t = archify.decodeHtmlEntities(h1M[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
      if (t) title = t.slice(0, 120);
    }
  }
  const bodyM = s.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  const bodySrc = bodyM ? bodyM[1] : s;
  const plain = archify.decodeHtmlEntities(
    bodySrc
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .split('\n')
    .map(l => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 6)
    .join('\n')
    .slice(0, 280);

  return {
    title: title || archify.humanizeFilename(fallbackPath),
    previewText: plain,
  };
}

function buildMissingArtifactMeta(resolvedPath, type, { exists = false, mtimeMs = 0, size = 0 } = {}) {
  return {
    filePath: resolvedPath,
    artifactType: type,
    exists,
    isArchify: false,
    title: archify.humanizeFilename(resolvedPath),
    previewText: '',
    mtimeMs,
    size,
  };
}

function buildParsedArtifactMeta(resolvedPath, type, st, content) {
  const isArchify = type === 'html' && archify.isArchifyHtml(content);
  const parsed = type === 'md'
    ? extractMdMeta(content, resolvedPath)
    : extractHtmlMeta(content, resolvedPath);
  return {
    filePath: resolvedPath,
    artifactType: type,
    exists: true,
    isArchify,
    title: parsed.title,
    previewText: parsed.previewText,
    mtimeMs: st.mtimeMs,
    size: st.size,
  };
}

function inspectArtifactFile(resolvedPath) {
  if (!resolvedPath) return null;
  const type = artifactTypeFromPath(resolvedPath);
  if (!type) return null;
  const keyPath = archify.normalizePathKey(resolvedPath);
  let st;
  try { st = fs.statSync(resolvedPath); } catch {
    return buildMissingArtifactMeta(resolvedPath, type);
  }
  if (!st.isFile() || st.size === 0 || st.size > MAX_ARTIFACT_BYTES) {
    return buildMissingArtifactMeta(resolvedPath, type, {
      exists: st.isFile(), mtimeMs: st.mtimeMs || 0, size: st.size || 0,
    });
  }

  const sig = `${st.mtimeMs}:${st.size}`;
  const cached = lruGet(fileMetaCache, keyPath);
  if (cached && cached.sig === sig) return cached.meta;

  let content = '';
  try { content = fs.readFileSync(resolvedPath, 'utf8'); } catch { return null; }
  const meta = buildParsedArtifactMeta(resolvedPath, type, st, content);
  lruSet(fileMetaCache, keyPath, { sig, meta });
  return meta;
}

async function inspectArtifactFileAsync(resolvedPath) {
  if (!resolvedPath) return null;
  const type = artifactTypeFromPath(resolvedPath);
  if (!type) return null;
  const keyPath = archify.normalizePathKey(resolvedPath);
  let st;
  try { st = await fs.promises.stat(resolvedPath); } catch {
    return buildMissingArtifactMeta(resolvedPath, type);
  }
  if (!st.isFile() || st.size === 0 || st.size > MAX_ARTIFACT_BYTES) {
    return buildMissingArtifactMeta(resolvedPath, type, {
      exists: st.isFile(), mtimeMs: st.mtimeMs || 0, size: st.size || 0,
    });
  }

  const sig = `${st.mtimeMs}:${st.size}`;
  const cached = lruGet(fileMetaCache, keyPath);
  if (cached && cached.sig === sig) return cached.meta;

  let content = '';
  try { content = await fs.promises.readFile(resolvedPath, 'utf8'); } catch { return null; }
  const meta = buildParsedArtifactMeta(resolvedPath, type, st, content);
  lruSet(fileMetaCache, keyPath, { sig, meta });
  return meta;
}

// 偵測單一回合內由 Write/Edit（或明確重導向）產出的 .md / .html 文件節點
function detectTurnArtifacts(turnCtx) {
  const { turnId, cwd = '', wslDistro = '', items = [], excludePathKeys = null } = turnCtx || {};
  if (!turnId || !Array.isArray(items) || !items.length) return [];

  const candKey = `${turnId}|${cwd}|${wslDistro}|${archify.itemsFingerprint(items)}`;
  let mergedList = lruGet(turnCandidatesCache, candKey);
  if (!mergedList) {
    const resultById = new Map();
    for (const it of items) {
      if (Array.isArray(it.results)) {
        for (const r of it.results) {
          if (r && r.id) resultById.set(r.id, r);
        }
      }
    }

    const candidates = [];
    for (const it of items) {
      if (!Array.isArray(it.blocks)) continue;
      for (const b of it.blocks) {
        if (!b || b.t !== 'tool') continue;
        const toolName = String(b.name || '');
        const toolLow = toolName.toLowerCase();
        const rawInput = (b.rawInput && typeof b.rawInput === 'object') ? b.rawInput : null;
        const res = b.id ? resultById.get(b.id) : null;
        const failed = !!(res && res.error);
        const ts = (res && res.ts) || it.ts || null;

        if (WRITE_TOOLS.has(toolLow)) {
          const fp = String((rawInput && (rawInput.file_path || rawInput.Path || rawInput.TargetFile || rawInput.path)) || '');
          const c = cleanCandidatePath(fp);
          if (c) {
            candidates.push({ rawPath: c, cwd, ts, failed, sourceTool: toolName });
          }
          continue;
        }

        if (toolLow === 'bash' || toolLow === 'run_command' || toolLow === 'shell') {
          const cmd = String((rawInput && (rawInput.command || rawInput.CommandLine)) || b.summary || '');
          const toolCwd = String((rawInput && (rawInput.cwd || rawInput.Cwd)) || '') || cwd;
          const cmdCwd = archify.extractShellCd(cmd, toolCwd, wslDistro);
          for (const p of extractShellOutputArtifacts(cmd)) {
            candidates.push({ rawPath: p, cwd: cmdCwd, ts, failed, sourceTool: toolName });
          }
        }
      }
    }

    mergedList = [];
    if (candidates.length) {
      const merged = new Map();
      for (const cand of candidates) {
        const resolved = resolveArtifactPath(cand.rawPath, { cwd: cand.cwd, wslDistro });
        if (!resolved || isNoiseArtifactPath(resolved)) continue;
        const key = archify.normalizePathKey(resolved);
        const prev = merged.get(key);
        if (!prev) {
          merged.set(key, { ...cand, resolved, normKey: key });
        } else {
          if (cand.ts && (!prev.ts || cand.ts > prev.ts)) prev.ts = cand.ts;
          if (!cand.failed) prev.failed = false;
          if (cand.sourceTool) prev.sourceTool = cand.sourceTool;
        }
      }
      for (const item of merged.values()) mergedList.push(item);
    }
    lruSet(turnCandidatesCache, candKey, mergedList, MAX_CANDIDATE_CACHE);
  }

  if (!mergedList.length) return [];

  const out = [];
  for (const cand of mergedList) {
    if (excludePathKeys && excludePathKeys.has(cand.normKey)) continue;
    const inspected = inspectArtifactFile(cand.resolved);
    if (!inspected) continue;
    // Archify 說明圖已交由 diagram 支線處理，不重複掛載
    if (inspected.isArchify) continue;
    if (cand.failed && !inspected.exists) continue;

    out.push({
      id: `art-${shortHash(`${turnId}:${cand.normKey}`)}`,
      parent: turnId,
      filePath: inspected.filePath,
      displayPath: archify.formatDisplayPath(inspected.filePath, cwd),
      title: inspected.title,
      artifactType: inspected.artifactType, // 'md' | 'html'
      previewText: inspected.previewText,
      exists: inspected.exists,
      mtimeMs: inspected.mtimeMs,
      size: inspected.size,
      ts: cand.ts || null,
      sourceTool: cand.sourceTool || 'write',
    });
  }
  return out;
}

// 供 sandboxed HTML 預覽注入安全樣式與基底設定（避免 script 破壞、確保縮圖呈現良好）
function prepareArtifactEmbedHtml(html) {
  const s = String(html || '');
  const baseTag = '<base target="_blank">';
  if (/<head\b[^>]*>/i.test(s)) {
    return s.replace(/<head\b[^>]*>/i, (m) => m + baseTag);
  }
  if (/<html\b[^>]*>/i.test(s)) {
    return s.replace(/<html\b[^>]*>/i, (m) => m + '<head>' + baseTag + '</head>');
  }
  return `<!doctype html><html><head><meta charset="utf-8">${baseTag}<style>body{font-family:system-ui,-apple-system,sans-serif;line-height:1.6;margin:16px;color:#1f2328;background:#ffffff;}</style></head><body>${s}</body></html>`;
}

function applyArtifactMeta(assembled, node, meta) {
  if (!meta) return;
  node.exists = meta.exists;
  node.mtimeMs = meta.mtimeMs;
  node.size = meta.size;
  if (meta.exists) {
    if (meta.title) node.text = meta.title;
    node.previewText = meta.previewText || '';
  }
  const turn = assembled.turns && assembled.turns.get(node.id);
  if (turn) {
    turn.exists = node.exists;
    turn.mtimeMs = node.mtimeMs;
    turn.size = node.size;
    turn.text = node.text;
    turn.previewText = node.previewText;
  }
}

function refreshArtifactsSignature(assembled) {
  if (!assembled || !Array.isArray(assembled.out)) return '';
  const parts = [];
  for (const node of assembled.out) {
    if (node.kind !== 'artifact' || !node.filePath) continue;
    const meta = inspectArtifactFile(node.filePath);
    applyArtifactMeta(assembled, node, meta);
    parts.push(`${node.id}:${node.exists ? 1 : 0}:${node.mtimeMs || 0}:${node.size || 0}`);
  }
  return parts.join('|');
}

async function refreshArtifactsSignatureAsync(assembled) {
  if (!assembled || !Array.isArray(assembled.out)) return '';
  const targets = assembled.out.filter(node => node.kind === 'artifact' && node.filePath);
  if (!targets.length) return '';
  const metas = await Promise.all(targets.map(node => inspectArtifactFileAsync(node.filePath)));
  const parts = [];
  for (let i = 0; i < targets.length; i++) {
    const node = targets[i];
    applyArtifactMeta(assembled, node, metas[i]);
    parts.push(`${node.id}:${node.exists ? 1 : 0}:${node.mtimeMs || 0}:${node.size || 0}`);
  }
  return parts.join('|');
}

function clearArtifactsCache() {
  fileMetaCache.clear();
  turnCandidatesCache.clear();
}

module.exports = {
  detectTurnArtifacts,
  inspectArtifactFile,
  inspectArtifactFileAsync,
  isNoiseArtifactPath,
  resolveArtifactPath,
  extractShellOutputArtifacts,
  extractMdMeta,
  extractHtmlMeta,
  prepareArtifactEmbedHtml,
  refreshArtifactsSignature,
  refreshArtifactsSignatureAsync,
  clearArtifactsCache,
  MAX_ARTIFACT_BYTES,
};
