'use strict';
const $ = (id) => document.getElementById(id);
const ico = (name, cls = '') => (window.Icons ? window.Icons.svg(name, cls) : '');

const NODE_W = 228;
const ROOT_W = 204;
const TREE_COL_GAP = 256;
const TREE_ROW_GAP = 22;
const MM_H_GAP = 52;
const MM_V_GAP = 14;
const MM_BRANCH_GAP = 10;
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
  lastMemHudSig: '',
};

function setTreeData(tree) {
  state.tree = tree;
  state.turnById = new Map();
  if (tree && Array.isArray(tree.turns)) {
    for (const t of tree.turns) state.turnById.set(t.id, t);
  }
}
const findTurn = (id) => (id ? state.turnById.get(id) || null : null);

const elCanvas = $('canvas');
const elWorld = $('world');
const elNodes = $('nodes');
const elEdges = $('edges');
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
  hideSelMemPopup();
  renderMemoryHud();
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
    // 主線對話排在最前面（保持筆直主幹），摘要圖卡、子代理、MD/HTML 文件與 Archify 說明圖則作為支線並列展開
    n.children.sort((a, b) =>
      (branchRank(a) - branchRank(b)) ||
      (b.active - a.active) ||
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

  // 分支語意色帶分配：主線 (index 0) 繼承父色；每次分岔出的其他兄弟分支依序獲得不同色帶 (1..5)
  let nextColor = 1;
  function assignMeta(n, depth, colorIdx) {
    n.depth = depth;
    n.branchColor = colorIdx;
    n.isCollapsed = n.children.length > 0 && state.collapsed.has(n.id);
    n.visChildren = n.isCollapsed ? [] : n.children;
    for (let i = 0; i < n.children.length; i++) {
      const childColor = i === 0 ? colorIdx : ((nextColor++) % (BRANCH_PALETTE_LEN - 1)) + 1;
      assignMeta(n.children[i], depth + 1, childColor);
    }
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
    n.subH = Math.max(n.h, sum);
    return n.subH;
  }

  function place(n, topY) {
    n.x = depthX.get(n.depth) || 0;
    if (!n.visChildren.length) {
      n.y = topY + (n.subH - n.h) / 2;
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
      stack.push([n.visChildren[i], i === 0 ? n.col : null, row + 1]);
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
  const mem = (tree && tree.memory) || null;
  const working = (mem && Array.isArray(mem.working)) ? mem.working : [];
  const extracting = (mem && Array.isArray(mem.extracting)) ? mem.extracting : [];
  working.forEach((e, idx) => {
    if (!e || !e.turnId || e.status === 'discarded') return;
    if (!badgesByTurn.has(e.turnId)) badgesByTurn.set(e.turnId, []);
    badgesByTurn.get(e.turnId).push(`M${idx + 1}`);
  });
  for (const job of extracting) {
    if (job && job.turnId && job.status === 'generating') extractingTurns.add(job.turnId);
  }
  return { badgesByTurn, extractingTurns, working, extracting };
}

function computeTreeVisualSig(tree, onlyActive, isMM) {
  const collapsedStr = state.collapsed.size ? [...state.collapsed].sort().join(',') : '';
  const theme = currentTheme();
  const { badgesByTurn, extractingTurns } = computeMemoryIndexMaps(tree);
  const head = `${state.layout}|${onlyActive ? 1 : 0}|${state.tagFilter}|${tree.canBranch !== false ? 1 : 0}|${collapsedStr}|${isMM ? 1 : 0}|${theme}|${state.memShowTrace ? 1 : 0}|${state.memHoverSynId || ''}`;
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
    parts.push(`${t.id}\x1f${t.parent || ''}\x1f${t.kind}\x1f${t.active ? 1 : 0}\x1f${t.current ? 1 : 0}\x1f${t.errors ? 1 : 0}\x1f${t.interrupted ? 1 : 0}\x1f${t.tools || 0}\x1f${t.leaves.length}\x1f${isRunning}\x1f${t.subagentStatus || ''}\x1f${t.subagentType || ''}\x1f${isMin}\x1f${diagPart}\x1f${artPart}\x1f${sumPart}\x1f${synPart}\x1f${memBadges}\x1f${memBusy}\x1f${annTitle}\x1f${annTags}\x1f${t.text}`);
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

  const turns = onlyActive ? tree.turns.filter(t => t.active) : tree.turns;
  const { root, nodes, byId } = buildHierarchy(turns);
  const { badgesByTurn, extractingTurns, working } = computeMemoryIndexMaps(tree);

  // Pass 1：依 data-id 複用現有節點 DOM，僅對新增或內容變更的節點重寫 innerHTML 並量測尺寸
  const visibleIds = new Set();
  const needMeasure = [];
  let frag = null;

  for (const n of nodes) {
    visibleIds.add(n.id);
    const isSub = n.kind === 'subagent';
    const isDiag = n.kind === 'diagram';
    const isArt = n.kind === 'artifact';
    const isSum = n.kind === 'summary';
    const isSyn = n.kind === 'synthesis';
    const isSideCard = isDiag || isArt || isSum || isSyn;
    const isMin = isSideCard && state.minCards.has(n.id);
    const tagOff = state.tagFilter && !(n.ann && n.ann.tags.some(t => t.toLowerCase() === state.tagFilter.toLowerCase()));
    const isRunning = isSub
      ? !!n.running
      : isSum
        ? n.summaryStatus === 'generating'
        : isSyn
          ? n.synthesisStatus === 'generating'
          : n.leaves.some(id => tree.status[id] && tree.status[id].running);
    const hasErr = !!(n.errors || n.interrupted || (isSum && n.summaryStatus === 'error') || (isSyn && n.synthesisStatus === 'error'));
    const cls = [
      'node',
      n.kind,
      isArt ? `art-${n.artifactType || 'md'}` : '',
      ((isSum && n.summaryStatus === 'generating') || (isSyn && n.synthesisStatus === 'generating')) ? 'is-generating' : '',
      isMin ? 'is-minimized' : '',
      n.active ? 'active' : 'dim',
      n.current ? 'current' : '',
      n.ann && n.ann.title ? 'named' : '',
      n.branches > 1 ? 'hub' : '',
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
    const hasCollapse = n.children.length > 0 && n.kind !== 'root';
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
    const memBadgeSig = `${nodeMemBadges.join(',')}:${nodeMemBusy ? 1 : 0}`;
    const innerSig = `${n.kind}\x1f${isMin ? 1 : 0}\x1f${ann && ann.title ? ann.title : ''}\x1f${n.text}\x1f${n.branches}\x1f${isLeaf ? 1 : 0}\x1f${canBranch ? 1 : 0}\x1f${hasCollapse ? 1 : 0}\x1f${n.isCollapsed ? n.descCount : -1}\x1f${isSub ? `${n.subagentType || ''}:${isRunning ? 1 : 0}:${n.subagentStatus || ''}:${n.tools || 0}` : ''}\x1f${diagSig}\x1f${artSig}\x1f${sumSig}\x1f${synSig}\x1f${memBadgeSig}`;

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

    let rec = nodeDomCache.get(n.id);
    if (!rec) {
      const el = document.createElement('div');
      el.dataset.id = n.id;
      rec = { el, innerSig: '', cls: '', title: '', branchStyle: '', w: 0, h: 0, x: NaN, y: NaN, layout: '' };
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

    if (rec.innerSig !== innerSig) {
      const branchPill = n.branches > 1
        ? `<span class="branch-pill" title="此處分岔出 ${n.branches} 條路線">${ico('git-branch', 'ico-xs')}<span>${n.branches}</span></span>`
        : '';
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
          ${isLeaf ? `<button type="button" class="act-resume" data-act="resume" title="在下方終端機接續這條分支">${ico('play', 'ico-xs')}<span>接續</span></button>` : ''}
          ${canBranch ? `<button type="button" class="${isLeaf ? '' : 'act-resume'}" data-act="branch" title="從這個節點複製出新分支，並在下方終端機接續">${ico('git-branch', 'ico-xs')}<span>新分支</span></button>` : ''}
          <button type="button" class="act-mem-extract" data-act="mem-extract" title="讓 AI 擷取這個節點的重點與暫時定義，加入暫存記憶區">${ico('bookmark-plus', 'ico-xs')}<span>AI 暫存</span></button>
          <button type="button" class="act-summarize" data-act="summarize" title="讓 AI 總結這個節點並開出精簡圖卡支線">${ico('sparkles', 'ico-xs')}<span>摘要</span></button>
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
          cardBodyHtml = `${renderSummaryCardItems(n.summaryItems, n.summaryLayout)}
            <div class="diag-meta sum-meta">
              <span class="sum-badge">AI 摘要 · ${cnt} 重點</span>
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
      rec.el.innerHTML = `<div class="node-head">
          <span class="node-ico ${n.kind}${isArt ? ` ${n.artifactType || 'md'}` : ''}">${nodeTypeIcon(n.kind, n.artifactType)}</span>
          ${titleHtml}
          ${memBadgesHtml}
          ${minToggleBtn}
          ${branchPill}
        </div>
        ${subMetaHtml}${cardBodyHtml}${acts}${collapseBtn}`;
      rec.innerSig = innerSig;
      rec.w = 0;
      rec.h = 0;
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
    const isSub = n.kind === 'subagent';
    const isDiag = n.kind === 'diagram';
    const isArt = n.kind === 'artifact';
    const isSum = n.kind === 'summary';
    const isSyn = n.kind === 'synthesis';
    const edgeColor = isSub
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
    paths.push(`<path class="${edgeCls}" style="--branch:${edgeColor}" d="${d}"/>`);
    ports.push(`<circle class="port ${activeEdge ? 'active' : 'dim'}${isSub ? ' subagent-port' : ''}${isDiag ? ' diagram-port' : ''}" style="--branch:${edgeColor}" cx="${px2}" cy="${py2}" r="3.5"/>`);
  }

  // 疊加跨節點暫存脈絡線（M1 → M2 → M3）或定案總結溯源線
  const tracePaths = [];
  const traceDots = [];
  if (state.memShowTrace && working.length) {
    const seqNodes = [];
    const seenTid = new Set();
    for (const e of working) {
      if (!e || e.status === 'discarded' || !e.turnId || seenTid.has(e.turnId)) continue;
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
      edgeKeys.push(`mtrace|${d}`);
      tracePaths.push(`<path class="mem-trace-edge" d="${d}"/>`);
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
        edgeKeys.push(`strace|${d}`);
        tracePaths.push(`<path class="mem-trace-edge syn-trace" d="${d}"/>`);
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

function focusNode(n) {
  const c = $('canvas').getBoundingClientRect();
  const k = state.view.k;
  const w = n.w || NODE_W;
  const h = n.h || 72;
  state.view.x = c.width / 2 - (n.x + w / 2) * k;
  state.view.y = c.height * (state.layout === 'mindmap' ? 0.5 : 0.65) - (n.y + h / 2) * k;
  applyView();
}

function fitAll() {
  const nodes = state.lastNodes;
  if (!nodes || !nodes.length) return;
  const c = $('canvas').getBoundingClientRect();
  if (c.width < 60 || c.height < 60) return;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + (n.w || NODE_W));
    maxY = Math.max(maxY, n.y + (n.h || 72));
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

// ---------- 在內嵌終端機開啟／分岔 ----------
async function openTerminalAt({ from, branch = false, auto = false } = {}) {
  if (!state.current) { if (!auto) toast('請先選擇左側對話，或按「新對話」'); return; }
  const groupKey = state.current.key;
  const { cols, rows } = window.TermPanel.estimateSize();
  try {
    const d = await post(groupUrl('open'), { from, branch, auto, cols, rows });
    if (!state.current || state.current.key !== groupKey) return;
    if (d.skipped) {
      if (d.reason === 'external') toast('這個 session 正在外部終端機開著，若要從這裡接續請點「接續」建立分岔', 4000);
      return;
    }
    if (d.term) window.TermPanel.openOrFocus(d.term, { focus: !auto });
    state.followLive = true;
    if (d.forked) {
      toast(d.reason === 'external'
        ? '這個 session 正在外部終端機開著，為避免兩邊同時寫入，已自動分岔成新 session 並在下方開啟'
        : '已從這個節點複製出新分支，直接在下方終端機輸入即可', 4500);
    }
  } catch (err) {
    if (!auto) toast('開啟終端機失敗：' + err.message, 5000);
  }
}

async function triggerSummary(turnId, { customPrompt = '' } = {}) {
  if (!state.current || !turnId) return;
  const sumId = `sum-${turnId}`;
  // 確保父節點未摺疊，且新摘要卡預設展開呈現
  if (state.collapsed.delete(turnId)) { state.lastTreeVisualSig = ''; }
  if (state.minCards.delete(sumId)) { saveMinCards(); state.lastTreeVisualSig = ''; }
  toast(`正在透過 ${state.current.source === 'agy' ? 'agy' : 'Claude'} 歸納重點…`, 4000);
  try {
    const res = await post(groupUrl('summarize'), { turnId, customPrompt });
    toast('已生成 AI 摘要圖卡', 2500);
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
  const act = e.target.closest('[data-act]');
  if (act && act.dataset.act === 'toggle-min') {
    e.stopPropagation();
    toggleCardMinimized(id);
    return;
  }
  if (act && act.dataset.act === 'resume') { openTerminalAt({ from: id, branch: false }); return; }
  if (act && act.dataset.act === 'branch') { openTerminalAt({ from: id, branch: true }); return; }
  if (act && act.dataset.act === 'summarize') {
    e.stopPropagation();
    triggerSummary(id);
    return;
  }
  if (act && act.dataset.act === 'mem-extract') {
    e.stopPropagation();
    triggerMemoryExtract(id);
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
$('detailSummarizeBtn').addEventListener('click', () => {
  if (state.selected && state.selected !== 'root') triggerSummary(state.selected);
});
$('detailMemExtractBtn').addEventListener('click', () => {
  if (state.selected && state.selected !== 'root') triggerMemoryExtract(state.selected);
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
  if (e.button !== 0 || state.pendingNew || e.target.closest('.canvas-hud, .new-session-overlay, button')) return;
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
  if (state.pendingNew) return;
  e.preventDefault();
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

async function selectTurn(id, { ensure = true } = {}) {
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
  $('detailSummarizeBtn').classList.toggle('hidden', id === 'root' || isSideOnly);
  $('detailMemExtractBtn').classList.toggle('hidden', id === 'root' || isSideOnly);
  hideSelMemPopup();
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
        <span class="syn-badge">定案總結 · ${srcTag}</span>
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

// ---------- 跨節點暫存記憶區（Working Memory）與最終定案總結（Synthesis） ----------
const MEM_STATUS_META = {
  tentative: { label: '暫定', next: 'decided' },
  decided: { label: '定案', next: 'discarded' },
  discarded: { label: '作廢', next: 'tentative' },
};
const MEM_ORIGIN_LABEL = { ai: 'AI', selection: '反白', manual: '手記' };
let pendingSelCapture = null; // { turnId, turnLabel, text }

function getMemoryState() {
  const m = state.tree && state.tree.memory;
  return {
    working: (m && Array.isArray(m.working)) ? m.working : [],
    extracting: (m && Array.isArray(m.extracting)) ? m.extracting : [],
    syntheses: (m && Array.isArray(m.syntheses)) ? m.syntheses : [],
    synthesizing: (m && m.synthesizing) || null,
  };
}

function applyLocalMemory(mem) {
  if (!state.tree || !mem) return;
  state.tree.memory = mem;
  state.lastTreeVisualSig = '';
  state.lastMemHudSig = '';
  renderTree();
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

function formatWorkingMarkdown(entries) {
  const active = (entries || []).filter(e => e && e.text && e.status !== 'discarded');
  if (!active.length) return '';
  const lines = ['以下是目前跨節點累積的暫存定義：'];
  active.forEach((e, i) => {
    const st = e.status === 'decided' ? '已定案' : '暫定';
    lines.push(`${i + 1}. [${st}] ${e.text}`);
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

function renderMemoryHud() {
  const hud = $('memHud');
  if (!hud) return;
  if (!state.current || !state.tree) {
    hud.classList.add('hidden');
    return;
  }
  hud.classList.remove('hidden');
  const { working, extracting, synthesizing } = getMemoryState();
  const activeCount = working.filter(e => e && e.status !== 'discarded').length;
  const isBusy = extracting.some(j => j.status === 'generating') || !!(synthesizing && synthesizing.status === 'generating');

  const toggle = $('memHudToggle');
  toggle.classList.toggle('has-items', activeCount > 0);
  $('memHudCount').textContent = String(activeCount);
  $('memHudBusy').classList.toggle('hidden', !isBusy);
  $('memCardCount').textContent = `${activeCount} 筆`;

  const traceBtn = $('memTraceBtn');
  traceBtn.setAttribute('aria-pressed', String(state.memShowTrace));
  $('memClearBtn').disabled = working.length === 0 && extracting.length === 0;
  const synthBtn = $('memSynthBtn');
  const isSynthGen = !!(synthesizing && synthesizing.status === 'generating');
  synthBtn.disabled = activeCount === 0 || isSynthGen;
  synthBtn.querySelector('span').textContent = isSynthGen ? '彙整中…' : 'AI 彙整總結';
  $('memPasteWorkingBtn').disabled = activeCount === 0;
  $('memSynthPrompt').classList.toggle('hidden', activeCount === 0);

  if (state.memEditingId && working.some(e => e.id === state.memEditingId)) {
    return; // 行內編輯期間暫緩重繪清單，避免打斷輸入
  }
  state.memEditingId = null;

  const sig = JSON.stringify({
    w: working.map(e => [e.id, e.turnId, e.turnLabel, e.text, e.status, e.origin]),
    ex: extracting.map(j => [j.id, j.turnId, j.turnLabel, j.status, j.error]),
  });
  if (sig === state.lastMemHudSig) return;
  state.lastMemHudSig = sig;

  const listEl = $('memHudList');
  if (!working.length && !extracting.length) {
    listEl.innerHTML = `<div class="mem-empty">
      尚未收錄暫時定義。<br>
      可點節點的 <b>AI 暫存</b> 自動擷取重點、在右側<b>反白文字</b>收錄，或在下方直接輸入。
    </div>`;
    return;
  }

  const rows = working.map((e, idx) => {
    const st = MEM_STATUS_META[e.status] || MEM_STATUS_META.tentative;
    const orig = MEM_ORIGIN_LABEL[e.origin] || '手記';
    const turn = e.turnId ? findTurn(e.turnId) : null;
    const srcLabel = (turn && ((turn.ann && turn.ann.title) || turn.text)) || e.turnLabel || '';
    const idxTag = e.turnId
      ? `<button type="button" class="mem-idx-chip" data-mem-jump="${esc(e.turnId)}" title="跳至來源節點">M${idx + 1}</button>`
      : `<span class="mem-idx-chip no-turn">M${idx + 1}</span>`;
    return `<div class="mem-item st-${esc(e.status || 'tentative')}" data-mem-id="${esc(e.id)}" data-mem-turn="${esc(e.turnId || '')}">
      <div class="mem-item-top">
        ${idxTag}
        <span class="mem-src-lbl" title="${esc(srcLabel)}">${esc(srcLabel || '未關聯節點')}</span>
        <span class="mem-origin">${esc(orig)}</span>
        <button type="button" class="mem-st-btn st-${esc(e.status || 'tentative')}" data-mem-cycle="${esc(e.id)}" title="點擊切換狀態（暫定 → 定案 → 作廢）">${esc(st.label)}</button>
        <button type="button" class="mem-del-btn" data-mem-del="${esc(e.id)}" title="移除這筆暫存" aria-label="移除這筆暫存">${ico('x', 'ico-xs')}</button>
      </div>
      <div class="mem-item-text" data-mem-edit="${esc(e.id)}" title="點擊可直接編輯內容">${esc(e.text)}</div>
    </div>`;
  });

  for (const job of extracting) {
    if (job.status === 'generating') {
      rows.push(`<div class="mem-item is-extracting" data-mem-turn="${esc(job.turnId || '')}">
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

async function addMemoryEntry({ turnId = '', turnLabel = '', text = '', status = 'tentative', origin = 'manual' } = {}) {
  if (!state.current) return null;
  const clean = String(text || '').trim();
  if (!clean) return null;
  try {
    const res = await post(groupUrl('memory'), { op: 'add', turnId, turnLabel, text: clean, status, origin });
    if (res && res.memory) applyLocalMemory(res.memory);
    setMemOpen(true);
    toast(origin === 'selection' ? '已將反白片段收入暫存記憶區' : '已加入暫存記憶區', 2200);
    return res && res.result;
  } catch (err) {
    toast('加入暫存失敗：' + err.message, 4000);
    return null;
  }
}

async function triggerMemoryExtract(turnId, { customPrompt = '' } = {}) {
  if (!state.current || !turnId) return;
  setMemOpen(true);
  const srcName = state.current.source === 'agy' ? 'agy' : 'Claude';
  toast(`正在透過 ${srcName} 擷取本節點重點至暫存記憶區…`, 3800);
  try {
    const res = await post(groupUrl('memory-extract'), { turnId, customPrompt });
    if (res && res.memory) applyLocalMemory(res.memory);
    const cnt = (res && Array.isArray(res.entries)) ? res.entries.length : 1;
    toast(`AI 已擷取 ${cnt} 筆重點至暫存記憶區`, 2500);
  } catch (err) {
    toast('AI 擷取暫存失敗：' + err.message, 5000);
  }
}

async function triggerMemorySynthesize({ synthesisId = '', customPrompt = '' } = {}) {
  if (!state.current) return;
  const srcName = state.current.source === 'agy' ? 'agy' : 'Claude';
  const promptVal = customPrompt || ($('memSynthPrompt') ? $('memSynthPrompt').value.trim() : '');
  const anchor = resolveCurrentAnchorTurn();
  toast(`正在透過 ${srcName} 彙整暫存定義並產出定案總結…`, 4500);
  try {
    const res = await post(groupUrl('memory-synthesize'), {
      anchorTurnId: anchor ? anchor.id : '',
      synthesisId,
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
  const { working } = getMemoryState();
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
    if (saveChange && nextText && nextText !== entry.text && state.current) {
      try {
        const res = await post(groupUrl('memory'), { op: 'update', id, text: nextText });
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
  pendingSelCapture = { turnId: turn.id, turnLabel, text: text.slice(0, 2000) };
  const x = Math.min(window.innerWidth - 76, Math.max(76, rect.left + rect.width / 2));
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
$('memTraceBtn').addEventListener('click', () => {
  state.memShowTrace = !state.memShowTrace;
  $('memTraceBtn').setAttribute('aria-pressed', String(state.memShowTrace));
  state.lastTreeVisualSig = '';
  renderTree();
});
$('memClearBtn').addEventListener('click', async () => {
  if (!state.current) return;
  try {
    const res = await post(groupUrl('memory'), { op: 'clear' });
    if (res && res.memory) applyLocalMemory(res.memory);
    toast('已清空暫存記憶區', 2000);
  } catch (err) {
    toast('清空失敗：' + err.message, 3500);
  }
});
$('memAddForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const inp = $('memAddInput');
  const text = inp.value.trim();
  if (!text || !state.current) return;
  const anchor = resolveCurrentAnchorTurn();
  const turnLabel = anchor ? ((anchor.ann && anchor.ann.title) || anchor.text || '') : '';
  inp.value = '';
  await addMemoryEntry({ turnId: anchor ? anchor.id : '', turnLabel, text, origin: 'manual' });
});
$('memSynthBtn').addEventListener('click', () => triggerMemorySynthesize());
$('memPasteWorkingBtn').addEventListener('click', () => {
  const { working } = getMemoryState();
  pasteToTerminalOrCopy(formatWorkingMarkdown(working), '暫存定義');
});

$('memHudList').addEventListener('click', async (e) => {
  const jumpBtn = e.target.closest('[data-mem-jump]');
  if (jumpBtn) {
    const tid = jumpBtn.dataset.memJump;
    const node = state.lastNodes.find(n => n.id === tid);
    if (node) focusNode(node);
    selectTurn(tid);
    return;
  }
  const cycBtn = e.target.closest('[data-mem-cycle]');
  if (cycBtn && state.current) {
    const id = cycBtn.dataset.memCycle;
    const { working } = getMemoryState();
    const cur = working.find(x => x.id === id);
    if (!cur) return;
    const next = (MEM_STATUS_META[cur.status] || MEM_STATUS_META.tentative).next;
    try {
      const res = await post(groupUrl('memory'), { op: 'update', id, status: next });
      if (res && res.memory) applyLocalMemory(res.memory);
    } catch (err) {
      toast('切換狀態失敗：' + err.message, 3500);
    }
    return;
  }
  const delBtn = e.target.closest('[data-mem-del]');
  if (delBtn && state.current) {
    const id = delBtn.dataset.memDel;
    try {
      const res = await post(groupUrl('memory'), { op: 'delete', id });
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
});
$('selMemPopup').addEventListener('mousedown', (e) => {
  e.preventDefault(); // 保留反白選區直到 click 讀取
});
$('selMemPopup').addEventListener('click', async () => {
  const cap = pendingSelCapture;
  hideSelMemPopup();
  try { window.getSelection()?.removeAllRanges(); } catch { /* ignore */ }
  if (!cap) return;
  await addMemoryEntry({ turnId: cap.turnId, turnLabel: cap.turnLabel, text: cap.text, origin: 'selection' });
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
    onTermsChange: (map) => {
      state.termLiveGroups = map;
      renderGroupList();
    },
    onSelectTab: (meta) => {
      if (meta.groupKey) {
        if (state.pendingNew) clearPendingNew({ restoreHeader: true });
        if (!state.current || state.current.key !== meta.groupKey) {
          const g = state.groups.find(x => x.key === meta.groupKey);
          if (g) openGroup(g, { autoTerm: false });
        }
      } else if (state.pendingTabs.has(meta.id)) {
        const info = state.pendingTabs.get(meta.id);
        if (info && !info.dismissed) enterPendingNew(info);
      }
    },
    onCloseTab: (meta) => {
      if (meta && meta.id) state.pendingTabs.delete(meta.id);
      if (state.pendingNew && meta && state.pendingNew.termId === meta.id) {
        clearPendingNew({ restoreHeader: true });
      }
    },
  });
  const key = location.hash.slice(1);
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
    }
  });
})();
