// 知識卡（Knowledge Cards）跨對話資源庫與畫布釘選管理。
// 支援 4 種資源類型：URL 連結、本地 Markdown 檔、本地知識資料夾（含 Obsidian Vault 與 CLAUDE.md 自動偵測）、純文字筆記。
// 儲存位置：~/.session-mind/knowledge.json（全域知識庫 + pinnedByGroup 畫布掛載，零侵入原始檔案與對話紀錄）。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { fileURLToPath } = require('url');

const CUSTOM_DIR = process.env.SESSION_MIND_DATA_DIR || '';
const DIR = CUSTOM_DIR ? path.resolve(CUSTOM_DIR) : path.join(os.homedir(), '.session-mind');
const FILE = path.join(DIR, 'knowledge.json');

const GROUP_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;
const CARD_ID_RE = /^kn-[a-f0-9]{12}$/;
const TURN_ID_RE = /^[\w-]{1,96}$/;
const CARD_KINDS = new Set(['url', 'markdown', 'obsidian', 'text']);

const LIMITS = {
  maxItems: 200,
  maxPinnedPerGroup: 30,
  maxLinksPerCardPerGroup: 50,
  title: 160,
  source: 1024,
  content: 20000,
  previewChars: 240,
  claudeMdPreviewChars: 360,
  maxReadBytes: 512 * 1024,
  maxScanDepth: 4,
  maxScanVisited: 1500,
  maxListedEntries: 80,
};

const IGNORED_DIRS = new Set(['.git', '.obsidian', '.trash', '.vscode', 'node_modules', '.DS_Store']);
const INDEX_NAME_RE = /^(?:_?index|readme|moc|.*[-_]moc|moc[-_].*|目錄|索引)\.md$/i;
const CLAUDE_MD_RE = /^claude\.md$/i;
const MD_EXT_RE = /\.(?:md|markdown)$/i;

let db = { version: 1, items: [], pinnedByGroup: {}, linksByGroup: {} };
let rev = 0;

function genId() {
  return `kn-${crypto.randomBytes(6).toString('hex')}`;
}

function clampText(val, max) {
  return String(val || '').replace(/\r\n/g, '\n').trim().slice(0, max);
}

function stripOuterQuotes(raw) {
  const s = String(raw || '').trim();
  if (s.length >= 2 && !s.includes('\n')) {
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
      return s.slice(1, -1).trim();
    }
  }
  return s;
}

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

function shortenDisplayPath(absPath) {
  const p = String(absPath || '').trim();
  if (!p) return '';
  const home = os.homedir();
  if (home && p.toLowerCase().startsWith(home.toLowerCase())) {
    const rest = p.slice(home.length);
    if (!rest || rest.startsWith(path.sep) || rest.startsWith('/') || rest.startsWith('\\')) {
      return '~' + rest;
    }
  }
  return p;
}

function isInsideDir(rootDir, targetPath) {
  const root = path.resolve(rootDir);
  const target = path.resolve(targetPath);
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function stripFrontmatter(mdText) {
  const s = String(mdText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!s.startsWith('---\n')) return s;
  const end = s.indexOf('\n---\n', 4);
  if (end === -1) return s;
  return s.slice(end + 5);
}

function extractMarkdownHeadingAndPreview(rawText, previewLimit = LIMITS.previewChars) {
  const body = stripFrontmatter(rawText);
  const lines = body.split('\n');
  let heading = '';
  const previewLines = [];
  let inCode = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('```')) {
      inCode = !inCode;
      continue;
    }
    if (inCode || !line) continue;
    if (!heading && /^#\s+/.test(line)) {
      heading = line.replace(/^#+\s+/, '').replace(/[*_`~]/g, '').trim().slice(0, 120);
      continue;
    }
    const clean = line
      .replace(/^#+\s+/, '')
      .replace(/^[-*+]\s+/, '• ')
      .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
      .replace(/\[\[([^\]]+)\]\]/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[`*_~]/g, '')
      .trim();
    if (clean) previewLines.push(clean);
    if (previewLines.join(' ').length >= previewLimit + 60) break;
  }
  const joined = previewLines.join(' ').replace(/\s+/g, ' ').trim();
  const previewText = joined.length > previewLimit ? joined.slice(0, previewLimit - 1).trimEnd() + '…' : joined;
  return { heading, previewText };
}

function readHeadUtf8(filePath, maxBytes = 16384) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.slice(0, n).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function detectObsidianVault(startPath) {
  let cur = path.resolve(startPath);
  try {
    const st = fs.statSync(cur);
    if (st.isFile()) cur = path.dirname(cur);
  } catch {
    cur = path.dirname(cur);
  }
  for (let i = 0; i < 8; i++) {
    const dotObs = path.join(cur, '.obsidian');
    try {
      if (fs.statSync(dotObs).isDirectory()) {
        return {
          vaultRoot: cur,
          vaultName: path.basename(cur),
        };
      }
    } catch {}
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return null;
}

function buildObsidianFileUri(vaultName, relPathFromVault) {
  if (!vaultName || !relPathFromVault) return '';
  const norm = String(relPathFromVault).replace(/\\/g, '/').replace(/^\/+/, '');
  const noExt = norm.replace(MD_EXT_RE, '');
  return `obsidian://open?vault=${encodeURIComponent(vaultName)}&file=${encodeURIComponent(noExt)}`;
}

function extractReferencedMdPaths(claudeText) {
  const refs = new Set();
  const text = String(claudeText || '');
  const re = /(?:^|[\s`(["'])([A-Za-z0-9_\u4e00-\u9fff./\\-]+\.(?:md|markdown))(?:$|[\s`)\]"',:;])/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const rel = m[1].replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    if (rel && !CLAUDE_MD_RE.test(path.basename(rel))) refs.add(rel);
    if (refs.size >= 24) break;
  }
  return refs;
}

function inspectUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const protocol = u.protocol.toLowerCase();
    if (protocol === 'obsidian:') {
      const vault = u.searchParams.get('vault') || '';
      const file = u.searchParams.get('file') || '';
      const title = file ? path.basename(file) : (vault ? `Obsidian: ${vault}` : 'Obsidian 連結');
      return {
        valid: true,
        protocol: 'obsidian',
        host: vault || 'obsidian',
        pathname: file || '',
        suggestedTitle: title.slice(0, LIMITS.title),
      };
    }
    const host = u.hostname.replace(/^www\./i, '');
    const segs = u.pathname.split('/').filter(Boolean);
    const tail = segs.length ? decodeURIComponent(segs[segs.length - 1]).replace(/[-_]+/g, ' ') : '';
    const suggestedTitle = (tail && tail.length >= 2) ? `${host} · ${tail}` : host;
    return {
      valid: true,
      protocol: protocol.replace(/:$/, ''),
      host,
      pathname: u.pathname,
      suggestedTitle: suggestedTitle.slice(0, LIMITS.title),
    };
  } catch {
    return { valid: false, protocol: '', host: '', pathname: '', suggestedTitle: rawUrl.slice(0, 80) };
  }
}

