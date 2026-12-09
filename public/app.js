'use strict';
const $ = (id) => document.getElementById(id);
const ico = (name, cls = '') => (window.Icons ? window.Icons.svg(name, cls) : '');

const NODE_W = 228;
const ROOT_W = 204;
const TREE_COL_GAP = 256;
const TREE_ROW_GAP = 28;
const MM_H_GAP = 56;
const MM_V_GAP = 14;
const MM_BRANCH_GAP = 10;
const MM_FORK_DROP = 32;
const BRANCH_PALETTE_LEN = 6;
const NARROW_MQ = window.matchMedia('(max-width: 1100px)');
const DARK_MQ = window.matchMedia('(prefers-color-scheme: dark)');
const currentTheme = () => (DARK_MQ.matches ? 'dark' : 'light');

const state = {
  groups: [], current: null, tree: null, es: null, selected: null,
  view: { x: 40, y: 30, k: 1 }, lastCurrentId: null,
  followLive: true, // 有新回合時自動捲過去；手動平移或縮放後暫停，按 ⌖ 或開啟終端機後恢復
  autoSelectLatest: false, // 切換對話後自動載入最新節點的內容（桌機模式）
  tagFilter: '',
  srcFilter: '', // '' | 'claude' | 'agy'
  groupMode: 'time', // 'time' | 'project'
  projFilter: '',
  statusFilter: '', // '' | 'live' | 'pinned' | 'branched' | 'annotated' | 'wsl'
  showArchived: false,
  sideCompact: false,
  batchMode: false,
  batchSelected: new Set(),
  collapsedSections: new Set(['time:older']),
  termLiveGroups: new Map(), // groupKey -> { busy }
  activeTerm: null, // 目前作用中的內嵌終端機分頁 meta { id, sessionId, groupKey, alive, busy }
  resumedTarget: null, // 點擊「接續／新分支」的目標 { groupKey, turnId, sessionId, termId, pending }
  termPreviews: new Map(), // key (termId | pending:from) -> { id, groupKey, parentTurnId, mode, sessionId, termId, baseChildren }
  lastProjOptSig: '',
  layout: 'mindmap', // 'mindmap'（橫向心智圖） | 'tree'（直向樹狀）
  collapsed: new Set(), // 摺疊子樹的節點 id
  minCards: new Set(), // 縮小為精簡膠囊的支線卡片節點 id（summary / artifact / diagram）
  lastNodes: [],
  renamingKey: null, // 正在左側行內改名的對話群組 key
  pendingNew: null, // 剛開新對話、尚未送出第一則提問前的霧面等待狀態 { termId, engine, cwd }
  pendingTabs: new Map(), // termId -> { termId, engine, cwd }
  lastGroupListSig: '',
  lastTreeVisualSig: '',
  lastMinCardsBtnSig: '',
  turnById: new Map(),
  groupsEtag: '',
  detailFloat: false,
  memOpen: false,
  memShowTrace: false,
  memEditingId: null,
  memHoverSynId: null,
  memSlotEditorMode: null, // 'create' | 'rename' | null
  memory: null, // 跨 session 共用暫存記憶狀態 { activeSlotId, slots, working, extracting, syntheses, synthesizing }
  pendingMemJump: null, // { groupKey, turnId } 跨對話跳轉來源節點
  lastMemHudSig: '',
  knowledge: null, // 知識卡狀態 { items, pinnedByGroup, pinnedIds }
  knowOpen: false,
  knowScope: 'canvas', // 'canvas' | 'global'
  selectedKnowledgeId: null,
  selectedKnowledgeRelFile: '',
  knowledgeBoxes: [], // 畫布上獨立知識卡座標 [{ id, x, y, w, h }]
  knowledgeFocus: { active: false, cardId: null, lastCardId: null, returnAnchor: null },
  knowHoverLink: null, // { cardId, turnId }
  knowEdgeJump: { key: null, side: null }, // 紀錄知識卡連線最近一次點擊跳躍方向，再點一次往返
  edgeJump: { key: null, originId: null, targetId: null }, // 紀錄節點連線最近一次點擊跳躍，再點一次跳回原節點
  knowNodeMenuTurnId: null,
  knowCycleByCard: new Map(), // cardId -> next index when cycling multiple referencing nodes
  lastKnowHudSig: '',
  lastKnowCanvasSig: '',
};

function setTreeData(tree) {
  state.tree = tree;
  state.turnById = new Map();
  if (tree && Array.isArray(tree.turns)) {
    for (const t of tree.turns) state.turnById.set(t.id, t);
  }
  if (tree && tree.memory) {
    state.memory = tree.memory;
  }
  if (tree && tree.knowledge) {
    state.knowledge = tree.knowledge;
  }
}
const findTurn = (id) => (id ? state.turnById.get(id) || null : null);

const elCanvas = $('canvas');
const elWorld = $('world');
const elNodes = $('nodes');
const elEdges = $('edges');
const elKnowEdges = $('knowEdges');
const elKnowledgeCards = $('knowledgeCards');
const elZoomReset = $('zoomResetBtn');
const nodeDomCache = new Map(); // id -> { el, innerSig, cls, title, style, w, h, x, y, layout }
let lastEdgeSig = '';

// ---------- 工具 ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const isNarrow = () => NARROW_MQ.matches;

function ago(ms, now = Date.now()) {
  const s = (now - ms) / 1000;
  if (s < 60) return '剛剛';
  if (s < 3600) return `${Math.floor(s / 60)} 分鐘前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小時前`;
  return `${Math.floor(s / 86400)} 天前`;
}
function shortAgo(ms, now = Date.now(), nowYear = 0) {
  if (!ms) return '';
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 60) return '剛剛';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d`;
  const d = new Date(ms);
  const yr = nowYear || new Date(now).getFullYear();
  const mdStr = `${d.getMonth() + 1}/${d.getDate()}`;
  return d.getFullYear() === yr ? mdStr : `${d.getFullYear()}/${mdStr}`;
}
const fmtTime = (iso) => iso ? new Date(iso).toLocaleString('zh-TW', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
const shortCwd = (cwd) => (cwd || '').replace(/^[A-Za-z]:\\Users\\[^\\]+/, '~').replace(/^\/Users\/[^/]+/, '~').replace(/\\/g, '/');
function projectInfo(g) {
  if (g && g._proj) return g._proj;
  const raw = (g && g.cwd) || '';
  if (!raw) return { key: '__none__', name: '未指定目錄', full: '' };
  const full = shortCwd(raw).replace(/\/+$/, '') || raw;
  const key = full.toLowerCase();
  const name = full === '~' ? '~' : (full.split('/').filter(Boolean).pop() || full);
  const info = { key, name, full };
  if (g) g._proj = info;
  return info;
}
const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* 無法儲存就算了 */ } },
};

// Markdown：用 marked（GFM）轉換，再用 DOMPurify 消毒。
if (window.DOMPurify) {
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') { node.setAttribute('target', '_blank'); node.setAttribute('rel', 'noopener noreferrer'); }
  });
}
const mdCache = new Map(); // raw -> sanitized html (LRU 200)
function md(src) {
  const s = String(src);
  if (mdCache.has(s)) {
    const hit = mdCache.get(s);
    mdCache.delete(s);
    mdCache.set(s, hit);
    return hit;
  }
  let html;
  if (window.marked && window.DOMPurify) {
    try { html = DOMPurify.sanitize(marked.parse(s, { gfm: true, breaks: true })); } catch { html = mdLite(s); }
  } else {
    html = mdLite(s);
  }
  mdCache.set(s, html);
  if (mdCache.size > 200) mdCache.delete(mdCache.keys().next().value);
  return html;
}

function mdLite(src) {
  const parts = String(src).split(/```[^\n]*\n?/);
  return parts.map((p, i) => {
    if (i % 2) return `<pre><code>${esc(p.replace(/\n$/, ''))}</code></pre>`;
    return p.split(/\n{2,}/).map(block => {
      let h = esc(block).replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
      const m = h.match(/^(#{1,4})\s+(.*)$/);
      if (m && !h.includes('\n')) return `<h${m[1].length + 1}>${m[2]}</h${m[1].length + 1}>`;
      h = h.replace(/^(#{1,4})\s+(.*)$/gm, '<b>$2</b>');
      return block.trim() ? `<p>${h.replace(/\n/g, '<br>')}</p>` : '';
    }).join('');
  }).join('');
}

let toastTimer;
function toast(msg, ms = 3500) {
  let el = document.querySelector('.toast');
  if (!el) { el = document.createElement('div'); el.className = 'toast'; el.setAttribute('role', 'status'); document.body.appendChild(el); }
  el.textContent = msg;
  el.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.style.display = 'none'; }, ms);
}

async function post(url, body) {
  let r;
  try {
    r = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Session-Mind': '1' }, body: JSON.stringify(body),
    });
  } catch {
    throw new Error('無法連線至本機伺服器（背景程序可能已停止，請重新執行 session-mind 或 npm start）');
  }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}
const groupUrl = (action) => `/api/group/${encodeURIComponent(state.current.key)}/${action}`;
function diagramUrl(id, mode = 'embed', { mtimeMs = 0, theme = '', bust = 0 } = {}) {
  if (!state.current) return 'about:blank';
  const qs = new URLSearchParams({ id, mode });
  if (mtimeMs) qs.set('v', String(Math.floor(mtimeMs)));
  if (theme) qs.set('theme', theme);
  if (bust) qs.set('r', String(bust));
  return `${groupUrl('diagram')}?${qs.toString()}`;
}
function artifactUrl(id, mode = 'embed', { mtimeMs = 0, bust = 0 } = {}) {
  if (!state.current) return 'about:blank';
  const qs = new URLSearchParams({ id, mode });
  if (mtimeMs) qs.set('v', String(Math.floor(mtimeMs)));
  if (bust) qs.set('r', String(bust));
  return `${groupUrl('artifact')}?${qs.toString()}`;
}

const MIN_CARDS_KEY = 'smind.minCards.v1';
const isSideCardKind = (kind) => kind === 'summary' || kind === 'synthesis' || kind === 'artifact' || kind === 'diagram';
function loadMinCards() {
  try {
    const raw = JSON.parse(store.get(MIN_CARDS_KEY, '[]'));
    if (Array.isArray(raw)) return new Set(raw.filter(x => typeof x === 'string' && x).slice(-400));
  } catch { /* ignore */ }
  return new Set();
}
function saveMinCards() {
  store.set(MIN_CARDS_KEY, JSON.stringify([...state.minCards].slice(-400)));
}
function toggleCardMinimized(id) {
  if (!id) return;
  if (state.minCards.has(id)) state.minCards.delete(id);
  else state.minCards.add(id);
  saveMinCards();
  state.lastTreeVisualSig = '';
  renderTree();
}
function syncMinCardsToolbarBtn() {
  const btn = $('toggleMinCardsBtn');
  if (!btn) return;
  let total = 0;
  let minCount = 0;
  if (state.tree && Array.isArray(state.tree.turns)) {
    for (const t of state.tree.turns) {
      if (!isSideCardKind(t.kind)) continue;
      total++;
      if (state.minCards.has(t.id)) minCount++;
    }
  }
  const mode = total === 0 ? 'empty' : (minCount === total ? 'allMin' : 'hasExpanded');
  if (mode === state.lastMinCardsBtnSig) return;
  state.lastMinCardsBtnSig = mode;
  btn.disabled = total === 0;
  if (total === 0) {
    btn.classList.remove('on');
    btn.setAttribute('aria-pressed', 'false');
    btn.innerHTML = `${ico('chevrons-down-up', 'ico-sm')}<span class="btn-txt">縮小卡片</span>`;
    return;
  }
  const allMin = mode === 'allMin';
  btn.classList.toggle('on', allMin);
  btn.setAttribute('aria-pressed', String(allMin));
  btn.innerHTML = allMin
    ? `${ico('chevrons-up-down', 'ico-sm')}<span class="btn-txt">展開卡片</span>`
    : `${ico('chevrons-down-up', 'ico-sm')}<span class="btn-txt">縮小卡片</span>`;
}

// ---------- 響應式側邊抽屜（窄螢幕覆蓋模式） ----------
const resizers = [];

function syncDrawerBackdrop() {
  const narrow = isNarrow();
  document.body.classList.toggle('narrow', narrow);
  const sideOpen = !$('side').classList.contains('hidden');
  const detailOpen = !$('detail').classList.contains('hidden');
  $('toggleSide').setAttribute('aria-expanded', String(sideOpen));
  $('drawerBackdrop').classList.toggle('hidden', !(narrow && (sideOpen || detailOpen)));
  if (narrow) {
    $('side').style.width = '';
    $('detail').style.width = '';
    $('detail').style.left = '';
    $('detail').style.top = '';
    $('detail').style.height = '';
    $('detail').classList.remove('floating');
  } else {
    for (const r of resizers) r.restore();
    if (typeof applyDetailFloat === 'function') applyDetailFloat({ fitTerm: false });
  }
}

function setSideOpen(open) {
  $('side').classList.toggle('hidden', !open);
  if (open && isNarrow()) {
    $('detail').classList.add('hidden');
  }
  syncDrawerBackdrop();
}

function closeAllDrawers() {
  if (!isNarrow()) return;
  $('side').classList.add('hidden');
  closeDetail();
  syncDrawerBackdrop();
}

$('toggleSide').addEventListener('click', () => {
  setSideOpen($('side').classList.contains('hidden'));
});
$('closeSide').addEventListener('click', () => setSideOpen(false));
$('drawerBackdrop').addEventListener('click', closeAllDrawers);

NARROW_MQ.addEventListener('change', (ev) => {
  if (ev.matches) {
    // 進入窄螢幕：收合側欄與詳情抽屜，把空間完整留給心智圖與終端機
    $('side').classList.add('hidden');
    $('detail').classList.add('hidden');
  } else {
    // 回到桌機寬螢幕：恢復左側對話清單
    $('side').classList.remove('hidden');
  }
  syncDrawerBackdrop();
});

// ---------- 排版模式切換（心智圖 / 樹狀） ----------
function setLayout(mode, { fit = true } = {}) {
  state.layout = mode === 'tree' ? 'tree' : 'mindmap';
  store.set('ct.layout', state.layout);
  $('canvas').dataset.layout = state.layout;
  for (const b of $('layoutSwitch').querySelectorAll('button[data-layout]')) {
    const on = b.dataset.layout === state.layout;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  }
  if (state.tree) {
    renderTree();
    if (fit) fitAll();
  }
}

$('layoutSwitch').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-layout]');
  if (b && b.dataset.layout !== state.layout) setLayout(b.dataset.layout, { fit: true });
});

// ---------- 群組清單（來源 / 時間與專案分組 / 釘選 / 封存 / 批次整理） ----------
function loadCollapsedSections() {
  const raw = store.get('ct.collapsedSections', null);
  if (raw === null) return new Set(['time:older']);
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? new Set(arr.map(String)) : new Set(['time:older']);
  } catch {
    return new Set(['time:older']);
  }
}

function saveCollapsedSections() {
  store.set('ct.collapsedSections', JSON.stringify([...state.collapsedSections]));
}

function getLiveState(g) {
  const t = state.termLiveGroups.get(g.key);
  return {
    live: !!(g.live || t),
    busy: !!(g.busy || (t && t.busy)),
  };
}

function setSrcFilter(src) {
  state.srcFilter = (src === 'claude' || src === 'agy') ? src : '';
  store.set('ct.srcFilter', state.srcFilter);
  for (const b of $('srcFilter').querySelectorAll('button[data-src]')) {
    const on = b.dataset.src === state.srcFilter;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  }
  renderGroupList();
}

function setGroupMode(mode) {
  state.groupMode = mode === 'project' ? 'project' : 'time';
  store.set('ct.groupMode', state.groupMode);
  for (const b of $('groupMode').querySelectorAll('button[data-group]')) {
    const on = b.dataset.group === state.groupMode;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  }
  renderGroupList(true);
}

function setSideCompact(compact) {
  state.sideCompact = !!compact;
  store.set('ct.sideCompact', state.sideCompact ? '1' : '0');
  $('side').classList.toggle('compact', state.sideCompact);
  const btn = $('densityBtn');
  if (btn) {
    btn.classList.toggle('on', state.sideCompact);
    btn.setAttribute('aria-pressed', String(state.sideCompact));
    btn.title = state.sideCompact ? '目前為緊湊單行（點擊切換為精簡雙行）' : '切換精簡雙行／緊湊單行顯示';
  }
  renderGroupList(true);
}

function setShowArchived(show) {
  state.showArchived = !!show;
  state.batchSelected.clear();
  $('archiveBanner').classList.toggle('hidden', !state.showArchived);
  const btn = $('toggleArchiveBtn');
  if (btn) {
    btn.classList.toggle('on', state.showArchived);
    btn.setAttribute('aria-pressed', String(state.showArchived));
  }
  renderGroupList(true);
}

function setBatchMode(on) {
  state.batchMode = !!on;
  if (!state.batchMode) state.batchSelected.clear();
  $('side').classList.toggle('batch-mode', state.batchMode);
  $('batchBar').classList.toggle('hidden', !state.batchMode);
  const btn = $('batchModeBtn');
  if (btn) {
    btn.classList.toggle('on', state.batchMode);
    btn.setAttribute('aria-pressed', String(state.batchMode));
  }
  renderGroupList(true);
}

$('srcFilter').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-src]');
  if (b) setSrcFilter(b.dataset.src);
});
$('groupMode').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-group]');
  if (b) setGroupMode(b.dataset.group);
});
$('densityBtn').addEventListener('click', () => setSideCompact(!state.sideCompact));
$('batchModeBtn').addEventListener('click', () => setBatchMode(!state.batchMode));
$('batchDoneBtn').addEventListener('click', () => setBatchMode(false));
$('toggleArchiveBtn').addEventListener('click', () => setShowArchived(!state.showArchived));
$('archiveBackBtn').addEventListener('click', () => setShowArchived(false));
$('projFilter').addEventListener('change', (e) => {
  state.projFilter = e.target.value || '';
  store.set('ct.projFilter', state.projFilter);
  renderGroupList(true);
});
$('statusFilter').addEventListener('change', (e) => {
  state.statusFilter = e.target.value || '';
  renderGroupList(true);
});

async function loadGroups({ force = false } = {}) {
  try {
    const headers = (!force && state.groupsEtag) ? { 'If-None-Match': state.groupsEtag } : {};
    const r = await fetch('/api/groups', { cache: 'no-store', headers });
    if (r.status === 304) return;
    if (!r.ok) return;
    state.groupsEtag = r.headers.get('etag') || '';
    const groups = await r.json();
    for (const g of groups) {
      const p = projectInfo(g);
      const src = g.source || 'claude';
      g._hay = `${g.title} ${g.cwd || ''} ${p.name} ${p.full} ${src} ${g.wslDistro || ''}`.toLowerCase();
    }
    state.groups = groups;
  } catch { return; }
  renderGroupList();
}

function syncProjectFilterOptions(pool) {
  const sel = $('projFilter');
  if (!sel) return;
  const map = new Map();
  for (const g of pool) {
    const p = projectInfo(g);
    const cur = map.get(p.key);
    if (!cur) map.set(p.key, { ...p, count: 1, mtime: g.mtime || 0 });
    else { cur.count++; cur.mtime = Math.max(cur.mtime, g.mtime || 0); }
  }
  const items = [...map.values()].sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
  if (state.projFilter && pool.length > 0 && !map.has(state.projFilter)) {
    state.projFilter = '';
    store.set('ct.projFilter', '');
  }
  const sig = state.projFilter + '|' + items.map(p => `${p.key}:${p.count}`).join('|');
  if (sig === state.lastProjOptSig) return;
  state.lastProjOptSig = sig;
  sel.innerHTML = '<option value="">專案：全部</option>' + items.map(p =>
    `<option value="${esc(p.key)}" title="${esc(p.full || p.name)}">${esc(p.name)} (${p.count})</option>`
  ).join('');
  sel.value = state.projFilter;
}

function filteredGroups() {
  const q = $('filter').value.trim().toLowerCase();
  return state.groups.filter(g => {
    if (!!g.archived !== state.showArchived) return false;
    const src = g.source || 'claude';
    if (state.srcFilter && src !== state.srcFilter) return false;
    const p = projectInfo(g);
    if (state.projFilter && p.key !== state.projFilter) return false;
    if (state.statusFilter) {
      const { live } = getLiveState(g);
      if (state.statusFilter === 'live' && !live) return false;
      if (state.statusFilter === 'pinned' && !g.pinned) return false;
      if (state.statusFilter === 'branched' && !(g.sessions && g.sessions.length > 1)) return false;
      if (state.statusFilter === 'annotated' && !g.hasAnnotations) return false;
      if (state.statusFilter === 'wsl' && !g.wslDistro) return false;
    }
    if (q) {
      const hay = g._hay || `${g.title} ${g.cwd || ''} ${p.name} ${p.full} ${src} ${g.wslDistro || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function getTodayStartMs(now) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function timeBucket(mtime, todayStart) {
  const day = 86_400_000;
  if (mtime >= todayStart) return { id: 'time:today', label: '今天' };
  if (mtime >= todayStart - day) return { id: 'time:yesterday', label: '昨天' };
  if (mtime >= todayStart - 7 * day) return { id: 'time:week', label: '近 7 天' };
  if (mtime >= todayStart - 30 * day) return { id: 'time:month', label: '近 30 天' };
  return { id: 'time:older', label: '更早' };
}

function buildGroupSections(list) {
  const sections = [];
  const rest = [];
  if (!state.showArchived) {
    const liveItems = [];
    const pinnedItems = [];
    for (const g of list) {
      if (getLiveState(g).live) liveItems.push(g);
      else if (g.pinned) pinnedItems.push(g);
      else rest.push(g);
    }
    if (liveItems.length) sections.push({ id: 'sec:live', label: '進行中', kind: 'live', items: liveItems });
    if (pinnedItems.length) sections.push({ id: 'sec:pinned', label: '已釘選', kind: 'pinned', items: pinnedItems });
  } else {
    rest.push(...list);
  }

  if (state.groupMode === 'project') {
    const byProj = new Map();
    for (const g of rest) {
      const p = projectInfo(g);
      let sec = byProj.get(p.key);
      if (!sec) {
        sec = { id: `proj:${p.key}`, label: p.name, tip: p.full || p.name, kind: 'project', maxMtime: 0, items: [] };
        byProj.set(p.key, sec);
      }
      sec.items.push(g);
      sec.maxMtime = Math.max(sec.maxMtime, g.mtime || 0);
    }
    const projSecs = [...byProj.values()].sort((a, b) => b.maxMtime - a.maxMtime || a.label.localeCompare(b.label));
    sections.push(...projSecs);
  } else {
    const todayStart = getTodayStartMs(Date.now());
    const order = ['time:today', 'time:yesterday', 'time:week', 'time:month', 'time:older'];
    const buckets = new Map();
    for (const g of rest) {
      const b = timeBucket(g.mtime || 0, todayStart);
      if (!buckets.has(b.id)) buckets.set(b.id, { id: b.id, label: b.label, kind: 'time', items: [] });
      buckets.get(b.id).items.push(g);
    }
    for (const id of order) {
      const sec = buckets.get(id);
      if (sec && sec.items.length) sections.push(sec);
    }
  }
  return sections;
}

function updateBatchBar(visibleList) {
  if (!state.batchMode) return;
  const visibleKeys = new Set(visibleList.map(g => g.key));
  for (const k of [...state.batchSelected]) {
    if (!visibleKeys.has(k)) state.batchSelected.delete(k);
  }
  const n = state.batchSelected.size;
  $('batchCount').textContent = `已選 ${n}`;
  const allChk = $('batchSelectAll');
  allChk.checked = visibleList.length > 0 && n === visibleList.length;
  allChk.indeterminate = n > 0 && n < visibleList.length;
  const pinBtn = $('batchPinBtn');
  const arcBtn = $('batchArchiveBtn');
  pinBtn.classList.toggle('hidden', state.showArchived);
  pinBtn.disabled = n === 0;
  arcBtn.disabled = n === 0;
  arcBtn.textContent = state.showArchived ? '取消封存' : '封存';
}

function renderGroupList(force = false) {
  // 統計數目：來源頁籤以目前視圖（一般或已封存）為準，底部顯示已封存總數
  let archivedTotal = 0;
  const counts = { '': 0, claude: 0, agy: 0 };
  const poolForProj = [];
  for (const g of state.groups) {
    if (g.archived) archivedTotal++;
    if (!!g.archived !== state.showArchived) continue;
    const src = g.source === 'agy' ? 'agy' : 'claude';
    counts['']++;
    counts[src]++;
    if (!state.srcFilter || src === state.srcFilter) poolForProj.push(g);
  }
  for (const el of $('srcFilter').querySelectorAll('[data-cnt]')) {
    const n = counts[el.dataset.cnt] || 0;
    el.textContent = n ? String(n) : '';
  }
  $('archivedCount').textContent = String(archivedTotal);
  syncProjectFilterOptions(poolForProj);

  // 正在行內改名時不重繪列表，避免中斷輸入游標
  if (state.renamingKey) return;
  const list = filteredGroups();
  updateBatchBar(list);

  const curKey = state.pendingNew ? '' : (state.current ? state.current.key : '');
  const forceExpand = !!($('filter').value.trim() || state.projFilter || state.statusFilter || state.showArchived);
  const collapsedSig = [...state.collapsedSections].sort().join(',');
  const batchSig = state.batchMode ? ('B:' + [...state.batchSelected].sort().join(',')) : '';
  const sig = [
    curKey, state.srcFilter, state.groupMode, state.projFilter, state.statusFilter,
    state.showArchived ? 1 : 0, state.sideCompact ? 1 : 0, forceExpand ? 1 : 0,
    collapsedSig, batchSig, $('filter').value,
    list.map(g => {
      const lv = getLiveState(g);
      return `${g.key}:${g.source}:${g.title}:${g.sessions.length}:${Math.floor((g.mtime || 0) / 60000)}:${g.pinned ? 1 : 0}${g.archived ? 1 : 0}${lv.live ? 1 : 0}${lv.busy ? 1 : 0}${g.hasAnnotations ? 1 : 0}:${g.wslDistro || ''}`;
    }).join('\n'),
  ].join('|');
  if (!force && sig === state.lastGroupListSig) return;
  state.lastGroupListSig = sig;

  if (!list.length) {
    const emptyMsg = state.showArchived
      ? '目前沒有已封存的對話'
      : (state.groups.some(g => g.archived) && !$('filter').value.trim() && !state.projFilter && !state.statusFilter
        ? '目前沒有進行中或一般對話（可至下方檢視已封存）'
        : '沒有符合條件的對話');
    $('sessList').innerHTML = `<div class="muted empty-list">${esc(emptyMsg)}</div>`;
    return;
  }

  const sections = buildGroupSections(list);
  // 若所有分組都在使用者摺疊清單內（例如所有對話都超過 30 天），自動展開包含目前對話的那一組或第一組，避免畫面看似空白
  let autoExpandedId = '';
  if (!forceExpand && sections.length && sections.every(sec => state.collapsedSections.has(sec.id))) {
    const hit = curKey && sections.find(sec => sec.items.some(g => g.key === curKey));
    autoExpandedId = (hit || sections[0]).id;
  }

  const now = Date.now();
  const nowYear = new Date(now).getFullYear();
  const editIco = ico('pencil', 'ico-xs');
  const pinIco = ico('pin', 'ico-xs');
  const pinOffIco = ico('pin-off', 'ico-xs');
  const arcIco = ico('archive', 'ico-xs');
  const unarcIco = ico('archive-restore', 'ico-xs');
  const branchIco = ico('git-branch', 'ico-xs');
  const folderIco = ico('folder', 'ico-xs');
  const tagIco = ico('tag', 'ico-xs');
  const chevDown = ico('chevron-down', 'ico-xs');
  const chevRight = ico('chevron-right', 'ico-xs');

  $('sessList').innerHTML = sections.map(sec => {
    const isCollapsed = !forceExpand && sec.id !== autoExpandedId && state.collapsedSections.has(sec.id);
    const secIco = sec.kind === 'live'
      ? '<span class="sec-dot live" aria-hidden="true"></span>'
      : sec.kind === 'pinned'
        ? pinIco
        : sec.kind === 'project'
          ? folderIco
          : '';
    const itemsHtml = isCollapsed ? '' : `<ul class="sess-ul">${sec.items.map(g => {
      const src = g.source === 'agy' ? 'agy' : 'claude';
      const srcBase = src === 'agy' ? 'Antigravity (agy)' : 'Claude Code';
      const srcName = g.wslDistro ? `${srcBase} (WSL: ${g.wslDistro})` : srcBase;
      const p = projectInfo(g);
      const lv = getLiveState(g);
      const tipParts = [g.title, srcName];
      if (lv.live) tipParts.push(lv.busy ? '執行中' : '終端機開啟中');
      if (g.pinned) tipParts.push('已釘選');
      if (p.full) tipParts.push(p.full);
      if (g.sessions.length > 1) tipParts.push(`${g.sessions.length} 分支`);
      tipParts.push(ago(g.mtime, now));

      const dotCls = `src-dot ${src}${lv.live ? ' live' : ''}${lv.busy ? ' busy' : ''}`;
      const isChecked = state.batchMode && state.batchSelected.has(g.key);
      const liCls = [
        'sess-item',
        curKey === g.key ? 'sel' : '',
        g.pinned ? 'is-pinned' : '',
        lv.live ? 'is-live' : '',
        isChecked ? 'is-checked' : '',
      ].filter(Boolean).join(' ');

      const chkHtml = state.batchMode
        ? `<input type="checkbox" class="batch-chk" data-batch="${esc(g.key)}" aria-label="選取 ${esc(g.title)}" ${isChecked ? 'checked' : ''}>`
        : '';

      const pinMark = (g.pinned && !state.batchMode)
        ? `<span class="pin-mark" aria-hidden="true">${pinIco}</span>`
        : '';

      const actionsHtml = state.batchMode ? '' : `<div class="row-acts">
        ${!state.showArchived ? `<button type="button" class="row-act${g.pinned ? ' on' : ''}" data-pin="${esc(g.key)}" aria-label="${g.pinned ? '取消釘選' : '釘選'} ${esc(g.title)}" title="${g.pinned ? '取消釘選' : '釘選至上方'}">${g.pinned ? pinOffIco : pinIco}</button>` : ''}
        <button type="button" class="row-act rename-btn" data-rename="${esc(g.key)}" aria-label="重新命名 ${esc(g.title)}" title="重新命名（原生同步）">${editIco}</button>
        <button type="button" class="row-act" data-archive="${esc(g.key)}" aria-label="${g.archived ? '取消封存' : '封存'} ${esc(g.title)}" title="${g.archived ? '取消封存（還原至清單）' : '封存（隱藏舊對話）'}">${g.archived ? unarcIco : arcIco}</button>
      </div>`;

      const timeStr = shortAgo(g.mtime, now, nowYear);
      const compactTime = state.sideCompact ? `<span class="row-time-inline">${esc(timeStr)}</span>` : '';

      // 次行資訊列（緊湊模式下隱藏）
      const metaBits = [];
      if (state.groupMode !== 'project' && p.full) {
        metaBits.push(`<span class="meta-proj" title="${esc(p.full)}">${folderIco}<span>${esc(p.name)}</span></span>`);
      }
      if (g.sessions.length > 1) {
        metaBits.push(`<span class="meta-branch" title="${g.sessions.length} 個分支">${branchIco}<span>${g.sessions.length}</span></span>`);
      }
      if (g.wslDistro) {
        metaBits.push(`<span class="meta-wsl" title="WSL: ${esc(g.wslDistro)}">WSL</span>`);
      }
      if (g.hasAnnotations) {
        metaBits.push(`<span class="meta-ann" title="包含節點標註">${tagIco}</span>`);
      }
      const metaRow = state.sideCompact ? '' : `<div class="row-meta">
        <div class="meta-left">${metaBits.join('') || `<span class="meta-src">${esc(src === 'agy' ? 'agy' : 'Claude')}</span>`}</div>
        <span class="meta-time">${esc(timeStr)}</span>
      </div>`;

      return `<li data-key="${esc(g.key)}" class="${liCls}" title="${esc(tipParts.join(' · '))}">
        <div class="row-t">
          ${chkHtml}
          <span class="${dotCls}" aria-hidden="true"></span>
          <span class="t">${esc(g.title)}</span>
          ${pinMark}
          ${compactTime}
          ${actionsHtml}
        </div>
        ${metaRow}
      </li>`;
    }).join('')}</ul>`;

    return `<section class="sess-group${isCollapsed ? ' collapsed' : ''}" data-sec="${esc(sec.id)}">
      <button type="button" class="sess-group-head" data-toggle-sec="${esc(sec.id)}" aria-expanded="${String(!isCollapsed)}" title="${esc(sec.tip || sec.label)}">
        <span class="sec-chev" aria-hidden="true">${isCollapsed ? chevRight : chevDown}</span>
        ${secIco}
        <span class="sec-label">${esc(sec.label)}</span>
        <span class="sec-cnt">${sec.items.length}</span>
      </button>
      ${itemsHtml}
    </section>`;
  }).join('');
}

async function togglePinGroup(key) {
  const g = state.groups.find(x => x.key === key);
  if (!g) return;
  const next = !g.pinned;
  const prevPinned = g.pinned;
  const prevArchived = g.archived;
  g.pinned = next;
  if (next) g.archived = false;
  renderGroupList(true);
  try {
    await post(`/api/group/${encodeURIComponent(key)}/meta`, { pinned: next });
    state.groupsEtag = '';
    toast(next ? `已釘選「${g.title}」` : `已取消釘選「${g.title}」`, 2200);
  } catch (err) {
    g.pinned = prevPinned;
    g.archived = prevArchived;
    renderGroupList(true);
    toast('更新釘選失敗：' + err.message, 4500);
  }
}

async function toggleArchiveGroup(key) {
  const g = state.groups.find(x => x.key === key);
  if (!g) return;
  const next = !g.archived;
  const prevArchived = g.archived;
  const prevPinned = g.pinned;
  g.archived = next;
  if (next) g.pinned = false;
  renderGroupList(true);
  try {
    await post(`/api/group/${encodeURIComponent(key)}/meta`, { archived: next });
    state.groupsEtag = '';
    toast(next ? `已封存「${g.title}」（可在左下「已封存」還原）` : `已還原「${g.title}」`, 2800);
  } catch (err) {
    g.archived = prevArchived;
    g.pinned = prevPinned;
    renderGroupList(true);
    toast('更新封存狀態失敗：' + err.message, 4500);
  }
}

async function applyBatchPatch(patch, doneLabel) {
  const keys = [...state.batchSelected];
  if (!keys.length) return;
  try {
    await post('/api/groups/batch', { keys, ...patch });
    for (const k of keys) {
      const g = state.groups.find(x => x.key === k);
      if (!g) continue;
      if (typeof patch.pinned === 'boolean') {
        g.pinned = patch.pinned;
        if (patch.pinned) g.archived = false;
      }
      if (typeof patch.archived === 'boolean') {
        g.archived = patch.archived;
        if (patch.archived) g.pinned = false;
      }
    }
    state.batchSelected.clear();
    state.groupsEtag = '';
    renderGroupList(true);
    toast(`${doneLabel} ${keys.length} 個對話`, 2600);
  } catch (err) {
    toast('批次操作失敗：' + err.message, 5000);
  }
}

$('batchSelectAll').addEventListener('change', (e) => {
  const list = filteredGroups();
  if (e.target.checked) {
    for (const g of list) state.batchSelected.add(g.key);
  } else {
    state.batchSelected.clear();
  }
  renderGroupList(true);
});
$('batchPinBtn').addEventListener('click', () => applyBatchPatch({ pinned: true }, '已釘選'));
$('batchArchiveBtn').addEventListener('click', () => {
  const next = !state.showArchived;
  applyBatchPatch({ archived: next }, next ? '已封存' : '已還原');
});

function startRenameGroup(key) {
  const g = state.groups.find(x => x.key === key);
  const li = $('sessList').querySelector(`li[data-key="${CSS.escape(key)}"]`);
  if (!g || !li) return;
  if (state.renamingKey) return;
  state.renamingKey = key;

  const row = li.querySelector('.row-t');
  const origTitle = g.title;
  const src = g.source === 'agy' ? 'agy' : 'claude';
  row.innerHTML = `<span class="src-dot ${src}" aria-hidden="true"></span><input type="text" class="rename-input" aria-label="編輯對話標題" maxlength="200" spellcheck="false">`;
  const input = row.querySelector('input');
  input.value = origTitle;
  input.focus();
  input.select();

  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const next = input.value.replace(/[\r\n]+/g, ' ').trim();
    state.renamingKey = null;
    if (!save || !next || next === origTitle) {
      renderGroupList(true);
      return;
    }
    try {
      const res = await post(`/api/group/${encodeURIComponent(key)}/rename`, { title: next });
      g.title = res.title || next;
      const p = projectInfo(g);
      g._hay = `${g.title} ${g.cwd || ''} ${p.name} ${p.full} ${g.source || 'claude'} ${g.wslDistro || ''}`.toLowerCase();
      if (state.current && state.current.key === key) {
        state.current.title = g.title;
        $('sessTitle').textContent = g.title;
        if (state.tree) {
          state.tree.title = g.title;
          const rootTurn = state.tree.turns && state.tree.turns.find(t => t.id === 'root');
          if (rootTurn) rootTurn.text = g.title;
          renderTree();
        }
      }
      renderGroupList(true);
      toast(`已原生更新標題：「${g.title}」`, 2600);
    } catch (err) {
      renderGroupList(true);
      toast('改名失敗：' + err.message, 5000);
    }
  };

  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('click', (e) => e.stopPropagation());
}

$('sessList').addEventListener('click', (e) => {
  if (e.target.closest('.rename-input')) return;
  const secBtn = e.target.closest('[data-toggle-sec]');
  if (secBtn) {
    const sid = secBtn.dataset.toggleSec;
    if (state.collapsedSections.has(sid)) state.collapsedSections.delete(sid);
    else state.collapsedSections.add(sid);
    saveCollapsedSections();
    renderGroupList(true);
    return;
  }
  const pinBtn = e.target.closest('[data-pin]');
  if (pinBtn) {
    e.stopPropagation();
    togglePinGroup(pinBtn.dataset.pin);
    return;
  }
  const arcBtn = e.target.closest('[data-archive]');
  if (arcBtn) {
    e.stopPropagation();
    toggleArchiveGroup(arcBtn.dataset.archive);
    return;
  }
  const renameBtn = e.target.closest('[data-rename]');
  if (renameBtn) {
    e.stopPropagation();
    startRenameGroup(renameBtn.dataset.rename);
    return;
  }
  const li = e.target.closest('li[data-key]');
  if (!li) return;
  const key = li.dataset.key;
  if (state.batchMode) {
    if (state.batchSelected.has(key)) state.batchSelected.delete(key);
    else state.batchSelected.add(key);
    renderGroupList(true);
    return;
  }
  const g = state.groups.find(x => x.key === key);
  if (!g) return;
  openGroup(g);
  if (isNarrow()) setSideOpen(false);
});
$('sessList').addEventListener('dblclick', (e) => {
  if (state.batchMode) return;
  const li = e.target.closest('li[data-key]');
  if (li && !e.target.closest('.rename-input') && !e.target.closest('.row-acts')) {
    e.stopPropagation();
    startRenameGroup(li.dataset.key);
  }
});
let filterTimer = null;
$('filter').addEventListener('input', () => {
  clearTimeout(filterTimer);
  if (!$('filter').value) { renderGroupList(); return; }
  filterTimer = setTimeout(() => renderGroupList(), 120);
});

function syncHeaderFromCurrent() {
  if (state.tree) {
    $('sessTitle').textContent = state.tree.title;
    const srcBase = state.tree.source === 'agy' ? 'Antigravity (agy)' : 'Claude Code';
    const wslDistro = state.tree.wslDistro || (state.current && state.current.wslDistro) || '';
    const srcName = wslDistro ? `${srcBase} (WSL: ${wslDistro})` : srcBase;
    const n = state.tree.sessions.length;
    const sub = [srcName, shortCwd(state.tree.cwd || (state.current && state.current.cwd)), n > 1 ? `${n} 個 session` : ''].filter(Boolean).join(' · ');
    $('sessSub').textContent = sub;
  } else if (state.current) {
    $('sessTitle').textContent = state.current.title;
    const initBase = state.current.source === 'agy' ? 'Antigravity (agy)' : 'Claude Code';
    const initSrc = state.current.wslDistro ? `${initBase} (WSL: ${state.current.wslDistro})` : initBase;
    $('sessSub').textContent = [initSrc, shortCwd(state.current.cwd)].filter(Boolean).join(' · ');
  } else {
    $('sessTitle').textContent = 'Session Mind';
    $('sessSub').textContent = '';
  }
}

function normalizeNewEngine(eng) {
  return (eng === 'agy' || eng === 'shell') ? eng : 'claude';
}

function engineDisplayName(eng) {
  if (eng === 'agy') return 'Antigravity (agy)';
  if (eng === 'shell') return '單純 CLI';
  return 'Claude Code';
}

function enterPendingNew({ termId, engine, cwd, dismissed = false }) {
  const norm = normalizeNewEngine(engine);
  const existing = termId ? state.pendingTabs.get(termId) : null;
  const info = existing
    ? Object.assign(existing, { engine: norm, cwd: cwd || existing.cwd || '' })
    : { termId, engine: norm, cwd: cwd || '', dismissed: !!dismissed };
  if (termId) state.pendingTabs.set(termId, info);
  state.pendingNew = info;
  closeDetail();
  const isShell = info.engine === 'shell';
  const engName = engineDisplayName(info.engine);
  $('sessTitle').textContent = isShell ? '單純 CLI' : '新對話';
  $('sessSub').textContent = [engName, shortCwd(info.cwd)].filter(Boolean).join(' · ');
  $('exportJsonBtn').disabled = true;
  const badge = $('nsoBadge');
  badge.textContent = engName;
  badge.classList.toggle('agy', info.engine === 'agy');
  badge.classList.toggle('shell', isShell);
  $('nsoTitle').textContent = isShell ? '終端機已就緒' : '新對話已就緒';
  $('nsoDesc').textContent = isShell
    ? '可在下方終端機自由執行指令；若手動啟動 claude 或 agy 並送出提問，畫布會自動同步心智圖。'
    : '請在下方終端機輸入第一則提問，送出後畫布會自動更新並繪製心智圖。';
  $('nsoCwd').textContent = shortCwd(info.cwd) || '~';
  $('nsoBackBtn').classList.toggle('hidden', !state.current);
  $('newSessionOverlay').classList.remove('hidden');
  renderGroupList(true);
}

function clearPendingNew({ restoreHeader = false } = {}) {
  if (!state.pendingNew) return;
  state.pendingNew = null;
  $('newSessionOverlay').classList.add('hidden');
  $('exportJsonBtn').disabled = !state.current;
  if (restoreHeader) syncHeaderFromCurrent();
  renderGroupList(true);
}

function disconnectGroupStream() {
  if (state.es) {
    state.es.close();
    state.es = null;
  }
}

function connectGroupStream() {
  disconnectGroupStream();
  if (!state.current || document.hidden) return;
  const es = new EventSource(groupUrl('stream'));
  state.es = es;
  es.addEventListener('tree', (ev) => {
    setTreeData(JSON.parse(ev.data));
    if (!state.pendingNew) syncHeaderFromCurrent();
    renderTree();
    renderMemoryHud();
    renderKnowledgeHud();
    renderTermContextBar();
    if (state.pendingMemJump && state.current && state.pendingMemJump.groupKey === state.current.key) {
      const targetTid = state.pendingMemJump.turnId;
      state.pendingMemJump = null;
      if (targetTid) {
        const node = state.lastNodes.find(n => n.id === targetTid);
        if (node) focusNode(node);
        if (findTurn(targetTid)) selectTurn(targetTid);
      }
    }
    if (state.selected && !state.pendingNew) refreshDetailIfLive();
  });
  es.onopen = () => $('live').classList.add('on');
  es.onerror = () => $('live').classList.remove('on');
}

function openGroup(g, { autoTerm = true } = {}) {
  disconnectGroupStream();
  clearPendingNew({ restoreHeader: false });
  state.current = g;
  $('exportJsonBtn').disabled = false;
  setTreeData(null);
  state.selected = null;
  state.lastCurrentId = null;
  state.lastTreeVisualSig = '';
  state.memEditingId = null;
  state.memHoverSynId = null;
  state.lastMemHudSig = '';
  state.selectedKnowledgeId = null;
  state.selectedKnowledgeRelFile = '';
  state.knowledgeFocus = { active: false, cardId: null, lastCardId: null, returnAnchor: null };
  state.knowledgeBoxes = [];
  state.knowHoverLink = null;
  state.knowEdgeJump = { key: null, side: null };
  state.edgeJump = { key: null, originId: null, targetId: null };
  state.knowNodeMenuTurnId = null;
  state.knowCycleByCard.clear();
  state.lastKnowHudSig = '';
  state.lastKnowCanvasSig = '';
  if (elKnowledgeCards) elKnowledgeCards.innerHTML = '';
  if (elKnowEdges) elKnowEdges.innerHTML = '';
  closeKnowNodeMenu();
  hideSelMemPopup();
  closeMemTargetMenu();
  renderMemoryHud();
  renderKnowledgeHud();
  renderTermContextBar();
  lastEdgeSig = '';
  nodeDomCache.clear();
  elNodes.innerHTML = '';
  elEdges.innerHTML = '';
  state.collapsed.clear();
  state.followLive = true;
  state.autoSelectLatest = !isNarrow();
  closeDetail();
  history.replaceState(null, '', '#' + g.key);
  renderGroupList();
  // 只切換到該對話已存在的終端機分頁，不在瀏覽歷史時自動啟動新 CLI 子程序，避免記憶體累積
  if (autoTerm && window.TermPanel) window.TermPanel.focusByGroup(g.key, { focus: false });
  $('sessTitle').textContent = g.title;
  const initBase = g.source === 'agy' ? 'Antigravity (agy)' : 'Claude Code';
  const initSrc = g.wslDistro ? `${initBase} (WSL: ${g.wslDistro})` : initBase;
  $('sessSub').textContent = [initSrc, shortCwd(g.cwd)].filter(Boolean).join(' · ');
  connectGroupStream();
}

// ---------- 建立樹結構、分支語意著色與子樹摺疊 ----------
function buildHierarchy(turns) {
  const byId = new Map(turns.map(t => [t.id, { ...t, children: [] }]));
  let root = null;
  for (const n of byId.values()) {
    const p = n.parent && byId.get(n.parent);
    if (p) p.children.push(n);
    else if (!root || n.id === 'root') root = n;
  }
  const branchRank = (node) => {
    if (node.kind === 'synthesis') return 1;
    if (node.kind === 'summary') return 2;
    if (node.kind === 'subagent') return 3;
    if (node.kind === 'artifact') return 4;
    if (node.kind === 'diagram') return 5;
    return 0;
  };
  for (const n of byId.values()) {
    // 依時間與原始主線優先排序：原始對話維持筆直主幹，明確分岔（forkedBranch）與後續分支排在下方，支線卡片並列展開
    n.children.sort((a, b) =>
      (branchRank(a) - branchRank(b)) ||
      ((a.forkedBranch ? 1 : 0) - (b.forkedBranch ? 1 : 0)) ||
      String(a.ts || '').localeCompare(String(b.ts || ''))
    );
  }

  // 統計每棵子樹底下的總節點數（供摺疊膠囊顯示 +N）
  function countDesc(n) {
    let total = 0;
    for (const c of n.children) total += 1 + countDesc(c);
    n.descCount = total;
    n.branches = n.children.length;
    return total;
  }

  // 分支語意色帶與分支起點標記：
  // 1) 明確從節點開出的「新分支」（forkedBranch）即使是目前唯一子節點，也視為獨立分支並配發新色帶
  // 2) 同父節點有多條對話路線時，原主線（第 1 條非 forkedBranch）繼承父色，其餘各分支依序配發不同色帶 (1..5)
  // 3) 產出任何分支的父節點標記為 isBranchRoot，並記錄對應子分支色帶以視覺呼應
  let nextColor = 1;
  function assignMeta(n, depth, colorIdx, isBranchStart = false, branchIndex = 0) {
    n.depth = depth;
    n.branchColor = colorIdx;
    n.isBranchStart = isBranchStart;
    n.branchIndex = branchIndex;
    n.isCollapsed = n.children.length > 0 && state.collapsed.has(n.id);
    n.visChildren = n.isCollapsed ? [] : n.children;
    const convChildren = n.children.filter(c => branchRank(c) === 0);
    let branchSeq = 0;
    const childBranchColors = [];
    for (let i = 0; i < n.children.length; i++) {
      const c = n.children[i];
      const isConv = branchRank(c) === 0;
      const convPos = isConv ? convChildren.indexOf(c) : -1;
      const startsBranch = isConv && (Boolean(c.forkedBranch) || convPos > 0);
      let childColor = colorIdx;
      let bIdx = 0;
      if (startsBranch) {
        childColor = ((nextColor - 1) % (BRANCH_PALETTE_LEN - 1)) + 1;
        nextColor++;
        if (childColor === colorIdx) {
          childColor = ((nextColor - 1) % (BRANCH_PALETTE_LEN - 1)) + 1;
          nextColor++;
        }
        branchSeq++;
        bIdx = branchSeq;
        childBranchColors.push(childColor);
      }
      assignMeta(c, depth + 1, childColor, startsBranch, bIdx);
    }
    n.isBranchRoot = childBranchColors.length > 0;
    n.branchChildColors = childBranchColors;
  }

  const visible = [];
  function collectVisible(n) {
    visible.push(n);
    for (const c of n.visChildren) collectVisible(c);
  }

  if (root) {
    countDesc(root);
    assignMeta(root, 0, 0);
    collectVisible(root);
  }
  return { root, nodes: visible, byId };
}

// 水平心智圖排版（Tidy Tree：父節點自動垂直置中於所有子樹範圍）
function layoutMindmap(root, nodes) {
  if (!root) return;
  const depthMaxW = new Map();
  let maxDepth = 0;
  for (const n of nodes) {
    if (n.depth > maxDepth) maxDepth = n.depth;
    const prev = depthMaxW.get(n.depth) || (n.depth === 0 ? ROOT_W : NODE_W);
    if (n.w > prev) depthMaxW.set(n.depth, n.w);
  }
  const depthX = new Map();
  let curX = 0;
  for (let d = 0; d <= maxDepth; d++) {
    depthX.set(d, curX);
    curX += (depthMaxW.get(d) || (d === 0 ? ROOT_W : NODE_W)) + MM_H_GAP;
  }

  function measureSubtree(n) {
    if (!n.visChildren.length) {
      n.subH = n.h;
      return n.subH;
    }
    let sum = 0;
    for (let i = 0; i < n.visChildren.length; i++) {
      const ch = measureSubtree(n.visChildren[i]);
      sum += ch;
      if (i > 0) sum += MM_V_GAP + (n.visChildren.length > 1 ? MM_BRANCH_GAP : 0);
    }
    const singleBranchDrop = (n.visChildren.length === 1 && n.visChildren[0].isBranchStart) ? MM_FORK_DROP : 0;
    n.subH = Math.max(n.h, sum + singleBranchDrop);
    return n.subH;
  }

  function place(n, topY) {
    n.x = depthX.get(n.depth) || 0;
    if (!n.visChildren.length) {
      n.y = topY + (n.subH - n.h) / 2;
      return;
    }
    // 單一子節點但屬於「開立新分支」時，刻意下移一段距離繪出分支弧線，不與主線齊平
    if (n.visChildren.length === 1 && n.visChildren[0].isBranchStart) {
      const c = n.visChildren[0];
      n.y = Math.round(topY);
      place(c, topY + MM_FORK_DROP);
      return;
    }
    const childrenSpan = n.visChildren.reduce((s, c, i) => s + c.subH + (i > 0 ? MM_V_GAP + (n.visChildren.length > 1 ? MM_BRANCH_GAP : 0) : 0), 0);
    let cy = topY + Math.max(0, (n.subH - childrenSpan) / 2);
    for (let i = 0; i < n.visChildren.length; i++) {
      const c = n.visChildren[i];
      place(c, cy);
      cy += c.subH + MM_V_GAP + (n.visChildren.length > 1 ? MM_BRANCH_GAP : 0);
    }
    const first = n.visChildren[0];
    const last = n.visChildren[n.visChildren.length - 1];
    const center = ((first.y + first.h / 2) + (last.y + last.h / 2)) / 2;
    n.y = Math.round(center - n.h / 2);
  }

  measureSubtree(root);
  place(root, 0);
}

// 直向樹狀排版（Git 分線式，動態依據實際節點高度避免重疊）
function layoutTree(root, nodes) {
  if (!root) return;
  let nextCol = 1;
  const stack = [[root, 0, 0]];
  while (stack.length) {
    const [n, col, row] = stack.pop();
    n.col = col === null ? nextCol++ : col;
    n.row = row;
    for (let i = n.visChildren.length - 1; i >= 0; i--) {
      const child = n.visChildren[i];
      stack.push([child, (i === 0 && !child.isBranchStart) ? n.col : null, row + 1]);
    }
  }
  const cols = [...new Set(nodes.map(n => n.col))].sort((a, b) => a - b);
  const colIdx = new Map(cols.map((c, i) => [c, i]));
  const rowMaxH = new Map();
  for (const n of nodes) rowMaxH.set(n.row, Math.max(rowMaxH.get(n.row) || 0, n.h));
  const rowY = new Map();
  let curY = 0;
  const maxRow = nodes.reduce((m, n) => Math.max(m, n.row), 0);
  for (let r = 0; r <= maxRow; r++) {
    rowY.set(r, curY);
    curY += (rowMaxH.get(r) || 84) + TREE_ROW_GAP;
  }
  for (const n of nodes) {
    const baseLeft = colIdx.get(n.col) * TREE_COL_GAP;
    n.x = baseLeft + Math.round((NODE_W - n.w) / 2);
    n.y = rowY.get(n.row) || 0;
  }
}

function sessionLabel(id) {
  const i = state.tree.sessions.findIndex(s => s.id === id);
  return i < 0 ? id.slice(0, 4) : `S${i + 1}`;
}

function nodeTypeIcon(kind, extra = '') {
  if (kind === 'root') return ico('compass', 'ico-sm');
  if (kind === 'command') return ico('terminal', 'ico-xs');
  if (kind === 'compact') return ico('layers', 'ico-xs');
  if (kind === 'subagent') return ico('bot', 'ico-xs');
  if (kind === 'diagram') return ico('workflow', 'ico-xs');
  if (kind === 'summary') return ico('sparkles', 'ico-xs');
  if (kind === 'synthesis') return ico('award', 'ico-xs');
  if (kind === 'artifact') return ico(extra === 'html' ? 'mail' : 'file-text', 'ico-xs');
  return ico('message-square', 'ico-xs');
}

function renderSummaryCardItems(items, layout = 'list') {
  const list = Array.isArray(items) ? items : [];
  const safeLayout = (layout === 'steps' || layout === 'compare') ? layout : 'list';
  return `<div class="sum-items layout-${safeLayout}">${list.map((it, idx) => {
    const iconName = (window.Icons && window.Icons.PATHS && window.Icons.PATHS[it.icon]) ? it.icon : 'sparkles';
    const stepBadge = safeLayout === 'steps' ? `<span class="sum-step-num">${idx + 1}</span>` : '';
    return `<div class="sum-item">
      <span class="sum-item-ico">${stepBadge}${ico(iconName, 'ico-xs')}</span>
      <div class="sum-item-body">
        <div class="sum-item-label">${esc(it.label || '')}</div>
        ${it.detail ? `<div class="sum-item-detail">${esc(it.detail)}</div>` : ''}
      </div>
    </div>`;
  }).join('')}</div>`;
}

function computeMemoryIndexMaps(tree) {
  const badgesByTurn = new Map();
  const extractingTurns = new Set();
  const mem = state.memory || (tree && tree.memory) || null;
  const slots = (mem && Array.isArray(mem.slots) && mem.slots.length) ? mem.slots : [];
  const activeSlot = slots.find(s => s.id === mem.activeSlotId) || slots[0] || null;
  const working = activeSlot ? (Array.isArray(activeSlot.working) ? activeSlot.working : [])
    : ((mem && Array.isArray(mem.working)) ? mem.working : []);
  const extracting = activeSlot ? (Array.isArray(activeSlot.extracting) ? activeSlot.extracting : [])
    : ((mem && Array.isArray(mem.extracting)) ? mem.extracting : []);
  const curKey = (tree && tree.key) || (state.current && state.current.key) || '';
  working.forEach((e, idx) => {
    if (!e || !e.turnId || e.status === 'discarded') return;
    if (e.groupKey && curKey && e.groupKey !== curKey) return;
    if (!badgesByTurn.has(e.turnId)) badgesByTurn.set(e.turnId, []);
    badgesByTurn.get(e.turnId).push(`M${idx + 1}`);
  });
  for (const job of extracting) {
    if (!job || !job.turnId || job.status !== 'generating') continue;
    if (job.groupKey && curKey && job.groupKey !== curKey) continue;
    extractingTurns.add(job.turnId);
  }
  return { badgesByTurn, extractingTurns, working, extracting, activeSlot };
}

function resolveTermActiveNodeId(tree) {
  if (!tree || !Array.isArray(tree.turns)) return null;
  const gKey = tree.key || (state.current && state.current.key) || '';
  const act = state.activeTerm;
  if (act && act.alive && (!act.groupKey || act.groupKey === gKey)) {
    const pv = act.id ? state.termPreviews.get(act.id) : null;
    if (pv && pv.groupKey === gKey && tree.turns.some(t => t.id === pv.parentTurnId)) {
      return pv.parentTurnId;
    }
    if (act.sessionId) {
      const byLeaf = tree.turns.find(t => Array.isArray(t.leaves) && t.leaves.includes(act.sessionId));
      if (byLeaf) return byLeaf.id;
    }
    if (act.anchorTurnId && tree.turns.some(t => t.id === act.anchorTurnId)) {
      return act.anchorTurnId;
    }
    if (state.resumedTarget && state.resumedTarget.groupKey === gKey
      && (!state.resumedTarget.termId || state.resumedTarget.termId === act.id)) {
      if (tree.turns.some(t => t.id === state.resumedTarget.turnId)) return state.resumedTarget.turnId;
    }
    if (act.sessionId && tree.latestSession === act.sessionId) {
      const cur = tree.turns.find(t => t.current);
      if (cur) return cur.id;
    }
  }
  if (state.resumedTarget && state.resumedTarget.groupKey === gKey && state.resumedTarget.pending) {
    if (tree.turns.some(t => t.id === state.resumedTarget.turnId)) return state.resumedTarget.turnId;
  }
  return null;
}

function turnDisplayTitle(turnId, fallback = '') {
  const t = turnId ? findTurn(turnId) : null;
  const raw = (t && ((t.ann && t.ann.title) || t.text)) || fallback || '';
  return String(raw).replace(/\s+/g, ' ').trim();
}

function getActiveTermContext() {
  const act = state.activeTerm;
  if (!act) return null;
  const curGroupKey = (state.current && state.current.key) || '';
  if (act.engine === 'shell' && !act.groupKey) {
    return {
      kind: 'shell',
      badge: '單純 CLI',
      badgeCls: 'is-shell',
      text: shortCwd(act.cwd) || act.label || '終端機',
      canLocate: false,
      targetNodeId: '',
      parentTurnId: '',
      targetGroupKey: '',
    };
  }
  if (act.groupKey && curGroupKey && act.groupKey !== curGroupKey) {
    const otherGroup = state.groups.find(g => g.key === act.groupKey);
    const title = (otherGroup && otherGroup.title) || act.label || '其他對話';
    return {
      kind: 'other-group',
      badge: '其他對話',
      badgeCls: 'is-other',
      text: `終端機對應對話「${title.slice(0, 28)}」`,
      canLocate: true,
      targetNodeId: '',
      parentTurnId: '',
      targetGroupKey: act.groupKey,
    };
  }
  const pv = act.id ? state.termPreviews.get(act.id) : null;
  if (pv && pv.groupKey === curGroupKey) {
    const pTitle = turnDisplayTitle(pv.parentTurnId, act.anchorLabel || '此節點');
    const isBranch = pv.mode === 'branch';
    return {
      kind: isBranch ? 'branch-preview' : 'resume-preview',
      badge: isBranch ? '⑂ 新分支預覽' : '接續預覽',
      badgeCls: isBranch ? 'is-branch' : 'is-resume',
      text: isBranch ? `源自「${pTitle.slice(0, 28)}」` : `接續「${pTitle.slice(0, 28)}」`,
      canLocate: true,
      targetNodeId: pv.id,
      parentTurnId: pv.parentTurnId,
      targetGroupKey: curGroupKey,
    };
  }
  const activeNodeId = state.tree ? resolveTermActiveNodeId(state.tree) : null;
  if (activeNodeId) {
    const nTitle = turnDisplayTitle(activeNodeId, act.anchorLabel || act.label);
    return {
      kind: 'live-node',
      badge: act.busy ? '輸出中' : (act.alive ? '接續中' : '已結束'),
      badgeCls: act.busy ? 'is-busy' : (act.alive ? 'is-resume' : 'is-dead'),
      text: `對應節點「${nTitle.slice(0, 28)}」`,
      canLocate: true,
      targetNodeId: activeNodeId,
      parentTurnId: activeNodeId,
      targetGroupKey: curGroupKey,
    };
  }
  return {
    kind: 'generic',
    badge: act.alive ? '終端機' : '已結束',
    badgeCls: act.alive ? 'is-resume' : 'is-dead',
    text: act.label || shortCwd(act.cwd) || '',
    canLocate: false,
    targetNodeId: '',
    parentTurnId: '',
    targetGroupKey: curGroupKey,
  };
}

function renderTermContextBar() {
  const bar = $('termContextBar');
  if (!bar) return;
  const ctx = getActiveTermContext();
  if (!ctx) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  const badge = $('termCtxBadge');
  badge.textContent = ctx.badge;
  badge.className = `term-ctx-badge ${ctx.badgeCls || ''}`;
  $('termCtxText').textContent = ctx.text;

  const diffEl = $('termCtxDiff');
  let diffText = '';
  if (ctx.kind === 'other-group') {
    diffText = '與目前畫布對話不同';
  } else if (state.selected && state.selected !== 'root' && ctx.targetNodeId
    && state.selected !== ctx.targetNodeId && state.selected !== ctx.parentTurnId) {
    const selTitle = turnDisplayTitle(state.selected);
    diffText = selTitle ? `畫布正檢視他處：「${selTitle.slice(0, 18)}」` : '畫布正檢視其他節點';
  }
  diffEl.textContent = diffText;
  diffEl.classList.toggle('hidden', !diffText);

  const locBtn = $('termCtxLocateBtn');
  locBtn.classList.toggle('hidden', !ctx.canLocate);
  locBtn.querySelector('span').textContent = ctx.kind === 'other-group' ? '切回該對話' : '定位節點';
}

function locateActiveTermOnCanvas() {
  const ctx = getActiveTermContext();
  if (!ctx || !ctx.canLocate) return;
  if (ctx.kind === 'other-group' && ctx.targetGroupKey) {
    const g = state.groups.find(x => x.key === ctx.targetGroupKey);
    if (g) openGroup(g, { autoTerm: false });
    return;
  }
  const focusId = ctx.targetNodeId || ctx.parentTurnId;
  const node = focusId ? state.lastNodes.find(n => n.id === focusId) : null;
  if (node) focusNode(node);
  if (ctx.parentTurnId) pulseTermActiveNode(ctx.parentTurnId);
  if (ctx.targetNodeId && ctx.targetNodeId !== ctx.parentTurnId) pulseTermActiveNode(ctx.targetNodeId);
}

function getGhostTurnsForTree(tree) {
  if (!tree || !Array.isArray(tree.turns) || !state.termPreviews.size) return [];
  const gKey = tree.key || (state.current && state.current.key) || '';
  const turnMap = new Map(tree.turns.map(t => [t.id, t]));
  const convChildrenByParent = new Map();
  for (const t of tree.turns) {
    if (!t.parent || t.kind === 'subagent' || isSideCardKind(t.kind)) continue;
    if (!convChildrenByParent.has(t.parent)) convChildrenByParent.set(t.parent, []);
    convChildrenByParent.get(t.parent).push(t.id);
  }

  const ghosts = [];
  for (const [pvKey, pv] of [...state.termPreviews.entries()]) {
    if (pv.termId && window.TermPanel && typeof window.TermPanel.hasLiveTerm === 'function') {
      if (!window.TermPanel.hasLiveTerm(pv.termId)) {
        state.termPreviews.delete(pvKey);
        continue;
      }
    }
    if (pv.groupKey !== gKey) continue;
    if (!turnMap.has(pv.parentTurnId)) {
      state.termPreviews.delete(pvKey);
      continue;
    }
    // 一旦目標 session 長出新的真實對話節點（葉節點已不在原父節點，或原父節點多出新子對話），預覽節點功成身退
    let materialized = false;
    if (pv.sessionId) {
      const leafTurn = tree.turns.find(t => Array.isArray(t.leaves) && t.leaves.includes(pv.sessionId));
      if (leafTurn && leafTurn.id !== pv.parentTurnId) materialized = true;
    }
    if (!materialized && pv.baseChildren) {
      const curChildren = convChildrenByParent.get(pv.parentTurnId) || [];
      if (curChildren.some(cid => !pv.baseChildren.has(cid))) materialized = true;
    }
    if (materialized) {
      state.termPreviews.delete(pvKey);
      continue;
    }
    const isAct = !pv.termId || !!(state.activeTerm && state.activeTerm.id === pv.termId);
    const isBusy = !!(pv.termId && state.activeTerm && state.activeTerm.id === pv.termId && state.activeTerm.busy);
    ghosts.push({
      id: pv.id,
      parent: pv.parentTurnId,
      kind: 'ghost',
      ghostKey: pvKey,
      ghostMode: pv.mode,
      ghostTermId: pv.termId || '',
      ghostActive: isAct,
      ghostBusy: isBusy,
      forkedBranch: pv.mode === 'branch',
      text: pv.mode === 'branch' ? '新分支（等待輸入…）' : '接續對話（等待輸入…）',
      ts: '9999-12-31T23:59:59Z',
      active: true,
      current: false,
      leaves: [],
      tools: 0,
      errors: 0,
      interrupted: false,
      images: 0,
      toolNames: [],
    });
  }
  return ghosts;
}

function computeTreeVisualSig(tree, onlyActive, isMM) {
  const collapsedStr = state.collapsed.size ? [...state.collapsed].sort().join(',') : '';
  const theme = currentTheme();
  const { badgesByTurn, extractingTurns, activeSlot } = computeMemoryIndexMaps(tree);
  const { cardsByTurn: knowCardsByTurn } = computeKnowledgeNodeMap();
  const termActiveId = resolveTermActiveNodeId(tree) || '';
  const termActiveBusy = (termActiveId && state.activeTerm && state.activeTerm.busy) ? 1 : 0;
  const ghosts = getGhostTurnsForTree(tree);
  const ghostSig = ghosts.map(g => `${g.id}:${g.parent}:${g.ghostMode}:${g.ghostActive ? 1 : 0}:${g.ghostBusy ? 1 : 0}`).join(';');
  const head = `${state.layout}|${onlyActive ? 1 : 0}|${state.tagFilter}|${tree.canBranch !== false ? 1 : 0}|${collapsedStr}|${isMM ? 1 : 0}|${theme}|${state.memShowTrace ? 1 : 0}|${state.memHoverSynId || ''}|${activeSlot ? activeSlot.id : ''}|${termActiveId}:${termActiveBusy}|${ghostSig}`;
  const parts = [head];
  for (const t of tree.turns) {
    if (onlyActive && !t.active) continue;
    const isRunning = (t.kind === 'subagent' ? !!t.running : t.leaves.some(id => tree.status[id] && tree.status[id].running)) ? 1 : 0;
    const annTitle = t.ann && t.ann.title ? t.ann.title : '';
    const annTags = t.ann && t.ann.tags && t.ann.tags.length ? t.ann.tags.join(',') : '';
    const isMin = isSideCardKind(t.kind) && state.minCards.has(t.id) ? 1 : 0;
    const diagPart = t.kind === 'diagram'
      ? `${t.diagramTypeLabel || ''}:${t.exists ? 1 : 0}:${t.hasSvg ? 1 : 0}:${Math.floor(t.mtimeMs || 0)}:${t.displayPath || ''}`
      : '';
    const artPart = t.kind === 'artifact'
      ? `${t.artifactType || ''}:${t.exists ? 1 : 0}:${Math.floor(t.mtimeMs || 0)}:${(t.previewText || '').length}:${t.displayPath || ''}`
      : '';
    const sumPart = t.kind === 'summary'
      ? `${t.summaryStatus || ''}:${t.summaryLayout || ''}:${t.summarySource || ''}:${t.summaryError || ''}:${(t.summaryItems || []).map(x => `${x.icon}|${x.label}|${x.detail}`).join(';')}`
      : '';
    const synPart = t.kind === 'synthesis'
      ? `${t.synthesisStatus || ''}:${t.synthesisSource || ''}:${t.synthesisError || ''}:${t.synthesisOverview || ''}:${(t.synthesisPoints || []).map(x => `${x.label}|${x.detail}`).join(';')}:${(t.sourceTurnIds || []).join(',')}`
      : '';
    const memBadges = badgesByTurn.get(t.id) ? badgesByTurn.get(t.id).join(',') : '';
    const memBusy = extractingTurns.has(t.id) ? 1 : 0;
    const knowBadges = knowCardsByTurn.get(t.id) ? knowCardsByTurn.get(t.id).map(k => `${k.badge}:${k.cardId}`).join(',') : '';
    parts.push(`${t.id}\x1f${t.parent || ''}\x1f${t.kind}\x1f${t.active ? 1 : 0}\x1f${t.current ? 1 : 0}\x1f${t.forkedBranch ? 1 : 0}\x1f${t.errors ? 1 : 0}\x1f${t.interrupted ? 1 : 0}\x1f${t.tools || 0}\x1f${t.leaves.length}\x1f${isRunning}\x1f${t.subagentStatus || ''}\x1f${t.subagentType || ''}\x1f${isMin}\x1f${diagPart}\x1f${artPart}\x1f${sumPart}\x1f${synPart}\x1f${memBadges}\x1f${memBusy}\x1f${knowBadges}\x1f${annTitle}\x1f${annTags}\x1f${t.text}`);
  }
  return parts.join('\x1e');
}

function renderTree() {
  const tree = state.tree;
  $('empty').style.display = (tree && tree.turns.length > 1) ? 'none' : 'flex';
  if (!tree) return;
  const onlyActive = $('onlyActive').checked;
  const isMM = state.layout === 'mindmap';
  const visualSig = computeTreeVisualSig(tree, onlyActive, isMM);
  if (visualSig === state.lastTreeVisualSig && state.lastNodes.length) {
    return;
  }
  state.lastTreeVisualSig = visualSig;

  const baseTurns = onlyActive ? tree.turns.filter(t => t.active) : tree.turns;
  const ghostTurns = getGhostTurnsForTree(tree);
  const turns = ghostTurns.length ? baseTurns.concat(ghostTurns) : baseTurns;
  const { root, nodes, byId } = buildHierarchy(turns);
  const { badgesByTurn, extractingTurns, working } = computeMemoryIndexMaps(tree);
  const { cardsByTurn: knowCardsByTurn } = computeKnowledgeNodeMap();
  const termActiveId = resolveTermActiveNodeId(tree);
  const termActiveBusy = !!(termActiveId && state.activeTerm && state.activeTerm.busy);

  // Pass 1：依 data-id 複用現有節點 DOM，僅對新增或內容變更的節點重寫 innerHTML 並量測尺寸
  const visibleIds = new Set();
  const needMeasure = [];
  let frag = null;

  for (const n of nodes) {
    visibleIds.add(n.id);
    const isSub = n.kind === 'subagent';
    const isGhost = n.kind === 'ghost';
    const isDiag = n.kind === 'diagram';
    const isArt = n.kind === 'artifact';
    const isSum = n.kind === 'summary';
    const isSyn = n.kind === 'synthesis';
    const isSideCard = isDiag || isArt || isSum || isSyn;
    const isMin = isSideCard && state.minCards.has(n.id);
    const tagOff = !isGhost && state.tagFilter && !(n.ann && n.ann.tags.some(t => t.toLowerCase() === state.tagFilter.toLowerCase()));
    const isRunning = isGhost
      ? !!n.ghostBusy
      : isSub
        ? !!n.running
        : isSum
          ? n.summaryStatus === 'generating'
          : isSyn
            ? n.synthesisStatus === 'generating'
            : n.leaves.some(id => tree.status[id] && tree.status[id].running);
    const isTermActive = !isGhost && !isSub && !isSideCard && n.kind !== 'root' && n.id === termActiveId;
    const isTermLive = !isGhost && !isTermActive && !isSub && !isSideCard && n.kind !== 'root'
      && Array.isArray(n.leaves) && n.leaves.some(id => tree.status[id] && tree.status[id].alive);
    const hasErr = !isGhost && !!(n.errors || n.interrupted || (isSum && n.summaryStatus === 'error') || (isSyn && n.synthesisStatus === 'error'));
    const cls = [
      'node',
      n.kind,
      isGhost ? `ghost-${n.ghostMode || 'resume'}` : '',
      isGhost && n.ghostActive ? 'ghost-active' : '',
      isArt ? `art-${n.artifactType || 'md'}` : '',
      ((isSum && n.summaryStatus === 'generating') || (isSyn && n.synthesisStatus === 'generating')) ? 'is-generating' : '',
      isMin ? 'is-minimized' : '',
      n.active ? 'active' : 'dim',
      n.current ? 'current' : '',
      n.ann && n.ann.title ? 'named' : '',
      n.branches > 1 ? 'hub' : '',
      n.isBranchRoot ? 'branch-root' : '',
      n.isBranchStart ? 'branch-start' : '',
      isTermActive ? 'term-active' : '',
      isTermLive ? 'term-live' : '',
      n.isCollapsed ? 'folded' : '',
      hasErr ? 'has-err' : '',
      (isDiag || isArt) && !n.exists ? 'is-missing' : '',
      tagOff ? 'tagoff' : '',
      state.tagFilter && !tagOff ? 'tagon' : '',
      isRunning ? 'running' : '',
      state.selected === n.id ? 'sel' : '',
    ].filter(Boolean).join(' ');

    const ann = n.ann || null;
    const isLeaf = n.leaves.length > 0;
    const canBranch = tree.canBranch !== false;
    const canDelete = canBranch && !isGhost && !isSub && !isSideCard && n.kind !== 'root' && canDeleteTurn(n.id);
    const hasCollapse = !isGhost && n.children.some(c => c.kind !== 'ghost') && n.kind !== 'root';
    const diagSig = isDiag
      ? `${n.diagramTypeLabel || ''}:${n.exists ? 1 : 0}:${n.hasSvg ? 1 : 0}:${Math.floor(n.mtimeMs || 0)}:${n.displayPath || ''}:${currentTheme()}`
      : '';
    const artSig = isArt
      ? `${n.artifactType || ''}:${n.exists ? 1 : 0}:${Math.floor(n.mtimeMs || 0)}:${n.previewText || ''}:${n.displayPath || ''}`
      : '';
    const sumSig = isSum
      ? `${n.summaryStatus || ''}:${n.summaryLayout || ''}:${n.summarySource || ''}:${n.summaryError || ''}:${(n.summaryItems || []).map(x => `${x.icon}|${x.label}|${x.detail}`).join(';')}`
      : '';
    const synSig = isSyn
      ? `${n.synthesisStatus || ''}:${n.synthesisSource || ''}:${n.synthesisError || ''}:${n.synthesisOverview || ''}:${(n.synthesisPoints || []).map(x => `${x.label}|${x.detail}`).join(';')}:${(n.sourceTurnIds || []).join(',')}`
      : '';
    const nodeMemBadges = badgesByTurn.get(n.id) || [];
    const nodeMemBusy = extractingTurns.has(n.id);
    const sumMemSig = isSum ? (badgesByTurn.get(n.parent) || []).join(',') : '';
    const memBadgeSig = `${nodeMemBadges.join(',')}:${nodeMemBusy ? 1 : 0}:${sumMemSig}`;
    const nodeKnowBadges = knowCardsByTurn.get(n.id) || [];
    const knowBadgeSig = nodeKnowBadges.map(k => `${k.badge}:${k.cardId}:${k.title}`).join(',');
    const branchMetaSig = `${n.isBranchRoot ? n.branchChildColors.join(',') : ''}:${n.isBranchStart ? n.branchIndex : 0}`;
    const termBadgeSig = isTermActive ? (termActiveBusy || isRunning ? 'busy' : 'on') : (isTermLive ? 'live' : '');
    const ghostInnerSig = isGhost ? `${n.ghostMode}:${n.ghostActive ? 1 : 0}:${n.ghostBusy ? 1 : 0}:${n.ghostTermId || ''}` : '';
    const innerSig = `${n.kind}\x1f${ghostInnerSig}\x1f${isMin ? 1 : 0}\x1f${ann && ann.title ? ann.title : ''}\x1f${n.text}\x1f${n.branches}\x1f${branchMetaSig}\x1f${termBadgeSig}\x1f${isLeaf ? 1 : 0}\x1f${canBranch ? 1 : 0}\x1f${canDelete ? 1 : 0}\x1f${hasCollapse ? 1 : 0}\x1f${n.isCollapsed ? n.descCount : -1}\x1f${isSub ? `${n.subagentType || ''}:${isRunning ? 1 : 0}:${n.subagentStatus || ''}:${n.tools || 0}` : ''}\x1f${diagSig}\x1f${artSig}\x1f${sumSig}\x1f${synSig}\x1f${memBadgeSig}\x1f${knowBadgeSig}`;

    const tipParts = [ann && ann.title ? `${ann.title} — ${n.text.slice(0, 120)}` : n.text.slice(0, 160)];
    if (isSub) tipParts.push(`子代理：${n.subagentType || 'Subagent'}${isRunning ? '（執行中）' : ''}`);
    if (isDiag) {
      tipParts.push(`Archify ${n.diagramTypeLabel || '說明圖'}`);
      if (n.displayPath) tipParts.push(n.displayPath);
      if (!n.exists) tipParts.push('檔案不存在或已移動');
    }
    if (isArt) {
      tipParts.push(n.artifactType === 'html' ? 'HTML 文件 / 信件' : 'Markdown 文件');
      if (n.displayPath) tipParts.push(n.displayPath);
      if (!n.exists) tipParts.push('檔案不存在或已移動');
    }
    if (isSum) {
      tipParts.push(`AI 摘要（${n.summarySource === 'agy' ? 'agy' : 'Claude'}）`);
    }
    if (isSyn) {
      tipParts.push(`定案總結（${n.synthesisSource === 'agy' ? 'agy' : 'Claude'} · 彙整 ${(n.sourceTurnIds || []).length} 節點）`);
    }
    if (nodeMemBadges.length) {
      tipParts.push(`已收入暫存記憶：${nodeMemBadges.join(', ')}`);
    }
    if (n.ts) tipParts.push(fmtTime(n.ts));
    if (n.tools) tipParts.push(`工具×${n.tools}`);
    const tipStr = tipParts.join(' · ');
    const branchStyle = (isSub || isSideCard) ? '' : `var(--b${n.branchColor})`;
    const branchAccent = (n.isBranchRoot && n.branchChildColors.length) ? `var(--b${n.branchChildColors[0]})` : '';

    let rec = nodeDomCache.get(n.id);
    if (!rec) {
      const el = document.createElement('div');
      el.dataset.id = n.id;
      rec = { el, innerSig: '', cls: '', title: '', branchStyle: '', branchAccent: '', w: 0, h: 0, x: NaN, y: NaN, layout: '' };
      nodeDomCache.set(n.id, rec);
      if (!frag) frag = document.createDocumentFragment();
      frag.appendChild(el);
    }

    if (rec.cls !== cls) {
      rec.el.className = cls;
      rec.cls = cls;
    }
    if (rec.title !== tipStr) {
      rec.el.title = tipStr;
      rec.title = tipStr;
    }
    if (rec.branchStyle !== branchStyle) {
      if (branchStyle) rec.el.style.setProperty('--branch', branchStyle);
      else rec.el.style.removeProperty('--branch');
      rec.branchStyle = branchStyle;
    }
    if (rec.branchAccent !== branchAccent) {
      if (branchAccent) rec.el.style.setProperty('--branch-accent', branchAccent);
      else rec.el.style.removeProperty('--branch-accent');
      rec.branchAccent = branchAccent;
    }

    if (rec.innerSig !== innerSig) {
      const branchStartPill = n.isBranchStart
        ? `<span class="branch-start-pill" title="從父節點分岔出的第 ${n.branchIndex} 條分支">${ico('git-branch', 'ico-xs')}<span>分支 ${n.branchIndex}</span></span>`
        : '';
      const branchPill = n.isBranchRoot
        ? `<span class="branch-pill branch-root-pill" title="分支起點：此處開出 ${n.branchChildColors.length} 條分支">${ico('git-branch', 'ico-xs')}<span class="branch-dots">${n.branchChildColors.slice(0, 4).map(ci => `<i class="branch-dot" style="--dot:var(--b${ci})"></i>`).join('')}</span><span>${n.branches > 1 ? n.branches : n.branchChildColors.length}</span></span>`
        : (n.branches > 1
          ? `<span class="branch-pill" title="此處展開 ${n.branches} 條路線">${ico('git-branch', 'ico-xs')}<span>${n.branches}</span></span>`
          : '');
      if (isGhost) {
        const isBranchGhost = n.ghostMode === 'branch';
        const ghostTitle = n.ghostBusy
          ? (isBranchGhost ? '新分支生成中…' : '接續回覆中…')
          : (isBranchGhost ? '新分支預覽' : '接續節點預覽');
        const ghostHint = n.ghostActive
          ? (isBranchGhost ? '下方終端機已就緒，輸入即可建立此分支' : '下方終端機已就緒，輸入即可接續此節點')
          : '背景終端機分頁 · 點此切換回來繼續作業';
        const ghostStatusPill = n.ghostActive
          ? `<span class="ghost-active-pill${n.ghostBusy ? ' is-busy' : ''}"><span class="term-active-dot" aria-hidden="true"></span><span>${n.ghostBusy ? 'CLI 輸出中' : 'CLI 使用中'}</span></span>`
          : '';
        rec.el.innerHTML = `${ghostStatusPill}<div class="ghost-head">
            <span class="ghost-pulse" aria-hidden="true"></span>
            <span class="ghost-ico">${ico(isBranchGhost ? 'git-branch' : 'terminal', 'ico-xs')}</span>
            <span class="ghost-title">${esc(ghostTitle)}</span>
            ${branchStartPill}
            <button type="button" class="ghost-dismiss" data-act="ghost-dismiss" data-ghost-key="${esc(n.ghostKey || '')}" data-ghost-term="${esc(n.ghostTermId || '')}" title="關閉此預覽並關閉對應終端機分頁" aria-label="關閉預覽與對應終端機">${ico('x', 'ico-xs')}</button>
          </div>
          <div class="ghost-hint">${esc(ghostHint)}</div>`;
        rec.innerSig = innerSig;
        rec.w = 0;
        rec.h = 0;
      } else {
      const minToggleBtn = isSideCard
        ? `<button type="button" class="card-min-btn" data-act="toggle-min" aria-label="${isMin ? '展開卡片' : '縮小卡片'}" aria-pressed="${isMin ? 'true' : 'false'}" title="${isMin ? '展開卡片內容' : '縮小為精簡單行'}">${ico(isMin ? 'maximize-2' : 'minimize-2', 'ico-xs')}</button>`
        : '';
      let acts = '';
      if (isDiag) {
        acts = n.exists ? `<div class="acts">
          <button type="button" class="act-resume" data-act="diagram-expand" title="以全螢幕開啟 Archify 互動圖表">${ico('maximize-2', 'ico-xs')}<span>全螢幕</span></button>
          <button type="button" data-act="diagram-open" title="在瀏覽器新分頁開啟原始互動圖表">${ico('external-link', 'ico-xs')}<span>新分頁</span></button>
        </div>` : '';
      } else if (isArt) {
        acts = n.exists ? `<div class="acts">
          <button type="button" class="act-resume" data-act="artifact-expand" title="以全螢幕檢視完整內容">${ico('maximize-2', 'ico-xs')}<span>全螢幕</span></button>
          <button type="button" data-act="artifact-copy" title="${n.artifactType === 'html' ? '複製渲染後富文本（可直接貼進寄信軟體）' : '複製 Markdown 內容'}">${ico('copy', 'ico-xs')}<span>${n.artifactType === 'html' ? '複製信件' : '複製'}</span></button>
          ${n.artifactType === 'html' ? `<button type="button" data-act="artifact-open" title="在瀏覽器新分頁開啟原始 HTML">${ico('external-link', 'ico-xs')}<span>新分頁</span></button>` : ''}
        </div>` : '';
      } else if (isSum) {
        acts = n.summaryStatus === 'generating' ? '' : `<div class="acts">
          <button type="button" class="act-resume" data-act="summary-regen" title="重新讓 AI 歸納這個節點的重點">${ico('rotate-cw', 'ico-xs')}<span>重生成</span></button>
          <button type="button" data-act="summary-delete" title="移除這張 AI 摘要圖卡">${ico('trash-2', 'ico-xs')}<span>移除</span></button>
        </div>`;
      } else if (isSyn) {
        acts = n.synthesisStatus === 'generating' ? '' : `<div class="acts">
          <button type="button" class="act-resume" data-act="syn-paste" title="將定案總結貼入下方終端機輸入框（不自動送出）">${ico('terminal', 'ico-xs')}<span>貼入終端機</span></button>
          <button type="button" data-act="syn-copy" title="複製定案總結為 Markdown">${ico('copy', 'ico-xs')}<span>複製</span></button>
          <button type="button" data-act="syn-regen" title="依原暫存條目重新彙整定案">${ico('rotate-cw', 'ico-xs')}<span>重總結</span></button>
          <button type="button" data-act="syn-delete" title="移除這張定案總結卡">${ico('trash-2', 'ico-xs')}<span>移除</span></button>
        </div>`;
      } else if (n.kind !== 'root' && !isSub) {
        acts = `<div class="acts">
          ${isLeaf ? `<button type="button" class="act-resume" data-act="resume" title="${isTermActive ? '聚焦下方正在接續這個節點的終端機' : '在下方終端機接續這條分支'}">${ico(isTermActive ? 'terminal' : 'play', 'ico-xs')}<span>${isTermActive ? '聚焦終端' : '接續'}</span></button>` : ''}
          ${canBranch ? `<button type="button" class="${isLeaf ? '' : 'act-resume'}" data-act="branch" title="從這個節點複製出新分支，並在下方終端機接續">${ico('git-branch', 'ico-xs')}<span>新分支</span></button>` : ''}
          <span class="act-mem-split">
            <button type="button" class="act-mem-extract act-digest" data-act="digest" title="AI 一次整理：在畫布開出摘要圖卡，並把重點收入目前暫存區">${ico('sparkles', 'ico-xs')}<span>AI 整理</span></button>
            <button type="button" class="act-mem-pick" data-act="digest-pick" title="指定暫存區、擷取範圍，或只產生圖卡" aria-label="AI 整理選項：指定暫存區、擷取範圍或只產生圖卡" aria-haspopup="menu">${ico('chevron-down', 'ico-xs')}</button>
          </span>
          <button type="button" class="act-knowledge" data-act="know-link" title="為此節點新增或連結知識卡" aria-haspopup="dialog">${ico('book-open', 'ico-xs')}<span>知識卡</span></button>
          ${canDelete ? `<button type="button" class="act-delete-turn" data-act="delete-turn" title="刪除此節點及其後續子節點與對話記憶" aria-label="刪除此節點與記憶">${ico('trash-2', 'ico-xs')}</button>` : ''}
        </div>`;
      }
      const collapseBtn = hasCollapse
        ? `<button type="button" class="collapse-btn ${n.isCollapsed ? 'is-folded' : ''}" data-toggle-collapse="${esc(n.id)}" aria-label="${n.isCollapsed ? `展開 ${n.descCount} 個子節點` : '摺疊子樹'}" title="${n.isCollapsed ? `展開隱藏的 ${n.descCount} 個節點` : '摺疊這個分支的子樹'}">${n.isCollapsed ? `+${n.descCount}` : ico('minus', 'ico-xs')}</button>`
        : '';
      const titleHtml = ann && ann.title
        ? `<div class="q">${ico('tag', 'ico-xs tag-mark')}<span class="nt">${esc(ann.title)}</span></div>`
        : `<div class="q">${esc(n.text)}</div>`;
      const subMetaHtml = isSub
        ? `<div class="sub-meta">
            <span class="sub-badge">${esc(n.subagentType || 'Subagent')}</span>
            ${isRunning ? '<span class="sub-state running">執行中</span>' : (n.subagentStatus === 'error' ? '<span class="sub-state error">有錯誤</span>' : '')}
            ${n.tools ? `<span class="sub-tools">工具 ×${n.tools}</span>` : ''}
          </div>`
        : '';
      let cardBodyHtml = '';
      if (isDiag) {
        if (isMin) {
          cardBodyHtml = `<div class="card-min-meta"><span class="diag-badge">${esc(n.diagramTypeLabel || '說明圖')}</span><span class="diag-path">${esc(n.displayPath || '')}</span></div>`;
        } else {
          const thumbUrl = (n.exists && n.hasSvg)
            ? diagramUrl(n.id, 'thumb', { mtimeMs: n.mtimeMs, theme: currentTheme() })
            : '';
          const thumbInner = thumbUrl
            ? `<img class="diag-thumb" src="${esc(thumbUrl)}" loading="lazy" alt="${esc(n.text)} 縮圖">`
            : `<div class="diag-thumb-empty">${ico(n.exists ? 'workflow' : 'alert-circle', 'ico')}<span>${n.exists ? 'Archify 互動圖表' : '檔案不存在或已移動'}</span></div>`;
          const quickExpand = n.exists
            ? `<button type="button" class="diag-thumb-expand" data-act="diagram-expand" aria-label="全螢幕檢視 ${esc(n.text)}" title="展開全螢幕互動檢視">${ico('maximize-2', 'ico-xs')}<span>展開</span></button>`
            : '';
          cardBodyHtml = `<div class="diag-thumb-wrap">${thumbInner}${quickExpand}</div>
            <div class="diag-meta">
              <span class="diag-badge">${esc(n.diagramTypeLabel || '說明圖')}</span>
              <span class="diag-path" title="${esc(n.filePath || n.displayPath || '')}">${esc(n.displayPath || '')}</span>
              ${n.exists ? '' : '<span class="diag-missing">找不到</span>'}
            </div>`;
        }
      } else if (isArt) {
        const typeLabel = n.artifactType === 'html' ? 'HTML' : 'MD';
        const badgeCls = n.artifactType === 'html' ? 'art-badge html' : 'art-badge md';
        if (isMin) {
          cardBodyHtml = `<div class="card-min-meta"><span class="${badgeCls}">${typeLabel}</span><span class="diag-path">${esc(n.displayPath || '')}</span></div>`;
        } else {
          let previewBox = '';
          if (!n.exists) {
            previewBox = `<div class="art-preview-empty">${ico('alert-circle', 'ico')}<span>檔案不存在或已移動</span></div>`;
          } else if (n.artifactType === 'html') {
            const embedUrl = artifactUrl(n.id, 'embed', { mtimeMs: n.mtimeMs });
            previewBox = `<div class="art-html-wrap">
              <iframe class="art-html-frame" src="${esc(embedUrl)}" title="${esc(n.text)} 預覽" sandbox="allow-popups" loading="lazy" tabindex="-1"></iframe>
              <button type="button" class="diag-thumb-expand art-expand-btn" data-act="artifact-expand" aria-label="全螢幕檢視 ${esc(n.text)}" title="全螢幕檢視 HTML">${ico('maximize-2', 'ico-xs')}<span>展開</span></button>
            </div>`;
          } else {
            const lines = String(n.previewText || '').split('\n').filter(Boolean).slice(0, 4);
            previewBox = `<div class="art-md-wrap">
              <div class="art-md-lines">${lines.length ? lines.map(l => `<div>${esc(l)}</div>`).join('') : '<span class="muted">（點擊檢視 Markdown 全文）</span>'}</div>
              <button type="button" class="diag-thumb-expand art-expand-btn" data-act="artifact-expand" aria-label="全螢幕檢視 ${esc(n.text)}" title="全螢幕檢視 Markdown">${ico('maximize-2', 'ico-xs')}<span>展開</span></button>
            </div>`;
          }
          cardBodyHtml = `${previewBox}
            <div class="diag-meta">
              <span class="${badgeCls}">${typeLabel}</span>
              <span class="diag-path" title="${esc(n.filePath || n.displayPath || '')}">${esc(n.displayPath || '')}</span>
              ${n.exists ? '' : '<span class="diag-missing">找不到</span>'}
            </div>`;
        }
      } else if (isSum) {
        const srcTag = n.summarySource === 'agy' ? 'agy' : 'Claude';
        const cnt = Array.isArray(n.summaryItems) ? n.summaryItems.length : 0;
        if (isMin) {
          const minBadge = n.summaryStatus === 'generating'
            ? '生成中…'
            : (n.summaryStatus === 'error' ? '失敗' : `${cnt} 重點`);
          cardBodyHtml = `<div class="card-min-meta"><span class="sum-badge">${esc(minBadge)}</span><span class="sum-src">${srcTag}</span></div>`;
        } else if (n.summaryStatus === 'generating') {
          cardBodyHtml = `<div class="sum-loading">
            <span class="sum-spin">${ico('loader-circle', 'ico-sm')}</span>
            <span>正在透過 ${srcTag} 歸納重點…</span>
          </div>
          <div class="sum-skeleton" aria-hidden="true"><span></span><span></span><span></span></div>`;
        } else if (n.summaryStatus === 'error') {
          cardBodyHtml = `<div class="sum-error">
            <div>${ico('alert-triangle', 'ico-xs')}<span>${esc(n.summaryError || '摘要生成失敗')}</span></div>
            <div class="sum-error-acts">
              <button type="button" class="mini" data-act="summary-regen">${ico('rotate-cw', 'ico-xs')}<span>重試</span></button>
              <button type="button" class="mini" data-act="summary-delete">${ico('x', 'ico-xs')}<span>關閉</span></button>
            </div>
          </div>`;
        } else {
          const linkedMem = badgesByTurn.get(n.parent) || [];
          const linkedMemHtml = linkedMem.length
            ? `<span class="sum-mem-link" title="同一次 AI 整理已收入暫存記憶：${esc(linkedMem.join(', '))}">${ico('bookmark', 'ico-xs')}<span>${esc(linkedMem.slice(0, 3).join(' '))}${linkedMem.length > 3 ? ` +${linkedMem.length - 3}` : ''}</span></span>`
            : '';
          cardBodyHtml = `${renderSummaryCardItems(n.summaryItems, n.summaryLayout)}
            <div class="diag-meta sum-meta">
              <span class="sum-badge">AI 摘要 · ${cnt} 重點</span>${linkedMemHtml}
              <span class="sum-src">${srcTag}</span>
            </div>`;
        }
      } else if (isSyn) {
        const srcTag = n.synthesisSource === 'agy' ? 'agy' : 'Claude';
        const pts = Array.isArray(n.synthesisPoints) ? n.synthesisPoints : [];
        const srcIds = Array.isArray(n.sourceTurnIds) ? n.sourceTurnIds : [];
        if (isMin) {
          const minBadge = n.synthesisStatus === 'generating'
            ? '彙整中…'
            : (n.synthesisStatus === 'error' ? '失敗' : `定案 · ${pts.length} 要點`);
          cardBodyHtml = `<div class="card-min-meta"><span class="syn-badge">${esc(minBadge)}</span><span class="sum-src">${srcTag}</span></div>`;
        } else if (n.synthesisStatus === 'generating') {
          cardBodyHtml = `<div class="sum-loading">
            <span class="sum-spin">${ico('loader-circle', 'ico-sm')}</span>
            <span>正在透過 ${srcTag} 彙整跨節點定案…</span>
          </div>
          <div class="sum-skeleton" aria-hidden="true"><span></span><span></span><span></span></div>`;
        } else if (n.synthesisStatus === 'error') {
          cardBodyHtml = `<div class="sum-error">
            <div>${ico('alert-triangle', 'ico-xs')}<span>${esc(n.synthesisError || '定案總結失敗')}</span></div>
            <div class="sum-error-acts">
              <button type="button" class="mini" data-act="syn-regen">${ico('rotate-cw', 'ico-xs')}<span>重試</span></button>
              <button type="button" class="mini" data-act="syn-delete">${ico('x', 'ico-xs')}<span>關閉</span></button>
            </div>
          </div>`;
        } else {
          const previewPts = pts.slice(0, 3);
          const moreCnt = Math.max(0, pts.length - previewPts.length);
          const srcChips = srcIds.length
            ? `<div class="syn-sources">${srcIds.map((sid, idx) => `<button type="button" class="syn-src-chip" data-syn-jump="${esc(sid)}" title="跳至來源節點 #${idx + 1}">#${idx + 1}</button>`).join('')}</div>`
            : '';
          cardBodyHtml = `${n.synthesisOverview ? `<div class="syn-overview">${esc(n.synthesisOverview)}</div>` : ''}
            ${previewPts.length ? `<div class="syn-points">${previewPts.map(p => `<div class="syn-point"><span class="syn-point-lbl">${esc(p.label)}</span>${p.detail ? `<span class="syn-point-det">${esc(p.detail)}</span>` : ''}</div>`).join('')}${moreCnt ? `<div class="syn-more">…另 ${moreCnt} 項定案要點（點開詳情檢視）</div>` : ''}</div>` : ''}
            ${srcChips}
            <div class="diag-meta sum-meta">
              <span class="syn-badge">定案總結 · ${srcIds.length || pts.length} ${srcIds.length ? '節點' : '要點'}</span>
              <span class="sum-src">${srcTag}</span>
            </div>`;
        }
      }
      const memBadgesHtml = (!isSideCard && !isSub && n.kind !== 'root' && (nodeMemBadges.length || nodeMemBusy))
        ? `<span class="node-mem-badges">${nodeMemBadges.slice(0, 3).map(b => `<span class="node-mem-badge" title="已收入暫存記憶區 ${esc(b)}">${esc(b)}</span>`).join('')}${nodeMemBadges.length > 3 ? `<span class="node-mem-badge">+${nodeMemBadges.length - 3}</span>` : ''}${nodeMemBusy ? '<span class="node-mem-badge is-busy" title="AI 正在擷取重點至暫存記憶區">擷取中</span>' : ''}</span>`
        : '';
      const knowBadgesHtml = (!isSideCard && !isSub && n.kind !== 'root' && nodeKnowBadges.length)
        ? `<span class="node-know-badges">${nodeKnowBadges.slice(0, 3).map(kb => `<button type="button" class="node-know-badge" data-know-jump-card="${esc(kb.cardId)}" data-know-from-turn="${esc(n.id)}" title="點擊跳躍至連結的知識卡「${esc(kb.title)}」">${esc(kb.badge)}</button>`).join('')}${nodeKnowBadges.length > 3 ? `<span class="node-know-badge">+${nodeKnowBadges.length - 3}</span>` : ''}</span>`
        : '';
      const termActiveBadge = isTermActive
        ? `<span class="term-active-pill${(termActiveBusy || isRunning) ? ' is-busy' : ''}" title="目前下方終端機正從此節點接續對話"><span class="term-active-dot" aria-hidden="true"></span>${ico('terminal', 'ico-xs')}<span>${(termActiveBusy || isRunning) ? '輸出中' : '接續中'}</span></span>`
        : '';
      rec.el.innerHTML = `${termActiveBadge}<div class="node-head">
          <span class="node-ico ${n.kind}${isArt ? ` ${n.artifactType || 'md'}` : ''}">${nodeTypeIcon(n.kind, n.artifactType)}</span>
          ${titleHtml}
          ${memBadgesHtml}
          ${knowBadgesHtml}
          ${minToggleBtn}
          ${branchStartPill}
          ${branchPill}
        </div>
        ${subMetaHtml}${cardBodyHtml}${acts}${collapseBtn}`;
      rec.innerSig = innerSig;
      rec.w = 0;
      rec.h = 0;
      }
    }

    if (!rec.w || !rec.h || rec.layout !== state.layout) {
      needMeasure.push([n, rec]);
    } else {
      n.w = rec.w;
      n.h = rec.h;
    }
  }

  for (const [id, rec] of nodeDomCache) {
    if (!visibleIds.has(id)) {
      rec.el.remove();
      nodeDomCache.delete(id);
    }
  }
  if (frag) elNodes.appendChild(frag);

  // Pass 2：僅量測新增或內容變動的節點尺寸，其餘直接沿用快取，避免全樹強制同步 Reflow
  for (const [n, rec] of needMeasure) {
    rec.w = rec.el.offsetWidth || (n.kind === 'root' ? ROOT_W : NODE_W);
    rec.h = rec.el.offsetHeight || 68;
    rec.layout = state.layout;
    n.w = rec.w;
    n.h = rec.h;
  }

  if (isMM) layoutMindmap(root, nodes);
  else layoutTree(root, nodes);

  let maxX = 0, maxY = 0;
  for (const n of nodes) {
    const rec = nodeDomCache.get(n.id);
    if (rec) {
      if (rec.x !== n.x) { rec.el.style.left = n.x + 'px'; rec.x = n.x; }
      if (rec.y !== n.y) { rec.el.style.top = n.y + 'px'; rec.y = n.y; }
    }
    maxX = Math.max(maxX, n.x + n.w);
    maxY = Math.max(maxY, n.y + n.h);
  }

  // Pass 3：繪製心智圖曲線／樹狀連線與分支連接埠圓點（僅在連線幾何或狀態變動時更新 SVG）
  const paths = [];
  const ports = [];
  const edgeKeys = [state.layout, maxX, maxY];
  for (const n of nodes) {
    const p = n.parent && byId.get(n.parent);
    if (!p || p.x === undefined) continue;
    const activeEdge = n.active && p.active;
    const isGhost = n.kind === 'ghost';
    const isSub = n.kind === 'subagent';
    const isDiag = n.kind === 'diagram';
    const isArt = n.kind === 'artifact';
    const isSum = n.kind === 'summary';
    const isSyn = n.kind === 'synthesis';
    const edgeColor = isGhost
      ? (n.ghostMode === 'branch' ? `var(--b${n.branchColor})` : 'var(--ok)')
      : isSub
        ? 'var(--b5)'
        : isDiag
          ? 'var(--b4)'
          : isSum
            ? 'var(--b3)'
            : isSyn
              ? 'var(--ok)'
              : isArt
                ? (n.artifactType === 'html' ? 'var(--b2)' : 'var(--b1)')
                : `var(--b${n.branchColor})`;
    const edgeCls = [
      activeEdge ? 'edge active' : 'edge dim',
      isGhost ? (n.ghostActive ? 'ghost-edge is-active' : 'ghost-edge is-bg') : '',
      n.isBranchStart ? 'branch-start-edge' : '',
      isSub ? 'subagent-edge' : '',
      isDiag ? 'diagram-edge' : '',
      isArt ? 'artifact-edge' : '',
      isSum ? 'summary-edge' : '',
      isSyn ? 'synthesis-edge' : '',
      ((isSub && n.running) || (isSum && n.summaryStatus === 'generating') || (isSyn && n.synthesisStatus === 'generating')) ? 'running' : '',
    ].filter(Boolean).join(' ');

    let d, px1, py1, px2, py2;
    if (isMM) {
      px1 = p.x + p.w;
      py1 = p.y + p.h / 2;
      px2 = n.x;
      py2 = n.y + n.h / 2;
      const dx = Math.max(28, (px2 - px1) * 0.52);
      d = Math.abs(py1 - py2) < 1
        ? `M${px1},${py1} L${px2},${py2}`
        : `M${px1},${py1} C${px1 + dx},${py1} ${px2 - dx},${py2} ${px2},${py2}`;
    } else {
      px1 = p.x + p.w / 2;
      py1 = p.y + p.h;
      px2 = n.x + n.w / 2;
      py2 = n.y;
      const my = (py1 + py2) / 2;
      d = Math.abs(px1 - px2) < 1
        ? `M${px1},${py1} L${px2},${py2}`
        : `M${px1},${py1} C${px1},${my} ${px2},${my} ${px2},${py2}`;
    }

    edgeKeys.push(`${edgeCls}|${edgeColor}|${d}`);
    const eKey = `tree:${p.id}->${n.id}`;
    const pTitle = p.id === 'root' ? (tree.title || '根節點') : turnDisplayTitle(p.id, '父節點');
    const nTitle = n.kind === 'ghost' ? (n.ghostMode === 'branch' ? '新分支預覽' : '接續預覽') : turnDisplayTitle(n.id, '子節點');
    const edgeTip = `點擊連線跳躍置中：${pTitle.slice(0, 28)} ⇄ ${nTitle.slice(0, 28)}（再點一次跳回）`;
    paths.push(`<path class="${edgeCls}" data-edge-key="${esc(eKey)}" style="--branch:${edgeColor}" d="${d}"/>`);
    paths.push(`<path class="edge-hit" data-edge-key="${esc(eKey)}" data-edge-from="${esc(p.id)}" data-edge-to="${esc(n.id)}" data-x1="${px1}" data-y1="${py1}" data-x2="${px2}" data-y2="${py2}" d="${d}"><title>${esc(edgeTip)}</title></path>`);
    if (n.isBranchStart) {
      ports.push(`<circle class="port branch-origin-port ${activeEdge ? 'active' : 'dim'}" style="--branch:${edgeColor}" cx="${px1}" cy="${py1}" r="4.2"/>`);
    }
    ports.push(`<circle class="port ${activeEdge ? 'active' : 'dim'}${n.isBranchStart ? ' branch-start-port' : ''}${isSub ? ' subagent-port' : ''}${isDiag ? ' diagram-port' : ''}" style="--branch:${edgeColor}" cx="${px2}" cy="${py2}" r="3.5"/>`);
  }

  // 疊加跨節點暫存脈絡線（M1 → M2 → M3）或定案總結溯源線
  const tracePaths = [];
  const traceDots = [];
  if (state.memShowTrace && working.length) {
    const seqNodes = [];
    const seenTid = new Set();
    const curKey = (tree && tree.key) || '';
    for (const e of working) {
      if (!e || e.status === 'discarded' || !e.turnId || seenTid.has(e.turnId)) continue;
      if (e.groupKey && curKey && e.groupKey !== curKey) continue;
      const nd = byId.get(e.turnId);
      if (nd && nd.x !== undefined) {
        seenTid.add(e.turnId);
        seqNodes.push(nd);
      }
    }
    for (let i = 0; i < seqNodes.length - 1; i++) {
      const a = seqNodes[i];
      const b = seqNodes[i + 1];
      const x1 = a.x + a.w / 2, y1 = a.y + a.h / 2;
      const x2 = b.x + b.w / 2, y2 = b.y + b.h / 2;
      const cx = (x1 + x2) / 2;
      const cy = Math.min(y1, y2) - Math.min(64, Math.max(24, Math.abs(x2 - x1) * 0.16));
      const d = `M${x1},${y1} Q${cx},${cy} ${x2},${y2}`;
      const mKey = `mtrace:${a.id}->${b.id}`;
      const mTip = `點擊脈絡線跳躍置中：${turnDisplayTitle(a.id, '節點').slice(0, 24)} ⇄ ${turnDisplayTitle(b.id, '節點').slice(0, 24)}（再點一次跳回）`;
      edgeKeys.push(`mtrace|${d}`);
      tracePaths.push(`<path class="mem-trace-edge" data-edge-key="${esc(mKey)}" d="${d}"/>`);
      tracePaths.push(`<path class="edge-hit trace-hit" data-edge-key="${esc(mKey)}" data-edge-from="${esc(a.id)}" data-edge-to="${esc(b.id)}" data-x1="${x1}" data-y1="${y1}" data-x2="${x2}" data-y2="${y2}" d="${d}"><title>${esc(mTip)}</title></path>`);
    }
    for (const nd of seqNodes) {
      const x = nd.x + nd.w / 2, y = nd.y + nd.h / 2;
      edgeKeys.push(`mdot|${x},${y}`);
      traceDots.push(`<circle class="mem-trace-dot" cx="${x}" cy="${y}" r="4"/>`);
    }
  }
  if (state.memHoverSynId) {
    const synNode = byId.get(state.memHoverSynId);
    if (synNode && synNode.x !== undefined && Array.isArray(synNode.sourceTurnIds)) {
      const sx = synNode.x, sy = synNode.y + synNode.h / 2;
      for (const sid of synNode.sourceTurnIds) {
        const src = byId.get(sid);
        if (!src || src.x === undefined) continue;
        const tx = src.x + src.w / 2, ty = src.y + src.h / 2;
        const cx = (sx + tx) / 2, cy = Math.min(sy, ty) - 28;
        const d = `M${tx},${ty} Q${cx},${cy} ${sx},${sy}`;
        const sKey = `strace:${src.id}->${synNode.id}`;
        const sTip = `點擊溯源線跳躍置中：${turnDisplayTitle(src.id, '來源節點').slice(0, 24)} ⇄ 定案總結（再點一次跳回）`;
        edgeKeys.push(`strace|${d}`);
        tracePaths.push(`<path class="mem-trace-edge syn-trace" data-edge-key="${esc(sKey)}" d="${d}"/>`);
        tracePaths.push(`<path class="edge-hit trace-hit" data-edge-key="${esc(sKey)}" data-edge-from="${esc(src.id)}" data-edge-to="${esc(synNode.id)}" data-x1="${tx}" data-y1="${ty}" data-x2="${sx}" data-y2="${sy}" d="${d}"><title>${esc(sTip)}</title></path>`);
        traceDots.push(`<circle class="mem-trace-dot syn-trace" cx="${tx}" cy="${ty}" r="4"/>`);
      }
    }
  }

  const edgeSig = edgeKeys.join('\n');
  if (edgeSig !== lastEdgeSig) {
    lastEdgeSig = edgeSig;
    elEdges.setAttribute('width', maxX + 80);
    elEdges.setAttribute('height', maxY + 80);
    elEdges.innerHTML = paths.join('') + ports.join('') + tracePaths.join('') + traceDots.join('');
  }
  state.lastNodes = nodes;
  renderKnowledgeCards();
  syncMinCardsToolbarBtn();

  const cur = nodes.find(n => n.current) || nodes[nodes.length - 1];
  if (cur && state.autoSelectLatest && cur.id !== 'root') {
    state.autoSelectLatest = false;
    selectTurn(cur.id, { ensure: false });
  }
  if (cur && cur.id !== state.lastCurrentId) {
    const prevCurrentId = state.lastCurrentId;
    const first = prevCurrentId === null;
    state.lastCurrentId = cur.id;
    if (first) {
      if (!state.selected && cur.id !== 'root') highlightNode(cur.id);
      if (isMM && nodes.length <= 16) requestAnimationFrame(() => fitAll());
      else focusNode(cur);
    } else {
      const shouldJump = state.followLive || !state.selected || state.selected === prevCurrentId;
      if (shouldJump && cur.id !== 'root') followSelectionTo(cur.id);
      if (state.followLive) focusNode(cur);
    }
  }
}

let smoothPanTimer = null;
function stopSmoothPan() {
  if (smoothPanTimer) { clearTimeout(smoothPanTimer); smoothPanTimer = null; }
  elCanvas.classList.remove('smooth-pan');
}

function focusNode(n, { exactCenter = false, smooth = false } = {}) {
  const c = $('canvas').getBoundingClientRect();
  const k = state.view.k;
  const w = n.w || NODE_W;
  const h = n.h || 72;
  const yRatio = exactCenter ? 0.5 : (state.layout === 'mindmap' ? 0.5 : 0.65);
  state.view.x = c.width / 2 - (n.x + w / 2) * k;
  state.view.y = c.height * yRatio - (n.y + h / 2) * k;
  if (smooth) {
    if (smoothPanTimer) clearTimeout(smoothPanTimer);
    elCanvas.classList.add('smooth-pan');
    applyView();
    smoothPanTimer = setTimeout(() => {
      elCanvas.classList.remove('smooth-pan');
      smoothPanTimer = null;
    }, 240);
  } else {
    stopSmoothPan();
    applyView();
  }
}

function jumpAlongEdge(edgeKey, fromId, toId, { wx = null, wy = null, x1 = 0, y1 = 0, x2 = 0, y2 = 0 } = {}) {
  const nodes = state.lastNodes || [];
  const fromNode = nodes.find(n => n.id === fromId);
  const toNode = nodes.find(n => n.id === toId);
  if (!fromNode || !toNode) return null;

  let originId = fromId;
  let targetId = toId;
  const prev = state.edgeJump;
  if (prev && prev.key === edgeKey && prev.originId && prev.targetId) {
    // 再點一次同一條 path：直接跳回上一次的出發原節點
    originId = prev.targetId;
    targetId = prev.originId;
  } else if (state.selected === fromId) {
    originId = fromId;
    targetId = toId;
  } else if (state.selected === toId) {
    originId = toId;
    targetId = fromId;
  } else if (Number.isFinite(wx) && Number.isFinite(wy)) {
    // 依點擊位置判斷：靠近 A 端代表要跳到 B 端，反之亦然
    const dFrom = Math.hypot(wx - x1, wy - y1);
    const dTo = Math.hypot(wx - x2, wy - y2);
    if (dFrom <= dTo) {
      originId = fromId;
      targetId = toId;
    } else {
      originId = toId;
      targetId = fromId;
    }
  }

  const targetNode = targetId === fromId ? fromNode : toNode;
  state.edgeJump = { key: edgeKey, originId, targetId };
  state.followLive = false;
  focusNode(targetNode, { exactCenter: true, smooth: true });
  highlightNode(targetNode.id);
  pulseTermActiveNode(targetNode.id);

  // 若右側詳情面板已開啟，同步切換內容（不強迫開啟已關閉的面板）
  if (!$('detail').classList.contains('hidden') && targetNode.id !== 'root' && targetNode.kind !== 'ghost' && findTurn(targetNode.id)) {
    selectTurn(targetNode.id, { ensure: false, keepEdgeJump: true });
  }
  return targetNode;
}

function fitAll() {
  const nodes = state.lastNodes;
  const kBoxes = state.knowledgeBoxes || [];
  if ((!nodes || !nodes.length) && !kBoxes.length) return;
  const c = $('canvas').getBoundingClientRect();
  if (c.width < 60 || c.height < 60) return;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of (nodes || [])) {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + (n.w || NODE_W));
    maxY = Math.max(maxY, n.y + (n.h || 72));
  }
  for (const kb of kBoxes) {
    minX = Math.min(minX, kb.x);
    minY = Math.min(minY, kb.y);
    maxX = Math.max(maxX, kb.x + kb.w);
    maxY = Math.max(maxY, kb.y + kb.h);
  }
  const padX = 48, padY = 44;
  const bw = Math.max(1, maxX - minX);
  const bh = Math.max(1, maxY - minY);
  const k = Math.min(1, Math.max(0.32, Math.min((c.width - padX * 2) / bw, (c.height - padY * 2) / bh)));
  state.view.k = k;
  state.view.x = (c.width - bw * k) / 2 - minX * k;
  state.view.y = (c.height - bh * k) / 2 - minY * k;
  applyView();
}

function zoomBy(factor) {
  const r = $('canvas').getBoundingClientRect();
  const mx = r.width / 2, my = r.height / 2;
  const k0 = state.view.k;
  const k = Math.min(2, Math.max(0.25, k0 * factor));
  state.followLive = false;
  state.view.x = mx - (mx - state.view.x) * (k / k0);
  state.view.y = my - (my - state.view.y) * (k / k0);
  state.view.k = k;
  applyView();
}

function pulseTermActiveNode(turnId) {
  if (!turnId) return;
  const rec = nodeDomCache.get(turnId);
  if (!rec || !rec.el) return;
  rec.el.classList.remove('term-ping');
  void rec.el.offsetWidth;
  rec.el.classList.add('term-ping');
}

// ---------- 在內嵌終端機開啟／分岔 ----------
async function openTerminalAt({ from, branch = false, auto = false } = {}) {
  if (!state.current) { if (!auto) toast('請先選擇左側對話，或按「新對話」'); return; }
  const groupKey = state.current.key;
  const { cols, rows } = window.TermPanel.estimateSize();
  const pendingKey = (!auto && from) ? `pending:${groupKey}:${from}:${branch ? 'branch' : 'resume'}` : '';
  const snapshotBaseChildren = () => {
    const s = new Set();
    if (state.tree && Array.isArray(state.tree.turns)) {
      for (const t of state.tree.turns) {
        if (t.parent === from && t.kind !== 'subagent' && !isSideCardKind(t.kind)) s.add(t.id);
      }
    }
    return s;
  };
  if (pendingKey) {
    // 立即於畫布彈出「接續／新分支」預覽節點，並確保父節點展開
    state.collapsed.delete(from);
    state.resumedTarget = { groupKey, turnId: from, sessionId: '', termId: '', pending: true };
    const existingChildren = snapshotBaseChildren();
    state.termPreviews.set(pendingKey, {
      id: `ghost-${branch ? 'branch' : 'resume'}-${from}`,
      groupKey,
      parentTurnId: from,
      mode: branch ? 'branch' : 'resume',
      sessionId: '',
      termId: '',
      baseChildren: existingChildren,
    });
    state.lastTreeVisualSig = '';
    renderTree();
  }
  try {
    const d = await post(groupUrl('open'), { from, branch, auto, cols, rows });
    if (!state.current || state.current.key !== groupKey) {
      if (pendingKey) state.termPreviews.delete(pendingKey);
      return;
    }
    if (d.skipped) {
      if (pendingKey) state.termPreviews.delete(pendingKey);
      if (!auto) {
        state.resumedTarget = null;
        state.lastTreeVisualSig = '';
        renderTree();
      }
      if (d.reason === 'external') toast('這個 session 正在外部終端機開著，若要從這裡接續請點「接續」建立分岔', 4000);
      return;
    }
    let previewId = '';
    if (d.term) {
      state.activeTerm = { ...d.term };
      if (!auto && from) {
        const finalMode = (branch || d.forked) ? 'branch' : 'resume';
        const prevPv = pendingKey ? state.termPreviews.get(pendingKey) : null;
        if (pendingKey) state.termPreviews.delete(pendingKey);
        const termKey = d.term.id || `term:${from}`;
        previewId = `ghost-${termKey}`;
        state.termPreviews.set(termKey, {
          id: previewId,
          groupKey,
          parentTurnId: from,
          mode: finalMode,
          sessionId: d.term.sessionId || '',
          termId: d.term.id || '',
          baseChildren: (prevPv && prevPv.baseChildren) || snapshotBaseChildren(),
        });
        state.resumedTarget = {
          groupKey,
          turnId: from,
          sessionId: d.term.sessionId || '',
          termId: d.term.id || '',
          pending: false,
        };
      }
      window.TermPanel.openOrFocus(d.term, { focus: !auto });
    }
    state.followLive = true;
    state.lastTreeVisualSig = '';
    renderTree();
    renderTermContextBar();
    if (!auto) {
      const ghostNode = previewId ? state.lastNodes.find(n => n.id === previewId) : null;
      const activeNodeId = resolveTermActiveNodeId(state.tree) || from;
      const focusTarget = ghostNode || (activeNodeId ? state.lastNodes.find(n => n.id === activeNodeId) : null);
      if (focusTarget) focusNode(focusTarget);
      pulseTermActiveNode(activeNodeId);
    }
    if (d.forked) {
      toast(d.reason === 'external'
        ? '這個 session 正在外部終端機開著，為避免兩邊同時寫入，已自動分岔成新 session 並在下方開啟'
        : '已從這個節點複製出新分支，直接在下方終端機輸入即可', 4500);
    } else if (!auto && !branch && from && d.term && d.term.engine === 'claude') {
      const targetTurn = findTurn(from);
      const tsMs = targetTurn && targetTurn.ts ? Date.parse(targetTurn.ts) : 0;
      const idleMin = tsMs ? Math.floor((Date.now() - tsMs) / 60000) : 0;
      if (idleMin >= 60 && !d.reused) {
        toast(`提示：此分支已超過 ${idleMin} 分鐘（Prompt Cache 可能已過期）；若只需整理重點，直接點「AI 整理」可省下主模型快取重寫費用`, 5500);
      }
    }
  } catch (err) {
    if (pendingKey) state.termPreviews.delete(pendingKey);
    if (!auto) {
      state.resumedTarget = null;
      state.lastTreeVisualSig = '';
      renderTree();
      toast('開啟終端機失敗：' + err.message, 5000);
    }
  }
}

let pendingDeleteTurnId = null;

function isConvTurn(t) {
  return !!(t && (t.kind === 'prompt' || t.kind === 'command' || t.kind === 'compact'));
}

function collectConvSubtreeIds(turnId) {
  const out = new Set();
  if (!state.tree || !Array.isArray(state.tree.turns) || !turnId) return out;
  const childrenByParent = new Map();
  for (const t of state.tree.turns) {
    if (!isConvTurn(t) || !t.parent) continue;
    if (!childrenByParent.has(t.parent)) childrenByParent.set(t.parent, []);
    childrenByParent.get(t.parent).push(t.id);
  }
  const stack = [turnId];
  while (stack.length) {
    const cur = stack.pop();
    if (out.has(cur)) continue;
    out.add(cur);
    for (const kid of (childrenByParent.get(cur) || [])) stack.push(kid);
  }
  return out;
}

function canDeleteTurn(turnId) {
  if (!state.tree || state.tree.canBranch === false || !Array.isArray(state.tree.turns)) return false;
  const target = findTurn(turnId);
  if (!isConvTurn(target)) return false;
  const totalConv = state.tree.turns.filter(isConvTurn).length;
  const sub = collectConvSubtreeIds(turnId);
  return totalConv > sub.size;
}

function openDeleteTurnDialog(turnId) {
  if (!state.current || !state.tree || !canDeleteTurn(turnId)) {
    toast('無法刪除這個節點（不能刪除整個對話的最後一個根回合）', 3200);
    return;
  }
  const dlg = $('deleteTurnDialog');
  if (!dlg) return;
  pendingDeleteTurnId = turnId;
  const subIds = collectConvSubtreeIds(turnId);
  const title = turnDisplayTitle(turnId, turnId);
  const curKey = state.current.key;
  const { slots } = getMemoryState();
  let linkedMemCount = 0;
  for (const s of slots) {
    for (const e of (s.working || [])) {
      if (e && e.turnId && subIds.has(e.turnId) && (!e.groupKey || e.groupKey === curKey)) {
        linkedMemCount++;
      }
    }
  }
  const hasLiveTerm = state.tree.turns.some(t => subIds.has(t.id) && Array.isArray(t.leaves)
    && t.leaves.some(sid => state.tree.status[sid] && state.tree.status[sid].alive));

  $('delTurnTarget').textContent = title.slice(0, 140);
  const bullets = [];
  if (subIds.size === 1) {
    bullets.push('將永久移除 <b>1 個對話回合</b>（含回覆、工具呼叫與對話記憶）。');
  } else {
    bullets.push(`將一併移除此節點與其後續分支共 <b>${subIds.size} 個對話回合</b>（含回覆與對話記憶）。`);
  }
  if (linkedMemCount > 0) {
    bullets.push(`包含 <b>${linkedMemCount} 筆</b>關聯的暫存記憶條目（可透過下方勾選決定是否一併清除）。`);
  }
  if (hasLiveTerm) {
    bullets.push('偵測到執行中的終端機，刪除後將自動重載或關閉分頁，讓 AI 記憶同步清除此段落。');
  }
  $('delTurnImpact').innerHTML = `<ul>${bullets.map(b => `<li>${b}</li>`).join('')}</ul>`;
  $('delTurnCleanMeta').checked = true;
  $('delTurnConfirm').disabled = false;
  dlg.showModal();
}

async function confirmDeleteTurn() {
  const turnId = pendingDeleteTurnId;
  const dlg = $('deleteTurnDialog');
  if (!turnId || !state.current) return;
  const cleanMeta = $('delTurnCleanMeta').checked;
  const confirmBtn = $('delTurnConfirm');
  confirmBtn.disabled = true;
  try {
    const res = await post(groupUrl('delete-turn'), { turnId, cleanMeta });
    if (dlg && dlg.open) dlg.close();
    pendingDeleteTurnId = null;
    const deletedSet = new Set((res && res.deletedTurnIds) || [turnId]);
    for (const [k, pv] of [...state.termPreviews.entries()]) {
      if (deletedSet.has(pv.parentTurnId)) state.termPreviews.delete(k);
    }
    if (state.selected && deletedSet.has(state.selected)) {
      closeDetail();
    }
    if (res && res.memory) applyLocalMemory(res.memory);
    if (window.TermPanel && typeof window.TermPanel.syncFromServer === 'function') {
      await window.TermPanel.syncFromServer();
    }
    loadGroups();
    const n = deletedSet.size;
    const extra = [];
    if (res && res.removedMemories) extra.push(`清 ${res.removedMemories} 筆暫存`);
    if (res && res.restartedTerms && res.restartedTerms.length) extra.push('已重載終端機記憶');
    if (res && res.closedTerms && res.closedTerms.length) extra.push('已關閉對應分岔終端');
    toast(`已刪除 ${n} 個節點與對話記憶${extra.length ? `（${extra.join('、')}）` : ''}`, 3600);
  } catch (err) {
    confirmBtn.disabled = false;
    toast('刪除節點失敗：' + err.message, 4500);
  }
}

function countBranchSegmentTurns(turnId, maxTurns = 12) {
  if (!state.tree || !Array.isArray(state.tree.turns) || !turnId) return 1;
  const byId = state.turnById;
  const isConv = (t) => !!(t && (t.kind === 'prompt' || t.kind === 'command'));
  if (!byId.has(turnId)) return 1;
  const childCount = new Map();
  for (const t of state.tree.turns) {
    if (!t || !t.parent || !isConv(t)) continue;
    childCount.set(t.parent, (childCount.get(t.parent) || 0) + 1);
  }
  let count = 0;
  const seen = new Set();
  let curId = turnId;
  while (curId && !seen.has(curId) && count < maxTurns) {
    const cur = byId.get(curId);
    if (!cur) break;
    seen.add(curId);
    count++;
    const pid = cur.parent;
    if (!pid || pid === 'root') break;
    const pTurn = byId.get(pid);
    if (!isConv(pTurn)) break;
    if ((childCount.get(pid) || 0) >= 2) break;
    curId = pid;
  }
  return Math.max(1, count);
}

async function triggerSummary(turnId, { customPrompt = '', scope = 'branch' } = {}) {
  if (!state.current || !turnId) return;
  const sumId = `sum-${turnId}`;
  // 確保父節點未摺疊，且新摘要卡預設展開呈現
  if (state.collapsed.delete(turnId)) { state.lastTreeVisualSig = ''; }
  if (state.minCards.delete(sumId)) { saveMinCards(); state.lastTreeVisualSig = ''; }
  const segCount = scope === 'branch' ? countBranchSegmentTurns(turnId) : 1;
  const srcName = state.current.source === 'agy' ? 'agy' : 'Claude';
  toast(segCount > 1
    ? `正在透過 ${srcName} 歸納整條支線（${segCount} 回合）重點…`
    : `正在透過 ${srcName} 歸納重點…`, 4000);
  try {
    const res = await post(groupUrl('summarize'), { turnId, customPrompt, scope });
    const usedCount = (res && Number(res.turnCount)) || segCount;
    toast(usedCount > 1 ? `已生成分支 AI 摘要圖卡（涵蓋 ${usedCount} 回合）` : '已生成 AI 摘要圖卡', 2600);
    if (res && res.summary && res.summary.id) {
      setTimeout(() => {
        const node = state.lastNodes.find(n => n.id === res.summary.id);
        if (node) focusNode(node);
        if (!$('detail').classList.contains('hidden') && (state.selected === turnId || state.selected === res.summary.id)) {
          selectTurn(res.summary.id, { ensure: false });
        }
      }, 150);
    }
  } catch (err) {
    toast('生成 AI 摘要失敗：' + err.message, 5500);
  }
}

async function deleteSummary(turnId) {
  if (!state.current || !turnId) return;
  const sumId = `sum-${turnId}`;
  try {
    await post(groupUrl('summary'), { turnId, delete: true });
    state.minCards.delete(sumId);
    saveMinCards();
    if (state.selected === sumId) {
      $('detail').classList.add('hidden');
      state.selected = null;
      syncDrawerBackdrop();
    }
    toast('已移除摘要圖卡', 2000);
  } catch (err) {
    toast('移除摘要失敗：' + err.message, 4000);
  }
}

async function copyRichHtml(html, plainText) {
  const safeHtml = String(html || '');
  const safePlain = String(plainText || safeHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
  if (navigator.clipboard && window.ClipboardItem) {
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/html': new Blob([safeHtml], { type: 'text/html' }),
          'text/plain': new Blob([safePlain], { type: 'text/plain' }),
        }),
      ]);
      return true;
    } catch { /* fallback to plain text */ }
  }
  await navigator.clipboard.writeText(safePlain);
  return false;
}

async function copyArtifactContent(id, copyMode = 'default') {
  if (!state.current || !state.tree) return;
  const turn = state.tree.turns.find(t => t.id === id && t.kind === 'artifact');
  if (!turn || !turn.exists) { toast('找不到這個檔案', 2500); return; }
  try {
    const r = await fetch(artifactUrl(id, 'raw', { bust: Date.now() }));
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const raw = await r.text();
    if (copyMode === 'raw') {
      await navigator.clipboard.writeText(raw);
      toast(turn.artifactType === 'html' ? '已複製原始 HTML' : '已複製 Markdown 原始碼', 2200);
      return;
    }
    if (copyMode === 'plain') {
      const plain = turn.artifactType === 'html'
        ? (new DOMParser().parseFromString(raw, 'text/html').body.textContent || '').trim()
        : raw.replace(/^#{1,6}\s+/gm, '').replace(/[*_`~]/g, '').trim();
      await navigator.clipboard.writeText(plain);
      toast('已複製純文字', 2200);
      return;
    }
    if (turn.artifactType === 'html') {
      const doc = new DOMParser().parseFromString(raw, 'text/html');
      const plain = (doc.body && doc.body.innerText ? doc.body.innerText : (doc.body ? doc.body.textContent : '') || '').trim();
      const bodyHtml = doc.body ? doc.body.innerHTML : raw;
      const styles = [...doc.querySelectorAll('style')].map(s => s.outerHTML).join('');
      const rich = await copyRichHtml(styles + bodyHtml, plain);
      toast(rich ? '已複製富文本（可直接貼進寄信軟體）' : '已複製純文字內容', 2600);
    } else if (copyMode === 'rich') {
      const html = md(raw);
      const plain = (new DOMParser().parseFromString(html, 'text/html').body.textContent || '').trim();
      const rich = await copyRichHtml(html, plain);
      toast(rich ? '已複製富文本（可直接貼進寄信軟體）' : '已複製 Markdown 內容', 2600);
    } else {
      await navigator.clipboard.writeText(raw);
      toast('已複製 Markdown 內容', 2200);
    }
  } catch (err) {
    toast('複製失敗：' + err.message, 3500);
  }
}

$('nodes').addEventListener('click', (e) => {
  if (dragMoved) return;
  const collapseBtn = e.target.closest('[data-toggle-collapse]');
  if (collapseBtn) {
    e.stopPropagation();
    const cid = collapseBtn.dataset.toggleCollapse;
    if (state.collapsed.has(cid)) state.collapsed.delete(cid);
    else state.collapsed.add(cid);
    renderTree();
    return;
  }
  const el = e.target.closest('.node');
  if (!el) return;
  const focusTag = e.target.closest('[data-focus-session]');
  if (focusTag) {
    if (!window.TermPanel.focusBySession(focusTag.dataset.focusSession)) window.TermPanel.syncFromServer();
    return;
  }
  const id = el.dataset.id;
  const knowJumpChip = e.target.closest('[data-know-jump-card]');
  if (knowJumpChip) {
    e.stopPropagation();
    jumpToKnowledgeFromTurn(knowJumpChip.dataset.knowJumpCard, knowJumpChip.dataset.knowFromTurn || id);
    return;
  }
  const act = e.target.closest('[data-act]');
  if (act && act.dataset.act === 'ghost-dismiss') {
    e.stopPropagation();
    const gKey = act.dataset.ghostKey;
    const gTermId = act.dataset.ghostTerm;
    if (gKey) state.termPreviews.delete(gKey);
    if (gTermId && window.TermPanel && typeof window.TermPanel.closeById === 'function') {
      // 同步關閉對應的 CLI 分頁；若還有上一個分頁則自動退回並亮起其節點，否則顯示空白提示
      window.TermPanel.closeById(gTermId);
    }
    state.lastTreeVisualSig = '';
    renderTree();
    renderTermContextBar();
    return;
  }
  if (el.classList.contains('ghost')) {
    e.stopPropagation();
    const ghostNode = state.lastNodes.find(n => n.id === id);
    if (ghostNode && ghostNode.ghostTermId && window.TermPanel) {
      window.TermPanel.focusById(ghostNode.ghostTermId, { focus: true, notifyParent: false });
      const activeMeta = window.TermPanel.getActiveMeta ? window.TermPanel.getActiveMeta() : null;
      if (activeMeta) state.activeTerm = activeMeta;
      state.lastTreeVisualSig = '';
      renderTree();
      renderTermContextBar();
    }
    return;
  }
  if (act && act.dataset.act === 'toggle-min') {
    e.stopPropagation();
    toggleCardMinimized(id);
    return;
  }
  if (act && act.dataset.act === 'resume') { openTerminalAt({ from: id, branch: false }); return; }
  if (act && act.dataset.act === 'branch') { openTerminalAt({ from: id, branch: true }); return; }
  if (act && act.dataset.act === 'delete-turn') {
    e.stopPropagation();
    openDeleteTurnDialog(id);
    return;
  }
  if (act && act.dataset.act === 'digest') {
    e.stopPropagation();
    triggerDigest(id);
    return;
  }
  if (act && act.dataset.act === 'digest-pick') {
    e.stopPropagation();
    openMemTargetMenu(act, { kind: 'digest', turnId: id });
    return;
  }
  if (act && act.dataset.act === 'know-link') {
    e.stopPropagation();
    openKnowNodeMenu(act, id);
    return;
  }
  if (act && act.dataset.act === 'syn-paste') {
    e.stopPropagation();
    pasteSynthesisToTerminal(id);
    return;
  }
  if (act && act.dataset.act === 'syn-copy') {
    e.stopPropagation();
    copySynthesisMarkdown(id);
    return;
  }
  if (act && act.dataset.act === 'syn-regen') {
    e.stopPropagation();
    const turn = findTurn(id);
    triggerMemorySynthesize({ synthesisId: id, customPrompt: (turn && turn.customPrompt) || '' });
    return;
  }
  if (act && act.dataset.act === 'syn-delete') {
    e.stopPropagation();
    deleteSynthesis(id);
    return;
  }
  const synJump = e.target.closest('[data-syn-jump]');
  if (synJump) {
    e.stopPropagation();
    const targetId = synJump.dataset.synJump;
    const node = state.lastNodes.find(n => n.id === targetId);
    if (node) focusNode(node);
    selectTurn(targetId);
    return;
  }
  if (act && act.dataset.act === 'summary-regen') {
    e.stopPropagation();
    const turn = findTurn(id);
    const parentId = (turn && turn.parent) || (id.startsWith('sum-') ? id.slice(4) : '');
    if (parentId) triggerSummary(parentId, { customPrompt: (turn && turn.customPrompt) || '' });
    return;
  }
  if (act && act.dataset.act === 'summary-delete') {
    e.stopPropagation();
    const turn = findTurn(id);
    const parentId = (turn && turn.parent) || (id.startsWith('sum-') ? id.slice(4) : '');
    if (parentId) deleteSummary(parentId);
    return;
  }
  if (act && act.dataset.act === 'diagram-expand') { e.stopPropagation(); openDiagramModal(id); return; }
  if (act && act.dataset.act === 'diagram-open') {
    e.stopPropagation();
    window.open(diagramUrl(id, 'open'), '_blank', 'noopener,noreferrer');
    return;
  }
  if (act && act.dataset.act === 'artifact-expand') { e.stopPropagation(); openArtifactModal(id); return; }
  if (act && act.dataset.act === 'artifact-copy') { e.stopPropagation(); copyArtifactContent(id, 'default'); return; }
  if (act && act.dataset.act === 'artifact-open') {
    e.stopPropagation();
    window.open(artifactUrl(id, 'open'), '_blank', 'noopener,noreferrer');
    return;
  }
  selectTurn(id);
  // 若這個葉節點已經有開啟中的終端機分頁，直接切換過去；不自動啟動新 CLI 子程序
  const turn = findTurn(id);
  if (turn && turn.leaves && turn.leaves.length > 0 && window.TermPanel) {
    for (const sid of turn.leaves) {
      if (window.TermPanel.focusBySession(sid, { focus: false })) break;
    }
  }
});
$('nodes').addEventListener('dblclick', (e) => {
  if (dragMoved) return;
  const el = e.target.closest('.node.diagram, .node.artifact');
  if (!el || e.target.closest('button')) return;
  e.stopPropagation();
  if (el.classList.contains('diagram')) openDiagramModal(el.dataset.id);
  else openArtifactModal(el.dataset.id);
});
$('nodes').addEventListener('error', (e) => {
  const img = e.target;
  if (!img || img.tagName !== 'IMG' || !img.classList.contains('diag-thumb')) return;
  const wrap = img.parentElement;
  if (!wrap) return;
  const fallback = document.createElement('div');
  fallback.className = 'diag-thumb-empty';
  fallback.innerHTML = `${ico('workflow', 'ico')}<span>Archify 互動圖表</span>`;
  img.replaceWith(fallback);
}, true);

$('detailBranchBtn').addEventListener('click', () => {
  if (state.selected && state.selected !== 'root') openTerminalAt({ from: state.selected, branch: true });
});
$('detailDeleteTurnBtn').addEventListener('click', () => {
  if (state.selected && state.selected !== 'root') openDeleteTurnDialog(state.selected);
});
$('delTurnCancel').addEventListener('click', () => {
  pendingDeleteTurnId = null;
  $('deleteTurnDialog').close();
});
$('deleteTurnForm').addEventListener('submit', (e) => {
  e.preventDefault();
  confirmDeleteTurn();
});
$('detailMemExtractBtn').addEventListener('click', () => {
  if (state.selected && state.selected !== 'root') triggerDigest(state.selected);
});
$('detailMemPickBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  if (state.selected && state.selected !== 'root') {
    openMemTargetMenu($('detailMemPickBtn'), { kind: 'digest', turnId: state.selected });
  }
});
$('toggleMinCardsBtn').addEventListener('click', () => {
  if (!state.tree || !Array.isArray(state.tree.turns)) return;
  const cards = state.tree.turns.filter(t => isSideCardKind(t.kind));
  if (!cards.length) return;
  const allMin = cards.every(c => state.minCards.has(c.id));
  for (const c of cards) {
    if (allMin) state.minCards.delete(c.id);
    else state.minCards.add(c.id);
  }
  saveMinCards();
  state.lastTreeVisualSig = '';
  renderTree();
});

$('onlyActive').addEventListener('change', () => { renderTree(); fitAll(); });
$('fitAllBtn').addEventListener('click', () => { state.followLive = false; fitAll(); });
$('zoomInBtn').addEventListener('click', () => zoomBy(1.18));
$('zoomOutBtn').addEventListener('click', () => zoomBy(1 / 1.18));
$('zoomResetBtn').addEventListener('click', () => {
  const r = $('canvas').getBoundingClientRect();
  const k0 = state.view.k;
  state.view.x = r.width / 2 - (r.width / 2 - state.view.x) * (1 / k0);
  state.view.y = r.height / 2 - (r.height / 2 - state.view.y) * (1 / k0);
  state.view.k = 1;
  applyView();
});
$('fitBtn').addEventListener('click', () => {
  state.followLive = true;
  const n = state.lastNodes.find(x => x.current) || state.lastNodes[state.lastNodes.length - 1];
  if (n) {
    followSelectionTo(n.id);
    focusNode(n);
  }
});

// ---------- 平移 / 縮放（rAF 合併 + GPU 合成） ----------
let viewRaf = 0;
let lastZoomPct = -1;
let lastGridSize = -1;

function applyView() {
  if (viewRaf) { cancelAnimationFrame(viewRaf); viewRaf = 0; }
  const { x, y, k } = state.view;
  elWorld.style.transform = `translate3d(${x}px,${y}px,0) scale(${k})`;
  // 點陣畫布微移同步：僅在縮放變更時重設 backgroundSize，減少非必要樣式計算
  const grid = Math.max(12, 22 * k);
  if (grid !== lastGridSize) {
    lastGridSize = grid;
    elCanvas.style.backgroundSize = `${grid}px ${grid}px`;
  }
  elCanvas.style.backgroundPosition = `${x % grid}px ${y % grid}px`;
  const pct = Math.round(k * 100);
  if (pct !== lastZoomPct) {
    lastZoomPct = pct;
    elZoomReset.textContent = `${pct}%`;
  }
}

function scheduleView() {
  if (viewRaf) return;
  viewRaf = requestAnimationFrame(applyView);
}

let drag = null, dragMoved = false;
elCanvas.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || state.pendingNew || e.target.closest('.canvas-hud, .new-session-overlay, .know-hud, .mem-hud, .know-focus-pill, .know-link-hit, .know-link-dot, button')) return;
  stopSmoothPan();
  drag = { sx: e.clientX, sy: e.clientY, x: state.view.x, y: state.view.y };
  dragMoved = false;
});
window.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
  if (!dragMoved) {
    if (Math.hypot(dx, dy) < 4) return;
    dragMoved = true;
    state.followLive = false;
    window.getSelection().removeAllRanges();
    elCanvas.classList.add('drag');
  }
  state.view.x = drag.x + dx;
  state.view.y = drag.y + dy;
  scheduleView();
});
window.addEventListener('pointerup', () => {
  if (!drag) return;
  drag = null;
  elCanvas.classList.remove('drag');
  setTimeout(() => { dragMoved = false; }, 0);
});
elCanvas.addEventListener('wheel', (e) => {
  if (state.pendingNew || e.target.closest('.know-hud-card, .mem-hud-card')) return;
  e.preventDefault();
  stopSmoothPan();
  state.followLive = false;
  if (e.ctrlKey || e.metaKey) {
    const r = elCanvas.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    const k0 = state.view.k, k = Math.min(2, Math.max(0.25, k0 * Math.exp(-e.deltaY * 0.0015)));
    state.view.x = mx - (mx - state.view.x) * (k / k0);
    state.view.y = my - (my - state.view.y) * (k / k0);
    state.view.k = k;
  } else {
    state.view.x -= e.shiftKey ? e.deltaY : e.deltaX;
    state.view.y -= e.shiftKey ? 0 : e.deltaY;
  }
  scheduleView();
}, { passive: false });

function ensureVisible(el) {
  const c = $('canvas').getBoundingClientRect();
  const r = el.getBoundingClientRect();
  const pad = 28;
  let dx = 0, dy = 0;
  if (r.right + pad > c.right) dx = c.right - pad - r.right;
  if (r.left + dx - pad < c.left) dx = c.left + pad - r.left;
  if (r.bottom + 24 + pad > c.bottom) dy = c.bottom - pad - 24 - r.bottom;
  if (r.top + dy - pad < c.top) dy = c.top + pad - r.top;
  if (!dx && !dy) return;
  state.view.x += dx; state.view.y += dy;
  applyView();
}

// ---------- 詳細內容（增量修補 + Markdown 快取，保留已展開的工具摺疊與圖片） ----------
let detailSig = '';
let renderedDetail = { id: null, headerSig: '', itemSigs: [] };

function detailItemSig(it) {
  if (it.t === 'tool') {
    const res = it.result;
    return `tool:${it.id || it.name}:${(it.input || '').length}:${res ? (res.error ? 'E' : 'O') + (res.text || '').length : 'P'}`;
  }
  return `${it.t}:${it.raw ? 1 : 0}:${(it.text || '').length}:${(it.text || '').slice(-24)}`;
}

function renderDetailItemHtml(it) {
  if (it.t === 'user') return `<div class="msg user">${esc(it.text)}</div>`;
  if (it.t === 'text') return `<div class="msg text md">${md(it.raw ? it.text.replace(/\\/g, '\\\\') : it.text)}</div>`;
  if (it.t === 'note') return `<div class="msg note">${ico('alert-circle', 'ico-xs')}<span>${esc(it.text)}</span></div>`;
  if (it.t === 'tool') {
    const err = it.result && it.result.error;
    return `<details class="tool"><summary>${ico('wrench', 'ico-xs tool-ico')}<b>${esc(it.name)}</b> ${err ? `<span class="err">${ico('alert-circle', 'ico-xs')}</span> ` : ''}<span class="tool-sum">${esc(it.summary)}</span></summary><div>
      <div class="lbl">輸入</div><pre>${esc(it.input)}</pre>
      ${it.result ? `<div class="lbl">結果</div><pre>${esc(it.result.text)}</pre>` : '<div class="lbl">（尚無結果）</div>'}
    </div></details>`;
  }
  return '';
}

function makeDetailElement(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html.trim();
  return tpl.content.firstElementChild;
}

function highlightNode(id) {
  state.selected = id;
  document.querySelectorAll('.node.sel').forEach(el => {
    el.classList.remove('sel');
    const rec = nodeDomCache.get(el.dataset.id);
    if (rec) rec.cls = el.className;
  });
  const rec = nodeDomCache.get(id);
  const el = (rec && rec.el) || document.querySelector(`.node[data-id="${CSS.escape(id)}"]`);
  if (el) {
    el.classList.add('sel');
    if (rec) rec.cls = el.className;
  }
  return el;
}

function followSelectionTo(id) {
  if (!id || id === 'root') return;
  if (annState.dirty || $('annot').contains(document.activeElement)) return;
  if (!$('detail').classList.contains('hidden')) selectTurn(id, { ensure: false });
  else highlightNode(id);
}

async function selectTurn(id, { ensure = true, keepEdgeJump = false } = {}) {
  if (!keepEdgeJump) {
    state.edgeJump = { key: null, originId: null, targetId: null };
  }
  state.selectedKnowledgeId = null;
  state.selectedKnowledgeRelFile = '';
  if (state.knowledgeFocus.active) {
    state.knowledgeFocus = { ...state.knowledgeFocus, active: false, cardId: null };
    updateKnowledgeFocusUi();
  }
  $('annot').classList.remove('hidden');
  document.querySelectorAll('.kcard.sel').forEach(el => el.classList.remove('sel'));
  const el = highlightNode(id);
  if (isNarrow()) $('side').classList.add('hidden');
  $('detail').classList.remove('hidden');
  syncDrawerBackdrop();
  const canBranch = !state.tree || state.tree.canBranch !== false;
  const turn = findTurn(id);
  const isSub = !!(turn && turn.kind === 'subagent');
  const isDiag = !!(turn && turn.kind === 'diagram');
  const isArt = !!(turn && turn.kind === 'artifact');
  const isSum = !!(turn && turn.kind === 'summary');
  const isSyn = !!(turn && turn.kind === 'synthesis');
  const isSideOnly = isSub || isDiag || isArt || isSum || isSyn;
  $('detailBranchBtn').classList.toggle('hidden', id === 'root' || isSideOnly || !canBranch);
  $('detailDeleteTurnBtn').classList.toggle('hidden', id === 'root' || isSideOnly || !canDeleteTurn(id));
  $('detailMemGroup').classList.toggle('hidden', id === 'root' || isSideOnly);
  hideSelMemPopup();
  renderTermContextBar();
  if (ensure && el && !isNarrow()) ensureVisible(el);
  renderedDetail = { id: null, headerSig: '', itemSigs: [] };
  lastSideCardRefreshSig = sideCardTreeSig(turn);
  $('detailBody').innerHTML = '<div class="muted">載入中…</div>';
  await loadDetail(id, true);
}

async function loadDetail(id, scrollTop) {
  if (!state.current) return;
  const groupKey = state.current.key;
  const r = await fetch(groupUrl('turn') + `?id=${encodeURIComponent(id)}`);
  if (!r.ok || !state.current || state.current.key !== groupKey || state.selected !== id) return;
  const d = await r.json();
  const itemSigs = d.items.map(detailItemSig);
  const diagChildSig = Array.isArray(d.diagrams) && d.diagrams.length
    ? d.diagrams.map(x => `${x.id}:${Math.floor(x.mtimeMs || 0)}:${x.exists ? 1 : 0}`).join(';')
    : '';
  const artChildSig = Array.isArray(d.artifacts) && d.artifacts.length
    ? d.artifacts.map(x => `${x.id}:${Math.floor(x.mtimeMs || 0)}:${x.exists ? 1 : 0}`).join(';')
    : '';
  const sumChildSig = d.summary ? `${d.summary.id}:${d.summary.status}:${d.summary.itemCount}` : '';
  const headerSig = d.kind === 'diagram'
    ? `diagram|${d.diagramTypeLabel || ''}|${d.exists ? 1 : 0}|${d.hasSvg ? 1 : 0}|${Math.floor(d.mtimeMs || 0)}|${d.displayPath || ''}`
    : d.kind === 'artifact'
      ? `artifact|${d.artifactType || ''}|${d.exists ? 1 : 0}|${Math.floor(d.mtimeMs || 0)}|${d.displayPath || ''}`
      : d.kind === 'summary'
        ? `summary|${d.summaryStatus || ''}|${d.summaryLayout || ''}|${d.updatedAt || ''}|${d.summaryError || ''}|${(d.summaryItems || []).map(x => `${x.icon}:${x.label}:${x.detail}`).join(';')}`
        : d.kind === 'synthesis'
          ? `synthesis|${d.synthesisStatus || ''}|${d.updatedAt || ''}|${d.synthesisError || ''}|${d.synthesisOverview || ''}|${(d.synthesisPoints || []).map(x => `${x.label}:${x.detail}`).join(';')}|${(d.synthesisQuestions || []).join(';')}`
          : `${d.kind}|${d.subagentType || ''}|${d.subagentStatus || ''}|${(d.text || '').length}|${(d.images || []).length}|${diagChildSig}|${artChildSig}|${sumChildSig}`;
  const sig = `${id}|${headerSig}|${itemSigs.join(',')}`;
  if (sig === detailSig && !scrollTop) return;
  detailSig = sig;
  const kindLabel = d.kind === 'subagent'
    ? (d.subagentType ? `子代理 · ${d.subagentType}` : '子代理')
    : d.kind === 'diagram'
      ? `Archify · ${d.diagramTypeLabel || '說明圖'}`
      : d.kind === 'artifact'
        ? (d.artifactType === 'html' ? 'HTML 文件 / 信件' : 'Markdown 文件')
        : d.kind === 'summary'
          ? `AI 摘要 · ${d.summarySource === 'agy' ? 'agy' : 'Claude'}`
          : d.kind === 'synthesis'
            ? `定案總結 · ${d.synthesisSource === 'agy' ? 'agy' : 'Claude'}`
            : ({ prompt: '提問', command: '指令', compact: '壓縮', root: '起點' }[d.kind] || d.kind);
  $('detailKind').innerHTML = `${nodeTypeIcon(d.kind, d.artifactType)}<span>${esc(kindLabel)}</span>`;
  fillAnnot(id);
  $('detailTime').textContent = fmtTime(d.ts);

  const body = $('detailBody');
  if (d.kind === 'synthesis') {
    const srcTag = d.synthesisSource === 'agy' ? 'agy' : 'Claude';
    const isGen = d.synthesisStatus === 'generating';
    const isErr = d.synthesisStatus === 'error';
    const pts = Array.isArray(d.synthesisPoints) ? d.synthesisPoints : [];
    const qs = Array.isArray(d.synthesisQuestions) ? d.synthesisQuestions : [];
    const srcIds = Array.isArray(d.sourceTurnIds) ? d.sourceTurnIds : [];
    const mainCard = isGen
      ? `<div class="sum-detail-loading"><span class="sum-spin">${ico('loader-circle', 'ico')}</span><div>正在透過 ${srcTag} 整合跨節點暫存定義並產出最終定案…</div></div>`
      : isErr
        ? `<div class="detail-diag-missing">${ico('alert-triangle', 'ico')}<div>${esc(d.synthesisError || '定案總結生成失敗')}</div></div>`
        : `<div class="syn-detail-card">
            <div class="syn-detail-title">${esc(d.title || '最終定案總結')}</div>
            ${d.synthesisOverview ? `<div class="syn-detail-overview">${esc(d.synthesisOverview)}</div>` : ''}
            ${pts.length ? `<ul class="syn-detail-points">${pts.map(p => `<li><strong>${esc(p.label)}</strong>${p.detail ? `：${esc(p.detail)}` : ''}</li>`).join('')}</ul>` : ''}
            ${qs.length ? `<div class="syn-detail-qs"><div class="syn-detail-qs-title">${ico('alert-triangle', 'ico-xs')}<span>待確認項目</span></div><ul>${qs.map(q => `<li>${esc(q)}</li>`).join('')}</ul></div>` : ''}
            ${srcIds.length ? `<div class="syn-detail-sources"><span>來源節點：</span>${srcIds.map((sid, idx) => `<button type="button" class="syn-src-chip" data-diag-jump="${esc(sid)}" title="跳至來源節點 #${idx + 1}">#${idx + 1}</button>`).join('')}</div>` : ''}
          </div>`;
    const editForm = (!isGen && (pts.length || d.synthesisOverview)) ? `
      <details class="sum-edit-box">
        <summary>${ico('pencil', 'ico-xs')}<span>微調定案標題與要點</span></summary>
        <form class="syn-edit-form" data-syn-edit-id="${esc(d.id)}">
          <label class="sum-field"><span>標題</span><input name="title" type="text" value="${esc(d.title || '')}" maxlength="120"></label>
          <label class="sum-field"><span>核心總綱</span><input name="overview" type="text" value="${esc(d.synthesisOverview || '')}" maxlength="600"></label>
          <div class="sum-edit-items">
            ${pts.map((p, idx) => `<div class="sum-edit-row" data-row="${idx}">
              <input class="sum-edit-lbl" type="text" value="${esc(p.label || '')}" placeholder="要點標題" maxlength="80">
              <input class="sum-edit-det" type="text" value="${esc(p.detail || '')}" placeholder="明確結論" maxlength="360">
            </div>`).join('')}
          </div>
          <div class="sum-edit-foot">
            <button type="submit" class="mini primary-soft btn-ico">${ico('check', 'ico-xs')}<span>儲存變更</span></button>
          </div>
        </form>
      </details>` : '';
    body.innerHTML = `<div class="detail-synthesis">
      <div class="detail-diag-bar">
        <span class="syn-badge">定案總結 · ${srcTag}${d.synthesisSlotName ? ` · ${esc(d.synthesisSlotName)}` : ''}</span>
        <div class="detail-diag-acts">
          ${(!isGen && !isErr) ? `<button type="button" class="mini primary-soft btn-ico" data-syn-paste="${esc(d.id)}" title="貼入下方終端機輸入框（不自動送出）">${ico('terminal', 'ico-xs')}<span>貼入終端機</span></button>` : ''}
          ${(!isGen && !isErr) ? `<button type="button" class="mini btn-ico" data-syn-copy="${esc(d.id)}" title="複製定案為 Markdown">${ico('copy', 'ico-xs')}<span>複製 MD</span></button>` : ''}
          ${d.parent ? `<button type="button" class="mini btn-ico" data-diag-jump="${esc(d.parent)}" title="回到掛載節點">${ico('message-square', 'ico-xs')}<span>掛載節點</span></button>` : ''}
          <button type="button" class="mini btn-ico" data-syn-delete="${esc(d.id)}" title="移除這張定案總結卡">${ico('trash-2', 'ico-xs')}<span>移除</span></button>
        </div>
      </div>
      ${mainCard}
      <div class="sum-regen-bar">
        <input type="text" class="syn-custom-prompt sum-custom-prompt" value="${esc(d.customPrompt || '')}" placeholder="選填重新總結方向，例如：精簡成執行檢查清單…" maxlength="500">
        <button type="button" class="mini primary-soft btn-ico" data-syn-regen="${esc(d.id)}" ${isGen ? 'disabled' : ''}>${ico('award', 'ico-xs')}<span>${isGen ? '彙整中…' : '重新總結'}</span></button>
      </div>
      ${editForm}
    </div>`;
    renderedDetail = { id, headerSig, itemSigs: [] };
    if (scrollTop) body.scrollTop = 0;
    return;
  }

  if (d.kind === 'summary') {
    const parentId = d.parent || (d.id.startsWith('sum-') ? d.id.slice(4) : '');
    const srcTag = d.summarySource === 'agy' ? 'agy' : 'Claude';
    const isGen = d.summaryStatus === 'generating';
    const isErr = d.summaryStatus === 'error';
    const layoutOpts = [
      ['list', '重點清單'],
      ['steps', '步驟流程'],
      ['compare', '方案對比'],
    ];
    const itemsList = Array.isArray(d.summaryItems) ? d.summaryItems : [];
    const iconKeys = ['sparkles', 'lightbulb', 'check-circle', 'alert-triangle', 'zap', 'mail', 'shield', 'layers', 'target', 'git-branch', 'file-text', 'code', 'database', 'globe', 'clock', 'wrench', 'users', 'trending-up', 'bookmark', 'flag', 'send', 'list-checks', 'compass', 'key', 'package'];
    const mainCard = isGen
      ? `<div class="sum-detail-loading"><span class="sum-spin">${ico('loader-circle', 'ico')}</span><div>正在透過 ${srcTag} 歸納這個節點的核心重點…</div></div>`
      : isErr
        ? `<div class="detail-diag-missing">${ico('alert-triangle', 'ico')}<div>${esc(d.summaryError || 'AI 摘要生成失敗')}</div></div>`
        : `<div class="sum-detail-card">
            <div class="sum-detail-title">${esc(d.title || 'AI 摘要')}</div>
            ${renderSummaryCardItems(itemsList, d.summaryLayout)}
          </div>`;
    const editForm = (!isGen && itemsList.length) ? `
      <details class="sum-edit-box">
        <summary>${ico('pencil', 'ico-xs')}<span>微調摘要文字與版型</span></summary>
        <form class="sum-edit-form" data-sum-edit-parent="${esc(parentId)}">
          <label class="sum-field"><span>標題</span><input name="title" type="text" value="${esc(d.title || '')}" maxlength="120"></label>
          <label class="sum-field"><span>版型</span>
            <select name="layout">${layoutOpts.map(([v, l]) => `<option value="${v}"${d.summaryLayout === v ? ' selected' : ''}>${l}</option>`).join('')}</select>
          </label>
          <div class="sum-edit-items">
            ${itemsList.map((it, idx) => `<div class="sum-edit-row" data-row="${idx}">
              <select class="sum-edit-ico" aria-label="圖示">${iconKeys.map(k => `<option value="${k}"${it.icon === k ? ' selected' : ''}>${k}</option>`).join('')}</select>
              <input class="sum-edit-lbl" type="text" value="${esc(it.label || '')}" placeholder="重點標題" maxlength="60">
              <input class="sum-edit-det" type="text" value="${esc(it.detail || '')}" placeholder="一句說明" maxlength="240">
            </div>`).join('')}
          </div>
          <div class="sum-edit-foot">
            <button type="submit" class="mini primary-soft btn-ico">${ico('check', 'ico-xs')}<span>儲存變更</span></button>
          </div>
        </form>
      </details>` : '';
    body.innerHTML = `<div class="detail-summary">
      <div class="detail-diag-bar">
        <span class="sum-badge">AI 摘要 · ${srcTag}</span>
        <div class="detail-diag-acts">
          ${parentId ? `<button type="button" class="mini btn-ico" data-diag-jump="${esc(parentId)}" title="回到原對話節點">${ico('message-square', 'ico-xs')}<span>原節點</span></button>` : ''}
          ${(!isGen && itemsList.length) ? `<button type="button" class="mini btn-ico" data-sum-copy="${esc(d.id)}" title="複製成 Markdown 重點">${ico('copy', 'ico-xs')}<span>複製 MD</span></button>` : ''}
          ${parentId ? `<button type="button" class="mini btn-ico" data-sum-delete="${esc(parentId)}" title="移除摘要卡">${ico('trash-2', 'ico-xs')}<span>移除</span></button>` : ''}
        </div>
      </div>
      ${mainCard}
      <div class="sum-regen-bar">
        <input type="text" class="sum-custom-prompt" value="${esc(d.customPrompt || '')}" placeholder="選填自訂方向，例如：用優缺點對比整理、聚焦寄信待辦…" maxlength="500">
        <button type="button" class="mini primary-soft btn-ico" data-sum-regen="${esc(parentId)}" ${isGen ? 'disabled' : ''}>${ico('sparkles', 'ico-xs')}<span>${isGen ? '生成中…' : '重新生成'}</span></button>
      </div>
      ${editForm}
    </div>`;
    renderedDetail = { id, headerSig, itemSigs: [] };
    if (scrollTop) body.scrollTop = 0;
    return;
  }

  if (d.kind === 'artifact') {
    const isHtml = d.artifactType === 'html';
    const badgeCls = isHtml ? 'art-badge html' : 'art-badge md';
    const typeLabel = isHtml ? 'HTML' : 'MD';
    const pathText = d.displayPath || d.filePath || '';
    const openSrc = (isHtml && d.exists) ? artifactUrl(d.id, 'open', { mtimeMs: d.mtimeMs }) : '#';
    const actsHtml = d.exists ? `
      <div class="detail-diag-acts">
        <button type="button" class="mini primary-soft btn-ico" data-art-copy-rich="${esc(d.id)}" title="複製渲染後富文本（可直接貼進 Gmail / Outlook 寄信）">${ico('mail', 'ico-xs')}<span>複製寄信用</span></button>
        <button type="button" class="mini btn-ico" data-art-copy-raw="${esc(d.id)}" title="複製原始 ${typeLabel} 程式碼">${ico('copy', 'ico-xs')}<span>複製 ${typeLabel}</span></button>
        <button type="button" class="mini btn-ico" data-art-expand="${esc(d.id)}" title="全螢幕檢視">${ico('maximize-2', 'ico-xs')}<span>全螢幕</span></button>
        <button type="button" class="mini btn-ico" data-art-refresh="${esc(d.id)}" title="重新載入最新檔案">${ico('rotate-cw', 'ico-xs')}<span>重載</span></button>
        ${isHtml ? `<a class="diag-link-btn" href="${esc(openSrc)}" target="_blank" rel="noopener noreferrer" title="在新分頁開啟原始 HTML">${ico('external-link', 'ico-xs')}<span>新分頁</span></a>` : ''}
      </div>` : (d.filePath ? `
      <div class="detail-diag-acts">
        <button type="button" class="mini btn-ico" data-diag-copy="${esc(d.filePath)}" title="複製檔案路徑">${ico('copy', 'ico-xs')}<span>複製路徑</span></button>
      </div>` : '');
    let viewerHtml = '';
    if (!d.exists) {
      viewerHtml = `<div class="detail-diag-missing">
        ${ico('alert-circle', 'ico')}
        <div>找不到這個檔案（可能已被移動或刪除）</div>
        ${d.filePath ? `<code>${esc(d.filePath)}</code>` : ''}
      </div>`;
    } else if (isHtml) {
      const embedSrc = artifactUrl(d.id, 'embed', { mtimeMs: d.mtimeMs });
      viewerHtml = `<div class="detail-diag-frame-wrap detail-art-frame-wrap">
        <iframe class="diag-iframe" data-art-frame="${esc(d.id)}" title="${esc(d.title || 'HTML 預覽')}" src="${esc(embedSrc)}" sandbox="allow-popups"></iframe>
      </div>`;
    } else {
      viewerHtml = `<div class="detail-art-md md" data-art-md="${esc(d.id)}"><div class="muted">載入 Markdown 內容中…</div></div>`;
    }
    body.innerHTML = `<div class="detail-diagram detail-artifact">
      <div class="detail-diag-bar">
        <span class="${badgeCls}">${typeLabel}</span>
        <span class="detail-diag-path" title="${esc(d.filePath || pathText)}">${esc(pathText)}</span>
        ${actsHtml}
      </div>
      ${viewerHtml}
    </div>`;
    renderedDetail = { id, headerSig, itemSigs: [] };
    if (scrollTop) body.scrollTop = 0;
    if (!isHtml && d.exists) {
      fetch(artifactUrl(d.id, 'json', { mtimeMs: d.mtimeMs }))
        .then(res => res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`)))
        .then(data => {
          const box = body.querySelector(`[data-art-md="${CSS.escape(d.id)}"]`);
          if (box && state.selected === id) {
            box.innerHTML = md(data.content || '');
          }
        })
        .catch(() => {
          const box = body.querySelector(`[data-art-md="${CSS.escape(d.id)}"]`);
          if (box) box.innerHTML = '<div class="muted">讀取 Markdown 內容失敗</div>';
        });
    }
    return;
  }
  if (d.kind === 'diagram') {
    const embedSrc = d.exists ? diagramUrl(d.id, 'embed', { mtimeMs: d.mtimeMs }) : '';
    const openSrc = d.exists ? diagramUrl(d.id, 'open', { mtimeMs: d.mtimeMs }) : '#';
    const pathText = d.displayPath || d.filePath || '';
    const actsHtml = d.exists ? `
      <div class="detail-diag-acts">
        <button type="button" class="mini primary-soft btn-ico" data-diag-expand="${esc(d.id)}" title="展開全螢幕互動檢視">${ico('maximize-2', 'ico-xs')}<span>全螢幕</span></button>
        <button type="button" class="mini btn-ico" data-diag-refresh="${esc(d.id)}" title="重新載入圖表">${ico('rotate-cw', 'ico-xs')}<span>重載</span></button>
        <a class="diag-link-btn" href="${esc(openSrc)}" target="_blank" rel="noopener noreferrer" title="在新分頁開啟原始互動圖表">${ico('external-link', 'ico-xs')}<span>新分頁</span></a>
        ${d.filePath ? `<button type="button" class="mini btn-ico" data-diag-copy="${esc(d.filePath)}" title="複製檔案路徑">${ico('copy', 'ico-xs')}<span>複製路徑</span></button>` : ''}
      </div>` : (d.filePath ? `
      <div class="detail-diag-acts">
        <button type="button" class="mini btn-ico" data-diag-copy="${esc(d.filePath)}" title="複製檔案路徑">${ico('copy', 'ico-xs')}<span>複製路徑</span></button>
      </div>` : '');
    const viewerHtml = d.exists
      ? `<div class="detail-diag-frame-wrap">
          <iframe class="diag-iframe" data-diag-frame="${esc(d.id)}" title="${esc(d.title || 'Archify 說明圖')}" src="${esc(embedSrc)}" sandbox="allow-scripts allow-downloads allow-popups allow-forms allow-modals"></iframe>
        </div>`
      : `<div class="detail-diag-missing">
          ${ico('alert-circle', 'ico')}
          <div>找不到這個 Archify 圖表檔案（可能已被移動、刪除或尚未寫入完成）</div>
          ${d.filePath ? `<code>${esc(d.filePath)}</code>` : ''}
        </div>`;
    body.innerHTML = `<div class="detail-diagram">
      <div class="detail-diag-bar">
        <span class="diag-badge">${esc(d.diagramTypeLabel || '說明圖')}</span>
        <span class="detail-diag-path" title="${esc(d.filePath || pathText)}">${esc(pathText)}</span>
        ${actsHtml}
      </div>
      ${viewerHtml}
    </div>`;
    renderedDetail = { id, headerSig, itemSigs: [] };
    if (scrollTop) body.scrollTop = 0;
    return;
  }

  const atBottom = body.scrollTop + body.clientHeight >= body.scrollHeight - 30;
  const canPatch = !scrollTop
    && renderedDetail.id === id
    && renderedDetail.headerSig === headerSig
    && renderedDetail.itemSigs.length > 0
    && d.items.length >= renderedDetail.itemSigs.length;

  if (canPatch) {
    const itemsHost = body.querySelector('.detail-items');
    if (itemsHost && itemsHost.children.length === renderedDetail.itemSigs.length) {
      for (let i = 0; i < d.items.length; i++) {
        if (i < renderedDetail.itemSigs.length) {
          if (itemSigs[i] === renderedDetail.itemSigs[i]) continue;
          const prevEl = itemsHost.children[i];
          const wasOpen = prevEl && prevEl.tagName === 'DETAILS' && prevEl.open;
          const nextEl = makeDetailElement(renderDetailItemHtml(d.items[i]));
          if (nextEl) {
            if (wasOpen && nextEl.tagName === 'DETAILS') nextEl.open = true;
            prevEl.replaceWith(nextEl);
          }
        } else {
          const nextEl = makeDetailElement(renderDetailItemHtml(d.items[i]));
          if (nextEl) itemsHost.appendChild(nextEl);
        }
      }
      renderedDetail.itemSigs = itemSigs;
      if (atBottom) body.scrollTop = body.scrollHeight;
      return;
    }
  }

  const parts = [];
  const imgs = (d.images || []).filter(src => /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(src))
    .map(src => `<a href="${src}" target="_blank" rel="noopener noreferrer"><img src="${src}" alt="附加圖片"></a>`).join('');
  if (d.kind !== 'root') parts.push(`<div class="msg user">${esc(d.text)}${imgs ? `<div class="imgs">${imgs}</div>` : ''}</div>`);
  if (d.summary) {
    parts.push(`<div class="detail-diagrams-bar detail-summary-bar">
      <div class="detail-diagrams-label">${ico('sparkles', 'ico-xs')}<span>本回合 AI 摘要圖卡</span></div>
      <div class="detail-diagrams-list">
        <button type="button" class="detail-diag-chip" data-diag-jump="${esc(d.summary.id)}"><span class="sum-badge">${d.summary.status === 'generating' ? '生成中…' : `${d.summary.itemCount} 重點`}</span><span class="diag-chip-title">${esc(d.summary.title)}</span></button>
      </div>
    </div>`);
  }
  if (Array.isArray(d.artifacts) && d.artifacts.length) {
    parts.push(`<div class="detail-diagrams-bar detail-artifacts-bar">
      <div class="detail-diagrams-label">${ico('file-text', 'ico-xs')}<span>本回合產出的文件（${d.artifacts.length}）</span></div>
      <div class="detail-diagrams-list">${d.artifacts.map(art =>
        `<button type="button" class="detail-diag-chip" data-diag-jump="${esc(art.id)}" title="切換檢視：${esc(art.displayPath || art.title)}"><span class="art-badge ${art.artifactType === 'html' ? 'html' : 'md'}">${art.artifactType === 'html' ? 'HTML' : 'MD'}</span><span class="diag-chip-title">${esc(art.title)}</span></button>`
      ).join('')}</div>
    </div>`);
  }
  if (Array.isArray(d.diagrams) && d.diagrams.length) {
    parts.push(`<div class="detail-diagrams-bar">
      <div class="detail-diagrams-label">${ico('workflow', 'ico-xs')}<span>本回合產出的 Archify 說明圖（${d.diagrams.length}）</span></div>
      <div class="detail-diagrams-list">${d.diagrams.map(diag =>
        `<button type="button" class="detail-diag-chip" data-diag-jump="${esc(diag.id)}" title="切換檢視：${esc(diag.displayPath || diag.title)}"><span class="diag-badge">${esc(diag.diagramTypeLabel || '說明圖')}</span><span class="diag-chip-title">${esc(diag.title)}</span></button>`
      ).join('')}</div>
    </div>`);
  }
  if (d.items.length) {
    parts.push(`<div class="detail-items">${d.items.map(renderDetailItemHtml).join('')}</div>`);
  } else if (d.kind !== 'root') {
    const emptyMsg = d.kind === 'subagent'
      ? (d.subagentStatus === 'running' ? '（子代理正在執行中，步驟會即時更新…）' : '（找不到這個子代理的詳細執行紀錄）')
      : '（這個回合沒有回覆，或還在進行中）';
    parts.push(`<div class="muted">${emptyMsg}</div>`);
  }
  body.innerHTML = parts.join('');
  renderedDetail = { id, headerSig, itemSigs };
  if (scrollTop) body.scrollTop = 0;
  else if (atBottom) body.scrollTop = body.scrollHeight;
}

let detailRefreshTimer = null;
let lastDetailRefreshAt = 0;
let lastSideCardRefreshSig = '';
function sideCardTreeSig(t) {
  if (!t) return '';
  if (t.kind === 'diagram') return `d:${t.id}:${t.exists ? 1 : 0}:${t.hasSvg ? 1 : 0}:${Math.floor(t.mtimeMs || 0)}:${t.text || ''}`;
  if (t.kind === 'artifact') return `a:${t.id}:${t.exists ? 1 : 0}:${Math.floor(t.mtimeMs || 0)}:${t.text || ''}`;
  if (t.kind === 'summary') return `s:${t.id}:${t.summaryStatus || ''}:${t.updatedAt || ''}:${t.summaryError || ''}:${(t.summaryItems || []).length}`;
  if (t.kind === 'synthesis') return `y:${t.id}:${t.synthesisStatus || ''}:${t.updatedAt || ''}:${t.synthesisError || ''}:${(t.synthesisPoints || []).length}`;
  return '';
}
function refreshDetailIfLive() {
  if ($('detail').classList.contains('hidden') || !state.selected) return;
  const t = findTurn(state.selected);
  if (!t) return;
  const isLiveTurn = t.leaves.some(id => state.tree.status[id] && (state.tree.status[id].alive || state.tree.status[id].external));
  const isLiveSub = t.kind === 'subagent' && (t.running || (t.sessionId && state.tree.status[t.sessionId] && (state.tree.status[t.sessionId].alive || state.tree.status[t.sessionId].external)));
  let isChangedSideCard = false;
  if (t.kind === 'diagram' || t.kind === 'artifact' || t.kind === 'summary' || t.kind === 'synthesis') {
    const curSig = sideCardTreeSig(t);
    if (curSig !== lastSideCardRefreshSig) {
      lastSideCardRefreshSig = curSig;
      isChangedSideCard = true;
    } else if ((t.kind === 'summary' && t.summaryStatus === 'generating') || (t.kind === 'synthesis' && t.synthesisStatus === 'generating')) {
      isChangedSideCard = true;
    }
  }
  if (!isLiveTurn && !isLiveSub && !isChangedSideCard) return;
  const now = Date.now();
  const wait = 1500 - (now - lastDetailRefreshAt);
  if (wait <= 0) {
    clearTimeout(detailRefreshTimer);
    detailRefreshTimer = null;
    lastDetailRefreshAt = now;
    loadDetail(state.selected, false);
  } else if (!detailRefreshTimer) {
    detailRefreshTimer = setTimeout(() => {
      detailRefreshTimer = null;
      if (!$('detail').classList.contains('hidden') && state.selected) {
        lastDetailRefreshAt = Date.now();
        loadDetail(state.selected, false);
      }
    }, wait);
  }
}

// ---------- 節點標註（標題、備註、tags） ----------
const annState = { id: null, tags: [], timer: null, dirty: false };
function turnAnn(id) {
  const t = findTurn(id);
  return (t && t.ann) || { title: '', note: '', tags: [] };
}
function fillAnnot(id) {
  const root = id === 'root';
  $('annot').classList.toggle('hidden', root);
  if (root) { annState.id = null; return; }
  if (annState.id === id && (annState.dirty || $('annot').contains(document.activeElement))) return;
  if (annState.id && annState.id !== id && annState.dirty) saveAnnot();
  const a = turnAnn(id);
  annState.id = id;
  annState.tags = [...a.tags];
  annState.dirty = false;
  $('annTitle').value = a.title;
  $('annNote').value = a.note;
  autoGrow($('annNote'));
  renderAnnTags();
  $('annState').textContent = a.updatedAt ? `已儲存 · ${fmtTime(a.updatedAt)}` : '';
}
function renderAnnTags() {
  const box = $('annTags');
  box.querySelectorAll('.chip-tag').forEach(el => el.remove());
  const input = $('annTagInput');
  for (const t of annState.tags) {
    const el = document.createElement('span');
    el.className = 'chip-tag';
    el.innerHTML = `#${esc(t)}<button type="button" aria-label="移除標籤 ${esc(t)}" title="移除">${ico('x', 'ico-xs')}</button>`;
    el.querySelector('button').addEventListener('click', () => {
      annState.tags = annState.tags.filter(x => x !== t);
      renderAnnTags(); queueSave(0);
    });
    box.insertBefore(el, input);
  }
}
function autoGrow(ta) { ta.style.height = 'auto'; ta.style.height = Math.min(220, ta.scrollHeight + 2) + 'px'; }
function queueSave(ms = 600) {
  annState.dirty = true;
  $('annState').textContent = '編輯中…';
  clearTimeout(annState.timer);
  annState.timer = setTimeout(saveAnnot, ms);
}
async function saveAnnot() {
  clearTimeout(annState.timer);
  const id = annState.id;
  if (!id || !annState.dirty) return;
  annState.dirty = false;
  const body = {
    id,
    title: $('annTitle').value,
    note: $('annNote').value,
    tags: annState.tags,
    groupKey: state.current ? state.current.key : '',
  };
  try {
    const d = await post('/api/annotate', body);
    const t = findTurn(id);
    if (t) { t.ann = d.ann; renderTree(); }
    if (annState.id === id) $('annState').textContent = d.ann ? `已儲存 · ${fmtTime(d.ann.updatedAt)}` : '已清除';
    loadTags();
    state.groupsEtag = '';
    loadGroups({ force: true });
  } catch (err) {
    annState.dirty = true;
    $('annState').textContent = '儲存失敗：' + err.message;
  }
}
function addTagFromInput() {
  const v = $('annTagInput').value.trim().replace(/^#/, '');
  $('annTagInput').value = '';
  if (!v || annState.tags.some(t => t.toLowerCase() === v.toLowerCase())) return;
  annState.tags.push(v);
  renderAnnTags(); queueSave(0);
}
$('annTitle').addEventListener('input', () => queueSave());
$('annNote').addEventListener('input', () => { autoGrow($('annNote')); queueSave(); });
$('annTitle').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); $('annTitle').blur(); } });
$('annTagInput').addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter' || e.key === ',' || e.key === '，') { e.preventDefault(); addTagFromInput(); }
  else if (e.key === 'Backspace' && !$('annTagInput').value && annState.tags.length) { annState.tags.pop(); renderAnnTags(); queueSave(0); }
});
$('annTagInput').addEventListener('change', () => { if ($('annTagInput').value.trim()) addTagFromInput(); });
['annTitle', 'annNote'].forEach(k => $(k).addEventListener('blur', () => { if (annState.dirty) saveAnnot(); }));
$('annTags').addEventListener('click', (e) => { if (e.target === $('annTags')) $('annTagInput').focus(); });
window.addEventListener('beforeunload', () => { if (annState.dirty) saveAnnot(); });

async function loadTags() {
  let tags = [];
  try { tags = await (await fetch('/api/tags')).json(); } catch { return; }
  $('tagList').innerHTML = tags.map(t => `<option value="${esc(t.name)}">`).join('');
  const sel = $('tagFilter'), cur = sel.value;
  sel.innerHTML = '<option value="">Tag：全部</option>' + tags.map(t => `<option value="${esc(t.name)}">#${esc(t.name)}（${t.n}）</option>`).join('');
  sel.value = tags.some(t => t.name === cur) ? cur : '';
  if (sel.value !== cur) { state.tagFilter = sel.value; renderTree(); }
}
$('tagFilter').addEventListener('change', () => { state.tagFilter = $('tagFilter').value; renderTree(); });
loadTags();

function closeDetail() {
  if (annState.dirty) saveAnnot();
  clearTimeout(detailRefreshTimer);
  detailRefreshTimer = null;
  annState.id = null;
  $('detail').classList.add('hidden');
  state.selected = null;
  state.selectedKnowledgeId = null;
  state.selectedKnowledgeRelFile = '';
  $('annot').classList.remove('hidden');
  document.querySelectorAll('.kcard.sel').forEach(el => el.classList.remove('sel'));
  renderTermContextBar();
  detailSig = '';
  lastSideCardRefreshSig = '';
  renderedDetail = { id: null, headerSig: '', itemSigs: [] };
  document.querySelectorAll('.node.sel').forEach(el => {
    el.classList.remove('sel');
    const rec = nodeDomCache.get(el.dataset.id);
    if (rec) rec.cls = el.className;
  });
  syncDrawerBackdrop();
}
$('closeDetail').addEventListener('click', closeDetail);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && e.target.closest && e.target.closest('#annot')) { e.target.blur(); return; }
  // 焦點在終端機或 modal dialog 裡時，不要把 Esc 吃掉（終端機裡的 Claude Code 需要 Esc）
  if (e.key === 'Escape' && !e.target.closest('#termPanel, dialog, .rename-input')) {
    if (isNarrow() && !$('side').classList.contains('hidden')) setSideOpen(false);
    else closeDetail();
  }
});

// ---------- 左右面板拖拉寬度（桌機模式，窄螢幕自動交由抽屜 CSS 控制） ----------
function makeResizable({ panel, handle, key, def, min, dir }) {
  const clamp = (w) => {
    const otherId = panel === 'side' ? 'detail' : 'side';
    const otherEl = $(otherId);
    const otherW = (otherEl.classList.contains('hidden') || (otherId === 'detail' && state.detailFloat)) ? 0 : otherEl.offsetWidth;
    const max = Math.max(min, window.innerWidth - otherW - 380);
    return Math.min(max, Math.max(min, Math.round(w)));
  };
  const set = (w) => {
    if (isNarrow()) { $(panel).style.width = ''; return def; }
    if (panel === 'detail' && state.detailFloat) return def;
    w = clamp(w);
    $(panel).style.width = w + 'px';
    return w;
  };
  const restore = () => set(Number(store.get(key, def)) || def);
  resizers.push({ panel, restore });
  restore();

  const h = $(handle);
  let start = null;
  h.addEventListener('pointerdown', (e) => {
    if (isNarrow()) return;
    e.preventDefault();
    if (panel === 'detail' && state.detailFloat) {
      const r = $('detail').getBoundingClientRect();
      start = { mode: 'float-l', x: e.clientX, left: r.left, right: r.right, top: r.top, h: r.height };
    } else {
      start = { mode: 'dock', x: e.clientX, w: $(panel).offsetWidth };
    }
    h.setPointerCapture(e.pointerId);
    h.classList.add('dragging');
    document.body.classList.add('resizing');
  });
  h.addEventListener('pointermove', (e) => {
    if (!start) return;
    if (start.mode === 'float-l') {
      const dx = e.clientX - start.x;
      const maxLeft = start.right - 280;
      const newLeft = Math.min(maxLeft, Math.max(8, Math.round(start.left + dx)));
      const newW = start.right - newLeft;
      detailFloatRect = { x: newLeft, y: start.top, w: newW, h: start.h };
      applyFloatRectStyle(detailFloatRect);
    } else {
      set(start.w + dir * (e.clientX - start.x));
    }
  });
  const end = () => {
    if (!start) return;
    const mode = start.mode;
    start = null;
    h.classList.remove('dragging');
    document.body.classList.remove('resizing');
    if (mode === 'float-l') saveDetailFloatRect();
    else store.set(key, String($(panel).offsetWidth));
  };
  h.addEventListener('pointerup', end);
  h.addEventListener('pointercancel', end);
  h.addEventListener('dblclick', () => {
    if (isNarrow()) return;
    if (panel === 'detail' && state.detailFloat) {
      detailFloatRect = defaultFloatRect();
      applyFloatRectStyle(detailFloatRect);
      saveDetailFloatRect();
    } else {
      store.set(key, String(set(def)));
    }
  });
}
makeResizable({ panel: 'detail', handle: 'detailResizer', key: 'ct.detailW', def: 440, min: 280, dir: -1 });
makeResizable({ panel: 'side', handle: 'sideResizer', key: 'ct.sideW', def: 280, min: 190, dir: 1 });

// ---------- 右拉欄浮動視窗／拖拉停靠（桌機模式可浮動覆蓋終端機右側） ----------
state.detailFloat = store.get('ct.detailFloat', '0') === '1';
let detailFloatRect = null;
try {
  const savedRect = JSON.parse(store.get('ct.detailFloatRect', ''));
  if (savedRect && Number.isFinite(savedRect.x) && Number.isFinite(savedRect.y) && Number.isFinite(savedRect.w) && Number.isFinite(savedRect.h)) {
    detailFloatRect = savedRect;
  }
} catch { /* ignore */ }

function defaultFloatRect() {
  const w = Math.min(520, Math.max(320, Number(store.get('ct.detailW', 440)) || 440));
  const h = Math.min(640, Math.max(300, Math.round((window.innerHeight - 64) * 0.78)));
  const x = Math.max(12, window.innerWidth - w - 16);
  const y = 60;
  return { x, y, w, h };
}

function clampFloatRect(rect) {
  const minW = 280, minH = 220;
  const maxW = Math.max(minW, window.innerWidth - 16);
  const maxH = Math.max(minH, window.innerHeight - 60);
  const w = Math.min(maxW, Math.max(minW, Math.round(rect.w)));
  const h = Math.min(maxH, Math.max(minH, Math.round(rect.h)));
  const maxX = Math.max(8, window.innerWidth - w - 8);
  const maxY = Math.max(52, window.innerHeight - Math.min(h, 120));
  const x = Math.min(maxX, Math.max(8, Math.round(rect.x)));
  const y = Math.min(maxY, Math.max(52, Math.round(rect.y)));
  return { x, y, w, h };
}

function applyFloatRectStyle(rect) {
  const el = $('detail');
  el.style.left = rect.x + 'px';
  el.style.top = rect.y + 'px';
  el.style.width = rect.w + 'px';
  el.style.height = rect.h + 'px';
}

function saveDetailFloatRect() {
  if (!detailFloatRect) return;
  store.set('ct.detailFloatRect', JSON.stringify(detailFloatRect));
}

function updateDetailFloatBtn() {
  const btn = $('detailFloatBtn');
  if (!btn) return;
  const floating = state.detailFloat && !isNarrow();
  btn.classList.toggle('on', floating);
  btn.setAttribute('aria-pressed', String(floating));
  btn.title = floating ? '停靠回右側欄' : '切換為浮動視窗（可拖拉覆蓋終端機右側）';
  btn.innerHTML = ico(floating ? 'panel-right' : 'float-win', 'ico-sm');
}

function applyDetailFloat({ fitTerm = true } = {}) {
  const el = $('detail');
  const floating = state.detailFloat && !isNarrow();
  el.classList.toggle('floating', floating);
  updateDetailFloatBtn();
  if (floating) {
    detailFloatRect = clampFloatRect(detailFloatRect || defaultFloatRect());
    applyFloatRectStyle(detailFloatRect);
  } else {
    el.style.left = '';
    el.style.top = '';
    el.style.height = '';
    if (!isNarrow()) {
      for (const r of resizers) if (r.panel === 'detail') r.restore();
    } else {
      el.style.width = '';
    }
  }
  if (fitTerm && window.TermPanel) {
    requestAnimationFrame(() => window.TermPanel.fitActive());
  }
}

function setDetailFloat(next, customRect = null) {
  state.detailFloat = !!next;
  store.set('ct.detailFloat', state.detailFloat ? '1' : '0');
  if (customRect) {
    detailFloatRect = clampFloatRect(customRect);
    saveDetailFloatRect();
  }
  applyDetailFloat({ fitTerm: true });
}

const detailFloatBtn = $('detailFloatBtn');
if (detailFloatBtn) {
  detailFloatBtn.addEventListener('click', () => {
    if (isNarrow()) return;
    setDetailFloat(!state.detailFloat);
  });
}

// 拖拉詳情標題列：停靠時拖出自動變浮動視窗；浮動時可任意移動，拖至視窗右緣自動停靠
(function initDetailFloatDrag() {
  const head = $('detailHead');
  const detail = $('detail');
  const dockHint = $('detailDockHint');
  if (!head || !detail) return;

  let d = null;
  const showDockHint = (show) => {
    if (!dockHint) return;
    dockHint.classList.toggle('hidden', !show);
    if (show) {
      const mainEl = document.querySelector('.main');
      const termPanel = $('termPanel');
      const wide = mainEl && mainEl.classList.contains('term-wide');
      const bottomPx = wide && termPanel ? (termPanel.offsetHeight + 6) : 6;
      dockHint.style.bottom = bottomPx + 'px';
    }
  };

  head.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || isNarrow() || e.target.closest('button')) return;
    e.preventDefault();
    const r = detail.getBoundingClientRect();
    d = {
      sx: e.clientX,
      sy: e.clientY,
      rect: r,
      wasFloat: state.detailFloat,
      active: false,
      leftEdge: state.detailFloat, // 從停靠右欄拖出時，需先離開右緣才允許再次觸發右緣停靠
      willDock: false,
      anchorX: e.clientX - r.left,
      anchorY: e.clientY - r.top,
      w: r.width,
      h: r.height,
    };
    head.setPointerCapture(e.pointerId);
  });

  head.addEventListener('pointermove', (e) => {
    if (!d) return;
    if (!d.active) {
      if (Math.hypot(e.clientX - d.sx, e.clientY - d.sy) < 8) return;
      d.active = true;
      detail.classList.add('dragging-float');
      document.body.classList.add('floating-drag');
      if (!d.wasFloat) {
        const defH = detailFloatRect ? detailFloatRect.h : defaultFloatRect().h;
        d.w = Math.min(540, Math.max(300, Math.round(d.rect.width)));
        d.h = Math.min(window.innerHeight - 60, Math.max(240, defH));
        d.anchorX = Math.min(d.w - 40, Math.max(20, d.sx - d.rect.left));
        d.anchorY = Math.min(36, Math.max(10, d.sy - d.rect.top));
        state.detailFloat = true;
        detail.classList.add('floating');
        updateDetailFloatBtn();
        if (window.TermPanel) requestAnimationFrame(() => window.TermPanel.fitActive());
      }
    }
    if (!d.leftEdge && e.clientX < window.innerWidth - 96) {
      d.leftEdge = true;
    }
    const nx = e.clientX - d.anchorX;
    const ny = e.clientY - d.anchorY;
    detailFloatRect = clampFloatRect({ x: nx, y: ny, w: d.w, h: d.h });
    applyFloatRectStyle(detailFloatRect);
    d.willDock = d.leftEdge && e.clientX >= window.innerWidth - 36;
    showDockHint(d.willDock);
  });

  const end = () => {
    if (!d) return;
    const wasActive = d.active;
    const willDock = d.willDock;
    d = null;
    detail.classList.remove('dragging-float');
    document.body.classList.remove('floating-drag');
    showDockHint(false);
    if (!wasActive) return;
    if (willDock) {
      setDetailFloat(false);
    } else {
      store.set('ct.detailFloat', '1');
      saveDetailFloatRect();
      applyDetailFloat({ fitTerm: true });
    }
  };
  head.addEventListener('pointerup', end);
  head.addEventListener('pointercancel', end);
  head.addEventListener('dblclick', (e) => {
    if (isNarrow() || e.target.closest('button')) return;
    setDetailFloat(!state.detailFloat);
  });
})();

// 浮動詳情視窗的右／下／左下／右下縮放把手
(function initDetailFloatResizers() {
  const detail = $('detail');
  if (!detail) return;
  for (const h of detail.querySelectorAll('.float-resizer[data-fresize]')) {
    const mode = h.dataset.fresize;
    let s = null;
    h.addEventListener('pointerdown', (e) => {
      if (isNarrow() || !state.detailFloat) return;
      e.preventDefault();
      const r = detail.getBoundingClientRect();
      s = { sx: e.clientX, sy: e.clientY, x: r.left, y: r.top, w: r.width, h: r.height, right: r.right };
      h.setPointerCapture(e.pointerId);
      h.classList.add('dragging');
      document.body.classList.add('resizing');
    });
    h.addEventListener('pointermove', (e) => {
      if (!s) return;
      const dx = e.clientX - s.sx;
      const dy = e.clientY - s.sy;
      let { x, y, w, h: hh } = s;
      if (mode === 'r' || mode === 'br') {
        w = Math.min(window.innerWidth - x - 8, Math.max(280, Math.round(s.w + dx)));
      }
      if (mode === 'bl') {
        const newLeft = Math.min(s.right - 280, Math.max(8, Math.round(s.x + dx)));
        x = newLeft;
        w = s.right - newLeft;
      }
      if (mode === 'b' || mode === 'bl' || mode === 'br') {
        hh = Math.min(window.innerHeight - y - 8, Math.max(220, Math.round(s.h + dy)));
      }
      detailFloatRect = { x, y, w, h: hh };
      applyFloatRectStyle(detailFloatRect);
    });
    const end = () => {
      if (!s) return;
      s = null;
      h.classList.remove('dragging');
      document.body.classList.remove('resizing');
      saveDetailFloatRect();
    };
    h.addEventListener('pointerup', end);
    h.addEventListener('pointercancel', end);
  }
})();

applyDetailFloat({ fitTerm: false });

window.addEventListener('resize', () => {
  if (!isNarrow()) {
    for (const r of resizers) r.restore();
    applyDetailFloat({ fitTerm: false });
  }
});

// ---------- 新對話 Modal (<dialog closedby="any">) ----------
const newDialog = $('newDialog');
let newEngine = normalizeNewEngine(store.get('ct.newEngine', 'claude'));

function setNewEngine(eng) {
  newEngine = normalizeNewEngine(eng);
  store.set('ct.newEngine', newEngine);
  for (const b of $('nbEngine').querySelectorAll('button[data-engine]')) {
    const on = b.dataset.engine === newEngine;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  }
  const hint = $('nbHint');
  if (hint) {
    hint.textContent = newEngine === 'shell'
      ? '直接開啟一般系統終端機，可自由執行指令或手動啟動 claude / agy；開啟新對話後心智圖一樣會自動同步。'
      : '會在下方內嵌終端機直接啟動原生 CLI，開始對話後心智圖會自動同步。';
  }
}

$('nbEngine').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-engine]');
  if (b) setNewEngine(b.dataset.engine);
});

function openNewDialog() {
  if (state.srcFilter === 'claude' || state.srcFilter === 'agy') setNewEngine(state.srcFilter);
  else setNewEngine(newEngine);
  const cwds = [...new Set(state.groups.map(g => g.cwd).filter(Boolean))];
  $('cwdList').innerHTML = cwds.slice(0, 30).map(c => `<option value="${esc(c)}">`).join('');
  $('nbCwd').value = (state.tree && state.tree.cwd) || (state.current && state.current.cwd) || cwds[0] || '';
  newDialog.showModal();
  $('nbCwd').select();
}

$('exportJsonBtn').addEventListener('click', async () => {
  if (!state.current) return;
  const btn = $('exportJsonBtn');
  btn.disabled = true;
  try {
    const r = await fetch(groupUrl('export'));
    if (!r.ok) {
      const errData = await r.json().catch(() => ({}));
      throw new Error((errData && errData.error) || `HTTP ${r.status}`);
    }
    const hdrName = r.headers.get('x-export-filename');
    const rawTitle = (state.tree && state.tree.title) || state.current.key;
    const fallbackBase = String(rawTitle).replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80) || 'session-mind';
    let filename = `${fallbackBase}.json`;
    if (hdrName) {
      try { filename = decodeURIComponent(hdrName); } catch { /* fallback */ }
    }
    const cnt = Number(r.headers.get('x-export-node-count') || 0);
    // 直接以 Blob 下載，避免大對話 JSON（數十 MB）在前端主執行緒整份 JSON.parse 造成分頁凍結
    const blob = await r.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(`已匯出 JSON：${filename}（${cnt} 個節點）`);
  } catch (err) {
    toast('匯出 JSON 失敗：' + err.message, 6000);
  } finally {
    btn.disabled = !state.current;
  }
});

$('newBtn').addEventListener('click', openNewDialog);
$('termEmptyNew').addEventListener('click', openNewDialog);
$('nbCancel').addEventListener('click', () => newDialog.close('cancel'));
$('nsoBackBtn').addEventListener('click', () => {
  if (state.pendingNew && state.pendingNew.engine === 'shell') {
    state.pendingNew.dismissed = true;
  }
  clearPendingNew({ restoreHeader: true });
});

newDialog.addEventListener('close', async () => {
  const action = newDialog.returnValue;
  newDialog.returnValue = '';
  if (action !== 'start') return;
  const cwd = $('nbCwd').value.trim();
  const { cols, rows } = window.TermPanel.estimateSize();
  try {
    const d = await post('/api/terminals/new', { engine: newEngine, cwd, cols, rows });
    window.TermPanel.openOrFocus(d.term);
    enterPendingNew({ termId: d.term.id, engine: d.engine, cwd: (d.term && d.term.cwd) || cwd });
    if (d.engine === 'agy') watchNewSession({ agySince: d.startedAt, termId: d.term.id });
    else if (d.engine === 'shell') watchNewSession({ shellSince: d.startedAt, termId: d.term.id });
    else watchNewSession({ sessionId: d.sessionId, termId: d.term.id });
  } catch (err) {
    toast('啟動終端機失敗：' + err.message, 6000);
  }
});

// ---------- 全螢幕預覽 Modal（Archify 圖表 / HTML / Markdown 文件）與詳情面板事件 ----------
const diagramDialog = $('diagramDialog');
let activeModal = { kind: '', id: '', artifactType: '' };

function openDiagramModal(id) {
  if (!state.current || !state.tree) return;
  const turn = findTurn(id);
  if (!turn || turn.kind !== 'diagram') return;
  if (!turn.exists) {
    toast('找不到這個 Archify 圖表檔案（可能已被移動或刪除）', 3500);
    return;
  }
  activeModal = { kind: 'diagram', id, artifactType: '' };
  $('diagModalTitle').textContent = (turn.ann && turn.ann.title) || turn.text || 'Archify 說明圖';
  $('diagModalType').textContent = turn.diagramTypeLabel || '說明圖';
  $('diagModalType').className = 'diag-badge';
  $('diagModalPath').textContent = turn.displayPath || turn.filePath || '';
  $('diagModalPath').title = turn.filePath || turn.displayPath || '';
  $('diagModalCopy').classList.add('hidden');
  $('diagModalOpenTab').classList.remove('hidden');
  $('diagModalOpenTab').href = diagramUrl(id, 'open', { mtimeMs: turn.mtimeMs });
  $('diagModalMd').classList.add('hidden');
  $('diagModalMd').innerHTML = '';
  const frame = $('diagModalFrame');
  frame.classList.remove('hidden');
  frame.setAttribute('sandbox', 'allow-scripts allow-downloads allow-popups allow-forms allow-modals');
  frame.src = diagramUrl(id, 'embed', { mtimeMs: turn.mtimeMs });
  if (!diagramDialog.open) diagramDialog.showModal();
}

async function loadModalMd(id, bust = 0) {
  const box = $('diagModalMd');
  box.innerHTML = '<div class="muted">載入 Markdown 內容中…</div>';
  try {
    const r = await fetch(artifactUrl(id, 'json', { bust }));
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    if (activeModal.kind === 'artifact' && activeModal.id === id) {
      box.innerHTML = md(data.content || '');
    }
  } catch (err) {
    box.innerHTML = `<div class="muted">讀取 Markdown 失敗：${esc(err.message)}</div>`;
  }
}

function openArtifactModal(id) {
  if (!state.current || !state.tree) return;
  const turn = findTurn(id);
  if (!turn || turn.kind !== 'artifact') return;
  if (!turn.exists) {
    toast('找不到這個檔案（可能已被移動或刪除）', 3500);
    return;
  }
  const isHtml = turn.artifactType === 'html';
  activeModal = { kind: 'artifact', id, artifactType: turn.artifactType || 'md' };
  $('diagModalTitle').textContent = (turn.ann && turn.ann.title) || turn.text || (isHtml ? 'HTML 文件' : 'Markdown 文件');
  $('diagModalType').textContent = isHtml ? 'HTML' : 'MD';
  $('diagModalType').className = isHtml ? 'art-badge html' : 'art-badge md';
  $('diagModalPath').textContent = turn.displayPath || turn.filePath || '';
  $('diagModalPath').title = turn.filePath || turn.displayPath || '';
  $('diagModalCopy').classList.remove('hidden');
  $('diagModalCopy').querySelector('span').textContent = isHtml ? '複製寄信用' : '複製 Markdown';
  const frame = $('diagModalFrame');
  const mdBox = $('diagModalMd');
  if (isHtml) {
    $('diagModalOpenTab').classList.remove('hidden');
    $('diagModalOpenTab').href = artifactUrl(id, 'open', { mtimeMs: turn.mtimeMs });
    mdBox.classList.add('hidden');
    mdBox.innerHTML = '';
    frame.classList.remove('hidden');
    frame.setAttribute('sandbox', 'allow-popups');
    frame.src = artifactUrl(id, 'embed', { mtimeMs: turn.mtimeMs });
  } else {
    $('diagModalOpenTab').classList.add('hidden');
    frame.classList.add('hidden');
    frame.src = 'about:blank';
    mdBox.classList.remove('hidden');
    loadModalMd(id, 0);
  }
  if (!diagramDialog.open) diagramDialog.showModal();
}

$('diagModalClose').addEventListener('click', () => diagramDialog.close());
$('diagModalCopy').addEventListener('click', () => {
  if (activeModal.kind === 'artifact' && activeModal.id) {
    copyArtifactContent(activeModal.id, activeModal.artifactType === 'html' ? 'default' : 'raw');
  }
});
$('diagModalRefresh').addEventListener('click', () => {
  if (!activeModal.id) return;
  const bust = Date.now();
  if (activeModal.kind === 'diagram') {
    $('diagModalFrame').src = diagramUrl(activeModal.id, 'embed', { bust });
    $('diagModalOpenTab').href = diagramUrl(activeModal.id, 'open', { bust });
  } else if (activeModal.kind === 'artifact') {
    if (activeModal.artifactType === 'html') {
      $('diagModalFrame').src = artifactUrl(activeModal.id, 'embed', { bust });
      $('diagModalOpenTab').href = artifactUrl(activeModal.id, 'open', { bust });
    } else {
      loadModalMd(activeModal.id, bust);
    }
  }
});
diagramDialog.addEventListener('close', () => {
  activeModal = { kind: '', id: '', artifactType: '' };
  $('diagModalFrame').src = 'about:blank';
  $('diagModalMd').innerHTML = '';
});

$('detailBody').addEventListener('click', async (e) => {
  const expandBtn = e.target.closest('[data-diag-expand]');
  if (expandBtn) {
    openDiagramModal(expandBtn.dataset.diagExpand);
    return;
  }
  const artExpandBtn = e.target.closest('[data-art-expand]');
  if (artExpandBtn) {
    openArtifactModal(artExpandBtn.dataset.artExpand);
    return;
  }
  const artCopyRich = e.target.closest('[data-art-copy-rich]');
  if (artCopyRich) {
    await copyArtifactContent(artCopyRich.dataset.artCopyRich, 'rich');
    return;
  }
  const artCopyRaw = e.target.closest('[data-art-copy-raw]');
  if (artCopyRaw) {
    await copyArtifactContent(artCopyRaw.dataset.artCopyRaw, 'raw');
    return;
  }
  const artRefresh = e.target.closest('[data-art-refresh]');
  if (artRefresh) {
    const id = artRefresh.dataset.artRefresh;
    const iframe = $('detailBody').querySelector(`iframe[data-art-frame="${CSS.escape(id)}"]`);
    if (iframe) {
      iframe.src = artifactUrl(id, 'embed', { bust: Date.now() });
    } else {
      const box = $('detailBody').querySelector(`[data-art-md="${CSS.escape(id)}"]`);
      if (box) {
        try {
          const r = await fetch(artifactUrl(id, 'json', { bust: Date.now() }));
          if (r.ok) {
            const data = await r.json();
            box.innerHTML = md(data.content || '');
            toast('已重新載入 Markdown', 1800);
          }
        } catch { /* ignore */ }
      }
    }
    return;
  }
  const sumRegen = e.target.closest('[data-sum-regen]');
  if (sumRegen) {
    const parentId = sumRegen.dataset.sumRegen;
    const input = $('detailBody').querySelector('.sum-custom-prompt');
    const customPrompt = input ? input.value.trim() : '';
    triggerSummary(parentId, { customPrompt });
    return;
  }
  const sumDel = e.target.closest('[data-sum-delete]');
  if (sumDel) {
    deleteSummary(sumDel.dataset.sumDelete);
    return;
  }
  const sumCopy = e.target.closest('[data-sum-copy]');
  if (sumCopy) {
    const id = sumCopy.dataset.sumCopy;
    const t = findTurn(id);
    if (t && t.kind === 'summary') {
      const lines = [`## ${t.text || 'AI 摘要'}`];
      for (const it of (t.summaryItems || [])) {
        lines.push(`- **${it.label}**${it.detail ? `：${it.detail}` : ''}`);
      }
      try {
        await navigator.clipboard.writeText(lines.join('\n'));
        toast('已複製摘要為 Markdown', 2000);
      } catch { toast('複製失敗', 2500); }
    }
    return;
  }
  const synPaste = e.target.closest('[data-syn-paste]');
  if (synPaste) {
    pasteSynthesisToTerminal(synPaste.dataset.synPaste);
    return;
  }
  const synCopy = e.target.closest('[data-syn-copy]');
  if (synCopy) {
    copySynthesisMarkdown(synCopy.dataset.synCopy);
    return;
  }
  const synRegen = e.target.closest('[data-syn-regen]');
  if (synRegen) {
    const synId = synRegen.dataset.synRegen;
    const input = $('detailBody').querySelector('.syn-custom-prompt');
    const customPrompt = input ? input.value.trim() : '';
    triggerMemorySynthesize({ synthesisId: synId, customPrompt });
    return;
  }
  const synDel = e.target.closest('[data-syn-delete]');
  if (synDel) {
    deleteSynthesis(synDel.dataset.synDelete);
    return;
  }
  const refreshBtn = e.target.closest('[data-diag-refresh]');
  if (refreshBtn) {
    const id = refreshBtn.dataset.diagRefresh;
    const iframe = $('detailBody').querySelector(`iframe[data-diag-frame="${CSS.escape(id)}"]`);
    if (iframe) iframe.src = diagramUrl(id, 'embed', { bust: Date.now() });
    return;
  }
  const copyBtn = e.target.closest('[data-diag-copy]');
  if (copyBtn) {
    const text = copyBtn.dataset.diagCopy || '';
    try {
      await navigator.clipboard.writeText(text);
      toast('已複製檔案路徑', 2000);
    } catch {
      toast(text, 4000);
    }
    return;
  }
  const jumpBtn = e.target.closest('[data-diag-jump]');
  if (jumpBtn) {
    const id = jumpBtn.dataset.diagJump;
    const node = state.lastNodes.find(n => n.id === id);
    if (node) focusNode(node);
    selectTurn(id);
  }
});

$('detailBody').addEventListener('submit', async (e) => {
  const synForm = e.target.closest('.syn-edit-form');
  if (synForm && state.current) {
    e.preventDefault();
    const id = synForm.dataset.synEditId;
    const title = (synForm.querySelector('input[name="title"]')?.value || '').trim();
    const overview = (synForm.querySelector('input[name="overview"]')?.value || '').trim();
    const points = [...synForm.querySelectorAll('.sum-edit-row')].map(row => ({
      label: (row.querySelector('.sum-edit-lbl')?.value || '').trim(),
      detail: (row.querySelector('.sum-edit-det')?.value || '').trim(),
    })).filter(x => x.label || x.detail);
    if (!points.length && !overview) { toast('至少保留總綱或一項定案要點', 2500); return; }
    try {
      await post(groupUrl('memory'), { op: 'update-synthesis', id, title, overview, points });
      toast('已儲存定案總結修改', 2000);
    } catch (err) {
      toast('儲存定案修改失敗：' + err.message, 4000);
    }
    return;
  }
  const form = e.target.closest('.sum-edit-form');
  if (!form || !state.current) return;
  e.preventDefault();
  const parentId = form.dataset.sumEditParent;
  const title = (form.querySelector('input[name="title"]')?.value || '').trim();
  const layout = form.querySelector('select[name="layout"]')?.value || 'list';
  const items = [...form.querySelectorAll('.sum-edit-row')].map(row => ({
    icon: row.querySelector('.sum-edit-ico')?.value || 'sparkles',
    label: (row.querySelector('.sum-edit-lbl')?.value || '').trim(),
    detail: (row.querySelector('.sum-edit-det')?.value || '').trim(),
  })).filter(x => x.label || x.detail);
  if (!items.length) { toast('至少保留一項重點', 2500); return; }
  try {
    await post(groupUrl('summary'), { turnId: parentId, title, layout, items });
    toast('已儲存摘要修改', 2000);
  } catch (err) {
    toast('儲存摘要失敗：' + err.message, 4000);
  }
});

DARK_MQ.addEventListener('change', () => {
  if (state.tree && state.tree.turns.some(t => t.kind === 'diagram')) {
    renderTree();
  }
});

// 不支援 closedby 的瀏覽器（如 Safari）補上點擊外部關閉的 fallback
if (!('closedBy' in HTMLDialogElement.prototype)) {
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dlg of [newDialog, diagramDialog]) {
    let pressedOutside = false;
    dlg.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, dlg); });
    dlg.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e, dlg)) dlg.close(); });
  }
}

// 在終端機開始新對話後，一旦使用者送出第一則訊息寫入紀錄檔，自動把樹狀圖切過去
async function watchNewSession({ sessionId, agySince, shellSince, termId }) {
  const query = sessionId
    ? `session=${encodeURIComponent(sessionId)}`
    : shellSince
      ? `shellSince=${encodeURIComponent(shellSince)}&termId=${encodeURIComponent(termId || '')}`
      : `agySince=${encodeURIComponent(agySince)}&termId=${encodeURIComponent(termId || '')}`;
  const maxPolls = shellSince ? 600 : 180;
  for (let i = 0; i < maxPolls; i++) {
    if (termId && !state.pendingTabs.has(termId)) return;
    if (!document.hidden) {
      try {
        const r = await fetch(`/api/find?${query}`);
        if (r.ok) {
          const { group, source } = await r.json();
          if (termId) state.pendingTabs.delete(termId);
          await loadGroups({ force: true });
          const fallbackSrc = source || (sessionId ? 'claude' : 'agy');
          const g = state.groups.find(x => x.key === group) || { key: group, source: fallbackSrc, title: '新對話', cwd: '', sessions: sessionId ? [sessionId] : [] };
          openGroup(g);
          window.TermPanel.syncFromServer();
          return;
        }
      } catch { /* ignore transient network error */ }
    }
    const waitMs = (shellSince && i >= 120) ? 3000 : 1500;
    await new Promise(res => setTimeout(res, waitMs));
  }
}

// ---------- 跨對話／跨節點多暫存記憶區（Working Memory Slots）與最終定案總結（Synthesis） ----------
const MEM_STATUS_META = {
  tentative: { label: '暫定', next: 'decided' },
  decided: { label: '定案', next: 'discarded' },
  discarded: { label: '作廢', next: 'tentative' },
};
const MEM_ORIGIN_LABEL = { ai: 'AI', selection: '反白', manual: '手記' };
let pendingSelCapture = null; // { groupKey, groupTitle, turnId, turnLabel, text }
let pendingMemTargetIntent = null; // { kind: 'digest'|'selection'|'move', ... }

const memoryApiUrl = () => (state.current ? groupUrl('memory') : '/api/memory');

async function loadGlobalMemory() {
  try {
    const r = await fetch('/api/memory', { cache: 'no-store' });
    if (!r.ok) return;
    const mem = await r.json();
    if (mem && Array.isArray(mem.slots)) {
      if (state.tree && state.tree.memory) {
        state.memory = {
          ...mem,
          syntheses: state.tree.memory.syntheses || [],
          synthesizing: state.tree.memory.synthesizing || null,
        };
        state.tree.memory = state.memory;
      } else {
        state.memory = mem;
      }
      state.lastMemHudSig = '';
      renderMemoryHud();
    }
  } catch { /* ignore */ }
}

function getMemoryState() {
  const m = state.memory || (state.tree && state.tree.memory) || null;
  const rawSlots = (m && Array.isArray(m.slots) && m.slots.length) ? m.slots : null;
  const slots = rawSlots || [{
    id: 'slot-default',
    name: '預設暫存區',
    working: (m && Array.isArray(m.working)) ? m.working : [],
    extracting: (m && Array.isArray(m.extracting)) ? m.extracting : [],
  }];
  const activeSlot = slots.find(s => m && s.id === m.activeSlotId) || slots[0];
  const working = Array.isArray(activeSlot.working) ? activeSlot.working : [];
  const extracting = Array.isArray(activeSlot.extracting) ? activeSlot.extracting : [];
  const allExtracting = slots.some(s => Array.isArray(s.extracting) && s.extracting.some(j => j.status === 'generating'));
  const synSource = (state.tree && state.tree.memory) || m;
  return {
    activeSlotId: activeSlot.id,
    activeSlot,
    slots,
    working,
    extracting,
    allExtracting,
    syntheses: (synSource && Array.isArray(synSource.syntheses)) ? synSource.syntheses : [],
    synthesizing: (synSource && synSource.synthesizing) || null,
  };
}

function findSlotName(slotId) {
  const { slots, activeSlot } = getMemoryState();
  const hit = slotId ? slots.find(s => s.id === slotId) : activeSlot;
  return (hit && hit.name) || '預設暫存區';
}

function applyLocalMemory(mem) {
  if (!mem) return;
  state.memory = mem;
  if (state.tree) {
    state.tree.memory = mem;
    state.lastTreeVisualSig = '';
    renderTree();
  }
  state.lastMemHudSig = '';
  renderMemoryHud();
}

function setMemOpen(next) {
  state.memOpen = !!next;
  const hud = $('memHud');
  const card = $('memHudCard');
  const toggle = $('memHudToggle');
  if (hud) hud.classList.toggle('is-open', state.memOpen);
  if (card) card.classList.toggle('hidden', !state.memOpen);
  if (toggle) toggle.setAttribute('aria-expanded', String(state.memOpen));
  if (!state.memOpen) closeSlotEditor();
}

function highlightCanvasNodes(ids) {
  const idSet = new Set(Array.isArray(ids) ? ids.filter(Boolean) : (ids ? [ids] : []));
  for (const [nid, rec] of nodeDomCache) {
    rec.el.classList.toggle('mem-highlight', idSet.has(nid));
  }
}

function resolveCurrentAnchorTurn() {
  const sel = state.selected ? findTurn(state.selected) : null;
  if (sel && sel.id !== 'root' && sel.kind !== 'subagent' && !isSideCardKind(sel.kind)) {
    return sel;
  }
  const turns = (state.tree && Array.isArray(state.tree.turns)) ? state.tree.turns : [];
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (t && t.id !== 'root' && t.kind !== 'subagent' && !isSideCardKind(t.kind)) return t;
  }
  return null;
}

function formatWorkingMarkdown(entries, slotName = '') {
  const active = (entries || []).filter(e => e && e.text && e.status !== 'discarded');
  if (!active.length) return '';
  const heading = slotName ? `以下是暫存區「${slotName}」累積的暫存定義：` : '以下是目前累積的暫存定義：';
  const lines = [heading];
  active.forEach((e, i) => {
    const st = e.status === 'decided' ? '已定案' : '暫定';
    const src = e.groupTitle ? `（${e.groupTitle}）` : '';
    lines.push(`${i + 1}. [${st}]${src} ${e.text}`);
  });
  return lines.join('\n');
}

function formatSynthesisMarkdownClient(t) {
  if (!t) return '';
  const lines = [`## ${t.text || t.title || '最終定案總結'}`];
  if (t.synthesisOverview) lines.push('', t.synthesisOverview);
  const pts = Array.isArray(t.synthesisPoints) ? t.synthesisPoints : [];
  if (pts.length) {
    lines.push('', '### 已確認定案要點');
    for (const p of pts) {
      lines.push(`- **${p.label}**${p.detail ? `：${p.detail}` : ''}`);
    }
  }
  const qs = Array.isArray(t.synthesisQuestions) ? t.synthesisQuestions : [];
  if (qs.length) {
    lines.push('', '### 待確認項目');
    for (const q of qs) lines.push(`- ${q}`);
  }
  return lines.join('\n');
}

async function pasteToTerminalOrCopy(mdText, label = '定案總結') {
  const text = String(mdText || '').trim();
  if (!text) { toast(`目前沒有可貼入的${label}`, 2500); return; }
  if (window.TermPanel && typeof window.TermPanel.pasteText === 'function') {
    const res = window.TermPanel.pasteText(text, { groupKey: (state.current && state.current.key) || '' });
    if (res && res.ok) {
      toast(`已貼入終端機${res.label ? `「${res.label}」` : ''}（尚未送出，確認後按 Enter）`, 3200);
      return;
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    toast(`目前沒有開啟中的終端機，已將${label}複製到剪貼簿（按「接續」後即可貼上）`, 3800);
  } catch {
    toast(`找不到開啟中的終端機，請先按「接續」開啟終端機`, 3500);
  }
}

async function pasteSynthesisToTerminal(synId) {
  const t = findTurn(synId);
  if (!t || t.kind !== 'synthesis') return;
  await pasteToTerminalOrCopy(formatSynthesisMarkdownClient(t), '定案總結');
}

async function copySynthesisMarkdown(synId) {
  const t = findTurn(synId);
  if (!t || t.kind !== 'synthesis') return;
  try {
    await navigator.clipboard.writeText(formatSynthesisMarkdownClient(t));
    toast('已複製定案總結為 Markdown', 2200);
  } catch {
    toast('複製失敗', 2500);
  }
}

function openSlotEditor(mode) {
  const editor = $('memSlotEditor');
  const input = $('memSlotNameInput');
  if (!editor || !input) return;
  const { activeSlot } = getMemoryState();
  state.memSlotEditorMode = mode;
  editor.classList.remove('hidden');
  if (mode === 'rename') {
    input.value = activeSlot.name || '';
    input.placeholder = '輸入新的暫存區名稱…';
    $('memSlotEditorOk').textContent = '改名';
  } else {
    input.value = '';
    input.placeholder = '新暫存區名稱（留空自動命名）…';
    $('memSlotEditorOk').textContent = '新增';
  }
  setMemOpen(true);
  input.focus();
  input.select();
}

function closeSlotEditor() {
  state.memSlotEditorMode = null;
  const editor = $('memSlotEditor');
  if (editor) editor.classList.add('hidden');
}

function closeMemTargetMenu() {
  pendingMemTargetIntent = null;
  const menu = $('memTargetMenu');
  if (menu) menu.classList.add('hidden');
  const newBtn = $('memTargetNewBtn');
  const newForm = $('memTargetNewForm');
  if (newBtn) newBtn.classList.remove('hidden');
  if (newForm) newForm.classList.add('hidden');
}

function openMemTargetMenu(anchorEl, intent) {
  const menu = $('memTargetMenu');
  const listEl = $('memTargetList');
  if (!menu || !listEl || !intent) return;
  pendingMemTargetIntent = intent;
  const isMove = intent.kind === 'move';
  const isExtract = intent.kind === 'digest';
  const { slots, activeSlotId } = getMemoryState();
  const currentId = isMove ? (intent.fromSlotId || activeSlotId) : activeSlotId;

  const scopeBar = $('memTargetScopeBar');
  const segCount = isExtract ? countBranchSegmentTurns(intent.turnId) : 1;
  if (isExtract && !intent.scope) intent.scope = 'branch';
  if (scopeBar) {
    const showScope = isExtract && segCount > 1;
    scopeBar.classList.toggle('hidden', !showScope);
    if (showScope) {
      const brBtn = scopeBar.querySelector('[data-extract-scope="branch"]');
      const trBtn = scopeBar.querySelector('[data-extract-scope="turn"]');
      if (brBtn) {
        brBtn.textContent = `整條支線 (${segCount} 回合)`;
        brBtn.classList.toggle('is-active', intent.scope !== 'turn');
        brBtn.setAttribute('aria-pressed', String(intent.scope !== 'turn'));
      }
      if (trBtn) {
        trBtn.classList.toggle('is-active', intent.scope === 'turn');
        trBtn.setAttribute('aria-pressed', String(intent.scope === 'turn'));
      }
    }
  }

  $('memTargetMenuHead').textContent = isMove ? '移至哪個暫存區？' : (isExtract ? 'AI 整理：重點收入哪個暫存區？' : '存入哪個暫存區？');
  const cardOnlyBtn = $('memTargetCardOnlyBtn');
  if (cardOnlyBtn) cardOnlyBtn.classList.toggle('hidden', !isExtract);
  $('memTargetNewBtn').textContent = isMove ? '＋ 新增暫存區並移入…' : '＋ 新增暫存區並存入…';
  $('memTargetNewSubmit').textContent = isMove ? '移入' : '存入';
  $('memTargetNewBtn').classList.remove('hidden');
  $('memTargetNewForm').classList.add('hidden');
  $('memTargetNewInput').value = '';

  listEl.innerHTML = slots.map(s => {
    const cnt = Array.isArray(s.working) ? s.working.filter(e => e && e.status !== 'discarded').length : 0;
    const isCur = s.id === currentId;
    const disabled = isMove && isCur;
    return `<button type="button" class="mem-target-item${isCur ? ' is-active' : ''}" role="menuitem" data-pick-slot="${esc(s.id)}"${disabled ? ' disabled' : ''}>
      <span class="mem-target-item-chk">${isCur ? ico('check', 'ico-xs') : ''}</span>
      <span class="mem-target-item-name">${esc(s.name)}</span>
      <span class="mem-target-item-cnt">${cnt} 筆</span>
    </button>`;
  }).join('');

  menu.classList.remove('hidden');
  const rect = anchorEl ? anchorEl.getBoundingClientRect() : { left: 16, bottom: 60, right: 200, top: 20 };
  const mw = menu.offsetWidth || 236;
  const mh = menu.offsetHeight || 200;
  let left = rect.left;
  if (left + mw > window.innerWidth - 10) left = Math.max(10, rect.right - mw);
  left = Math.max(10, Math.min(left, window.innerWidth - mw - 10));
  let top = rect.bottom + 6;
  if (top + mh > window.innerHeight - 10) {
    top = Math.max(10, rect.top - mh - 6);
  }
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

async function executeMemTargetIntent({ slotId = '', newSlotName = '', cardOnly = false } = {}) {
  const intent = pendingMemTargetIntent;
  closeMemTargetMenu();
  if (!intent) return;
  if (intent.kind === 'digest') {
    await triggerDigest(intent.turnId, { slotId, newSlotName, scope: intent.scope || 'branch', memory: !cardOnly });
  } else if (intent.kind === 'selection') {
    const cap = intent.cap;
    if (!cap) return;
    await addMemoryEntry({
      turnId: cap.turnId,
      turnLabel: cap.turnLabel,
      text: cap.text,
      origin: 'selection',
      slotId,
      newSlotName,
      activate: true,
    });
  } else if (intent.kind === 'move') {
    await moveMemoryEntry(intent.entryId, {
      fromSlotId: intent.fromSlotId,
      targetSlotId: slotId,
      newSlotName,
    });
  }
}

function jumpToMemorySource(turnId, groupKey) {
  const curKey = (state.current && state.current.key) || '';
  if (!groupKey || groupKey === curKey) {
    if (!turnId) return;
    const node = state.lastNodes.find(n => n.id === turnId);
    if (node) focusNode(node);
    if (findTurn(turnId)) selectTurn(turnId);
    return;
  }
  const targetGroup = state.groups.find(g => g.key === groupKey);
  if (!targetGroup) {
    toast('找不到來源對話（可能已被移除）', 2800);
    return;
  }
  state.pendingMemJump = { groupKey, turnId: turnId || '' };
  openGroup(targetGroup, { autoTerm: false });
  toast(`已切換至來源對話「${targetGroup.title}」`, 2200);
}

function renderMemoryHud() {
  const hud = $('memHud');
  if (!hud) return;
  if (!state.memory && !state.current && !state.tree) {
    hud.classList.add('hidden');
    return;
  }
  hud.classList.remove('hidden');
  const { activeSlotId, activeSlot, slots, working, extracting, allExtracting, synthesizing } = getMemoryState();
  const activeCount = working.filter(e => e && e.status !== 'discarded').length;
  const isBusy = allExtracting || !!(synthesizing && synthesizing.status === 'generating');

  const toggle = $('memHudToggle');
  toggle.classList.toggle('has-items', activeCount > 0);
  const pillLbl = $('memPillLabel');
  if (pillLbl) {
    pillLbl.textContent = (slots.length > 1 || activeSlot.name !== '預設暫存區')
      ? activeSlot.name
      : '暫存記憶';
  }
  $('memHudCount').textContent = String(activeCount);
  $('memHudBusy').classList.toggle('hidden', !isBusy);
  $('memCardCount').textContent = `${activeCount} 筆`;

  const addInput = $('memAddInput');
  if (addInput) {
    addInput.placeholder = slots.length > 1
      ? `補充至「${activeSlot.name}」，按 Enter 收錄…`
      : '補充暫時定義，按 Enter 收錄…';
  }
  const detBtn = $('detailMemExtractBtn');
  if (detBtn) {
    detBtn.title = `讓 AI 擷取這個節點的重點與暫時定義，加入「${activeSlot.name}」`;
  }
  const selLbl = $('selMemSaveLbl');
  if (selLbl) {
    selLbl.textContent = slots.length > 1
      ? `＋ 收入「${activeSlot.name.slice(0, 10)}」`
      : '＋ 收入暫存';
  }

  const delSlotBtn = $('memSlotDeleteBtn');
  if (delSlotBtn) {
    delSlotBtn.disabled = slots.length <= 1;
    delSlotBtn.title = slots.length <= 1 ? '至少需保留一個暫存區' : `刪除暫存區「${activeSlot.name}」`;
  }

  const traceBtn = $('memTraceBtn');
  traceBtn.disabled = !state.current || !state.tree;
  traceBtn.setAttribute('aria-pressed', String(state.memShowTrace));
  $('memClearBtn').disabled = working.length === 0 && extracting.length === 0;
  const synthBtn = $('memSynthBtn');
  const isSynthGen = !!(synthesizing && synthesizing.status === 'generating');
  synthBtn.disabled = !state.current || activeCount === 0 || isSynthGen;
  synthBtn.title = !state.current
    ? '請先開啟任一對話，定案總結卡將釘在該對話畫布上'
    : `讓 AI 依時間序整合「${activeSlot.name}」所有暫存定義，產出畫布定案總結卡`;
  synthBtn.querySelector('span').textContent = isSynthGen ? '彙整中…' : 'AI 彙整總結';
  $('memPasteWorkingBtn').disabled = activeCount === 0;
  $('memSynthPrompt').classList.toggle('hidden', activeCount === 0);

  if (state.memEditingId && working.some(e => e.id === state.memEditingId)) {
    return; // 行內編輯期間暫緩重繪清單，避免打斷輸入
  }
  state.memEditingId = null;

  const curGroupKey = (state.current && state.current.key) || '';
  const sig = JSON.stringify({
    ck: curGroupKey,
    aid: activeSlotId,
    sl: slots.map(s => [
      s.id,
      s.name,
      Array.isArray(s.working) ? s.working.filter(e => e && e.status !== 'discarded').length : 0,
      Array.isArray(s.extracting) && s.extracting.some(j => j.status === 'generating') ? 1 : 0,
    ]),
    w: working.map(e => [e.id, e.groupKey, e.groupTitle, e.turnId, e.turnLabel, e.text, e.status, e.origin]),
    ex: extracting.map(j => [j.id, j.groupKey, j.turnId, j.turnLabel, j.status, j.error]),
  });
  if (sig === state.lastMemHudSig) return;
  state.lastMemHudSig = sig;

  const tabsEl = $('memSlotTabs');
  if (tabsEl) {
    tabsEl.innerHTML = slots.map(s => {
      const cnt = Array.isArray(s.working) ? s.working.filter(e => e && e.status !== 'discarded').length : 0;
      const busy = Array.isArray(s.extracting) && s.extracting.some(j => j.status === 'generating');
      const isAct = s.id === activeSlotId;
      return `<button type="button" role="tab" class="mem-slot-tab${isAct ? ' is-active' : ''}" aria-selected="${isAct}" data-slot-id="${esc(s.id)}" title="${esc(s.name)}（${cnt} 筆，雙擊可改名）">
        <span class="mem-slot-tab-name">${esc(s.name)}</span>
        <span class="mem-slot-tab-cnt">${cnt}</span>
        ${busy ? '<span class="mem-slot-tab-busy" aria-hidden="true"></span>' : ''}
      </button>`;
    }).join('');
  }

  const listEl = $('memHudList');
  if (!working.length && !extracting.length) {
    listEl.innerHTML = `<div class="mem-empty">
      暫存區「<b>${esc(activeSlot.name)}</b>」尚無條目。<br>
      可跨對話點節點的 <b>AI 整理</b>、在右側<b>反白文字</b>收錄，或在下方直接輸入。
    </div>`;
    return;
  }

  const canMove = slots.length > 1;
  const rows = working.map((e, idx) => {
    const st = MEM_STATUS_META[e.status] || MEM_STATUS_META.tentative;
    const orig = MEM_ORIGIN_LABEL[e.origin] || '手記';
    const isOtherSess = !!(e.groupKey && curGroupKey && e.groupKey !== curGroupKey) || !!(e.groupKey && !curGroupKey);
    const turn = (!isOtherSess && e.turnId) ? findTurn(e.turnId) : null;
    const srcLabel = (turn && ((turn.ann && turn.ann.title) || turn.text)) || e.turnLabel || '';
    const otherGroup = isOtherSess ? state.groups.find(g => g.key === e.groupKey) : null;
    const sessTitle = (otherGroup && otherGroup.title) || e.groupTitle || (isOtherSess ? '其他對話' : '');
    const canJump = Boolean(e.turnId || isOtherSess);
    const jumpTitle = isOtherSess
      ? `切換至「${sessTitle}」並跳至來源節點`
      : '跳至來源節點';
    const idxTag = canJump
      ? `<button type="button" class="mem-idx-chip" data-mem-jump="${esc(e.turnId || '')}" data-mem-group="${esc(e.groupKey || '')}" title="${esc(jumpTitle)}">M${idx + 1}</button>`
      : `<span class="mem-idx-chip no-turn">M${idx + 1}</span>`;
    const sessBadge = isOtherSess
      ? `<span class="mem-sess-badge" title="來自其他對話：${esc(sessTitle)}">${esc(sessTitle)}</span>`
      : '';
    const moveBtn = canMove
      ? `<button type="button" class="mem-move-btn" data-mem-move="${esc(e.id)}" title="移至其他暫存區" aria-label="移至其他暫存區">${ico('folder', 'ico-xs')}</button>`
      : '';
    const hoverTurnAttr = (!isOtherSess && e.turnId) ? ` data-mem-turn="${esc(e.turnId)}"` : '';
    return `<div class="mem-item st-${esc(e.status || 'tentative')}" data-mem-id="${esc(e.id)}"${hoverTurnAttr}>
      <div class="mem-item-top">
        ${idxTag}
        ${sessBadge}
        <span class="mem-src-lbl" title="${esc(srcLabel)}">${esc(srcLabel || '未關聯節點')}</span>
        <span class="mem-origin">${esc(orig)}</span>
        <button type="button" class="mem-st-btn st-${esc(e.status || 'tentative')}" data-mem-cycle="${esc(e.id)}" title="點擊切換狀態（暫定 → 定案 → 作廢）">${esc(st.label)}</button>
        ${moveBtn}
        <button type="button" class="mem-del-btn" data-mem-del="${esc(e.id)}" title="移除這筆暫存" aria-label="移除這筆暫存">${ico('x', 'ico-xs')}</button>
      </div>
      <div class="mem-item-text" data-mem-edit="${esc(e.id)}" title="點擊可直接編輯內容">${esc(e.text)}</div>
    </div>`;
  });

  for (const job of extracting) {
    if (job.status === 'generating') {
      const hoverAttr = (job.turnId && (!job.groupKey || job.groupKey === curGroupKey)) ? ` data-mem-turn="${esc(job.turnId)}"` : '';
      rows.push(`<div class="mem-item is-extracting"${hoverAttr}>
        <div class="mem-extract-row">
          <span class="sum-spin">${ico('loader-circle', 'ico-xs')}</span>
          <span>AI 正在擷取「${esc((job.turnLabel || '本回合').slice(0, 20))}」重點…</span>
        </div>
      </div>`);
    } else if (job.status === 'error') {
      rows.push(`<div class="mem-item is-error">
        <div class="mem-item-top">
          <span class="mem-src-lbl">${esc(job.error || 'AI 擷取失敗')}</span>
          <button type="button" class="mem-del-btn" data-mem-del="${esc(job.id)}" title="關閉錯誤提示" aria-label="關閉錯誤提示">${ico('x', 'ico-xs')}</button>
        </div>
      </div>`);
    }
  }

  listEl.innerHTML = rows.join('');
}

async function createMemorySlot(name = '') {
  try {
    const res = await post(memoryApiUrl(), { op: 'slot-create', name: String(name || '').trim(), activate: true });
    if (res && res.memory) applyLocalMemory(res.memory);
    const createdName = (res && res.result && res.result.name) || name || '新暫存區';
    toast(`已新增暫存區「${createdName}」`, 2200);
    return res && res.result;
  } catch (err) {
    toast('新增暫存區失敗：' + err.message, 4000);
    return null;
  }
}

async function renameMemorySlot(slotId, name) {
  const clean = String(name || '').trim();
  if (!clean) return null;
  try {
    const res = await post(memoryApiUrl(), { op: 'slot-rename', id: slotId, name: clean });
    if (res && res.memory) applyLocalMemory(res.memory);
    toast(`已將暫存區更名為「${clean}」`, 2200);
    return res && res.result;
  } catch (err) {
    toast('重新命名失敗：' + err.message, 4000);
    return null;
  }
}

async function deleteMemorySlot(slotId) {
  const oldName = findSlotName(slotId);
  try {
    const res = await post(memoryApiUrl(), { op: 'slot-delete', id: slotId });
    if (res && res.memory) applyLocalMemory(res.memory);
    toast(`已刪除暫存區「${oldName}」`, 2200);
  } catch (err) {
    toast('刪除暫存區失敗：' + err.message, 4000);
  }
}

async function activateMemorySlot(slotId) {
  if (!slotId) return;
  try {
    const res = await post(memoryApiUrl(), { op: 'slot-activate', id: slotId });
    if (res && res.memory) applyLocalMemory(res.memory);
  } catch (err) {
    toast('切換暫存區失敗：' + err.message, 3500);
  }
}

async function moveMemoryEntry(entryId, { fromSlotId = '', targetSlotId = '', newSlotName = '' } = {}) {
  if (!entryId) return;
  try {
    const res = await post(memoryApiUrl(), {
      op: 'move',
      id: entryId,
      slotId: fromSlotId,
      targetSlotId,
      newSlotName,
      activate: true,
    });
    if (res && res.memory) applyLocalMemory(res.memory);
    const destName = newSlotName || findSlotName(targetSlotId);
    toast(`已移至暫存區「${destName}」`, 2200);
  } catch (err) {
    toast('移動暫存條目失敗：' + err.message, 4000);
  }
}

async function addMemoryEntry({
  turnId = '',
  turnLabel = '',
  text = '',
  status = 'tentative',
  origin = 'manual',
  slotId = '',
  newSlotName = '',
  activate = true,
} = {}) {
  const clean = String(text || '').trim();
  if (!clean) return null;
  const groupKey = (state.current && state.current.key) || '';
  const groupTitle = (state.tree && state.tree.title) || (state.current && state.current.title) || '';
  try {
    const res = await post(memoryApiUrl(), {
      op: 'add',
      groupKey,
      groupTitle,
      turnId,
      turnLabel,
      text: clean,
      status,
      origin,
      slotId,
      newSlotName,
      activate,
    });
    if (res && res.memory) applyLocalMemory(res.memory);
    setMemOpen(true);
    const destName = newSlotName || findSlotName(slotId || (res && res.memory && res.memory.activeSlotId));
    toast(origin === 'selection' ? `已將反白片段收入「${destName}」` : `已加入暫存區「${destName}」`, 2400);
    return res && res.result;
  } catch (err) {
    toast('加入暫存失敗：' + err.message, 4000);
    return null;
  }
}

// 「AI 整理」：一次 AI 呼叫在畫布開出摘要圖卡，並（預設）把重點收入指定暫存區。
// memory=false 時只產生圖卡，不寫入暫存區。
async function triggerDigest(turnId, { customPrompt = '', slotId = '', newSlotName = '', scope = 'branch', memory = true } = {}) {
  if (!state.current || !turnId) return;
  if (!memory) return triggerSummary(turnId, { customPrompt, scope });
  const sumId = `sum-${turnId}`;
  if (state.collapsed.delete(turnId)) { state.lastTreeVisualSig = ''; }
  if (state.minCards.delete(sumId)) { saveMinCards(); state.lastTreeVisualSig = ''; }
  setMemOpen(true);
  const srcName = state.current.source === 'agy' ? 'agy' : 'Claude';
  const targetLabel = newSlotName || findSlotName(slotId);
  const segCount = scope === 'branch' ? countBranchSegmentTurns(turnId) : 1;
  toast(segCount > 1
    ? `正在透過 ${srcName} 整理整條支線（${segCount} 回合），重點將收入「${targetLabel}」…`
    : `正在透過 ${srcName} 整理本節點，重點將收入「${targetLabel}」…`, 3800);
  try {
    const res = await post(groupUrl('digest'), {
      turnId,
      customPrompt,
      slotId,
      newSlotName,
      scope,
      memory: true,
      activate: true,
    });
    if (res && res.memory) applyLocalMemory(res.memory);
    const cnt = (res && Array.isArray(res.entries)) ? res.entries.length : 0;
    const usedCount = (res && Number(res.turnCount)) || segCount;
    const finalName = (res && res.slotName) || newSlotName || findSlotName(slotId || (res && res.memory && res.memory.activeSlotId));
    const scopeLbl = usedCount > 1 ? `支線（${usedCount} 回合）` : '本節點';
    toast(cnt
      ? `已整理${scopeLbl}：生成摘要圖卡並收入 ${cnt} 筆重點至「${finalName}」`
      : `已整理${scopeLbl}：生成摘要圖卡（暫存區無新增重點）`, 3000);
    if (res && res.summary && res.summary.id) {
      setTimeout(() => {
        const node = state.lastNodes.find(n => n.id === res.summary.id);
        if (node) focusNode(node);
        if (!$('detail').classList.contains('hidden') && (state.selected === turnId || state.selected === res.summary.id)) {
          selectTurn(res.summary.id, { ensure: false });
        }
      }, 150);
    }
  } catch (err) {
    toast('AI 整理失敗：' + err.message, 5000);
  }
}

async function triggerMemorySynthesize({ synthesisId = '', customPrompt = '', slotId = '' } = {}) {
  if (!state.current) return;
  const { activeSlotId, activeSlot } = getMemoryState();
  const useSlotId = slotId || activeSlotId;
  const srcName = state.current.source === 'agy' ? 'agy' : 'Claude';
  const promptVal = customPrompt || ($('memSynthPrompt') ? $('memSynthPrompt').value.trim() : '');
  const anchor = resolveCurrentAnchorTurn();
  toast(`正在透過 ${srcName} 彙整「${activeSlot.name}」暫存定義並產出定案總結…`, 4500);
  try {
    const res = await post(groupUrl('memory-synthesize'), {
      anchorTurnId: anchor ? anchor.id : '',
      synthesisId,
      slotId: useSlotId,
      customPrompt: promptVal,
    });
    if (res && res.memory) applyLocalMemory(res.memory);
    if ($('memSynthPrompt') && !synthesisId) $('memSynthPrompt').value = '';
    const syn = res && res.synthesis;
    toast('已於畫布產出最終定案總結卡', 2800);
    if (syn && syn.id) {
      if (syn.parent && state.collapsed.delete(syn.parent)) { state.lastTreeVisualSig = ''; }
      if (state.minCards.delete(syn.id)) { saveMinCards(); state.lastTreeVisualSig = ''; }
      setTimeout(() => {
        const node = state.lastNodes.find(n => n.id === syn.id);
        if (node) focusNode(node);
        selectTurn(syn.id, { ensure: false });
      }, 180);
    }
  } catch (err) {
    toast('彙整定案總結失敗：' + err.message, 5500);
  }
}

async function deleteSynthesis(synId) {
  if (!state.current || !synId) return;
  try {
    const res = await post(groupUrl('memory'), { op: 'delete-synthesis', id: synId });
    state.minCards.delete(synId);
    saveMinCards();
    if (state.selected === synId) {
      $('detail').classList.add('hidden');
      state.selected = null;
      syncDrawerBackdrop();
    }
    if (state.memHoverSynId === synId) state.memHoverSynId = null;
    if (res && res.memory) applyLocalMemory(res.memory);
    toast('已移除定案總結卡', 2000);
  } catch (err) {
    toast('移除定案總結失敗：' + err.message, 4000);
  }
}

function startInlineEditMem(id, textEl) {
  const { activeSlotId, working } = getMemoryState();
  const entry = working.find(e => e.id === id);
  if (!entry || !textEl) return;
  state.memEditingId = id;
  const ta = document.createElement('textarea');
  ta.className = 'mem-item-editor';
  ta.value = entry.text;
  ta.maxLength = 2000;
  ta.setAttribute('aria-label', '編輯暫存定義');
  textEl.replaceWith(ta);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);

  let finished = false;
  const finish = async (saveChange) => {
    if (finished) return;
    finished = true;
    const nextText = ta.value.trim();
    state.memEditingId = null;
    state.lastMemHudSig = '';
    if (saveChange && nextText && nextText !== entry.text) {
      try {
        const res = await post(memoryApiUrl(), { op: 'update', id, slotId: activeSlotId, text: nextText });
        if (res && res.memory) applyLocalMemory(res.memory);
      } catch (err) {
        toast('更新暫存條目失敗：' + err.message, 3500);
        renderMemoryHud();
      }
    } else {
      renderMemoryHud();
    }
  };
  ta.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
    else if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); finish(true); }
  });
  ta.addEventListener('blur', () => finish(true));
}

function hideSelMemPopup() {
  pendingSelCapture = null;
  const pop = $('selMemPopup');
  if (pop) pop.classList.add('hidden');
}

function updateSelMemPopup() {
  const pop = $('selMemPopup');
  const detailBody = $('detailBody');
  if (!pop || !detailBody || !state.current || !state.selected || state.selected === 'root') {
    hideSelMemPopup();
    return;
  }
  const turn = findTurn(state.selected);
  if (!turn || turn.kind === 'subagent' || isSideCardKind(turn.kind)) {
    hideSelMemPopup();
    return;
  }
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
    hideSelMemPopup();
    return;
  }
  const range = sel.getRangeAt(0);
  if (!detailBody.contains(range.commonAncestorContainer)) {
    hideSelMemPopup();
    return;
  }
  const text = sel.toString().replace(/\r\n/g, '\n').trim();
  if (text.length < 4) {
    hideSelMemPopup();
    return;
  }
  const rect = range.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) {
    hideSelMemPopup();
    return;
  }
  const turnLabel = (turn.ann && turn.ann.title) || turn.text || '';
  pendingSelCapture = {
    groupKey: state.current.key,
    groupTitle: (state.tree && state.tree.title) || state.current.title || '',
    turnId: turn.id,
    turnLabel,
    text: text.slice(0, 2000),
  };
  const x = Math.min(window.innerWidth - 110, Math.max(110, rect.left + rect.width / 2));
  const y = Math.max(46, rect.top - 8);
  pop.style.left = x + 'px';
  pop.style.top = y + 'px';
  pop.classList.remove('hidden');
}

// 綁定暫存記憶 HUD 與反白快收事件
$('memHudToggle').addEventListener('click', () => setMemOpen(!state.memOpen));
$('memHudClose').addEventListener('click', () => setMemOpen(false));
// 拖曳暫存記憶卡標題列可在畫布內自由移動，避免擋住節點
(() => {
  const hud = $('memHud');
  const head = hud && hud.querySelector('.mem-hud-head');
  if (!hud || !head) return;
  let drag = null;
  head.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button')) return;
    const canvasRect = elCanvas.getBoundingClientRect();
    const hudRect = hud.getBoundingClientRect();
    drag = {
      id: e.pointerId,
      sx: e.clientX,
      sy: e.clientY,
      left: hudRect.left - canvasRect.left,
      top: hudRect.top - canvasRect.top,
      w: hudRect.width,
      h: hudRect.height,
    };
    hud.classList.add('is-dragging');
    head.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  head.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const cw = elCanvas.clientWidth;
    const ch = elCanvas.clientHeight;
    const nx = Math.min(Math.max(8, drag.left + (e.clientX - drag.sx)), Math.max(8, cw - drag.w - 8));
    const ny = Math.min(Math.max(8, drag.top + (e.clientY - drag.sy)), Math.max(8, ch - drag.h - 8));
    hud.style.left = nx + 'px';
    hud.style.top = ny + 'px';
    hud.style.right = 'auto';
  });
  const endDrag = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag = null;
    hud.classList.remove('is-dragging');
    try { head.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  };
  head.addEventListener('pointerup', endDrag);
  head.addEventListener('pointercancel', endDrag);
})();
$('memSlotTabs').addEventListener('click', (e) => {
  const tab = e.target.closest('[data-slot-id]');
  if (!tab) return;
  const sid = tab.dataset.slotId;
  const { activeSlotId } = getMemoryState();
  if (sid && sid !== activeSlotId) {
    closeSlotEditor();
    activateMemorySlot(sid);
  }
});
$('memSlotTabs').addEventListener('dblclick', (e) => {
  const tab = e.target.closest('[data-slot-id]');
  if (!tab) return;
  const sid = tab.dataset.slotId;
  const { activeSlotId } = getMemoryState();
  if (sid === activeSlotId) openSlotEditor('rename');
});
$('memSlotAddBtn').addEventListener('click', () => openSlotEditor('create'));
$('memSlotRenameBtn').addEventListener('click', () => openSlotEditor('rename'));
$('memSlotDeleteBtn').addEventListener('click', () => {
  const { activeSlotId, slots } = getMemoryState();
  if (slots.length <= 1) return;
  closeSlotEditor();
  deleteMemorySlot(activeSlotId);
});
$('memSlotEditor').addEventListener('submit', async (e) => {
  e.preventDefault();
  const mode = state.memSlotEditorMode;
  const val = $('memSlotNameInput').value.trim();
  const { activeSlotId } = getMemoryState();
  closeSlotEditor();
  if (mode === 'rename') {
    if (val) await renameMemorySlot(activeSlotId, val);
  } else {
    await createMemorySlot(val);
  }
});
$('memSlotEditorCancel').addEventListener('click', () => closeSlotEditor());
$('memSlotNameInput').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); closeSlotEditor(); }
});

const scopeBarEl = $('memTargetScopeBar');
if (scopeBarEl) {
  scopeBarEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-extract-scope]');
    if (!btn || !pendingMemTargetIntent) return;
    const next = btn.dataset.extractScope === 'turn' ? 'turn' : 'branch';
    pendingMemTargetIntent.scope = next;
    scopeBarEl.querySelectorAll('[data-extract-scope]').forEach((el) => {
      const on = el.dataset.extractScope === next;
      el.classList.toggle('is-active', on);
      el.setAttribute('aria-pressed', String(on));
    });
  });
}
$('memTargetList').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-pick-slot]');
  if (!btn || btn.disabled) return;
  executeMemTargetIntent({ slotId: btn.dataset.pickSlot });
});
$('memTargetCardOnlyBtn').addEventListener('click', () => {
  executeMemTargetIntent({ cardOnly: true });
});
$('memTargetNewBtn').addEventListener('click', () => {
  $('memTargetNewBtn').classList.add('hidden');
  $('memTargetNewForm').classList.remove('hidden');
  $('memTargetNewInput').focus();
});
$('memTargetNewForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('memTargetNewInput').value.trim();
  const fallback = name || `暫存區 ${getMemoryState().slots.length + 1}`;
  executeMemTargetIntent({ newSlotName: fallback });
});
$('memTargetNewInput').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); closeMemTargetMenu(); }
});

$('memTraceBtn').addEventListener('click', () => {
  state.memShowTrace = !state.memShowTrace;
  $('memTraceBtn').setAttribute('aria-pressed', String(state.memShowTrace));
  state.lastTreeVisualSig = '';
  renderTree();
});
$('memClearBtn').addEventListener('click', async () => {
  const { activeSlotId, activeSlot } = getMemoryState();
  try {
    const res = await post(memoryApiUrl(), { op: 'clear', slotId: activeSlotId });
    if (res && res.memory) applyLocalMemory(res.memory);
    toast(`已清空暫存區「${activeSlot.name}」`, 2000);
  } catch (err) {
    toast('清空失敗：' + err.message, 3500);
  }
});
$('memAddForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const inp = $('memAddInput');
  const text = inp.value.trim();
  if (!text) return;
  const anchor = state.current ? resolveCurrentAnchorTurn() : null;
  const turnLabel = anchor ? ((anchor.ann && anchor.ann.title) || anchor.text || '') : '';
  const { activeSlotId } = getMemoryState();
  inp.value = '';
  await addMemoryEntry({ turnId: anchor ? anchor.id : '', turnLabel, text, origin: 'manual', slotId: activeSlotId });
});
$('memSynthBtn').addEventListener('click', () => triggerMemorySynthesize());
$('memPasteWorkingBtn').addEventListener('click', () => {
  const { working, activeSlot } = getMemoryState();
  pasteToTerminalOrCopy(formatWorkingMarkdown(working, activeSlot.name), '暫存定義');
});

$('memHudList').addEventListener('click', async (e) => {
  const jumpBtn = e.target.closest('[data-mem-jump]');
  if (jumpBtn) {
    jumpToMemorySource(jumpBtn.dataset.memJump, jumpBtn.dataset.memGroup || '');
    return;
  }
  const moveBtn = e.target.closest('[data-mem-move]');
  if (moveBtn) {
    e.stopPropagation();
    const { activeSlotId } = getMemoryState();
    openMemTargetMenu(moveBtn, { kind: 'move', entryId: moveBtn.dataset.memMove, fromSlotId: activeSlotId });
    return;
  }
  const cycBtn = e.target.closest('[data-mem-cycle]');
  if (cycBtn) {
    const id = cycBtn.dataset.memCycle;
    const { activeSlotId, working } = getMemoryState();
    const cur = working.find(x => x.id === id);
    if (!cur) return;
    const next = (MEM_STATUS_META[cur.status] || MEM_STATUS_META.tentative).next;
    try {
      const res = await post(memoryApiUrl(), { op: 'update', id, slotId: activeSlotId, status: next });
      if (res && res.memory) applyLocalMemory(res.memory);
    } catch (err) {
      toast('切換狀態失敗：' + err.message, 3500);
    }
    return;
  }
  const delBtn = e.target.closest('[data-mem-del]');
  if (delBtn) {
    const id = delBtn.dataset.memDel;
    const { activeSlotId } = getMemoryState();
    try {
      const res = await post(memoryApiUrl(), { op: 'delete', id, slotId: activeSlotId });
      if (res && res.memory) applyLocalMemory(res.memory);
    } catch (err) {
      toast('刪除失敗：' + err.message, 3500);
    }
    return;
  }
  const editEl = e.target.closest('[data-mem-edit]');
  if (editEl) {
    startInlineEditMem(editEl.dataset.memEdit, editEl);
  }
});

$('memHudList').addEventListener('pointerover', (e) => {
  const item = e.target.closest('.mem-item[data-mem-turn]');
  if (item && item.dataset.memTurn) highlightCanvasNodes([item.dataset.memTurn]);
});
$('memHudList').addEventListener('pointerout', (e) => {
  if (!e.relatedTarget || !$('memHudList').contains(e.relatedTarget)) {
    highlightCanvasNodes([]);
  }
});

// 滑過定案總結卡時高亮所有參與來源節點並顯示溯源虛線
$('nodes').addEventListener('pointerover', (e) => {
  const synEl = e.target.closest('.node.synthesis');
  const nextId = synEl ? synEl.dataset.id : null;
  if (nextId === state.memHoverSynId) return;
  state.memHoverSynId = nextId;
  if (nextId) {
    const t = findTurn(nextId);
    highlightCanvasNodes((t && t.sourceTurnIds) || []);
  } else {
    highlightCanvasNodes([]);
  }
  state.lastTreeVisualSig = '';
  renderTree();
});
$('nodes').addEventListener('pointerleave', () => {
  if (!state.memHoverSynId) return;
  state.memHoverSynId = null;
  highlightCanvasNodes([]);
  state.lastTreeVisualSig = '';
  renderTree();
});

// 右側詳情頁反白選取文字 → 浮出「＋ 收入暫存」按鈕
$('detailBody').addEventListener('mouseup', () => setTimeout(updateSelMemPopup, 10));
$('detailBody').addEventListener('keyup', () => setTimeout(updateSelMemPopup, 10));
$('detailBody').addEventListener('scroll', hideSelMemPopup, { passive: true });
document.addEventListener('mousedown', (e) => {
  const pop = $('selMemPopup');
  if (pop && !pop.classList.contains('hidden') && !pop.contains(e.target)) {
    hideSelMemPopup();
  }
  const menu = $('memTargetMenu');
  if (menu && !menu.classList.contains('hidden') && !menu.contains(e.target)
    && !e.target.closest('[data-act="digest-pick"], #detailMemPickBtn, #selMemPickBtn, [data-mem-move]')) {
    closeMemTargetMenu();
  }
  const knowMenu = $('knowNodeMenu');
  if (knowMenu && !knowMenu.classList.contains('hidden') && !knowMenu.contains(e.target)
    && !e.target.closest('[data-act="know-link"]')) {
    closeKnowNodeMenu();
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeMemTargetMenu();
    closeKnowNodeMenu();
  }
});
window.addEventListener('resize', () => {
  closeMemTargetMenu();
  closeKnowNodeMenu();
});
$('selMemPopup').addEventListener('mousedown', (e) => {
  e.preventDefault(); // 保留反白選區直到 click 讀取
});
$('selMemPopup').addEventListener('click', async (e) => {
  const cap = pendingSelCapture;
  if (e.target.closest('#selMemPickBtn')) {
    e.stopPropagation();
    const pickBtn = $('selMemPickBtn');
    hideSelMemPopup();
    try { window.getSelection()?.removeAllRanges(); } catch { /* ignore */ }
    if (!cap) return;
    openMemTargetMenu(pickBtn, { kind: 'selection', cap });
    return;
  }
  hideSelMemPopup();
  try { window.getSelection()?.removeAllRanges(); } catch { /* ignore */ }
  if (!cap) return;
  const { activeSlotId } = getMemoryState();
  await addMemoryEntry({ turnId: cap.turnId, turnLabel: cap.turnLabel, text: cap.text, origin: 'selection', slotId: activeSlotId });
});

// ---------- 知識卡（Knowledge Cards：全域知識庫 + 畫布獨立圖卡 + Path 往返鎖定） ----------
const KNOW_KIND_META = {
  obsidian: { label: 'Obsidian', icon: 'folder-open', cls: 'kind-obsidian' },
  markdown: { label: 'MD 檔', icon: 'file-text', cls: 'kind-markdown' },
  url: { label: '連結', icon: 'link-2', cls: 'kind-url' },
  text: { label: '文字', icon: 'sticky-note', cls: 'kind-text' },
};

const knowledgeApiUrl = () => (state.current ? groupUrl('knowledge') : '/api/knowledge');

function getKnowledgeState() {
  const k = state.knowledge || (state.tree && state.tree.knowledge) || null;
  const items = (k && Array.isArray(k.items)) ? k.items : [];
  const pinnedByGroup = (k && k.pinnedByGroup && typeof k.pinnedByGroup === 'object') ? k.pinnedByGroup : {};
  const linksByGroup = (k && k.linksByGroup && typeof k.linksByGroup === 'object') ? k.linksByGroup : {};
  const curKey = (state.current && state.current.key) || '';
  const pinnedIds = curKey
    ? (Array.isArray(pinnedByGroup[curKey]) ? pinnedByGroup[curKey] : (Array.isArray(k && k.pinnedIds) && k.groupKey === curKey ? k.pinnedIds : []))
    : [];
  const links = curKey
    ? ((linksByGroup[curKey] && typeof linksByGroup[curKey] === 'object') ? linksByGroup[curKey] : ((k && k.links && k.groupKey === curKey) ? k.links : {}))
    : {};
  return { items, pinnedByGroup, linksByGroup, pinnedIds, links, curKey };
}

function computeKnowledgeNodeMap() {
  const { items, pinnedIds, links } = getKnowledgeState();
  const byId = new Map(items.map(it => [it.id, it]));
  const cardsByTurn = new Map();
  const turnsByCard = new Map();
  const cardIndexById = new Map();
  const pinnedSet = new Set(pinnedIds);

  pinnedIds.forEach((cid, idx) => {
    cardIndexById.set(cid, `K${idx + 1}`);
  });

  for (const [cid, tlist] of Object.entries(links || {})) {
    if (!pinnedSet.has(cid) || !Array.isArray(tlist) || !tlist.length) continue;
    const item = byId.get(cid);
    if (!item) continue;
    const badge = cardIndexById.get(cid) || 'K';
    const validTurns = [];
    for (const tid of tlist) {
      if (!tid) continue;
      validTurns.push(tid);
      if (!cardsByTurn.has(tid)) cardsByTurn.set(tid, []);
      cardsByTurn.get(tid).push({ cardId: cid, badge, title: item.title, kind: item.kind });
    }
    if (validTurns.length) turnsByCard.set(cid, validTurns);
  }
  return { cardsByTurn, turnsByCard, cardIndexById };
}

function getPinnedKnowledgeItems() {
  const { items, pinnedIds } = getKnowledgeState();
  if (!pinnedIds.length) return [];
  const byId = new Map(items.map(it => [it.id, it]));
  const out = [];
  for (const id of pinnedIds) {
    const it = byId.get(id);
    if (it) out.push(it);
  }
  return out;
}

function findKnowledgeItem(id) {
  if (!id) return null;
  const { items } = getKnowledgeState();
  return items.find(it => it.id === id) || null;
}

function applyLocalKnowledge(k) {
  if (!k) return;
  state.knowledge = k;
  if (state.tree) state.tree.knowledge = k;
  state.lastKnowHudSig = '';
  state.lastKnowCanvasSig = '';
  if (state.tree) {
    state.lastTreeVisualSig = '';
    renderTree();
  } else {
    renderKnowledgeCards();
  }
  renderKnowledgeHud();
  if (state.knowNodeMenuTurnId && !$('knowNodeMenu').classList.contains('hidden')) {
    renderKnowNodeMenuList(state.knowNodeMenuTurnId);
  }
}

async function loadGlobalKnowledge() {
  try {
    const curKey = (state.current && state.current.key) || '';
    const url = curKey ? `/api/knowledge?group=${encodeURIComponent(curKey)}` : '/api/knowledge';
    const r = await fetch(url, { cache: 'no-store' });
    if (!r.ok) return;
    const k = await r.json();
    if (k && Array.isArray(k.items)) {
      applyLocalKnowledge(k);
    }
  } catch { /* ignore */ }
}

function setKnowOpen(next) {
  state.knowOpen = Boolean(next);
  const hud = $('knowHud');
  const card = $('knowHudCard');
  const toggle = $('knowHudToggle');
  if (!hud || !card || !toggle) return;
  hud.classList.toggle('is-open', state.knowOpen);
  card.classList.toggle('hidden', !state.knowOpen);
  toggle.setAttribute('aria-expanded', String(state.knowOpen));
  if (state.knowOpen) {
    renderKnowledgeHud();
  }
}

function detectInputKindHint(raw) {
  const s = String(raw || '').trim();
  if (!s) return { kind: '', text: '自動辨識：連結 / MD / 資料夾 / 文字' };
  const stripped = (!s.includes('\n') && s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))))
    ? s.slice(1, -1).trim()
    : s;
  if (!stripped.includes('\n') && /^(?:https?|obsidian):\/\/\S+$/i.test(stripped)) {
    return { kind: 'url', text: '偵測：連結資源 (URL)' };
  }
  const pathLike = !stripped.includes('\n') && (
    /^file:\/\//i.test(stripped) ||
    /^[A-Za-z]:[\\/]/.test(stripped) ||
    /^\\\\[^\\]+\\[^\\]+/.test(stripped) ||
    /^~[\\/]/.test(stripped) ||
    /^\/[^/\s]+\//.test(stripped) ||
    (/^\/[^\s]+\.(?:md|markdown)$/i.test(stripped))
  );
  if (pathLike) {
    if (/\.(?:md|markdown)$/i.test(stripped)) {
      return { kind: 'markdown', text: '偵測：本地 Markdown 文件 (.md)' };
    }
    return { kind: 'obsidian', text: '偵測：本地資料夾（自動偵測 CLAUDE.md）' };
  }
  return { kind: 'text', text: '偵測：純文字知識筆記' };
}

function formatKnowledgePathLabel(item) {
  if (!item) return '';
  if (item.kind === 'obsidian' || item.kind === 'markdown') {
    return (item.meta && item.meta.displayPath) || item.source || '';
  }
  if (item.kind === 'url') {
    return item.source || '';
  }
  const pv = (item.meta && item.meta.previewText) || item.content || '';
  const oneLine = String(pv).replace(/\s+/g, ' ').trim();
  return oneLine.length > 64 ? oneLine.slice(0, 63) + '…' : (oneLine || '純文字知識');
}

function formatKnowledgePromptClient(item, { relFile = '' } = {}) {
  if (!item) return '';
  if (item.kind === 'obsidian') {
    const meta = item.meta || {};
    const rootPath = meta.resolvedPath || item.source || '';
    const cleanRel = String(relFile || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (cleanRel && rootPath) {
      const sep = rootPath.includes('\\') ? '\\' : '/';
      const fullPath = rootPath.replace(/[\\/]+$/, '') + sep + cleanRel.replace(/\//g, sep);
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
      const sep = rootPath.includes('\\') ? '\\' : '/';
      const firstIdx = rootPath.replace(/[\\/]+$/, '') + sep + idxList[0].relPath.replace(/\//g, sep);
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

function formatAllPinnedKnowledgePrompt() {
  const pinned = getPinnedKnowledgeItems();
  if (!pinned.length) return '';
  if (pinned.length === 1) return formatKnowledgePromptClient(pinned[0]);
  return `以下是本次任務掛載的 ${pinned.length} 張參考知識卡：\n\n` + pinned.map((it, i) => `${i + 1}. ${formatKnowledgePromptClient(it)}`).join('\n\n');
}

function updateKnowledgeFocusUi() {
  const pill = $('knowFocusReturnPill');
  const pillTxt = $('knowFocusReturnText');
  const kf = state.knowledgeFocus;
  if (pill && pillTxt) {
    if (kf.active && kf.cardId) {
      const retTitle = (kf.returnAnchor && kf.returnAnchor.nodeTitle) ? kf.returnAnchor.nodeTitle.slice(0, 18) : '對話節點';
      pillTxt.textContent = `往返鎖定中 · 返回「${retTitle}」`;
      pill.classList.remove('hidden');
    } else {
      pill.classList.add('hidden');
    }
  }
  // 同步畫布圖卡與 HUD 清單上的鎖定高亮
  document.querySelectorAll('.kcard').forEach((el) => {
    const isLocked = Boolean(kf.active && kf.cardId === el.dataset.kid);
    el.classList.toggle('is-focus-locked', isLocked);
  });
  document.querySelectorAll('.know-item').forEach((el) => {
    const isLocked = Boolean(kf.active && kf.cardId === el.dataset.kid);
    el.classList.toggle('is-locked', isLocked);
    const pbtn = el.querySelector('.know-path-btn');
    if (pbtn) pbtn.classList.toggle('is-locked', isLocked);
  });
  const detailPathBtn = document.querySelector('#detailBody [data-know-focus]');
  if (detailPathBtn) {
    const isLocked = Boolean(kf.active && kf.cardId === detailPathBtn.dataset.knowFocus);
    detailPathBtn.classList.toggle('is-locked', isLocked);
    const lbl = detailPathBtn.querySelector('[data-detail-focus-hint]');
    if (lbl) lbl.textContent = isLocked ? '往返鎖定中 · 點此返回節點' : '點擊聚焦鎖定畫布圖卡';
  }
  renderKnowledgeLinks();
}

function jumpToKnowledgeFromTurn(cardId, fromTurnId) {
  const item = findKnowledgeItem(cardId);
  if (!item) return;
  const returnAnchor = {
    nodeId: fromTurnId || '',
    nodeTitle: fromTurnId ? turnDisplayTitle(fromTurnId, '對話節點') : '對話畫布',
    view: { x: state.view.x, y: state.view.y, k: state.view.k },
    followLive: state.followLive,
    hadDetailOpen: !$('detail').classList.contains('hidden') && !state.selectedKnowledgeId,
  };
  state.followLive = false;
  state.knowledgeFocus = {
    active: true,
    cardId,
    lastCardId: cardId,
    returnAnchor,
  };
  renderKnowledgeCards();
  focusKnowledgeCard(cardId, { ping: true });
  selectKnowledgeCard(cardId);
  updateKnowledgeFocusUi();
}

function jumpToReferencedNode(turnId, fromCardId = '') {
  if (!turnId) return;
  const nd = state.lastNodes.find(n => n.id === turnId);
  state.followLive = false;
  state.knowledgeFocus = {
    active: false,
    cardId: null,
    lastCardId: fromCardId || state.knowledgeFocus.lastCardId || null,
    returnAnchor: {
      nodeId: turnId,
      nodeTitle: turnDisplayTitle(turnId, '對話節點'),
      view: null,
      followLive: false,
      hadDetailOpen: true,
    },
  };
  if (nd) focusNode(nd);
  if (findTurn(turnId)) {
    selectTurn(turnId, { ensure: false });
  } else {
    closeDetail();
  }
  pulseTermActiveNode(turnId);
  updateKnowledgeFocusUi();
}

function renderKnowledgeLinks() {
  if (!elKnowEdges) return;
  const { turnsByCard } = computeKnowledgeNodeMap();
  const boxById = new Map((state.knowledgeBoxes || []).map(b => [b.id, b]));
  const nodeById = new Map((state.lastNodes || []).map(n => [n.id, n]));
  const itemById = new Map(getKnowledgeState().items.map(it => [it.id, it]));
  const isMM = state.layout === 'mindmap';

  const edgesHtml = [];
  const hitsHtml = [];
  const dotsHtml = [];
  let maxX = 0, maxY = 0;

  for (const [cardId, turnIds] of turnsByCard.entries()) {
    const box = boxById.get(cardId);
    const item = itemById.get(cardId);
    if (!box || !item) continue;
    const kindCls = item.kind === 'obsidian' ? 'kind-obsidian' : '';
    const isCardFocused = Boolean(
      (state.knowledgeFocus.active && state.knowledgeFocus.cardId === cardId)
      || state.selectedKnowledgeId === cardId
    );

    for (const turnId of turnIds) {
      const nd = nodeById.get(turnId);
      if (!nd || typeof nd.x !== 'number') continue;
      const isHover = Boolean(
        state.knowHoverLink
        && state.knowHoverLink.cardId === cardId
        && (!state.knowHoverLink.turnId || state.knowHoverLink.turnId === turnId)
      );
      const isHighlight = isCardFocused || isHover || state.selected === turnId;
      const hiCls = isHighlight ? ' is-highlight' : '';

      let x1, y1, x2, y2, d;
      if (isMM) {
        // 心智圖：知識卡在上方，從知識卡下緣連向節點上緣
        x1 = Math.round(box.x + box.w / 2);
        y1 = Math.round(box.y + box.h);
        x2 = Math.round(nd.x + (nd.w || NODE_W) / 2);
        y2 = Math.round(nd.y);
        const dy = Math.max(36, Math.abs(y2 - y1) * 0.45);
        d = `M${x1},${y1} C${x1},${y1 + dy} ${x2},${y2 - dy} ${x2},${y2}`;
      } else {
        // 樹狀圖：知識卡在左側，從知識卡右緣連向節點左緣
        x1 = Math.round(box.x + box.w);
        y1 = Math.round(box.y + box.h / 2);
        x2 = Math.round(nd.x);
        y2 = Math.round(nd.y + (nd.h || 60) / 2);
        const dx = Math.max(40, Math.abs(x2 - x1) * 0.42);
        d = `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`;
      }
      maxX = Math.max(maxX, x1, x2);
      maxY = Math.max(maxY, y1, y2);

      const nTitle = turnDisplayTitle(turnId, '對話節點').slice(0, 32);
      const tip = `點擊線條跳躍：知識卡「${item.title}」 ⇄ 節點「${nTitle}」`;
      edgesHtml.push(`<path class="know-link-edge ${kindCls}${hiCls}" data-know-edge-card="${esc(cardId)}" data-know-edge-turn="${esc(turnId)}" d="${d}"/>`);
      hitsHtml.push(`<path class="know-link-hit" data-know-edge-card="${esc(cardId)}" data-know-edge-turn="${esc(turnId)}" data-x1="${x1}" data-y1="${y1}" data-x2="${x2}" data-y2="${y2}" d="${d}"><title>${esc(tip)}</title></path>`);
      dotsHtml.push(`<circle class="know-link-dot ${kindCls}${hiCls}" data-know-edge-card="${esc(cardId)}" data-know-edge-turn="${esc(turnId)}" data-know-edge-end="card" cx="${x1}" cy="${y1}" r="${isHighlight ? 5 : 4}"><title>跳至引用節點「${esc(nTitle)}」</title></circle>`);
      dotsHtml.push(`<circle class="know-link-dot ${kindCls}${hiCls}" data-know-edge-card="${esc(cardId)}" data-know-edge-turn="${esc(turnId)}" data-know-edge-end="node" cx="${x2}" cy="${y2}" r="${isHighlight ? 5 : 4}"><title>跳至知識卡「${esc(item.title)}」</title></circle>`);
    }
  }

  elKnowEdges.setAttribute('width', Math.max(10, maxX + 80));
  elKnowEdges.setAttribute('height', Math.max(10, maxY + 80));
  elKnowEdges.innerHTML = edgesHtml.join('') + hitsHtml.join('') + dotsHtml.join('');
}

function focusKnowledgeCard(cardId, { ping = true } = {}) {
  const box = (state.knowledgeBoxes || []).find(b => b.id === cardId);
  if (!box) return false;
  const c = $('canvas').getBoundingClientRect();
  const k = Math.max(0.75, Math.min(1.15, state.view.k));
  state.view.k = k;
  state.view.x = c.width / 2 - (box.x + box.w / 2) * k;
  state.view.y = c.height * 0.45 - (box.y + box.h / 2) * k;
  applyView();
  if (ping && elKnowledgeCards) {
    const cardEl = elKnowledgeCards.querySelector(`.kcard[data-kid="${CSS.escape(cardId)}"]`);
    if (cardEl) {
      cardEl.classList.remove('kcard-ping');
      void cardEl.offsetWidth;
      cardEl.classList.add('kcard-ping');
    }
  }
  return true;
}

function returnFromKnowledgeFocus() {
  const kf = state.knowledgeFocus;
  const anchor = kf.returnAnchor;
  state.knowledgeFocus = {
    active: false,
    cardId: null,
    lastCardId: kf.cardId || kf.lastCardId || null,
    returnAnchor: anchor || null,
  };
  if (anchor) {
    if (anchor.view) {
      state.view.x = anchor.view.x;
      state.view.y = anchor.view.y;
      state.view.k = anchor.view.k;
      applyView();
    } else if (anchor.nodeId) {
      const nd = state.lastNodes.find(n => n.id === anchor.nodeId);
      if (nd) focusNode(nd);
    }
    state.followLive = Boolean(anchor.followLive);
    if (anchor.nodeId && findTurn(anchor.nodeId)) {
      if (anchor.hadDetailOpen) {
        selectTurn(anchor.nodeId, { ensure: false });
      } else {
        closeDetail();
        highlightNode(anchor.nodeId);
      }
      pulseTermActiveNode(anchor.nodeId);
    } else {
      closeDetail();
    }
  } else {
    const cur = state.lastNodes.find(n => n.current) || state.lastNodes[state.lastNodes.length - 1];
    if (cur) focusNode(cur);
    closeDetail();
  }
  updateKnowledgeFocusUi();
}

async function toggleKnowledgeFocus(cardId, { openDetail = true } = {}) {
  const item = findKnowledgeItem(cardId);
  if (!item) return;

  // 若已鎖定在同一張知識卡上，再次點擊 Path 立即往返跳回原對話節點
  if (state.knowledgeFocus.active && state.knowledgeFocus.cardId === cardId) {
    returnFromKnowledgeFocus();
    return;
  }

  // 若尚未釘選到目前畫布（例如從全域知識庫點擊），自動釘選讓獨立圖卡呈現在畫布上
  const { curKey, pinnedIds } = getKnowledgeState();
  if (curKey && !pinnedIds.includes(cardId)) {
    try {
      const res = await post(knowledgeApiUrl(), { op: 'pin', id: cardId, groupKey: curKey });
      if (res && res.knowledge) applyLocalKnowledge(res.knowledge);
    } catch { /* ignore */ }
  }

  // 若尚未處於知識卡鎖定狀態，先拍下目前對話節點與視口快照供往返返回
  let returnAnchor = state.knowledgeFocus.returnAnchor;
  if (!state.knowledgeFocus.active) {
    const curNodeId = (state.selected && !state.selectedKnowledgeId)
      ? state.selected
      : ((resolveCurrentAnchorTurn() && resolveCurrentAnchorTurn().id)
        || (state.lastNodes.find(n => n.current) && state.lastNodes.find(n => n.current).id)
        || (state.lastNodes[0] && state.lastNodes[0].id)
        || '');
    returnAnchor = {
      nodeId: curNodeId,
      nodeTitle: curNodeId ? turnDisplayTitle(curNodeId, '對話節點') : '對話畫布',
      view: { x: state.view.x, y: state.view.y, k: state.view.k },
      followLive: state.followLive,
      hadDetailOpen: !$('detail').classList.contains('hidden') && !state.selectedKnowledgeId,
    };
  }

  state.followLive = false;
  state.knowledgeFocus = {
    active: true,
    cardId,
    lastCardId: cardId,
    returnAnchor,
  };

  renderKnowledgeCards();
  focusKnowledgeCard(cardId, { ping: true });
  if (openDetail) {
    selectKnowledgeCard(cardId);
  }
  updateKnowledgeFocusUi();
}

function renderKnowledgeCards() {
  if (!elKnowledgeCards) return;
  const pinned = getPinnedKnowledgeItems();
  const isMM = state.layout === 'mindmap';

  if (!pinned.length) {
    elKnowledgeCards.innerHTML = '';
    if (elKnowEdges) elKnowEdges.innerHTML = '';
    state.knowledgeBoxes = [];
    state.lastKnowCanvasSig = '';
    if (state.knowledgeFocus.active) {
      state.knowledgeFocus = { ...state.knowledgeFocus, active: false, cardId: null };
      updateKnowledgeFocusUi();
    }
    return;
  }

  const { turnsByCard, cardIndexById } = computeKnowledgeNodeMap();
  const nodes = state.lastNodes || [];
  let treeMinX = Infinity, treeMinY = Infinity;
  for (const n of nodes) {
    if (typeof n.x === 'number') treeMinX = Math.min(treeMinX, n.x);
    if (typeof n.y === 'number') treeMinY = Math.min(treeMinY, n.y);
  }
  if (!Number.isFinite(treeMinX)) treeMinX = 0;
  if (!Number.isFinite(treeMinY)) treeMinY = 0;

  const sig = JSON.stringify({
    layout: state.layout,
    tx: Math.round(treeMinX),
    ty: Math.round(treeMinY),
    sel: state.selectedKnowledgeId || '',
    lock: state.knowledgeFocus.active ? state.knowledgeFocus.cardId : '',
    list: pinned.map(it => [
      it.id, it.kind, it.title, it.source, it.updatedAt,
      it.meta && it.meta.exists,
      it.meta && it.meta.hasClaudeMd,
      it.meta && it.meta.mdCount,
      it.meta && it.meta.previewText,
      (turnsByCard.get(it.id) || []).join(','),
    ]),
  });
  if (sig === state.lastKnowCanvasSig && state.knowledgeBoxes.length === pinned.length) {
    renderKnowledgeLinks();
    return;
  }
  state.lastKnowCanvasSig = sig;

  const K_W = 288;
  const K_GAP_X = 18;
  const K_GAP_Y = 16;
  const ZONE_PAD = 16;

  // 先建立 DOM 並量測每張卡片實際高度
  elKnowledgeCards.innerHTML = '';
  const frameEl = document.createElement('div');
  frameEl.className = 'kzone-frame';
  frameEl.innerHTML = `<div class="kzone-label">${ico('book-open', 'ico-xs')}<span>知識卡 · ${pinned.length} 張</span></div>`;
  elKnowledgeCards.appendChild(frameEl);

  const cardEls = [];
  for (const it of pinned) {
    const km = KNOW_KIND_META[it.kind] || KNOW_KIND_META.text;
    const meta = it.meta || {};
    const isMissing = (it.kind === 'obsidian' || it.kind === 'markdown') && meta.exists === false;
    const isSel = state.selectedKnowledgeId === it.id;
    const isLocked = Boolean(state.knowledgeFocus.active && state.knowledgeFocus.cardId === it.id);
    const pathText = formatKnowledgePathLabel(it);

    let previewHtml = '';
    if (it.kind === 'obsidian') {
      const pv = meta.claudeMdPreview || (meta.indexFiles && meta.indexFiles.length ? `索引檔：${meta.indexFiles.map(f => f.name).join('、')}` : '');
      if (pv) previewHtml = `<div class="kcard-preview">${esc(pv)}</div>`;
    } else if (it.kind === 'markdown') {
      if (meta.previewText) previewHtml = `<div class="kcard-preview">${esc(meta.previewText)}</div>`;
    } else if (it.kind === 'text') {
      const pv = meta.previewText || it.content || '';
      if (pv) previewHtml = `<div class="kcard-preview">${esc(pv)}</div>`;
    } else if (it.kind === 'url' && it.content) {
      previewHtml = `<div class="kcard-preview">${esc(it.content)}</div>`;
    }

    const chips = [];
    if (it.kind === 'obsidian') {
      if (meta.hasClaudeMd) {
        chips.push(`<span class="kcard-chip is-claude">${ico('file-check', 'ico-xs')}<span>${esc(meta.claudeMdName || 'CLAUDE.md')}</span></span>`);
      }
      if (meta.exists !== false) {
        chips.push(`<span class="kcard-chip">${meta.mdCount || 0} 篇 MD</span>`);
      }
      if (meta.vaultName) {
        chips.push(`<span class="kcard-chip">Vault: ${esc(meta.vaultName)}</span>`);
      }
    } else if (it.kind === 'markdown' && meta.vaultName) {
      chips.push(`<span class="kcard-chip">Vault: ${esc(meta.vaultName)}</span>`);
    } else if (it.kind === 'url' && meta.host) {
      chips.push(`<span class="kcard-chip">${esc(meta.host)}</span>`);
    }
    if (isMissing) {
      chips.push(`<span class="kcard-chip is-err">找不到路徑</span>`);
    }

    const linkedTurns = (turnsByCard.get(it.id) || []).filter(tid => findTurn(tid));
    const kBadge = cardIndexById.get(it.id) || '';
    const refChipsHtml = linkedTurns.length
      ? `<div class="kcard-refs">${linkedTurns.map((tid, idx) => {
          const tTitle = turnDisplayTitle(tid, `節點 ${idx + 1}`).slice(0, 22);
          return `<button type="button" class="kcard-ref-chip" data-kcard-jump-node="${esc(tid)}" data-kcard-from="${esc(it.id)}" title="跳躍至引用節點「${esc(tTitle)}」">${ico('arrow-left-right', 'ico-xs')}<span>${esc(tTitle)}</span></button>`;
        }).join('')}</div>`
      : '';

    const el = document.createElement('article');
    el.className = [
      'kcard',
      km.cls,
      isSel ? 'sel' : '',
      isLocked ? 'is-focus-locked' : '',
      isMissing ? 'is-missing' : '',
    ].filter(Boolean).join(' ');
    el.dataset.kid = it.id;
    el.setAttribute('aria-label', `知識卡：${it.title}`);
    el.innerHTML = `
      <div class="kcard-head">
        ${kBadge ? `<span class="kcard-chip" style="font-weight:700;color:var(--know-fg);background:var(--know-soft);">${esc(kBadge)}</span>` : ''}
        <span class="know-kind-tag ${km.cls}">${ico(km.icon, 'ico-xs')}<span>${esc(km.label)}</span></span>
        ${it.kind === 'obsidian' && meta.hasClaudeMd ? `<span class="know-claude-badge" title="已自動偵測到 ${esc(meta.claudeMdName || 'CLAUDE.md')}">CLAUDE.md</span>` : ''}
      </div>
      <div class="kcard-title">${esc(it.title)}</div>
      <button type="button" class="kcard-path" data-kcard-path-jump="${esc(it.id)}" title="${linkedTurns.length ? `點擊跳躍至引用此知識卡的節點（共 ${linkedTurns.length} 個）` : '點擊路徑快速聚焦鎖定，再點一次往返原對話節點'}">
        ${ico('arrow-left-right', 'ico-xs')}
        <span>${esc(pathText)}</span>
      </button>
      ${refChipsHtml}
      ${previewHtml}
      ${chips.length ? `<div class="kcard-meta-row">${chips.join('')}</div>` : ''}
      <div class="kcard-acts">
        <button type="button" class="mini primary-soft btn-ico" data-kcard-paste="${esc(it.id)}" title="貼入精簡參考指引至下方終端機（不自動送出）">
          ${ico('terminal', 'ico-xs')}<span>貼入終端機</span>
        </button>
        <span class="kcard-act-spacer"></span>
        <button type="button" class="know-ico-btn" data-kcard-unpin="${esc(it.id)}" title="從本畫布移出（保留於全域知識庫）" aria-label="從本畫布移出知識卡">
          ${ico('pin-off', 'ico-xs')}
        </button>
      </div>
    `;
    elKnowledgeCards.appendChild(el);
    cardEls.push({ it, el });
  }

  // 量測每張卡片高度並排版（心智圖：對話樹上方獨立知識橫列；直向樹狀：左側獨立知識直欄）
  const heights = cardEls.map(c => Math.max(118, c.el.offsetHeight || 148));
  const boxes = [];
  let zMinX = Infinity, zMinY = Infinity, zMaxX = -Infinity, zMaxY = -Infinity;

  if (isMM) {
    const cols = Math.min(3, cardEls.length);
    const rowCount = Math.ceil(cardEls.length / cols);
    const rowHeights = [];
    for (let r = 0; r < rowCount; r++) {
      let mh = 0;
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        if (idx < heights.length) mh = Math.max(mh, heights[idx]);
      }
      rowHeights.push(mh);
    }
    const totalH = rowHeights.reduce((s, h) => s + h, 0) + Math.max(0, rowCount - 1) * K_GAP_Y;
    const baseLeft = treeMinX;
    const baseTop = Math.round(treeMinY - totalH - ZONE_PAD - 44);
    let curY = baseTop;
    for (let r = 0; r < rowCount; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        if (idx >= cardEls.length) break;
        const x = Math.round(baseLeft + c * (K_W + K_GAP_X));
        const y = Math.round(curY);
        const h = heights[idx];
        cardEls[idx].el.style.left = x + 'px';
        cardEls[idx].el.style.top = y + 'px';
        boxes.push({ id: cardEls[idx].it.id, x, y, w: K_W, h });
        zMinX = Math.min(zMinX, x);
        zMinY = Math.min(zMinY, y);
        zMaxX = Math.max(zMaxX, x + K_W);
        zMaxY = Math.max(zMaxY, y + h);
      }
      curY += rowHeights[r] + K_GAP_Y;
    }
  } else {
    const baseLeft = Math.round(treeMinX - K_W - 64);
    let curY = Math.round(treeMinY);
    for (let i = 0; i < cardEls.length; i++) {
      const x = baseLeft;
      const y = Math.round(curY);
      const h = heights[i];
      cardEls[i].el.style.left = x + 'px';
      cardEls[i].el.style.top = y + 'px';
      boxes.push({ id: cardEls[i].it.id, x, y, w: K_W, h });
      zMinX = Math.min(zMinX, x);
      zMinY = Math.min(zMinY, y);
      zMaxX = Math.max(zMaxX, x + K_W);
      zMaxY = Math.max(zMaxY, y + h);
      curY += h + K_GAP_Y;
    }
  }

  frameEl.style.left = Math.round(zMinX - ZONE_PAD) + 'px';
  frameEl.style.top = Math.round(zMinY - ZONE_PAD - 6) + 'px';
  frameEl.style.width = Math.round((zMaxX - zMinX) + ZONE_PAD * 2) + 'px';
  frameEl.style.height = Math.round((zMaxY - zMinY) + ZONE_PAD * 2 + 6) + 'px';
  state.knowledgeBoxes = boxes;
  renderKnowledgeLinks();
}

function renderKnowledgeJumpSelect() {
  const sel = $('knowJumpSelect');
  if (!sel) return;
  const pinned = getPinnedKnowledgeItems();
  const { turnsByCard, cardIndexById } = computeKnowledgeNodeMap();

  const nodeOpts = [];
  const seenNodes = new Set();
  for (const it of pinned) {
    const kBadge = cardIndexById.get(it.id) || 'K';
    const tids = turnsByCard.get(it.id) || [];
    for (const tid of tids) {
      if (seenNodes.has(tid) || !findTurn(tid)) continue;
      seenNodes.add(tid);
      const tTitle = turnDisplayTitle(tid, tid).slice(0, 24);
      nodeOpts.push(`<option value="node:${esc(tid)}">${esc(kBadge)} → ${esc(tTitle)}</option>`);
    }
  }
  const cardOpts = pinned.map((it) => {
    const kBadge = cardIndexById.get(it.id) || 'K';
    return `<option value="card:${esc(it.id)}">${esc(kBadge)} · ${esc(it.title.slice(0, 26))}</option>`;
  });

  const hasAny = nodeOpts.length > 0 || cardOpts.length > 0;
  sel.disabled = !hasAny;
  let html = `<option value="">${hasAny ? '選擇節點／知識卡跳轉…' : '尚無可跳轉項目'}</option>`;
  if (nodeOpts.length) html += `<optgroup label="引用節點">${nodeOpts.join('')}</optgroup>`;
  if (cardOpts.length) html += `<optgroup label="本畫布知識卡">${cardOpts.join('')}</optgroup>`;
  sel.innerHTML = html;
  sel.value = '';
}

function renderKnowledgeHud() {
  const hud = $('knowHud');
  if (!hud) return;
  const { items, pinnedIds, curKey } = getKnowledgeState();
  const pinnedSet = new Set(pinnedIds);
  const pinnedItems = getPinnedKnowledgeItems();

  const toggle = $('knowHudToggle');
  const pillCount = curKey ? pinnedItems.length : items.length;
  toggle.classList.toggle('has-items', pillCount > 0 || items.length > 0);
  $('knowHudCount').textContent = String(pillCount);
  $('knowCardCount').textContent = curKey
    ? `本畫布 ${pinnedItems.length} / 全域 ${items.length}`
    : `${items.length} 張`;

  $('knowScopeCanvasCnt').textContent = String(pinnedItems.length);
  $('knowScopeGlobalCnt').textContent = String(items.length);

  document.querySelectorAll('#knowScopeTabs [data-know-scope]').forEach((tab) => {
    const active = tab.dataset.knowScope === state.knowScope;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
  });

  $('knowPasteAllBtn').disabled = pinnedItems.length === 0;
  renderKnowledgeJumpSelect();

  const { turnsByCard } = computeKnowledgeNodeMap();
  const list = state.knowScope === 'global' ? items : pinnedItems;
  const sig = JSON.stringify({
    scope: state.knowScope,
    ck: curKey,
    lock: state.knowledgeFocus.active ? state.knowledgeFocus.cardId : '',
    pins: pinnedIds,
    items: list.map(it => [
      it.id, it.kind, it.title, it.source, it.updatedAt,
      it.meta && it.meta.hasClaudeMd, it.meta && it.meta.mdCount, it.meta && it.meta.exists,
      (turnsByCard.get(it.id) || []).join(','),
    ]),
  });
  if (sig === state.lastKnowHudSig) {
    updateKnowledgeFocusUi();
    return;
  }
  state.lastKnowHudSig = sig;

  const listEl = $('knowHudList');
  if (!list.length) {
    if (state.knowScope === 'canvas') {
      listEl.innerHTML = `<div class="know-empty">
        本畫布尚未掛載知識卡。<br>
        在上方貼上 <b>URL、.md 路徑、Obsidian 資料夾或純文字</b>，或切換至「全域知識庫」一鍵釘選既有知識卡。
      </div>`;
    } else {
      listEl.innerHTML = `<div class="know-empty">
        全域知識庫尚無資料。<br>
        新增的知識卡會跨對話保留，隨時可釘選到任意畫布。
      </div>`;
    }
    updateKnowledgeFocusUi();
    return;
  }

  listEl.innerHTML = list.map((it) => {
    const km = KNOW_KIND_META[it.kind] || KNOW_KIND_META.text;
    const meta = it.meta || {};
    const isPinned = pinnedSet.has(it.id);
    const isLocked = Boolean(state.knowledgeFocus.active && state.knowledgeFocus.cardId === it.id);
    const pathText = formatKnowledgePathLabel(it);
    const pinBtn = curKey
      ? `<button type="button" class="know-ico-btn${isPinned ? ' is-pinned' : ''}" data-know-toggle-pin="${esc(it.id)}" title="${isPinned ? '從本畫布移出（保留在全域知識庫）' : '釘選為本畫布獨立圖卡'}" aria-label="${isPinned ? '從本畫布移出' : '釘選到本畫布'}">${ico(isPinned ? 'pin' : 'pin-off', 'ico-xs')}</button>`
      : '';
    const claudeBadge = (it.kind === 'obsidian' && meta.hasClaudeMd)
      ? `<span class="know-claude-badge" title="已自動偵測 ${esc(meta.claudeMdName || 'CLAUDE.md')}">CLAUDE.md</span>`
      : '';
    const extraMeta = [];
    const linkedCount = (turnsByCard.get(it.id) || []).filter(tid => findTurn(tid)).length;
    if (linkedCount > 0) extraMeta.push(`連結 ${linkedCount} 個節點`);
    if (it.kind === 'obsidian') {
      extraMeta.push(meta.exists === false ? '資料夾不存在' : `${meta.mdCount || 0} 篇 MD`);
      if (meta.vaultName) extraMeta.push(`Vault: ${meta.vaultName}`);
    } else if (it.kind === 'markdown' && meta.exists === false) {
      extraMeta.push('檔案不存在');
    } else if (it.kind === 'url' && meta.host) {
      extraMeta.push(meta.host);
    }

    return `<div class="know-item ${km.cls}${isLocked ? ' is-locked' : ''}" data-kid="${esc(it.id)}">
      <div class="know-item-top">
        <span class="know-kind-tag ${km.cls}">${ico(km.icon, 'ico-xs')}<span>${esc(km.label)}</span></span>
        ${claudeBadge}
        <button type="button" class="know-item-title" data-know-open="${esc(it.id)}" title="檢視知識卡詳情：${esc(it.title)}">${esc(it.title)}</button>
        <div class="know-item-acts">
          <button type="button" class="know-ico-btn" data-know-paste="${esc(it.id)}" title="貼入終端機" aria-label="貼入終端機">${ico('terminal', 'ico-xs')}</button>
          ${pinBtn}
          <button type="button" class="know-ico-btn danger" data-know-del="${esc(it.id)}" title="永久刪除此知識卡" aria-label="刪除知識卡">${ico('trash-2', 'ico-xs')}</button>
        </div>
      </div>
      <button type="button" class="know-path-btn${isLocked ? ' is-locked' : ''}" data-know-focus="${esc(it.id)}" title="點擊路徑快速聚焦鎖定畫布圖卡，再點一次往返原對話節點">
        ${ico('arrow-left-right', 'ico-xs')}
        <span>${esc(pathText)}</span>
      </button>
      ${extraMeta.length ? `<div class="know-item-meta">${extraMeta.map(x => `<span>${esc(x)}</span>`).join(' · ')}</div>` : ''}
    </div>`;
  }).join('');

  updateKnowledgeFocusUi();
}

async function selectKnowledgeCard(cardId, { relFile = '' } = {}) {
  const item = findKnowledgeItem(cardId);
  if (!item) return;
  state.selectedKnowledgeId = cardId;
  state.selectedKnowledgeRelFile = relFile || '';
  state.selected = null;

  document.querySelectorAll('.node.sel').forEach(el => {
    el.classList.remove('sel');
    const rec = nodeDomCache.get(el.dataset.id);
    if (rec) rec.cls = el.className;
  });
  document.querySelectorAll('.kcard').forEach(el => {
    el.classList.toggle('sel', el.dataset.kid === cardId);
  });

  if (isNarrow()) $('side').classList.add('hidden');
  $('detail').classList.remove('hidden');
  $('annot').classList.add('hidden');
  $('detailBranchBtn').classList.add('hidden');
  $('detailDeleteTurnBtn').classList.add('hidden');
  $('detailMemGroup').classList.add('hidden');
  hideSelMemPopup();
  syncDrawerBackdrop();

  const km = KNOW_KIND_META[item.kind] || KNOW_KIND_META.text;
  $('detailKind').innerHTML = `${ico(km.icon, 'ico-xs')}<span>知識卡 · ${esc(km.label)}</span>`;
  $('detailTime').textContent = item.updatedAt ? fmtTime(item.updatedAt) : '';
  $('detailBody').innerHTML = '<div class="muted">載入知識卡內容…</div>';

  try {
    const q = new URLSearchParams({ id: cardId });
    if (relFile) q.set('file', relFile);
    const r = await fetch('/api/knowledge/detail?' + q.toString(), { cache: 'no-store' });
    if (!r.ok) {
      const errData = await r.json().catch(() => ({}));
      throw new Error(errData.error || `HTTP ${r.status}`);
    }
    const data = await r.json();
    if (state.selectedKnowledgeId !== cardId) return;
    if (data.item) {
      // 同步本地最新偵測結果（例如新建立的 CLAUDE.md）
      const st = getKnowledgeState();
      const idx = st.items.findIndex(x => x.id === cardId);
      if (idx >= 0) {
        st.items[idx] = data.item;
        state.lastKnowHudSig = '';
        state.lastKnowCanvasSig = '';
        renderKnowledgeHud();
        renderKnowledgeCards();
      }
    }
    renderKnowledgeDetail(data);
  } catch (err) {
    if (state.selectedKnowledgeId !== cardId) return;
    $('detailBody').innerHTML = `<div class="detail-diag-missing">${ico('alert-triangle', 'ico')}<div>讀取知識卡失敗：${esc(err.message)}</div></div>`;
  }
}

function renderKnowledgeDetail(data) {
  const item = data.item;
  if (!item) return;
  const meta = item.meta || {};
  const km = KNOW_KIND_META[item.kind] || KNOW_KIND_META.text;
  const { curKey, pinnedIds } = getKnowledgeState();
  const isPinned = curKey && pinnedIds.includes(item.id);
  const isLocked = Boolean(state.knowledgeFocus.active && state.knowledgeFocus.cardId === item.id);
  const pathText = formatKnowledgePathLabel(item);

  const actBtns = [
    `<button type="button" class="mini primary-soft btn-ico" data-kd-paste="${esc(item.id)}">${ico('terminal', 'ico-xs')}<span>貼入終端機</span></button>`,
  ];
  if (item.source) {
    actBtns.push(`<button type="button" class="mini btn-ico" data-kd-copy="${esc(item.source)}">${ico('copy', 'ico-xs')}<span>複製路徑/連結</span></button>`);
  }
  if (item.kind === 'url' && /^https?:\/\//i.test(item.source)) {
    actBtns.push(`<a class="mini btn-ico" href="${esc(item.source)}" target="_blank" rel="noopener noreferrer">${ico('external-link', 'ico-xs')}<span>開啟連結</span></a>`);
  }
  if (meta.obsidianUri && /^obsidian:\/\//i.test(meta.obsidianUri)) {
    actBtns.push(`<a class="mini btn-ico" href="${esc(meta.obsidianUri)}">${ico('external-link', 'ico-xs')}<span>在 Obsidian 開啟</span></a>`);
  }
  if (item.kind === 'obsidian' || item.kind === 'markdown') {
    actBtns.push(`<button type="button" class="mini btn-ico" data-kd-refresh="${esc(item.id)}">${ico('rotate-cw', 'ico-xs')}<span>重新偵測</span></button>`);
  }
  if (curKey) {
    actBtns.push(`<button type="button" class="mini btn-ico" data-kd-toggle-pin="${esc(item.id)}">${ico(isPinned ? 'pin-off' : 'pin', 'ico-xs')}<span>${isPinned ? '移出本畫布' : '釘選到本畫布'}</span></button>`);
  }
  actBtns.push(`<button type="button" class="mini danger-btn btn-ico" data-kd-del="${esc(item.id)}">${ico('trash-2', 'ico-xs')}<span>刪除</span></button>`);

  let mainSections = '';

  const { turnsByCard: detailTurnsByCard } = computeKnowledgeNodeMap();
  const linkedTurns = (detailTurnsByCard.get(item.id) || []).filter(tid => findTurn(tid));
  if (linkedTurns.length) {
    mainSections += `<section class="know-file-section" aria-label="引用此知識卡的對話節點">
      <div class="know-file-section-head">
        <span>引用此知識卡的節點（${linkedTurns.length}）</span>
      </div>
      <div class="know-file-list">
        ${linkedTurns.map((tid) => {
          const tTitle = turnDisplayTitle(tid, tid);
          return `<div class="know-file-row">
            <button type="button" class="know-file-open-btn" data-kd-jump-node="${esc(tid)}" title="跳躍至節點：${esc(tTitle)}">
              ${ico('arrow-left-right', 'ico-xs')}
              <span class="know-file-name">${esc(tTitle)}</span>
            </button>
            <button type="button" class="know-ico-btn danger" data-kd-unlink-node="${esc(tid)}" title="取消與此節點的連結" aria-label="取消與此節點的連結">${ico('x', 'ico-xs')}</button>
          </div>`;
        }).join('')}
      </div>
    </section>`;
  }

  if (data.error) {
    mainSections += `<div class="detail-diag-missing">${ico('alert-triangle', 'ico')}<div>${esc(data.error)}</div></div>`;
  }

  if (item.kind === 'obsidian') {
    if (meta.hasClaudeMd) {
      mainSections += `<section class="know-claude-panel" aria-label="偵測到 CLAUDE.md">
        <div class="know-claude-panel-head">
          <span>${ico('file-check', 'ico-xs')} 已自動偵測 ${esc(meta.claudeMdName || 'CLAUDE.md')}</span>
          <button type="button" class="mini" data-kd-paste="${esc(item.id)}">貼入索引導覽指令</button>
        </div>
        <div class="know-claude-panel-body md">${data.claudeMdContent ? md(data.claudeMdContent) : '<div class="muted">（檔案為空）</div>'}</div>
      </section>`;
    } else if (meta.exists) {
      mainSections += `<div class="know-claude-missing">
        尚未在此資料夾偵測到 <code>CLAUDE.md</code>。<br>
        你仍可直接點「貼入終端機」指引 AI 按需查詢此資料夾，或在該目錄建立 <code>CLAUDE.md</code> 與索引檔後按「重新偵測」。
      </div>`;
    }

    const entries = Array.isArray(meta.entries) ? meta.entries : [];
    if (entries.length) {
      mainSections += `<section class="know-file-section" aria-label="資料夾 Markdown 筆記清單">
        <div class="know-file-section-head">
          <span>筆記目錄（${meta.mdCount || entries.length} 篇${meta.truncated ? '+' : ''}）</span>
          <input type="search" id="knowFileFilter" class="know-file-filter" aria-label="篩選資料夾筆記" placeholder="篩選檔名或標題…">
        </div>
        <div id="knowFileList" class="know-file-list">
          ${entries.map((f) => {
            const isActive = data.selectedFile === f.relPath;
            const badge = f.isClaudeMd
              ? '<span class="know-claude-badge">CLAUDE.md</span>'
              : (f.isIndex ? '<span class="kcard-chip">索引</span>' : '');
            return `<div class="know-file-row${isActive ? ' is-active' : ''}" data-file-search="${esc((f.title + ' ' + f.relPath).toLowerCase())}">
              <button type="button" class="know-file-open-btn" data-kd-open-file="${esc(f.relPath)}" title="預覽 ${esc(f.relPath)}">
                ${ico('file-text', 'ico-xs')}
                <span class="know-file-name">${esc(f.title)}</span>
                ${badge}
              </button>
              <button type="button" class="know-ico-btn" data-kd-paste-file="${esc(f.relPath)}" title="貼入此筆記路徑到終端機" aria-label="貼入筆記路徑">${ico('terminal', 'ico-xs')}</button>
            </div>`;
          }).join('')}
        </div>
      </section>`;
    }

    if (data.selectedFile) {
      mainSections += `<div class="know-md-preview">
        <div class="know-detail-acts" style="margin-bottom:8px;justify-content:space-between;">
          <strong style="font-size:12px;">${esc(data.selectedFile)}</strong>
          <button type="button" class="mini primary-soft btn-ico" data-kd-paste-file="${esc(data.selectedFile)}">${ico('terminal', 'ico-xs')}<span>貼入此筆記路徑</span></button>
        </div>
        <div class="md">${data.selectedFileContent ? md(data.selectedFileContent) : '<div class="muted">（檔案為空）</div>'}</div>
      </div>`;
    }
  } else if (item.kind === 'markdown') {
    if (data.fileContent) {
      mainSections += `<div class="know-md-preview md">${md(data.fileContent)}</div>`;
    }
  } else if (item.kind === 'text') {
    mainSections += `<div class="know-md-preview md">${md(item.content || '')}</div>`;
  } else if (item.kind === 'url') {
    mainSections += `<div class="know-md-preview">
      <div style="font-size:12px;color:var(--muted);margin-bottom:4px;">連結位址</div>
      <div style="word-break:break-all;font-family:ui-monospace,Consolas,monospace;font-size:12px;">${esc(item.source)}</div>
      ${item.content ? `<div class="md" style="margin-top:10px;padding-top:8px;border-top:1px solid var(--line-soft);">${md(item.content)}</div>` : ''}
    </div>`;
  }

  const editForm = `<details class="know-edit-box">
    <summary>編輯標題與備註</summary>
    <form class="know-edit-form" data-kd-edit-form="${esc(item.id)}">
      <input type="text" name="title" aria-label="知識卡標題" value="${esc(item.title)}" maxlength="160" required>
      ${item.kind !== 'text' ? `<input type="text" name="source" aria-label="來源路徑或連結" value="${esc(item.source || '')}" maxlength="1024">` : ''}
      <textarea name="content" rows="4" aria-label="${item.kind === 'text' ? '純文字內容' : '補充備註'}" placeholder="${item.kind === 'text' ? '輸入知識內容…' : '選填補充備註…'}" maxlength="20000">${esc(item.content || '')}</textarea>
      <div class="know-detail-acts">
        <button type="submit" class="mini primary-soft">儲存變更</button>
      </div>
    </form>
  </details>`;

  $('detailBody').innerHTML = `<div class="know-detail-card">
    <div class="know-detail-head-box ${km.cls}">
      <div class="know-detail-title">${esc(item.title)}</div>
      <button type="button" class="know-path-btn${isLocked ? ' is-locked' : ''}" data-know-focus="${esc(item.id)}" title="點擊快速在畫布知識卡與對話節點之間往返鎖定">
        ${ico('arrow-left-right', 'ico-xs')}
        <span>${esc(pathText)}</span>
        <span data-detail-focus-hint style="margin-left:auto;font-family:inherit;font-size:10.5px;">${isLocked ? '往返鎖定中 · 點此返回節點' : '點擊聚焦鎖定畫布圖卡'}</span>
      </button>
      <div class="know-detail-acts">${actBtns.join('')}</div>
    </div>
    ${mainSections}
    ${editForm}
  </div>`;

  const fileFilter = $('knowFileFilter');
  if (fileFilter) {
    fileFilter.addEventListener('input', () => {
      const q = fileFilter.value.trim().toLowerCase();
      document.querySelectorAll('#knowFileList .know-file-row').forEach((row) => {
        const hay = row.dataset.fileSearch || '';
        row.style.display = (!q || hay.includes(q)) ? '' : 'none';
      });
    });
  }
}

async function submitKnowledgeAdd() {
  const inp = $('knowAddInput');
  if (!inp) return;
  const raw = inp.value.trim();
  if (!raw) return;
  const btn = $('knowAddSubmit');
  if (btn) btn.disabled = true;
  try {
    const curKey = (state.current && state.current.key) || '';
    const res = await post(knowledgeApiUrl(), {
      op: 'add',
      input: raw,
      groupKey: curKey,
      pin: Boolean(curKey),
    });
    inp.value = '';
    updateKnowDetectBadge();
    if (res && res.knowledge) {
      if (curKey) state.knowScope = 'canvas';
      applyLocalKnowledge(res.knowledge);
    }
    const created = res && res.result && res.result.item;
    if (created) {
      if (created.kind === 'obsidian' && created.meta && created.meta.hasClaudeMd) {
        toast(`已加入知識卡「${created.title}」並自動偵測到 ${created.meta.claudeMdName || 'CLAUDE.md'}！`, 3400);
      } else if (res.result && res.result.existed) {
        toast(`已從全域知識庫釘選「${created.title}」至畫布`, 2400);
      } else {
        toast(`已加入知識卡「${created.title}」`, 2200);
      }
    }
  } catch (err) {
    toast('加入知識卡失敗：' + err.message, 4000);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function updateKnowDetectBadge() {
  const inp = $('knowAddInput');
  const badge = $('knowDetectBadge');
  if (!inp || !badge) return;
  const hint = detectInputKindHint(inp.value);
  badge.textContent = hint.text;
  badge.className = 'know-detect-badge' + (hint.kind ? ` is-${hint.kind}` : '');
}

async function toggleKnowledgePin(cardId) {
  const { curKey, pinnedIds } = getKnowledgeState();
  if (!curKey) { toast('請先開啟任一對話畫布', 2200); return; }
  const isPinned = pinnedIds.includes(cardId);
  try {
    const res = await post(knowledgeApiUrl(), { op: isPinned ? 'unpin' : 'pin', id: cardId, groupKey: curKey });
    if (res && res.knowledge) applyLocalKnowledge(res.knowledge);
    if (state.selectedKnowledgeId === cardId) selectKnowledgeCard(cardId, { relFile: state.selectedKnowledgeRelFile });
    toast(isPinned ? '已從本畫布移出（保留於全域知識庫）' : '已釘選為本畫布獨立知識卡', 2200);
  } catch (err) {
    toast('更新釘選失敗：' + err.message, 3500);
  }
}

async function deleteKnowledgeItem(cardId) {
  try {
    const res = await post(knowledgeApiUrl(), { op: 'delete', id: cardId });
    if (state.selectedKnowledgeId === cardId) closeDetail();
    if (state.knowledgeFocus.cardId === cardId) {
      state.knowledgeFocus = { active: false, cardId: null, lastCardId: null, returnAnchor: null };
    }
    if (res && res.knowledge) applyLocalKnowledge(res.knowledge);
    toast('已刪除知識卡', 2000);
  } catch (err) {
    toast('刪除失敗：' + err.message, 3500);
  }
}

async function refreshKnowledgeItem(cardId) {
  try {
    const res = await post(knowledgeApiUrl(), { op: 'refresh', id: cardId });
    if (res && res.knowledge) applyLocalKnowledge(res.knowledge);
    if (state.selectedKnowledgeId === cardId) await selectKnowledgeCard(cardId, { relFile: state.selectedKnowledgeRelFile });
    const updated = res && res.result;
    if (updated && updated.kind === 'obsidian' && updated.meta && updated.meta.hasClaudeMd) {
      toast(`重新偵測完成：已偵測到 ${updated.meta.claudeMdName || 'CLAUDE.md'}（${updated.meta.mdCount || 0} 篇筆記）`, 3000);
    } else {
      toast('已重新偵測本地路徑狀態', 2000);
    }
  } catch (err) {
    toast('重新偵測失敗：' + err.message, 3500);
  }
}

$('knowHudToggle').addEventListener('click', () => setKnowOpen(!state.knowOpen));
$('knowHudClose').addEventListener('click', () => setKnowOpen(false));
$('knowFocusReturnPill').addEventListener('click', () => returnFromKnowledgeFocus());

$('knowScopeTabs').addEventListener('click', (e) => {
  const tab = e.target.closest('[data-know-scope]');
  if (!tab) return;
  const next = tab.dataset.knowScope;
  if (next && next !== state.knowScope) {
    state.knowScope = next;
    state.lastKnowHudSig = '';
    renderKnowledgeHud();
  }
});

$('knowAddInput').addEventListener('input', updateKnowDetectBadge);
$('knowAddInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    submitKnowledgeAdd();
  }
});
$('knowAddForm').addEventListener('submit', (e) => {
  e.preventDefault();
  submitKnowledgeAdd();
});

$('knowPasteAllBtn').addEventListener('click', () => {
  pasteToTerminalOrCopy(formatAllPinnedKnowledgePrompt(), '畫布知識卡');
});

async function linkKnowledgeToTurn(cardId, turnId, { unlink = false } = {}) {
  const { curKey } = getKnowledgeState();
  if (!curKey || !cardId || !turnId) return;
  try {
    const res = await post(knowledgeApiUrl(), {
      op: unlink ? 'unlink' : 'link',
      id: cardId,
      turnId,
      groupKey: curKey,
    });
    if (res && res.knowledge) applyLocalKnowledge(res.knowledge);
    if (state.selectedKnowledgeId === cardId) {
      await selectKnowledgeCard(cardId, { relFile: state.selectedKnowledgeRelFile });
    }
    toast(unlink ? '已取消節點與知識卡連結' : '已將知識卡連結至此節點', 2000);
  } catch (err) {
    toast((unlink ? '取消連結失敗：' : '連結失敗：') + err.message, 3500);
  }
}

function closeKnowNodeMenu() {
  state.knowNodeMenuTurnId = null;
  const menu = $('knowNodeMenu');
  if (menu) menu.classList.add('hidden');
}

function renderKnowNodeMenuList(turnId) {
  const listEl = $('knowNodeMenuList');
  if (!listEl) return;
  const { items, links } = getKnowledgeState();
  if (!items.length) {
    listEl.innerHTML = '<div class="know-node-menu-empty">尚無既有知識卡，請直接於下方貼上連結、.md 路徑、Obsidian 資料夾或文字新增。</div>';
    return;
  }
  listEl.innerHTML = items.map((it) => {
    const km = KNOW_KIND_META[it.kind] || KNOW_KIND_META.text;
    const isLinked = Array.isArray(links[it.id]) && links[it.id].includes(turnId);
    return `<button type="button" class="know-node-pick-btn${isLinked ? ' is-linked' : ''}" data-know-node-toggle="${esc(it.id)}" aria-pressed="${isLinked}">
      ${ico(isLinked ? 'check-square' : km.icon, 'ico-xs')}
      <span class="know-node-pick-title">${esc(it.title)}</span>
      <span class="know-kind-tag ${km.cls}">${esc(km.label)}</span>
    </button>`;
  }).join('');
}

function openKnowNodeMenu(anchorEl, turnId) {
  const menu = $('knowNodeMenu');
  if (!menu || !anchorEl || !turnId) return;
  if (state.knowNodeMenuTurnId === turnId && !menu.classList.contains('hidden')) {
    closeKnowNodeMenu();
    return;
  }
  closeMemTargetMenu();
  state.knowNodeMenuTurnId = turnId;
  const tTitle = turnDisplayTitle(turnId, '此節點').slice(0, 18);
  $('knowNodeMenuTitle').textContent = `連結知識卡 → ${tTitle}`;
  renderKnowNodeMenuList(turnId);
  $('knowNodeAddInput').value = '';
  menu.classList.remove('hidden');

  const r = anchorEl.getBoundingClientRect();
  const mw = menu.offsetWidth || 316;
  const mh = menu.offsetHeight || 220;
  let left = Math.min(window.innerWidth - mw - 10, Math.max(10, r.left));
  let top = r.bottom + 6;
  if (top + mh > window.innerHeight - 10) {
    top = Math.max(10, r.top - mh - 6);
  }
  menu.style.left = Math.round(left) + 'px';
  menu.style.top = Math.round(top) + 'px';
  $('knowNodeAddInput').focus();
}

$('knowNodeMenuClose').addEventListener('click', () => closeKnowNodeMenu());
$('knowNodeMenuList').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-know-node-toggle]');
  if (!btn || !state.knowNodeMenuTurnId) return;
  const cardId = btn.dataset.knowNodeToggle;
  const isLinked = btn.classList.contains('is-linked');
  linkKnowledgeToTurn(cardId, state.knowNodeMenuTurnId, { unlink: isLinked });
});
$('knowNodeAddForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const turnId = state.knowNodeMenuTurnId;
  const inp = $('knowNodeAddInput');
  const raw = inp ? inp.value.trim() : '';
  if (!turnId || !raw) return;
  const submitBtn = $('knowNodeAddSubmit');
  if (submitBtn) submitBtn.disabled = true;
  try {
    const curKey = (state.current && state.current.key) || '';
    const res = await post(knowledgeApiUrl(), {
      op: 'add',
      input: raw,
      groupKey: curKey,
      pin: true,
      linkTurnId: turnId,
    });
    inp.value = '';
    if (res && res.knowledge) {
      state.knowScope = 'canvas';
      applyLocalKnowledge(res.knowledge);
    }
    const created = res && res.result && res.result.item;
    closeKnowNodeMenu();
    if (created) {
      if (created.kind === 'obsidian' && created.meta && created.meta.hasClaudeMd) {
        toast(`已新增並連結「${created.title}」（偵測到 ${created.meta.claudeMdName || 'CLAUDE.md'}）`, 3200);
      } else {
        toast(`已新增知識卡「${created.title}」並連結至此節點`, 2400);
      }
    }
  } catch (err) {
    toast('新增並連結失敗：' + err.message, 3500);
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});

$('knowJumpSelect').addEventListener('change', (e) => {
  const val = e.target.value;
  e.target.value = '';
  if (!val) return;
  if (val.startsWith('node:')) {
    jumpToReferencedNode(val.slice(5));
  } else if (val.startsWith('card:')) {
    toggleKnowledgeFocus(val.slice(5));
  }
});

if (elEdges) {
  let hoveredEdgeKey = null;
  const setEdgeHover = (key) => {
    if (hoveredEdgeKey === key) return;
    if (hoveredEdgeKey) {
      elEdges.querySelectorAll(`path[data-edge-key="${CSS.escape(hoveredEdgeKey)}"]:not(.edge-hit)`).forEach(p => p.classList.remove('is-hover'));
    }
    hoveredEdgeKey = key || null;
    if (hoveredEdgeKey) {
      elEdges.querySelectorAll(`path[data-edge-key="${CSS.escape(hoveredEdgeKey)}"]:not(.edge-hit)`).forEach(p => p.classList.add('is-hover'));
    }
  };
  elEdges.addEventListener('pointerover', (e) => {
    const hit = e.target.closest('.edge-hit');
    if (!hit) return;
    setEdgeHover(hit.dataset.edgeKey || null);
  });
  elEdges.addEventListener('pointerout', (e) => {
    const hit = e.target.closest('.edge-hit');
    if (!hit) return;
    const rel = e.relatedTarget && e.relatedTarget.closest ? e.relatedTarget.closest('.edge-hit') : null;
    if (rel && rel.dataset.edgeKey === hit.dataset.edgeKey) return;
    setEdgeHover(null);
  });
  elEdges.addEventListener('click', (e) => {
    if (dragMoved) return;
    const hit = e.target.closest('.edge-hit');
    if (!hit) return;
    e.stopPropagation();
    const edgeKey = hit.dataset.edgeKey || '';
    const fromId = hit.dataset.edgeFrom || '';
    const toId = hit.dataset.edgeTo || '';
    if (!edgeKey || !fromId || !toId) return;
    const r = elCanvas.getBoundingClientRect();
    const wx = (e.clientX - r.left - state.view.x) / state.view.k;
    const wy = (e.clientY - r.top - state.view.y) / state.view.k;
    jumpAlongEdge(edgeKey, fromId, toId, {
      wx,
      wy,
      x1: Number(hit.dataset.x1 || 0),
      y1: Number(hit.dataset.y1 || 0),
      x2: Number(hit.dataset.x2 || 0),
      y2: Number(hit.dataset.y2 || 0),
    });
  });
}

if (elKnowEdges) {
  elKnowEdges.addEventListener('pointerover', (e) => {
    const hit = e.target.closest('[data-know-edge-card]');
    if (!hit) return;
    const next = { cardId: hit.dataset.knowEdgeCard, turnId: hit.dataset.knowEdgeTurn || '' };
    if (state.knowHoverLink && state.knowHoverLink.cardId === next.cardId && state.knowHoverLink.turnId === next.turnId) return;
    state.knowHoverLink = next;
    if (next.turnId) highlightCanvasNodes([next.turnId]);
    renderKnowledgeLinks();
  });
  elKnowEdges.addEventListener('pointerout', (e) => {
    const hit = e.target.closest('[data-know-edge-card]');
    if (!hit) return;
    const rel = e.relatedTarget && e.relatedTarget.closest ? e.relatedTarget.closest('[data-know-edge-card]') : null;
    if (rel && rel.dataset.knowEdgeCard === hit.dataset.knowEdgeCard && rel.dataset.knowEdgeTurn === hit.dataset.knowEdgeTurn) return;
    state.knowHoverLink = null;
    highlightCanvasNodes([]);
    renderKnowledgeLinks();
  });
  elKnowEdges.addEventListener('click', (e) => {
    if (dragMoved) return;
    const hit = e.target.closest('[data-know-edge-card]');
    if (!hit) return;
    e.stopPropagation();
    const cardId = hit.dataset.knowEdgeCard;
    const turnId = hit.dataset.knowEdgeTurn;
    const end = hit.dataset.knowEdgeEnd || '';
    if (end === 'node') {
      jumpToKnowledgeFromTurn(cardId, turnId);
      return;
    }
    if (end === 'card') {
      jumpToReferencedNode(turnId, cardId);
      return;
    }
    // 點擊路徑本體：支援再次點擊同一條線往返原節點；否則依目前焦點或較近側決定跳往另一端
    const kEdgeKey = `${cardId}->${turnId}`;
    if (state.knowEdgeJump && state.knowEdgeJump.key === kEdgeKey && state.knowEdgeJump.side) {
      const nextSide = state.knowEdgeJump.side === 'card' ? 'node' : 'card';
      state.knowEdgeJump = { key: kEdgeKey, side: nextSide };
      if (nextSide === 'node') jumpToReferencedNode(turnId, cardId);
      else jumpToKnowledgeFromTurn(cardId, turnId);
      return;
    }
    const isOnCard = Boolean(
      (state.knowledgeFocus.active && state.knowledgeFocus.cardId === cardId)
      || state.selectedKnowledgeId === cardId
    );
    if (isOnCard) {
      state.knowEdgeJump = { key: kEdgeKey, side: 'node' };
      jumpToReferencedNode(turnId, cardId);
      return;
    }
    const r = elCanvas.getBoundingClientRect();
    const wx = (e.clientX - r.left - state.view.x) / state.view.k;
    const wy = (e.clientY - r.top - state.view.y) / state.view.k;
    const x1 = Number(hit.dataset.x1 || 0), y1 = Number(hit.dataset.y1 || 0);
    const x2 = Number(hit.dataset.x2 || 0), y2 = Number(hit.dataset.y2 || 0);
    const distToCard = Math.hypot(wx - x1, wy - y1);
    const distToNode = Math.hypot(wx - x2, wy - y2);
    if (distToCard < distToNode) {
      state.knowEdgeJump = { key: kEdgeKey, side: 'node' };
      jumpToReferencedNode(turnId, cardId);
    } else {
      state.knowEdgeJump = { key: kEdgeKey, side: 'card' };
      jumpToKnowledgeFromTurn(cardId, turnId);
    }
  });
}

$('knowHudList').addEventListener('click', (e) => {
  const focusBtn = e.target.closest('[data-know-focus]');
  if (focusBtn) {
    toggleKnowledgeFocus(focusBtn.dataset.knowFocus);
    return;
  }
  const openBtn = e.target.closest('[data-know-open]');
  if (openBtn) {
    selectKnowledgeCard(openBtn.dataset.knowOpen);
    return;
  }
  const pasteBtn = e.target.closest('[data-know-paste]');
  if (pasteBtn) {
    const it = findKnowledgeItem(pasteBtn.dataset.knowPaste);
    if (it) pasteToTerminalOrCopy(formatKnowledgePromptClient(it), `知識卡「${it.title}」`);
    return;
  }
  const pinBtn = e.target.closest('[data-know-toggle-pin]');
  if (pinBtn) {
    toggleKnowledgePin(pinBtn.dataset.knowTogglePin);
    return;
  }
  const delBtn = e.target.closest('[data-know-del]');
  if (delBtn) {
    deleteKnowledgeItem(delBtn.dataset.knowDel);
  }
});

if (elKnowledgeCards) {
  elKnowledgeCards.addEventListener('click', (e) => {
    if (dragMoved) return;
    const jumpNodeBtn = e.target.closest('[data-kcard-jump-node]');
    if (jumpNodeBtn) {
      e.stopPropagation();
      jumpToReferencedNode(jumpNodeBtn.dataset.kcardJumpNode, jumpNodeBtn.dataset.kcardFrom || '');
      return;
    }
    const pathJumpBtn = e.target.closest('[data-kcard-path-jump]');
    if (pathJumpBtn) {
      e.stopPropagation();
      const cid = pathJumpBtn.dataset.kcardPathJump;
      const { turnsByCard } = computeKnowledgeNodeMap();
      const linked = (turnsByCard.get(cid) || []).filter(tid => findTurn(tid));
      if (linked.length) {
        const idx = (state.knowCycleByCard.get(cid) || 0) % linked.length;
        state.knowCycleByCard.set(cid, (idx + 1) % linked.length);
        jumpToReferencedNode(linked[idx], cid);
      } else {
        toggleKnowledgeFocus(cid);
      }
      return;
    }
    const focusBtn = e.target.closest('[data-know-focus]');
    if (focusBtn) {
      e.stopPropagation();
      toggleKnowledgeFocus(focusBtn.dataset.knowFocus);
      return;
    }
    const pasteBtn = e.target.closest('[data-kcard-paste]');
    if (pasteBtn) {
      e.stopPropagation();
      const it = findKnowledgeItem(pasteBtn.dataset.kcardPaste);
      if (it) pasteToTerminalOrCopy(formatKnowledgePromptClient(it), `知識卡「${it.title}」`);
      return;
    }
    const unpinBtn = e.target.closest('[data-kcard-unpin]');
    if (unpinBtn) {
      e.stopPropagation();
      toggleKnowledgePin(unpinBtn.dataset.kcardUnpin);
      return;
    }
    const cardEl = e.target.closest('.kcard[data-kid]');
    if (cardEl) {
      selectKnowledgeCard(cardEl.dataset.kid);
    }
  });
  elKnowledgeCards.addEventListener('pointerover', (e) => {
    const cardEl = e.target.closest('.kcard[data-kid]');
    const nextCid = cardEl ? cardEl.dataset.kid : '';
    if ((state.knowHoverLink && state.knowHoverLink.cardId === nextCid && !state.knowHoverLink.turnId) || (!nextCid && !state.knowHoverLink)) return;
    if (nextCid) {
      state.knowHoverLink = { cardId: nextCid, turnId: '' };
      const { turnsByCard } = computeKnowledgeNodeMap();
      highlightCanvasNodes(turnsByCard.get(nextCid) || []);
    } else {
      state.knowHoverLink = null;
      highlightCanvasNodes([]);
    }
    renderKnowledgeLinks();
  });
  elKnowledgeCards.addEventListener('pointerleave', () => {
    if (!state.knowHoverLink) return;
    state.knowHoverLink = null;
    highlightCanvasNodes([]);
    renderKnowledgeLinks();
  });
}

$('detailBody').addEventListener('click', async (e) => {
  if (!state.selectedKnowledgeId) return;
  const focusBtn = e.target.closest('[data-know-focus]');
  if (focusBtn) {
    toggleKnowledgeFocus(focusBtn.dataset.knowFocus, { openDetail: false });
    return;
  }
  const jumpNodeBtn = e.target.closest('[data-kd-jump-node]');
  if (jumpNodeBtn) {
    jumpToReferencedNode(jumpNodeBtn.dataset.kdJumpNode, state.selectedKnowledgeId);
    return;
  }
  const unlinkNodeBtn = e.target.closest('[data-kd-unlink-node]');
  if (unlinkNodeBtn) {
    linkKnowledgeToTurn(state.selectedKnowledgeId, unlinkNodeBtn.dataset.kdUnlinkNode, { unlink: true });
    return;
  }
  const pasteBtn = e.target.closest('[data-kd-paste]');
  if (pasteBtn) {
    const it = findKnowledgeItem(pasteBtn.dataset.kdPaste);
    if (it) pasteToTerminalOrCopy(formatKnowledgePromptClient(it), `知識卡「${it.title}」`);
    return;
  }
  const pasteFileBtn = e.target.closest('[data-kd-paste-file]');
  if (pasteFileBtn) {
    const it = findKnowledgeItem(state.selectedKnowledgeId);
    if (it) pasteToTerminalOrCopy(formatKnowledgePromptClient(it, { relFile: pasteFileBtn.dataset.kdPasteFile }), '知識文件路徑');
    return;
  }
  const openFileBtn = e.target.closest('[data-kd-open-file]');
  if (openFileBtn) {
    selectKnowledgeCard(state.selectedKnowledgeId, { relFile: openFileBtn.dataset.kdOpenFile });
    return;
  }
  const copyBtn = e.target.closest('[data-kd-copy]');
  if (copyBtn) {
    try {
      await navigator.clipboard.writeText(copyBtn.dataset.kdCopy);
      toast('已複製到剪貼簿', 1800);
    } catch {
      toast('無法存取剪貼簿', 2500);
    }
    return;
  }
  const refreshBtn = e.target.closest('[data-kd-refresh]');
  if (refreshBtn) {
    refreshKnowledgeItem(refreshBtn.dataset.kdRefresh);
    return;
  }
  const pinBtn = e.target.closest('[data-kd-toggle-pin]');
  if (pinBtn) {
    toggleKnowledgePin(pinBtn.dataset.kdTogglePin);
    return;
  }
  const delBtn = e.target.closest('[data-kd-del]');
  if (delBtn) {
    deleteKnowledgeItem(delBtn.dataset.kdDel);
  }
});

$('detailBody').addEventListener('submit', async (e) => {
  const form = e.target.closest('[data-kd-edit-form]');
  if (!form) return;
  e.preventDefault();
  const id = form.dataset.kdEditForm;
  const fd = new FormData(form);
  const patch = {
    op: 'update',
    id,
    title: String(fd.get('title') || '').trim(),
    content: String(fd.get('content') || ''),
  };
  if (form.querySelector('input[name="source"]')) {
    patch.source = String(fd.get('source') || '').trim();
  }
  try {
    const res = await post(knowledgeApiUrl(), patch);
    if (res && res.knowledge) applyLocalKnowledge(res.knowledge);
    await selectKnowledgeCard(id, { relFile: state.selectedKnowledgeRelFile });
    toast('已更新知識卡', 2000);
  } catch (err) {
    toast('更新失敗：' + err.message, 3500);
  }
});

// ---------- 啟動 ----------
(async function init() {
  if (isNarrow()) $('side').classList.add('hidden');
  syncDrawerBackdrop();
  setLayout(store.get('ct.layout', 'mindmap'), { fit: false });
  applyView();
  state.collapsedSections = loadCollapsedSections();
  state.minCards = loadMinCards();
  state.projFilter = store.get('ct.projFilter', '');
  setGroupMode(store.get('ct.groupMode', 'time'));
  setSideCompact(store.get('ct.sideCompact', '0') === '1');
  setSrcFilter(store.get('ct.srcFilter', ''));
  window.TermPanel.init({
    post,
    onNotify: toast,
    onTermsChange: (map, activeMeta) => {
      state.termLiveGroups = map;
      state.activeTerm = activeMeta || null;
      if (state.resumedTarget && !state.resumedTarget.pending) {
        if (!activeMeta || !activeMeta.alive || (state.resumedTarget.termId && activeMeta.id !== state.resumedTarget.termId)) {
          state.resumedTarget = null;
        }
      }
      renderGroupList();
      if (state.tree) {
        state.lastTreeVisualSig = '';
        renderTree();
      }
      renderTermContextBar();
    },
    onSelectTab: (meta) => {
      state.activeTerm = meta || null;
      if (meta.groupKey) {
        if (state.pendingNew) clearPendingNew({ restoreHeader: true });
        if (!state.current || state.current.key !== meta.groupKey) {
          const g = state.groups.find(x => x.key === meta.groupKey);
          if (g) openGroup(g, { autoTerm: false });
        } else if (state.tree) {
          state.lastTreeVisualSig = '';
          renderTree();
          const pv = meta.id ? state.termPreviews.get(meta.id) : null;
          const focusId = (pv && pv.id) || resolveTermActiveNodeId(state.tree);
          const node = focusId ? state.lastNodes.find(n => n.id === focusId) : null;
          if (node) focusNode(node);
          if (focusId) pulseTermActiveNode(focusId);
        }
      } else if (state.pendingTabs.has(meta.id)) {
        const info = state.pendingTabs.get(meta.id);
        if (info && !info.dismissed) enterPendingNew(info);
      }
      renderTermContextBar();
    },
    onCloseTab: (meta) => {
      if (meta && meta.id) {
        state.pendingTabs.delete(meta.id);
        state.termPreviews.delete(meta.id);
      }
      if (state.pendingNew && meta && state.pendingNew.termId === meta.id) {
        clearPendingNew({ restoreHeader: true });
      }
      if (window.TermPanel && typeof window.TermPanel.getActiveMeta === 'function') {
        state.activeTerm = window.TermPanel.getActiveMeta();
      }
      if (state.tree) {
        state.lastTreeVisualSig = '';
        renderTree();
      }
      renderTermContextBar();
    },
  });
  $('termCtxLocateBtn').addEventListener('click', () => locateActiveTermOnCanvas());
  const key = location.hash.slice(1);
  loadGlobalMemory();
  loadGlobalKnowledge();
  await loadGroups();
  const visible = filteredGroups();
  const g = (key && state.groups.find(x => x.key === key)) || visible[0] || state.groups.find(x => !x.archived) || state.groups[0];
  if (g && !state.current) openGroup(g);
  setInterval(() => { if (!document.hidden) loadGroups(); }, 5000);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      disconnectGroupStream();
      $('live').classList.remove('on');
    } else {
      loadGroups();
      if (state.current) connectGroupStream();
      else {
        loadGlobalMemory();
        loadGlobalKnowledge();
      }
    }
  });
})();