function inspectMarkdownFile(filePath) {
  const resolvedPath = path.resolve(expandHome(filePath));
  const displayPath = shortenDisplayPath(resolvedPath);
  const baseName = path.basename(resolvedPath);
  const fallbackTitle = baseName.replace(MD_EXT_RE, '') || baseName;
  const vault = detectObsidianVault(resolvedPath);
  let vaultRel = '';
  let obsidianUri = '';
  if (vault && isInsideDir(vault.vaultRoot, resolvedPath)) {
    vaultRel = path.relative(vault.vaultRoot, resolvedPath).replace(/\\/g, '/');
    obsidianUri = buildObsidianFileUri(vault.vaultName, vaultRel);
  }
  let st = null;
  try { st = fs.statSync(resolvedPath); } catch {}
  if (!st || !st.isFile()) {
    return {
      exists: false,
      resolvedPath,
      displayPath,
      fileName: baseName,
      mtimeMs: 0,
      size: 0,
      heading: '',
      previewText: '',
      vaultName: vault ? vault.vaultName : '',
      obsidianUri,
      suggestedTitle: fallbackTitle.slice(0, LIMITS.title),
    };
  }
  const head = readHeadUtf8(resolvedPath, 24 * 1024);
  const { heading, previewText } = extractMarkdownHeadingAndPreview(head, LIMITS.previewChars);
  return {
    exists: true,
    resolvedPath,
    displayPath,
    fileName: baseName,
    mtimeMs: st.mtimeMs || 0,
    size: st.size || 0,
    heading,
    previewText,
    vaultName: vault ? vault.vaultName : '',
    obsidianUri,
    suggestedTitle: (heading || fallbackTitle).slice(0, LIMITS.title),
  };
}

function inspectFolder(dirPath) {
  const resolvedPath = path.resolve(expandHome(dirPath));
  const displayPath = shortenDisplayPath(resolvedPath);
  const folderName = path.basename(resolvedPath) || resolvedPath;
  const vault = detectObsidianVault(resolvedPath);
  const vaultName = vault ? vault.vaultName : '';
  const folderRelPath = (vault && isInsideDir(vault.vaultRoot, resolvedPath))
    ? path.relative(vault.vaultRoot, resolvedPath).replace(/\\/g, '/')
    : '';

  let st = null;
  try { st = fs.statSync(resolvedPath); } catch {}
  if (!st || !st.isDirectory()) {
    return {
      exists: false,
      resolvedPath,
      displayPath,
      folderName,
      mtimeMs: 0,
      hasClaudeMd: false,
      claudeMdName: '',
      claudeMdRelPath: '',
      claudeMdPath: '',
      claudeMdPreview: '',
      indexFiles: [],
      mdCount: 0,
      dirCount: 0,
      truncated: false,
      entries: [],
      vaultName,
      folderRelPath,
      obsidianUri: '',
      suggestedTitle: folderName.slice(0, LIMITS.title),
    };
  }

  // 1. 偵測 CLAUDE.md（優先根目錄，其次 .claude/CLAUDE.md，不分大小寫）
  let claudeMdPath = '';
  let claudeMdName = '';
  let claudeMdRelPath = '';
  let claudeMdPreview = '';
  let referencedByClaude = new Set();

  try {
    const rootDirents = fs.readdirSync(resolvedPath, { withFileTypes: true });
    for (const d of rootDirents) {
      if (d.isFile() && CLAUDE_MD_RE.test(d.name)) {
        claudeMdName = d.name;
        claudeMdRelPath = d.name;
        claudeMdPath = path.join(resolvedPath, d.name);
        break;
      }
    }
    if (!claudeMdPath) {
      const dotClaude = path.join(resolvedPath, '.claude');
      try {
        if (fs.statSync(dotClaude).isDirectory()) {
          for (const d of fs.readdirSync(dotClaude, { withFileTypes: true })) {
            if (d.isFile() && CLAUDE_MD_RE.test(d.name)) {
              claudeMdName = `.claude/${d.name}`;
              claudeMdRelPath = `.claude/${d.name}`;
              claudeMdPath = path.join(dotClaude, d.name);
              break;
            }
          }
        }
      } catch {}
    }
  } catch {}

  if (claudeMdPath) {
    const claudeHead = readHeadUtf8(claudeMdPath, 16 * 1024);
    const parsed = extractMarkdownHeadingAndPreview(claudeHead, LIMITS.claudeMdPreviewChars);
    claudeMdPreview = parsed.previewText || parsed.heading || '';
    referencedByClaude = extractReferencedMdPaths(claudeHead);
  }

  // 2. 廣度優先掃描資料夾內的 .md 筆記與索引檔（受深度與數量上限保護，大型 Vault 亦極快）
  let mdCount = 0;
  let dirCount = 0;
  let visited = 0;
  let truncated = false;
  const rawMdFiles = [];
  const queue = [{ dir: resolvedPath, relPrefix: '', depth: 0 }];

  while (queue.length) {
    const cur = queue.shift();
    let dirents;
    try { dirents = fs.readdirSync(cur.dir, { withFileTypes: true }); } catch { continue; }
    dirents.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    for (const d of dirents) {
      visited++;
      if (visited > LIMITS.maxScanVisited) {
        truncated = true;
        break;
      }
      if (d.isDirectory()) {
        if (d.name.startsWith('.') || IGNORED_DIRS.has(d.name)) continue;
        dirCount++;
        if (cur.depth + 1 < LIMITS.maxScanDepth) {
          queue.push({
            dir: path.join(cur.dir, d.name),
            relPrefix: cur.relPrefix ? `${cur.relPrefix}/${d.name}` : d.name,
            depth: cur.depth + 1,
          });
        }
        continue;
      }
      if (!d.isFile() || !MD_EXT_RE.test(d.name)) continue;
      mdCount++;
      const relPath = cur.relPrefix ? `${cur.relPrefix}/${d.name}` : d.name;
      const lowerRel = relPath.toLowerCase();
      const isClaude = (cur.depth === 0 && CLAUDE_MD_RE.test(d.name));
      const isIndex = !isClaude && (
        (cur.depth <= 1 && INDEX_NAME_RE.test(d.name))
        || referencedByClaude.has(lowerRel)
        || referencedByClaude.has(d.name.toLowerCase())
      );
      rawMdFiles.push({
        name: d.name,
        relPath,
        absPath: path.join(cur.dir, d.name),
        depth: cur.depth,
        isClaudeMd: isClaude,
        isIndex,
      });
    }
    if (truncated) break;
  }

  // 優先排序：CLAUDE.md → 索引檔 / MOC → 較淺層筆記
  rawMdFiles.sort((a, b) =>
    ((b.isClaudeMd ? 1 : 0) - (a.isClaudeMd ? 1 : 0)) ||
    ((b.isIndex ? 1 : 0) - (a.isIndex ? 1 : 0)) ||
    (a.depth - b.depth) ||
    a.relPath.localeCompare(b.relPath, undefined, { numeric: true, sensitivity: 'base' })
  );

  const selected = rawMdFiles.slice(0, LIMITS.maxListedEntries);
  const entries = selected.map((f) => {
    const head = readHeadUtf8(f.absPath, 1024);
    const { heading } = extractMarkdownHeadingAndPreview(head, 80);
    const vRel = vaultName ? (folderRelPath ? `${folderRelPath}/${f.relPath}` : f.relPath) : '';
    return {
      name: f.name,
      relPath: f.relPath,
      title: heading || f.name.replace(MD_EXT_RE, ''),
      isClaudeMd: f.isClaudeMd,
      isIndex: f.isIndex,
      obsidianUri: vRel ? buildObsidianFileUri(vaultName, vRel) : '',
    };
  });

  const indexFiles = entries
    .filter(e => e.isIndex)
    .slice(0, 10)
    .map(e => ({ name: e.name, relPath: e.relPath, title: e.title, obsidianUri: e.obsidianUri }));

  // 若為 Obsidian Vault 內的資料夾，指向優先索引檔或 CLAUDE.md 或第一篇筆記，方便一鍵在 Obsidian 開啟
  const primaryObsEntry = indexFiles[0] || entries.find(e => e.isClaudeMd) || entries[0] || null;
  const obsidianUri = primaryObsEntry ? primaryObsEntry.obsidianUri : '';

  return {
    exists: true,
    resolvedPath,
    displayPath,
    folderName,
    mtimeMs: st.mtimeMs || 0,
    hasClaudeMd: Boolean(claudeMdPath),
    claudeMdName,
    claudeMdRelPath,
    claudeMdPath,
    claudeMdPreview,
    indexFiles,
    mdCount,
    dirCount,
    truncated,
    entries,
    vaultName,
    folderRelPath,
    obsidianUri,
    suggestedTitle: (vaultName && folderRelPath ? `${vaultName} / ${folderName}` : folderName).slice(0, LIMITS.title),
  };
}

function looksLikeLocalPath(s) {
  if (!s || s.includes('\n')) return false;
  if (/^[A-Za-z]:[\\/]/.test(s)) return true;
  if (/^\\\\[^\\]+\\[^\\]+/.test(s)) return true;
  if (/^~[\\/]/.test(s)) return true;
  if (s.startsWith('/')) {
    if (MD_EXT_RE.test(s) || /^\/[^/\s]+\//.test(s)) return true;
    try { return fs.existsSync(s); } catch { return false; }
  }
  return false;
}

function detectAndInspectInput(rawInput, { kind: explicitKind = '', title: explicitTitle = '', content: explicitContent = '' } = {}) {
  const raw = String(rawInput || '').replace(/\r\n/g, '\n').trim();
  const stripped = stripOuterQuotes(raw);
  const wantedKind = CARD_KINDS.has(String(explicitKind || '').toLowerCase()) ? String(explicitKind).toLowerCase() : '';

  // 1. file:// 轉本地路徑
  let candidate = stripped;
  if (!candidate.includes('\n') && /^file:\/\//i.test(candidate)) {
    try { candidate = fileURLToPath(candidate); } catch {}
  }

  // 2. URL（http / https / obsidian）
  const isUrlLike = !candidate.includes('\n') && /^(?:https?|obsidian):\/\/\S+$/i.test(candidate);
  if (wantedKind === 'url' || (!wantedKind && isUrlLike)) {
    const uMeta = inspectUrl(candidate);
    const title = clampText(explicitTitle || uMeta.suggestedTitle || candidate, LIMITS.title);
    return {
      kind: 'url',
      title,
      source: clampText(candidate, LIMITS.source),
      content: clampText(explicitContent || '', LIMITS.content),
      meta: {
        protocol: uMeta.protocol,
        host: uMeta.host,
        pathname: uMeta.pathname,
      },
    };
  }

  // 3. 本地檔案或資料夾（Markdown / Obsidian）
  const isPathLike = wantedKind === 'markdown' || wantedKind === 'obsidian' || (!wantedKind && looksLikeLocalPath(candidate));
  if (isPathLike && candidate) {
    const resolved = path.resolve(expandHome(candidate));
    let st = null;
    try { st = fs.statSync(resolved); } catch {}
    let resolvedKind = wantedKind;
    if (!resolvedKind) {
      if (st && st.isDirectory()) resolvedKind = 'obsidian';
      else if (st && st.isFile()) resolvedKind = 'markdown';
      else if (MD_EXT_RE.test(resolved)) resolvedKind = 'markdown';
      else resolvedKind = 'obsidian';
    }
    if (resolvedKind === 'obsidian') {
      const meta = inspectFolder(resolved);
      const title = clampText(explicitTitle || meta.suggestedTitle || path.basename(resolved), LIMITS.title);
      return {
        kind: 'obsidian',
        title,
        source: clampText(meta.resolvedPath, LIMITS.source),
        content: clampText(explicitContent || '', LIMITS.content),
        meta: { ...meta, suggestedTitle: undefined },
      };
    }
    const meta = inspectMarkdownFile(resolved);
    const title = clampText(explicitTitle || meta.suggestedTitle || path.basename(resolved), LIMITS.title);
    return {
      kind: 'markdown',
      title,
      source: clampText(meta.resolvedPath, LIMITS.source),
      content: clampText(explicitContent || '', LIMITS.content),
      meta: { ...meta, suggestedTitle: undefined },
    };
  }

  // 4. 純文字筆記
  const textBody = clampText(explicitContent || raw, LIMITS.content);
  const firstLine = (textBody.split('\n').map(l => l.trim()).find(Boolean) || '純文字知識').replace(/^#+\s*/, '');
  const autoTitle = firstLine.length > 48 ? firstLine.slice(0, 47).trimEnd() + '…' : firstLine;
  const title = clampText(explicitTitle || autoTitle, LIMITS.title);
  const preview = textBody.replace(/\s+/g, ' ').trim();
  const previewText = preview.length > LIMITS.previewChars ? preview.slice(0, LIMITS.previewChars - 1).trimEnd() + '…' : preview;
  return {
    kind: 'text',
    title,
    source: '',
    content: textBody,
    meta: { previewText },
  };
}

function normalizeGroupKey(groupKey) {
  const g = String(groupKey || '').trim();
  if (!g || !GROUP_KEY_RE.test(g)) return '';
  return g;
}

function normalizeTurnId(turnId) {
  const t = String(turnId || '').trim();
  if (!t || !TURN_ID_RE.test(t)) return '';
  return t;
}

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (raw && typeof raw === 'object') {
      const items = Array.isArray(raw.items) ? raw.items.filter(x => x && typeof x === 'object' && x.id && CARD_KINDS.has(x.kind)) : [];
      const pinnedByGroup = {};
      const linksByGroup = {};
      const validIds = new Set(items.map(x => x.id));
      if (raw.pinnedByGroup && typeof raw.pinnedByGroup === 'object') {
        for (const [gk, list] of Object.entries(raw.pinnedByGroup)) {
          if (!GROUP_KEY_RE.test(gk) || !Array.isArray(list)) continue;
          const clean = [];
          const seen = new Set();
          for (const id of list) {
            if (typeof id === 'string' && validIds.has(id) && !seen.has(id)) {
              seen.add(id);
              clean.push(id);
            }
          }
          if (clean.length) pinnedByGroup[gk] = clean.slice(0, LIMITS.maxPinnedPerGroup);
        }
      }
      if (raw.linksByGroup && typeof raw.linksByGroup === 'object') {
        for (const [gk, map] of Object.entries(raw.linksByGroup)) {
          if (!GROUP_KEY_RE.test(gk) || !map || typeof map !== 'object') continue;
          const cleanMap = {};
          for (const [cid, tlist] of Object.entries(map)) {
            if (!validIds.has(cid) || !Array.isArray(tlist)) continue;
            const cleanTurns = [];
            const seenT = new Set();
            for (const tid of tlist) {
              const nt = normalizeTurnId(tid);
              if (nt && !seenT.has(nt)) {
                seenT.add(nt);
                cleanTurns.push(nt);
              }
            }
            if (cleanTurns.length) cleanMap[cid] = cleanTurns.slice(0, LIMITS.maxLinksPerCardPerGroup);
          }
          if (Object.keys(cleanMap).length) linksByGroup[gk] = cleanMap;
        }
      }
      db = { version: 1, items: items.slice(0, LIMITS.maxItems), pinnedByGroup, linksByGroup };
      return;
    }
  } catch {}
  db = { version: 1, items: [], pinnedByGroup: {}, linksByGroup: {} };
}

function save() {
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = `${FILE}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  const text = JSON.stringify(db, null, 2);
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, FILE);
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    fs.writeFileSync(FILE, text, 'utf8');
  }
  rev++;
}

load();

function cloneItem(it) {
  if (!it) return null;
  return JSON.parse(JSON.stringify(it));
}

function ensurePin(gk, cardId) {
  if (!gk || !cardId) return false;
  if (!Array.isArray(db.pinnedByGroup[gk])) db.pinnedByGroup[gk] = [];
  const arr = db.pinnedByGroup[gk];
  if (arr.includes(cardId)) return false;
  if (arr.length >= LIMITS.maxPinnedPerGroup) {
    throw Object.assign(new Error(`單一畫布最多釘選 ${LIMITS.maxPinnedPerGroup} 張知識卡`), { code: 400 });
  }
  arr.push(cardId);
  return true;
}

function removePin(gk, cardId) {
  if (!gk || !Array.isArray(db.pinnedByGroup[gk])) return false;
  const before = db.pinnedByGroup[gk].length;
  db.pinnedByGroup[gk] = db.pinnedByGroup[gk].filter(id => id !== cardId);
  if (!db.pinnedByGroup[gk].length) delete db.pinnedByGroup[gk];
  return before !== (db.pinnedByGroup[gk] ? db.pinnedByGroup[gk].length : 0);
}

function ensureLink(gk, cardId, turnId) {
  const nt = normalizeTurnId(turnId);
  if (!gk || !cardId || !nt) return false;
  if (!db.linksByGroup || typeof db.linksByGroup !== 'object') db.linksByGroup = {};
  if (!db.linksByGroup[gk] || typeof db.linksByGroup[gk] !== 'object') db.linksByGroup[gk] = {};
  if (!Array.isArray(db.linksByGroup[gk][cardId])) db.linksByGroup[gk][cardId] = [];
  const arr = db.linksByGroup[gk][cardId];
  if (arr.includes(nt)) return false;
  if (arr.length >= LIMITS.maxLinksPerCardPerGroup) {
    throw Object.assign(new Error(`單張知識卡在單一對話最多連結 ${LIMITS.maxLinksPerCardPerGroup} 個節點`), { code: 400 });
  }
  arr.push(nt);
  return true;
}

function removeLink(gk, cardId, turnId) {
  const nt = normalizeTurnId(turnId);
  if (!gk || !cardId || !nt || !db.linksByGroup || !db.linksByGroup[gk] || !Array.isArray(db.linksByGroup[gk][cardId])) {
    return false;
  }
  const before = db.linksByGroup[gk][cardId].length;
  db.linksByGroup[gk][cardId] = db.linksByGroup[gk][cardId].filter(x => x !== nt);
  if (!db.linksByGroup[gk][cardId].length) delete db.linksByGroup[gk][cardId];
  if (!Object.keys(db.linksByGroup[gk]).length) delete db.linksByGroup[gk];
  return before !== (db.linksByGroup[gk] && db.linksByGroup[gk][cardId] ? db.linksByGroup[gk][cardId].length : 0);
}

function normalizeSourceForDedup(kind, source) {
  if (!source) return '';
  if (kind === 'url') return String(source).trim();
  const resolved = path.resolve(expandHome(source));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function refreshItemMetaInPlace(item) {
  if (!item) return;
  if (item.kind === 'obsidian' && item.source) {
    const meta = inspectFolder(item.source);
    item.source = clampText(meta.resolvedPath, LIMITS.source);
    item.meta = { ...meta, suggestedTitle: undefined };
  } else if (item.kind === 'markdown' && item.source) {
    const meta = inspectMarkdownFile(item.source);
    item.source = clampText(meta.resolvedPath, LIMITS.source);
    item.meta = { ...meta, suggestedTitle: undefined };
  } else if (item.kind === 'url' && item.source) {
    const uMeta = inspectUrl(item.source);
    item.meta = { protocol: uMeta.protocol, host: uMeta.host, pathname: uMeta.pathname };
  } else if (item.kind === 'text') {
    const preview = String(item.content || '').replace(/\s+/g, ' ').trim();
    const previewText = preview.length > LIMITS.previewChars ? preview.slice(0, LIMITS.previewChars - 1).trimEnd() + '…' : preview;
    item.meta = { previewText };
  }
}

function addCard(payload = {}) {
  const rawInput = payload.input !== undefined ? payload.input : (payload.source || payload.content || '');
  const detected = detectAndInspectInput(rawInput, {
    kind: payload.kind,
    title: payload.title,
    content: payload.content,
  });
  if (detected.kind === 'text' && !detected.content) {
    throw Object.assign(new Error('請輸入連結、本地路徑或文字內容'), { code: 400 });
  }
  if (detected.kind !== 'text' && !detected.source) {
    throw Object.assign(new Error('請輸入有效的連結或本地路徑'), { code: 400 });
  }

  const gk = normalizeGroupKey(payload.groupKey);
  const linkTurnId = normalizeTurnId(payload.linkTurnId || payload.turnId);
  const shouldPin = payload.pin !== undefined ? Boolean(payload.pin) : Boolean(gk);
  const now = new Date().toISOString();

  // 若相同 URL / 本地路徑已存在於全域知識庫，重用並更新中繼資料、必要時釘選與連結至指定節點
  if (detected.kind !== 'text') {
    const key = normalizeSourceForDedup(detected.kind, detected.source);
    const existing = db.items.find(it => it.kind === detected.kind && normalizeSourceForDedup(it.kind, it.source) === key);
    if (existing) {
      existing.meta = detected.meta;
      if (payload.title && String(payload.title).trim()) existing.title = detected.title;
      if (payload.content && String(payload.content).trim()) existing.content = detected.content;
      existing.updatedAt = now;
      if (gk && (shouldPin || linkTurnId)) ensurePin(gk, existing.id);
      if (gk && linkTurnId) ensureLink(gk, existing.id, linkTurnId);
      save();
      return { item: cloneItem(existing), existed: true };
    }
  }

  if (db.items.length >= LIMITS.maxItems) {
    throw Object.assign(new Error(`全域知識庫最多保存 ${LIMITS.maxItems} 張知識卡`), { code: 400 });
  }

  const item = {
    id: genId(),
    kind: detected.kind,
    title: detected.title,
    source: detected.source,
    content: detected.content,
    meta: detected.meta,
    createdAt: now,
    updatedAt: now,
  };
  db.items.unshift(item);
  if (gk && (shouldPin || linkTurnId)) ensurePin(gk, item.id);
  if (gk && linkTurnId) ensureLink(gk, item.id, linkTurnId);
  save();
  return { item: cloneItem(item), existed: false };
}

function updateCard(id, patch = {}) {
  const item = db.items.find(it => it.id === id);
  if (!item) throw Object.assign(new Error('找不到指定的知識卡'), { code: 404 });
  if (patch.title !== undefined) {
    const t = clampText(patch.title, LIMITS.title);
    if (!t) throw Object.assign(new Error('標題不可為空'), { code: 400 });
    item.title = t;
  }
  if (patch.content !== undefined) {
    item.content = clampText(patch.content, LIMITS.content);
  }
  if (patch.source !== undefined && item.kind !== 'text') {
    const nextSrc = stripOuterQuotes(patch.source);
    if (!nextSrc) throw Object.assign(new Error('路徑或連結不可為空'), { code: 400 });
    item.source = clampText(nextSrc, LIMITS.source);
  }
  refreshItemMetaInPlace(item);
  item.updatedAt = new Date().toISOString();
  save();
  return cloneItem(item);
}

function refreshCard(id) {
  const item = db.items.find(it => it.id === id);
  if (!item) throw Object.assign(new Error('找不到指定的知識卡'), { code: 404 });
  refreshItemMetaInPlace(item);
  item.updatedAt = new Date().toISOString();
  save();
  return cloneItem(item);
}

function deleteCard(id) {
  const before = db.items.length;
  db.items = db.items.filter(it => it.id !== id);
  if (db.items.length === before) return false;
  for (const gk of Object.keys(db.pinnedByGroup)) {
    db.pinnedByGroup[gk] = db.pinnedByGroup[gk].filter(x => x !== id);
    if (!db.pinnedByGroup[gk].length) delete db.pinnedByGroup[gk];
  }
  if (db.linksByGroup && typeof db.linksByGroup === 'object') {
    for (const gk of Object.keys(db.linksByGroup)) {
      if (db.linksByGroup[gk] && db.linksByGroup[gk][id]) {
        delete db.linksByGroup[gk][id];
        if (!Object.keys(db.linksByGroup[gk]).length) delete db.linksByGroup[gk];
      }
    }
  }
  save();
  return true;
}

function linkCard(groupKey, id, turnId) {
  const gk = normalizeGroupKey(groupKey);
  if (!gk) throw Object.assign(new Error('無效的對話群組'), { code: 400 });
  const nt = normalizeTurnId(turnId);
  if (!nt) throw Object.assign(new Error('無效的對話節點'), { code: 400 });
  const item = db.items.find(it => it.id === id);
  if (!item) throw Object.assign(new Error('找不到指定的知識卡'), { code: 404 });
  const pinChanged = ensurePin(gk, id);
  const linkChanged = ensureLink(gk, id, nt);
  if (pinChanged || linkChanged) save();
  return {
    linked: true,
    changed: pinChanged || linkChanged,
    turnIds: ((db.linksByGroup[gk] && db.linksByGroup[gk][id]) || []).slice(),
  };
}

function unlinkCard(groupKey, id, turnId) {
  const gk = normalizeGroupKey(groupKey);
  if (!gk) throw Object.assign(new Error('無效的對話群組'), { code: 400 });
  const nt = normalizeTurnId(turnId);
  if (!nt) throw Object.assign(new Error('無效的對話節點'), { code: 400 });
  const changed = removeLink(gk, id, nt);
  if (changed) save();
  return {
    linked: false,
    changed,
    turnIds: ((db.linksByGroup[gk] && db.linksByGroup[gk][id]) || []).slice(),
  };
}

function removeLinksByTurns(groupKey, turnIds) {
  const gk = normalizeGroupKey(groupKey);
  const delSet = new Set(Array.isArray(turnIds) ? turnIds : []);
  if (!gk || !delSet.size || !db.linksByGroup || !db.linksByGroup[gk]) return { removedLinks: 0 };
  let removed = 0;
  for (const cid of Object.keys(db.linksByGroup[gk])) {
    const before = db.linksByGroup[gk][cid].length;
    db.linksByGroup[gk][cid] = db.linksByGroup[gk][cid].filter(tid => !delSet.has(tid));
    removed += before - db.linksByGroup[gk][cid].length;
    if (!db.linksByGroup[gk][cid].length) delete db.linksByGroup[gk][cid];
  }
  if (!Object.keys(db.linksByGroup[gk]).length) delete db.linksByGroup[gk];
  if (removed > 0) save();
  return { removedLinks: removed };
}

function pinCard(groupKey, id) {
  const gk = normalizeGroupKey(groupKey);
  if (!gk) throw Object.assign(new Error('無效的對話群組'), { code: 400 });
  const item = db.items.find(it => it.id === id);
  if (!item) throw Object.assign(new Error('找不到指定的知識卡'), { code: 404 });
  const changed = ensurePin(gk, id);
  if (changed) save();
  return { pinned: true, changed, pinnedIds: (db.pinnedByGroup[gk] || []).slice() };
}

function unpinCard(groupKey, id) {
  const gk = normalizeGroupKey(groupKey);
  if (!gk) throw Object.assign(new Error('無效的對話群組'), { code: 400 });
  const changed = removePin(gk, id);
  if (changed) save();
  return { pinned: false, changed, pinnedIds: (db.pinnedByGroup[gk] || []).slice() };
}

function getCard(id) {
  const item = db.items.find(it => it.id === id);
  return item ? cloneItem(item) : null;
}

function getGlobalState() {
  return {
    version: db.version,
    items: db.items.map(cloneItem),
    pinnedByGroup: JSON.parse(JSON.stringify(db.pinnedByGroup)),
    linksByGroup: JSON.parse(JSON.stringify(db.linksByGroup || {})),
  };
}

function getGroupState(groupKey) {
  const gk = normalizeGroupKey(groupKey);
  const pinnedIds = gk && Array.isArray(db.pinnedByGroup[gk]) ? db.pinnedByGroup[gk].slice() : [];
  const links = (gk && db.linksByGroup && db.linksByGroup[gk]) ? JSON.parse(JSON.stringify(db.linksByGroup[gk])) : {};
  return {
    version: db.version,
    groupKey: gk,
    pinnedIds,
    links,
    items: db.items.map(cloneItem),
    pinnedByGroup: JSON.parse(JSON.stringify(db.pinnedByGroup)),
    linksByGroup: JSON.parse(JSON.stringify(db.linksByGroup || {})),
  };
}

function readSafeFileText(filePath) {
  let st;
  try { st = fs.statSync(filePath); } catch {
    return { ok: false, error: '找不到檔案或已移動' };
  }
  if (!st.isFile()) return { ok: false, error: '目標不是檔案' };
  if (st.size > LIMITS.maxReadBytes) {
    const head = readHeadUtf8(filePath, LIMITS.maxReadBytes);
    return { ok: true, content: head, truncated: true, size: st.size, mtimeMs: st.mtimeMs };
  }
  try {
    return { ok: true, content: fs.readFileSync(filePath, 'utf8'), truncated: false, size: st.size, mtimeMs: st.mtimeMs };
  } catch (err) {
    return { ok: false, error: err.message || '讀取檔案失敗' };
  }
}

function readDetail(id, { relFile = '' } = {}) {
  if (!id || !CARD_ID_RE.test(id)) {
    throw Object.assign(new Error('無效的知識卡 ID'), { code: 400 });
  }
  const item = db.items.find(it => it.id === id);
  if (!item) throw Object.assign(new Error('找不到指定的知識卡'), { code: 404 });

  // 即時重新掃描本地檔案／資料夾，確保 CLAUDE.md 與筆記變更立即反映
  const prevMetaStr = JSON.stringify(item.meta || {});
  refreshItemMetaInPlace(item);
  if (JSON.stringify(item.meta || {}) !== prevMetaStr) {
    item.updatedAt = new Date().toISOString();
    save();
  }

  const out = {
    item: cloneItem(item),
    content: item.content || '',
    fileContent: '',
    fileTruncated: false,
    claudeMdContent: '',
    selectedFile: '',
    selectedFileContent: '',
    selectedFileTruncated: false,
    error: '',
  };

  if (item.kind === 'markdown') {
    const r = readSafeFileText(item.source);
    if (r.ok) {
      out.fileContent = r.content;
      out.fileTruncated = r.truncated;
    } else {
      out.error = r.error;
    }
  } else if (item.kind === 'obsidian') {
    const meta = item.meta || {};
    if (!meta.exists) {
      out.error = '資料夾不存在或已移動';
    } else {
      if (meta.hasClaudeMd && meta.claudeMdPath && isInsideDir(meta.resolvedPath, meta.claudeMdPath)) {
        const cr = readSafeFileText(meta.claudeMdPath);
        if (cr.ok) out.claudeMdContent = cr.content;
      }
      const cleanRel = String(relFile || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
      if (cleanRel) {
        const target = path.resolve(meta.resolvedPath, cleanRel);
        if (!isInsideDir(meta.resolvedPath, target) || !MD_EXT_RE.test(target)) {
          throw Object.assign(new Error('不允許讀取資料夾範圍外或非 Markdown 檔案'), { code: 400 });
        }
        const fr = readSafeFileText(target);
        out.selectedFile = cleanRel;
        if (fr.ok) {
          out.selectedFileContent = fr.content;
          out.selectedFileTruncated = fr.truncated;
        } else {
          out.error = fr.error;
        }
      }
    }
  }

  return out;
}

function formatTerminalPrompt(item, { relFile = '' } = {}) {
  if (!item) return '';
  if (item.kind === 'obsidian') {
    const meta = item.meta || {};
    const rootPath = meta.resolvedPath || item.source || '';
    const cleanRel = String(relFile || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (cleanRel && rootPath) {
      const fullPath = path.resolve(rootPath, cleanRel);
      return `請參考本地知識文件（${item.title}）：\`${fullPath}\``;
    }
    const idxList = Array.isArray(meta.indexFiles) ? meta.indexFiles : [];
    if (meta.hasClaudeMd && meta.claudeMdPath) {
      const idxHint = idxList.length
        ? `（內含索引檔：${idxList.slice(0, 3).map(f => `\`${f.relPath}\``).join('、')}）`
        : '';
      return `請參考本地知識庫資料夾：\`${rootPath}\`\n此目錄包含 \`${meta.claudeMdName || 'CLAUDE.md'}\`（\`${meta.claudeMdPath}\`）${idxHint}。請先閱讀 \`${meta.claudeMdName || 'CLAUDE.md'}\` 了解知識結構與索引查找規則，再依目前需求按需讀取相關 \`.md\` 檔案，不要一次掃描整個資料夾。`;
    }
    if (idxList.length) {
      const firstIdx = path.resolve(rootPath, idxList[0].relPath);
      return `請參考本地知識庫資料夾：\`${rootPath}\`（共 ${meta.mdCount || 0} 篇筆記），建議先閱讀索引檔 \`${firstIdx}\`，再依需求按需讀取相關 \`.md\` 檔案，不要一次載入整個資料夾。`;
    }
    return `請參考本地知識庫資料夾：\`${rootPath}\`（共 ${meta.mdCount || 0} 篇筆記）。請依目前需求精準搜尋檔名或關鍵字並按需讀取相關 \`.md\` 檔案，不要一次載入整個資料夾。`;
  }
  if (item.kind === 'markdown') {
    const p = (item.meta && item.meta.resolvedPath) || item.source || '';
    const note = item.content ? `\n補充說明：${item.content}` : '';
    return `請參考本地 Markdown 文件（${item.title}）：\`${p}\`${note}`;
  }
  if (item.kind === 'url') {
    const note = item.content ? `\n補充說明：${item.content}` : '';
    return `請參考連結資源「${item.title}」：${item.source}${note}`;
  }
  return `請參考以下知識筆記「${item.title}」：\n${item.content || ''}`;
}

function formatPinnedPrompt(groupKey) {
  const st = getGroupState(groupKey);
  if (!st.pinnedIds.length) return '';
  const byId = new Map(st.items.map(it => [it.id, it]));
  const blocks = [];
  for (const id of st.pinnedIds) {
    const it = byId.get(id);
    if (!it) continue;
    blocks.push(formatTerminalPrompt(it));
  }
  if (!blocks.length) return '';
  if (blocks.length === 1) return blocks[0];
  return `以下是本次任務掛載的 ${blocks.length} 張參考知識卡：\n\n` + blocks.map((b, i) => `${i + 1}. ${b}`).join('\n\n');
}

function resetForTest() {
  db = { version: 1, items: [], pinnedByGroup: {}, linksByGroup: {} };
  save();
}

module.exports = {
  FILE,
  LIMITS,
  CARD_ID_RE,
  CARD_KINDS,
  rev: () => rev,
  reload: load,
  detectAndInspectInput,
  inspectFolder,
  inspectMarkdownFile,
  inspectUrl,
  addCard,
  updateCard,
  refreshCard,
  deleteCard,
  pinCard,
  unpinCard,
  linkCard,
  unlinkCard,
  removeLinksByTurns,
  getCard,
  getGlobalState,
  getGroupState,
  readDetail,
  formatTerminalPrompt,
  formatPinnedPrompt,
  resetForTest,
};
