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
  loadHoverSumId: null, // 滑鼠停留中的摘要節點 id（強調其載入連線）
  edgeJump: { key: null, originId: null, targetId: null }, // 紀錄節點連線最近一次點擊跳躍，再點一次跳回原節點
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
const isSideCardKind = (kind) => kind === 'summary' || kind === 'artifact' || kind === 'diagram';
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
  const allMin = mode === 'allMin';
  const label = allMin ? '展開卡片' : '縮小卡片';
  btn.classList.toggle('on', allMin);
  btn.setAttribute('aria-pressed', String(allMin));
  btn.setAttribute('aria-label', label);
  btn.title = total === 0
    ? '畫布上目前沒有摘要、MD、HTML 或圖表卡片'
    : (allMin ? '展開卡片：一鍵展開畫布上所有摘要、MD、HTML 與圖表卡片' : '縮小卡片：一鍵縮小畫布上所有摘要、MD、HTML 與圖表卡片');
  btn.innerHTML = ico(allMin ? 'chevrons-up-down' : 'chevrons-down-up', 'ico-sm');
}

// ---------- 響應式側邊抽屜（窄螢幕覆蓋模式） ----------
const resizers = [];

// 左欄收合鈕固定在同一個螢幕位置：展開時嵌在左欄工具列左側，收合時以浮動樣式留在畫布左上角
function syncSideToggle() {
  const sideOpen = !$('side').classList.contains('hidden');
  const btn = $('toggleSide');
  btn.classList.toggle('is-floating', !sideOpen);
  btn.setAttribute('aria-expanded', String(sideOpen));
  const lbl = sideOpen ? '收合對話清單' : '展開對話清單';
  btn.title = lbl;
  btn.setAttribute('aria-label', lbl);
  $('canvas').classList.toggle('side-closed', !sideOpen);
}

// 右欄收合鈕同理：單一元件固定在 .main 右上角，展開時嵌在右欄標題列最右側、收合時浮在畫布右上角原位
function syncDetailToggle() {
  const btn = $('closeDetail');
  const detail = $('detail');
  const open = !detail.classList.contains('hidden');
  btn.classList.toggle('hidden', !open && !state.tree);
  btn.classList.toggle('is-floating', !open);
  btn.setAttribute('aria-expanded', String(open));
  const lbl = open ? '收納右欄' : '展開右欄詳情';
  btn.title = lbl;
  btn.setAttribute('aria-label', lbl);
}
function reopenDetail() {
  if (!state.tree) return;
  const last = state.lastDetailId;
  const cur = (state.lastNodes || []).find(x => x.current);
  const id = (last && (last === 'root' || findTurn(last))) ? last : (cur ? cur.id : 'root');
  selectTurn(id);
}
new MutationObserver(syncDetailToggle).observe($('detail'), { attributes: true, attributeFilter: ['class'] });

function syncDrawerBackdrop() {
  syncSideToggle();
  syncDetailToggle();
  const narrow = isNarrow();
  document.body.classList.toggle('narrow', narrow);
  const sideOpen = !$('side').classList.contains('hidden');
  // 只有左側清單抽屜需要遮罩；右側詳情抽屜不加遮罩與模糊，讓畫布與終端機維持清楚可操作
  $('drawerBackdrop').classList.toggle('hidden', !(narrow && sideOpen));
  if (narrow) {
    $('side').style.width = '';
    $('detail').style.width = '';
  } else {
    for (const r of resizers) r.restore();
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

// 左側「⋯」篩選選單：來源／分組／專案／狀態／密度／批次整理全收進同一個彈出面板
function syncSideFilterDot() {
  const active = !!(state.srcFilter || state.projFilter || state.statusFilter || state.groupMode !== 'time');
  const btn = $('sideMoreBtn');
  btn.classList.toggle('has-filter', active);
  btn.title = active ? '篩選與顯示選項（目前有套用篩選）' : '篩選與顯示選項';
}
function setSideMenuOpen(open) {
  const menu = $('sideMenu');
  const btn = $('sideMoreBtn');
  if (open) {
    const row = btn.closest('.side-search-row');
    menu.style.top = (row.offsetTop + row.offsetHeight + 4) + 'px';
  }
  menu.classList.toggle('hidden', !open);
  btn.setAttribute('aria-expanded', String(open));
}
$('sideMoreBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  setSideMenuOpen($('sideMenu').classList.contains('hidden'));
});
document.addEventListener('pointerdown', (e) => {
  if ($('sideMenu').classList.contains('hidden')) return;
  if (e.target.closest('#sideMenu, #sideMoreBtn')) return;
  setSideMenuOpen(false);
});
$('sideMenu').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setSideMenuOpen(false); $('sideMoreBtn').focus(); }
});
$('sideFilterReset').addEventListener('click', () => {
  state.projFilter = '';
  store.set('ct.projFilter', '');
  $('projFilter').value = '';
  state.statusFilter = '';
  $('statusFilter').value = '';
  setGroupMode('time');
  setSrcFilter('');
});

$('srcFilter').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-src]');
  if (b) setSrcFilter(b.dataset.src);
});
$('groupMode').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-group]');
  if (b) setGroupMode(b.dataset.group);
});
$('densityBtn').addEventListener('click', () => setSideCompact(!state.sideCompact));
$('batchModeBtn').addEventListener('click', () => { setSideMenuOpen(false); setBatchMode(!state.batchMode); });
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
    state.groupsLoaded = true;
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
  syncSideFilterDot();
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
    curKey, state.groupsLoaded ? 1 : 0, state.srcFilter, state.groupMode, state.projFilter, state.statusFilter,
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
    // 第一次使用、完全沒有對話紀錄：給出引導而不是「沒有符合條件」
    if (state.groupsLoaded && !state.groups.length && !state.showArchived && !$('filter').value.trim() && !state.projFilter && !state.statusFilter) {
      $('sessList').innerHTML = `<div class="muted empty-list onboarding">
        <div class="ob-title">尚未偵測到任何對話紀錄</div>
        <div>Session Mind 會自動讀取 <code>~/.claude/projects</code>（Claude Code）與 Antigravity CLI 的對話。</div>
        <div>按上方「新對話」開始第一段對話，它會即時出現在這裡並長成心智圖。</div>
      </div>`;
      return;
    }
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
    renderTermContextBar();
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
  state.loadHoverSumId = null;
  state.edgeJump = { key: null, originId: null, targetId: null };
  closeDigestMenu();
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

// 摘要「載入」連結：targetTurnId -> [摘要節點 id]（只計入已完成的摘要）
// 目標對話節點 → 已載入到它的來源（AI 摘要節點，或放在結論抽屜裡的一般對話節點）
function computeSummaryLoadMap(tree) {
  const byTarget = new Map();
  if (!tree || !Array.isArray(tree.turns)) return byTarget;
  for (const t of tree.turns) {
    let links;
    if (t.kind === 'summary') {
      if (t.summaryStatus === 'generating' || t.summaryStatus === 'error') continue;
      links = t.summaryLinks || [];
    } else if (isConvTurn(t) && t.ann && t.ann.concl) {
      links = t.ann.concl.links || [];
    } else continue;
    for (const tid of links) {
      if (!byTarget.has(tid)) byTarget.set(tid, []);
      byTarget.get(tid).push(t.id);
    }
  }
  return byTarget;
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
  const locBtn = $('termCtxLocateBtn');
  // 訊息列暫時隱藏（測試終端機加大的效果）；定位按鈕已移到終端機標題列
  bar.classList.add('hidden');
  if (!ctx) {
    locBtn?.classList.add('hidden');
    return;
  }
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

  locBtn.classList.toggle('hidden', !ctx.canLocate);
  const locLbl = ctx.kind === 'other-group' ? '切回該對話' : '定位節點';
  locBtn.setAttribute('aria-label', locLbl);
  locBtn.title = ctx.kind === 'other-group' ? '切回該對話：畫布切換到這個終端機所屬的對話' : '定位節點：在畫布定位並高亮這個終端機對應的節點';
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
  const loadMap = computeSummaryLoadMap(tree);
  const termActiveId = resolveTermActiveNodeId(tree) || '';
  const termActiveBusy = (termActiveId && state.activeTerm && state.activeTerm.busy) ? 1 : 0;
  const ghosts = getGhostTurnsForTree(tree);
  const ghostSig = ghosts.map(g => `${g.id}:${g.parent}:${g.ghostMode}:${g.ghostActive ? 1 : 0}:${g.ghostBusy ? 1 : 0}`).join(';');
  const head = `${state.layout}|${onlyActive ? 1 : 0}|${state.tagFilter}|${tree.canBranch !== false ? 1 : 0}|${collapsedStr}|${isMM ? 1 : 0}|${theme}|${state.loadHoverSumId || ''}|${termActiveId}:${termActiveBusy}|${ghostSig}`;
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
      ? `${t.summaryStatus || ''}:${t.summaryLayout || ''}:${t.summarySource || ''}:${t.summaryError || ''}:${(t.summaryItems || []).map(x => `${x.icon}|${x.label}|${x.detail}`).join(';')}:${(t.summaryLinks || []).join(',')}`
      : '';
    const loadBadges = loadMap.get(t.id) ? loadMap.get(t.id).join(',') : '';
    parts.push(`${t.id}\x1f${t.parent || ''}\x1f${t.kind}\x1f${t.active ? 1 : 0}\x1f${t.current ? 1 : 0}\x1f${t.forkedBranch ? 1 : 0}\x1f${t.errors ? 1 : 0}\x1f${t.interrupted ? 1 : 0}\x1f${t.tools || 0}\x1f${t.leaves.length}\x1f${isRunning}\x1f${t.subagentStatus || ''}\x1f${t.subagentType || ''}\x1f${isMin}\x1f${diagPart}\x1f${artPart}\x1f${sumPart}\x1f${loadBadges}\x1f${annTitle}\x1f${annTags}\x1f${t.ann && t.ann.pinned ? 1 : 0}\x1f${t.ann && t.ann.concl ? 'c' + (t.ann.concl.links || []).join(',') : ''}\x1f${t.text}`);
  }
  return parts.join('\x1e');
}

// ---------- 書籤列（終端機面板上方）：點擊書籤即可在畫布上快速跳轉（資料欄位沿用 ann.pinned） ----------
let lastPinBarSig = null;
function pinnedTurns() {
  const tree = state.tree;
  if (!tree || !Array.isArray(tree.turns)) return [];
  return tree.turns.filter(t => t.kind !== 'root' && t.ann && t.ann.pinned);
}

function renderPinBar() {
  renderJumpMenu();
  renderConclDrawer();
  const list = $('pinList');
  if (!list) return;
  const pins = pinnedTurns();
  const colorOf = (id) => {
    const n = state.lastNodes.find(x => x.id === id);
    return n && n.kind !== 'subagent' && !isSideCardKind(n.kind) && n.branchColor !== undefined ? n.branchColor : '';
  };
  const sig = (state.current ? state.current.key : '') + '|' + (state.tree ? 1 : 0) + '|' + state.selected + '|'
    + pins.map(t => `${t.id}:${turnDisplayTitle(t.id, '')}:${t.active ? 1 : 0}:${colorOf(t.id)}`).join('|');
  if (sig === lastPinBarSig) return;
  lastPinBarSig = sig;
  // 空狀態只有說明文字、沒有可聚焦元素：不可捲動（否則鍵盤無法捲動，違反 WCAG scrollable-region-focusable）
  list.classList.toggle('is-empty', !pins.length);
  if (!pins.length) {
    list.innerHTML = state.tree
      ? `<span class="pin-empty" title="尚無書籤 · 在節點卡片按書籤鈕加入書籤後，可在此一鍵跳回">尚無書籤 · 在節點卡片按 ${ico('bookmark', 'ico-xs')} 加入書籤後，可在此一鍵跳回</span>`
      : '';
    return;
  }
  list.innerHTML = pins.map((t, i) => {
    const title = turnDisplayTitle(t.id, '（未命名節點）');
    const short = title.length > 22 ? title.slice(0, 22) + '…' : title;
    const isSel = state.selected === t.id;
    const color = colorOf(t.id);
    const style = color !== '' ? ` style="--pin-c:var(--b${color})"` : '';
    const keyHint = i < 9 ? `（Alt+${i + 1}）` : '';
    return `<span class="pin-chip${isSel ? ' on' : ''}${t.active ? '' : ' off-branch'}"${style}>
        <button type="button" class="pin-go" data-pin-go="${esc(t.id)}" aria-current="${isSel ? 'true' : 'false'}" title="跳至節點${keyHint}：${esc(title)}">
          <span class="pin-dot" aria-hidden="true"></span><span class="pin-lbl">${esc(short)}</span>
        </button>
        <button type="button" class="pin-x" data-pin-off="${esc(t.id)}" aria-label="移除書籤 ${esc(short)}" title="移除書籤">${ico('x', 'ico-xs')}</button>
      </span>`;
  }).join('');
}

async function toggleNodePin(id, force) {
  const t = findTurn(id);
  if (!t || t.kind === 'root') return;
  const next = typeof force === 'boolean' ? force : !(t.ann && t.ann.pinned);
  const prevAnn = t.ann;
  // 先樂觀更新畫面，失敗再還原
  t.ann = { ...(t.ann || { title: '', note: '', tags: [] }), pinned: next };
  state.lastTreeVisualSig = '';
  renderTree();
  try {
    const d = await post('/api/annotate-pin', { id, pinned: next, groupKey: state.current ? state.current.key : '' });
    const cur = findTurn(id);
    if (cur) cur.ann = d.ann;
    state.lastTreeVisualSig = '';
    renderTree();
    toast(next ? '已加入書籤，可從終端機上方的書籤列或畫布右下角的跳轉選單一鍵跳回' : '已移除書籤', 2200);
  } catch (err) {
    const cur = findTurn(id);
    if (cur) cur.ann = prevAnn;
    state.lastTreeVisualSig = '';
    renderTree();
    toast('書籤更新失敗：' + err.message, 3500);
  }
}

function jumpToPinned(id) {
  const t = findTurn(id);
  if (!t) return;
  // 展開被摺疊的祖先節點；若開了「只看目前分支」而目標不在其上，則暫時關閉，確保目標出現在畫布上
  let changed = false;
  let p = t.parent ? findTurn(t.parent) : null;
  for (let guard = 0; p && guard < 5000; guard++) {
    if (state.collapsed.delete(p.id)) changed = true;
    p = p.parent ? findTurn(p.parent) : null;
  }
  if (changed) { state.lastTreeVisualSig = ''; renderTree(); changed = false; }
  if (!state.lastNodes.some(n => n.id === id) && $('onlyActive').checked) {
    $('onlyActive').checked = false;
    syncOnlyActiveHud();
    changed = true;
  }
  if (changed) { state.lastTreeVisualSig = ''; renderTree(); }
  const node = state.lastNodes.find(n => n.id === id);
  if (!node) { toast('找不到這個節點（可能已被刪除）', 2600); return; }
  state.followLive = false;
  focusNode(node, { exactCenter: true, smooth: true });
  highlightNode(id);
  pulseTermActiveNode(id);
  if (!$('detail').classList.contains('hidden')) selectTurn(id, { ensure: false });
  renderPinBar();
}

$('pinList').addEventListener('click', (e) => {
  const off = e.target.closest('[data-pin-off]');
  if (off) { e.stopPropagation(); toggleNodePin(off.dataset.pinOff, false); return; }
  const go = e.target.closest('[data-pin-go]');
  if (go) jumpToPinned(go.dataset.pinGo);
});
// Alt+1~9：跳至第 N 個書籤（終端機或輸入框有焦點時不攔截）
document.addEventListener('keydown', (e) => {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.isComposing) return;
  if (!/^[1-9]$/.test(e.key)) return;
  const el = document.activeElement;
  if (el && (el.closest('.xterm') || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable)) return;
  const t = pinnedTurns()[Number(e.key) - 1];
  if (!t) return;
  e.preventDefault();
  jumpToPinned(t.id);
});

// ---------- 畫布 HUD「跳至節點」選單：書籤、AI 摘要分組列出，選了就跳過去 ----------
let lastJumpSig = null;
function jumpMenuGroups() {
  const tree = state.tree;
  if (!tree || !Array.isArray(tree.turns)) return [];
  const label = (t, fb) => {
    const raw = turnDisplayTitle(t.id, '') || (t.summaryItems && t.summaryItems[0] && t.summaryItems[0].label) || fb;
    return raw.length > 40 ? raw.slice(0, 40) + '…' : raw;
  };
  const bookmarks = pinnedTurns().map(t => ({ id: t.id, label: label(t, '（未命名節點）') }));
  const sums = tree.turns
    .filter(t => t.kind === 'summary' && t.summaryStatus !== 'generating' && t.summaryStatus !== 'error')
    .map(t => ({ id: t.id, label: label(t, 'AI 摘要') }));
  const concls = conclusionTurns().map(t => ({ id: t.id, label: label(t, t.kind === 'summary' ? 'AI 摘要' : '（未命名節點）') }));
  return [
    { key: 'bookmark', label: '書籤', items: bookmarks },
    { key: 'concl', label: '結論', items: concls },
    { key: 'summary', label: 'AI 摘要', items: sums },
  ];
}
function renderJumpMenu() {
  const sel = $('jumpSelect');
  if (!sel) return;
  const groups = jumpMenuGroups();
  const total = groups.reduce((n, g) => n + g.items.length, 0);
  const sig = (state.current ? state.current.key : '') + '|' + groups.map(g => g.key + ':' + g.items.map(i => i.id + '=' + i.label).join(',')).join('|');
  if (sig === lastJumpSig) return;
  lastJumpSig = sig;
  sel.innerHTML = '<option value="">' + (total ? '跳至節點…' : '尚無書籤、結論或 AI 摘要') + '</option>'
    + groups.filter(g => g.items.length).map(g => '<optgroup label="' + esc(g.label) + '（' + g.items.length + '）">'
      + g.items.map(i => '<option value="' + esc(i.id) + '">' + esc(i.label) + '</option>').join('') + '</optgroup>').join('');
  sel.value = '';
  $('jumpCnt').textContent = total ? String(total) : '';
  $('jumpWrap').classList.toggle('is-empty', !total);
}
$('jumpSelect').addEventListener('change', () => {
  const id = $('jumpSelect').value;
  $('jumpSelect').value = '';
  if (id) jumpToPinned(id);
});

// ---------- 畫布小地圖：拖動／縮放時浮現，停 2 秒後淡出；可固定顯示；點擊或拖曳移動檢視 ----------
// 用 var：applyView 可能在這段之前就被呼叫，避免 let 的 TDZ 錯誤
var minimap = null;
(function initMinimap() {
  const box = $('minimap');
  const cv = $('minimapCanvas');
  if (!box || !cv) return;
  const PIN_KEY = 'sm.minimapPinned';
  let pinned = false;
  try { pinned = localStorage.getItem(PIN_KEY) === '1'; } catch { /* 無法存取就用預設 */ }
  const mm = { box, cv, pinned, hover: false, timer: 0, map: null, drag: null };
  minimap = mm;

  const syncPin = () => {
    box.classList.toggle('pinned', mm.pinned);
    const btn = $('minimapPinBtn');
    btn.setAttribute('aria-pressed', String(mm.pinned));
    const t = mm.pinned ? '取消固定（拖動畫布時才顯示）' : '固定顯示小地圖';
    btn.title = t;
    btn.setAttribute('aria-label', t);
  };
  syncPin();
  $('minimapPinBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    mm.pinned = !mm.pinned;
    try { localStorage.setItem(PIN_KEY, mm.pinned ? '1' : '0'); } catch { /* 忽略 */ }
    syncPin();
    if (mm.pinned) drawMinimap(); else minimapPoke();
  });
  box.addEventListener('pointerenter', () => { mm.hover = true; });
  box.addEventListener('pointerleave', () => { mm.hover = false; if (!mm.drag) minimapPoke(); });

  const toWorld = (e) => {
    const m = mm.map;
    if (!m) return null;
    const r = cv.getBoundingClientRect();
    return { x: (e.clientX - r.left - m.ox) / m.s + m.minX, y: (e.clientY - r.top - m.oy) / m.s + m.minY };
  };
  const centerAt = (p) => {
    if (!p) return;
    const c = elCanvas.getBoundingClientRect();
    stopSmoothPan();
    state.followLive = false;
    state.view.x = c.width / 2 - p.x * state.view.k;
    state.view.y = c.height / 2 - p.y * state.view.k;
    scheduleView();
  };
  cv.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    mm.drag = { pid: e.pointerId };
    try { cv.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
    centerAt(toWorld(e));
  });
  cv.addEventListener('pointermove', (e) => {
    if (!mm.drag || e.pointerId !== mm.drag.pid) return;
    centerAt(toWorld(e));
  });
  const end = (e) => {
    if (!mm.drag || e.pointerId !== mm.drag.pid) return;
    mm.drag = null;
    if (!mm.hover) minimapPoke();
  };
  cv.addEventListener('pointerup', end);
  cv.addEventListener('pointercancel', end);
  // 小地圖上的滾輪不要捲動畫布
  box.addEventListener('wheel', (e) => { e.preventDefault(); e.stopPropagation(); }, { passive: false });
})();

// 使用者拖動／縮放畫布時呼叫：顯示小地圖並重設 2 秒淡出計時
function minimapPoke() {
  const mm = minimap;
  if (!mm || !state.lastNodes || !state.lastNodes.length) return;
  mm.box.classList.add('show');
  drawMinimap();
  clearTimeout(mm.timer);
  mm.timer = setTimeout(() => {
    if (mm.hover || mm.drag) return;
    mm.box.classList.remove('show');
  }, 2000);
}

function drawMinimap() {
  const mm = minimap;
  if (!mm) return;
  const nodes = state.lastNodes || [];
  mm.box.classList.toggle('has-nodes', nodes.length > 0);
  const visible = mm.pinned || mm.box.classList.contains('show');
  if (!visible || !nodes.length) return;
  const cssW = mm.box.clientWidth, cssH = mm.box.clientHeight;
  if (cssW < 20 || cssH < 20) return;
  const dpr = window.devicePixelRatio || 1;
  const pw = Math.round(cssW * dpr), ph = Math.round(cssH * dpr);
  if (mm.cv.width !== pw || mm.cv.height !== ph) { mm.cv.width = pw; mm.cv.height = ph; }
  const ctx = mm.cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + (n.w || NODE_W));
    maxY = Math.max(maxY, n.y + (n.h || 72));
  }
  // 範圍取「節點 ∪ 目前檢視」，檢視框跑出節點範圍時也能完整畫出，知道自己在哪個角落
  const c = elCanvas.getBoundingClientRect();
  const k = state.view.k;
  const viewX = -state.view.x / k, viewY = -state.view.y / k, viewW = c.width / k, viewH = c.height / k;
  minX = Math.min(minX, viewX);
  minY = Math.min(minY, viewY);
  maxX = Math.max(maxX, viewX + viewW);
  maxY = Math.max(maxY, viewY + viewH);
  const pad = 8;
  const bw = Math.max(1, maxX - minX), bh = Math.max(1, maxY - minY);
  const s = Math.min((cssW - pad * 2) / bw, (cssH - pad * 2) / bh);
  const ox = (cssW - bw * s) / 2, oy = (cssH - bh * s) / 2;
  mm.map = { minX, minY, s, ox, oy };

  const css = getComputedStyle(document.documentElement);
  const v = (name, fb) => (css.getPropertyValue(name) || '').trim() || fb;
  const muted = v('--muted', '#888');
  const accent = v('--accent', '#c50');
  const branch = (i) => v('--b' + i, muted);
  const tree = state.tree;
  const turnOf = new Map(tree && Array.isArray(tree.turns) ? tree.turns.map(t => [t.id, t]) : []);
  const marks = [];
  for (const n of nodes) {
    const x = ox + (n.x - minX) * s, y = oy + (n.y - minY) * s;
    const w = Math.max(2, (n.w || NODE_W) * s), h = Math.max(1.5, (n.h || 72) * s);
    const color = n.branchColor !== undefined && n.branchColor !== '' ? branch(n.branchColor) : muted;
    ctx.globalAlpha = n.kind === 'ghost' ? 0.25 : 0.55;
    ctx.fillStyle = color;
    ctx.fillRect(x, y, w, h);
    const t = turnOf.get(n.id);
    const cx = x + w / 2, cy = y + h / 2;
    if (t && t.ann && t.ann.pinned) marks.push({ x: cx, y: cy, c: accent });
    else if (t && t.ann && t.ann.concl) marks.push({ x: cx, y: cy, c: branch(2) });
    else if (n.kind === 'summary') marks.push({ x: cx, y: cy, c: branch(4) });
    if (n.id === state.selected) marks.push({ x: cx, y: cy, c: accent, ring: true });
  }
  ctx.globalAlpha = 1;
  for (const m of marks) {
    ctx.beginPath();
    ctx.arc(m.x, m.y, m.ring ? 4.5 : 3, 0, Math.PI * 2);
    if (m.ring) { ctx.strokeStyle = m.c; ctx.lineWidth = 1.5; ctx.stroke(); }
    else { ctx.fillStyle = m.c; ctx.fill(); }
  }

  // 目前檢視範圍
  const vx = ox + (viewX - minX) * s, vy = oy + (viewY - minY) * s;
  const vw = viewW * s, vh = viewH * s;
  ctx.fillStyle = accent;
  ctx.globalAlpha = 0.08;
  ctx.fillRect(vx, vy, vw, vh);
  ctx.globalAlpha = 0.9;
  ctx.strokeStyle = accent;
  ctx.lineWidth = 1.5;
  ctx.strokeRect(vx, vy, vw, vh);
  ctx.globalAlpha = 1;
}

function renderTree() {
  syncDetailToggle();
  const tree = state.tree;
  const showEmpty = !(tree && tree.turns.length > 1);
  $('empty').style.display = showEmpty ? 'flex' : 'none';
  if (showEmpty) {
    $('empty').innerHTML = tree && tree.formatWarning
      ? `<div class="empty-warn">${ico('alert-circle', 'ico')}<div><b>無法辨識這段對話的紀錄格式</b><br>`
        + `Claude Code 可能更新了對話紀錄格式，Session Mind 需要跟著更新。<br>`
        + `請執行 <code>npm update -g session-mind</code>，若仍無法顯示，歡迎到 GitHub 回報 issue。</div></div>`
      : '選擇左側的對話，或按「新對話」啟動終端機。';
  } else if (tree.formatWarning && state.formatWarnedKey !== tree.key) {
    state.formatWarnedKey = tree.key;
    toast('這個對話有部分紀錄無法辨識，Claude Code 可能更新了格式；請嘗試 npm update -g session-mind', 6000);
  }
  if (!tree) return;
  const onlyActive = $('onlyActive').checked;
  const isMM = state.layout === 'mindmap';
  const visualSig = computeTreeVisualSig(tree, onlyActive, isMM);
  if (visualSig === state.lastTreeVisualSig && state.lastNodes.length) {
    renderPinBar();
    return;
  }
  state.lastTreeVisualSig = visualSig;

  const baseTurns = onlyActive ? tree.turns.filter(t => t.active) : tree.turns;
  const ghostTurns = getGhostTurnsForTree(tree);
  const turns = ghostTurns.length ? baseTurns.concat(ghostTurns) : baseTurns;
  const { root, nodes, byId } = buildHierarchy(turns);
  const loadMap = computeSummaryLoadMap(tree);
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
    const isSideCard = isDiag || isArt || isSum;
    const isMin = isSideCard && state.minCards.has(n.id);
    const tagOff = !isGhost && state.tagFilter && !(n.ann && n.ann.tags.some(t => t.toLowerCase() === state.tagFilter.toLowerCase()));
    const isRunning = isGhost
      ? !!n.ghostBusy
      : isSub
        ? !!n.running
        : isSum
          ? n.summaryStatus === 'generating'
          : n.leaves.some(id => tree.status[id] && tree.status[id].running);
    const isTermActive = !isGhost && !isSub && !isSideCard && n.kind !== 'root' && n.id === termActiveId;
    const isTermLive = !isGhost && !isTermActive && !isSub && !isSideCard && n.kind !== 'root'
      && Array.isArray(n.leaves) && n.leaves.some(id => tree.status[id] && tree.status[id].alive);
    const hasErr = !isGhost && !!(n.errors || n.interrupted || (isSum && n.summaryStatus === 'error'));
    const cls = [
      'node',
      n.kind,
      isGhost ? `ghost-${n.ghostMode || 'resume'}` : '',
      isGhost && n.ghostActive ? 'ghost-active' : '',
      isArt ? `art-${n.artifactType || 'md'}` : '',
      (isSum && n.summaryStatus === 'generating') ? 'is-generating' : '',
      (isSum && (n.summaryLinks || []).length) ? 'has-loads' : '',
      isMin ? 'is-minimized' : '',
      n.active ? 'active' : 'dim',
      n.current ? 'current' : '',
      n.ann && n.ann.title ? 'named' : '',
      n.ann && n.ann.pinned ? 'is-pinned' : '',
      state.forkSuggestId && state.forkSuggestId === n.id ? 'fork-suggest' : '',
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
      ? `${n.summaryStatus || ''}:${n.summaryLayout || ''}:${n.summarySource || ''}:${n.summaryError || ''}:${(n.summaryItems || []).map(x => `${x.icon}|${x.label}|${x.detail}`).join(';')}:${(n.summaryLinks || []).length}`
      : '';
    const nodeLoads = (!isSideCard && !isSub && !isGhost && n.kind !== 'root') ? (loadMap.get(n.id) || []) : [];
    const nodeSkills = (!isSideCard && !isSub && !isGhost && n.kind !== 'root') ? skillsOfTurn(n) : [];
    // 對話紀錄中實際載入過的技能（手動 /技能 或 Claude 自動呼叫）
    const nodeSkillsUsed = (!isSideCard && !isSub && !isGhost && n.kind !== 'root' && Array.isArray(n.skillsUsed)) ? n.skillsUsed : [];
    const loadBadgeSig = nodeLoads.map(sid => `${sid}:${turnDisplayTitle(sid, '')}`).join(',') + '|' + nodeSkills.join(',') + '|' + nodeSkillsUsed.join(',');
    const branchMetaSig = `${n.isBranchRoot ? n.branchChildColors.join(',') : ''}:${n.isBranchStart ? n.branchIndex : 0}`;
    const termBadgeSig = isTermActive ? (termActiveBusy || isRunning ? 'busy' : 'on') : (isTermLive ? 'live' : '');
    const ghostInnerSig = isGhost ? `${n.ghostMode}:${n.ghostActive ? 1 : 0}:${n.ghostBusy ? 1 : 0}:${n.ghostTermId || ''}` : '';
    const isPinned = !!(ann && ann.pinned);
    const canPin = !isGhost && n.kind !== 'root';
    const canConcl = !isGhost && (isConvTurn(n) || (n.kind === 'summary' && n.summaryStatus !== 'generating' && n.summaryStatus !== 'error'));
    const inConcl = !!(canConcl && ann && ann.concl);
    const innerSig = `${n.kind}\x1f${ghostInnerSig}\x1f${isMin ? 1 : 0}\x1f${canPin ? (isPinned ? 'P' : 'p') : ''}\x1f${canConcl ? (inConcl ? 'C' : 'c') : ''}\x1f${ann && ann.title ? ann.title : ''}\x1f${n.text}\x1f${n.branches}\x1f${branchMetaSig}\x1f${termBadgeSig}\x1f${isLeaf ? 1 : 0}\x1f${canBranch ? 1 : 0}\x1f${canDelete ? 1 : 0}\x1f${hasCollapse ? 1 : 0}\x1f${n.isCollapsed ? n.descCount : -1}\x1f${isSub ? `${n.subagentType || ''}:${isRunning ? 1 : 0}:${n.subagentStatus || ''}:${n.tools || 0}` : ''}\x1f${diagSig}\x1f${artSig}\x1f${sumSig}\x1f${loadBadgeSig}`;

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
    if (isSum && (n.summaryLinks || []).length) {
      tipParts.push(`已載入 ${(n.summaryLinks || []).length} 個節點`);
    }
    if (nodeLoads.length) {
      tipParts.push(`已載入 ${nodeLoads.length} 份 AI 摘要（接續／開分支時自動貼入終端機）`);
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
      const pinMark = (canPin && isPinned)
        ? `<span class="node-pin-mark" title="已加入書籤" aria-label="已加入書籤">${ico('bookmark', 'ico-xs')}</span>`
        : '';
      const conclMark = inConcl
        ? `<span class="node-concl-mark" title="已放進結論抽屜" aria-label="已放進結論抽屜">${ico('flag', 'ico-xs')}</span>`
        : '';
      const conclBtn = canConcl
        ? `<button type="button" class="node-concl-btn${inConcl ? ' on' : ''}" data-act="concl" data-concl-grip="${esc(n.id)}" aria-pressed="${inConcl ? 'true' : 'false'}" aria-label="${inConcl ? '移出結論抽屜' : '放進結論抽屜'}" title="${inConcl ? '已在結論抽屜：點一下移出；按住拖到抽屜裡的某張結論卡上，可把那個結論載入這個節點' : '點一下放進上方的結論抽屜（也可以按住拖進去；拖到某張結論卡上則是把該結論載入這個節點）'}">${ico('flag', 'ico-xs')}</button>`
        : '';
      const pinBtn = canPin
        ? `<button type="button" class="node-pin-btn${isPinned ? ' on' : ''}" data-act="toggle-pin" aria-pressed="${isPinned ? 'true' : 'false'}" aria-label="${isPinned ? '移除此節點的書籤' : '將此節點加入書籤'}" title="${isPinned ? '移除書籤（從下方書籤列移除）' : '加入書籤：之後可從下方書籤列或跳轉選單一鍵跳回'}">${ico('bookmark', 'ico-xs')}</button>`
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
          <button type="button" class="act-resume" data-act="summary-paste" title="將摘要貼入下方終端機輸入框（不自動送出）">${ico('terminal', 'ico-xs')}<span>貼入終端機</span></button>
          <button type="button" data-act="summary-regen" title="重新讓 AI 整理這個節點的重點">${ico('rotate-cw', 'ico-xs')}<span>重生成</span></button>
          ${conclBtn}
          ${pinBtn}
          <button type="button" data-act="summary-delete" title="移除這個 AI 整理節點">${ico('trash-2', 'ico-xs')}<span>移除</span></button>
        </div>`;
      } else if (n.kind !== 'root' && !isSub) {
        acts = `<div class="acts">
          ${isLeaf ? `<button type="button" class="act-resume" data-act="resume" title="${isTermActive ? '聚焦下方正在接續這個節點的終端機' : '在下方終端機接續這條分支'}">${ico(isTermActive ? 'terminal' : 'play', 'ico-xs')}<span>${isTermActive ? '聚焦終端' : '接續'}</span></button>` : ''}
          ${canBranch ? `<button type="button" class="${isLeaf ? '' : 'act-resume'}" data-act="branch" title="從這個節點複製出新分支，並在下方終端機接續">${ico('git-branch', 'ico-xs')}<span>新分支</span></button>` : ''}
          <span class="act-mem-split">
            <button type="button" class="act-mem-extract act-digest" data-act="digest" title="AI 整理：以分支方式新增一個摘要節點（可再拖曳 Path 載入到其他節點）">${ico('sparkles', 'ico-xs')}<span>AI 整理</span></button>
            <button type="button" class="act-mem-pick" data-act="digest-pick" title="輸入整理方向或切換擷取範圍" aria-label="AI 整理選項：輸入整理方向或切換擷取範圍" aria-haspopup="dialog">${ico('chevron-down', 'ico-xs')}</button>
          </span>
          ${conclBtn}
          ${pinBtn}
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
          const loadCnt = (n.summaryLinks || []).length;
          const loadHtml = loadCnt
            ? `<span class="sum-load-cnt" title="已載入到 ${loadCnt} 個節點">${ico('link', 'ico-xs')}<span>${loadCnt}</span></span>`
            : '';
          cardBodyHtml = `${renderSummaryCardItems(n.summaryItems, n.summaryLayout)}
            <div class="diag-meta sum-meta">
              <span class="sum-badge">AI 摘要 · ${cnt} 重點</span>${loadHtml}
              <span class="sum-src">${srcTag}</span>
            </div>`;
        }
      }
      // 技能徽章：空心＝已套用（接續時帶入）、實心＝這個回合實際用過；兩者可並存
      const skillTip = [
        nodeSkills.length ? `已套用：${nodeSkills.map(x => '/' + x).join(' ')}（接續／開分支時帶入）` : '',
        nodeSkillsUsed.length ? `本回合實際使用：${nodeSkillsUsed.map(x => '/' + x).join(' ')}` : '',
      ].filter(Boolean).join('；');
      const skillCount = new Set([...nodeSkills, ...nodeSkillsUsed]).size;
      const skillBadgeHtml = skillCount
        ? `<button type="button" class="node-load-badge skill${nodeSkillsUsed.length ? ' used' : ''}" data-skill-badge="${esc(n.id)}" title="${esc(skillTip)}（點擊查看）">${ico('zap', 'ico-xs')}${skillCount > 1 ? `<span>${skillCount}</span>` : ''}</button>`
        : '';
      const loadBadgesHtml = (nodeLoads.length || skillCount)
        ? `<span class="node-load-badges">${skillBadgeHtml}${nodeLoads.slice(0, 2).map(sid => { const isS = String(sid).startsWith('sum-'); return `<button type="button" class="node-load-badge${isS ? '' : ' concl'}" data-load-jump="${esc(sid)}" title="已載入${isS ? ' AI 摘要' : '結論'}「${esc(turnDisplayTitle(sid, isS ? 'AI 摘要' : '節點'))}」，點擊跳至來源節點">${ico(isS ? 'sparkles' : 'flag', 'ico-xs')}</button>`; }).join('')}${nodeLoads.length > 2 ? `<span class="node-load-badge">+${nodeLoads.length - 2}</span>` : ''}</span>`
        : '';
      const linkPort = (isSum && n.summaryStatus !== 'generating' && n.summaryStatus !== 'error')
        ? `<button type="button" class="sum-link-port" data-link-port="${esc(n.id)}" title="拖曳 Path 到對話節點，將此摘要載入該節點（接續／開分支時自動貼入終端機）" aria-label="拖曳以把摘要載入到其他節點">${ico('link', 'ico-xs')}</button>`
        : '';
      const compactForkPill = (n.kind === 'compact' && canBranch)
        ? `<span class="compact-fork-pill" title="壓縮後的節點適合拿來分岔：新分支帶的是壓縮摘要，可以共用主幹壓縮後的快取，比從壓縮前的節點分岔省 Token">${ico('git-branch', 'ico-xs')}<span>從這裡分岔較省</span></span>`
        : '';
      const termActiveBadge = isTermActive
        ? `<span class="term-active-pill${(termActiveBusy || isRunning) ? ' is-busy' : ''}" title="目前下方終端機正從此節點接續對話"><span class="term-active-dot" aria-hidden="true"></span>${ico('terminal', 'ico-xs')}<span>${(termActiveBusy || isRunning) ? '輸出中' : '接續中'}</span></span>`
        : '';
      rec.el.innerHTML = `${termActiveBadge}<div class="node-head">
          <span class="node-ico ${n.kind}${isArt ? ` ${n.artifactType || 'md'}` : ''}">${nodeTypeIcon(n.kind, n.artifactType)}</span>
          ${titleHtml}
          ${loadBadgesHtml}
          ${conclMark}
          ${pinMark}
          ${minToggleBtn}
          ${branchStartPill}
          ${branchPill}
        </div>
        ${compactForkPill}${subMetaHtml}${cardBodyHtml}${acts}${collapseBtn}${linkPort}`;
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
    const edgeColor = isGhost
      ? (n.ghostMode === 'branch' ? `var(--b${n.branchColor})` : 'var(--ok)')
      : isSub
        ? 'var(--b5)'
        : isDiag
          ? 'var(--b4)'
          : isSum
            ? 'var(--b3)'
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
      ((isSub && n.running) || (isSum && n.summaryStatus === 'generating')) ? 'running' : '',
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

  // 疊加摘要「載入」連線：摘要節點 → 已載入的對話節點（虛線 Path，可點擊跳躍）
  const tracePaths = [];
  const traceDots = [];
  for (const n of nodes) {
    const isSumSrc = n.kind === 'summary';
    const srcLinks = isSumSrc ? (n.summaryLinks || []) : ((isConvTurn(n) && n.ann && n.ann.concl && n.ann.concl.links) || []);
    if (n.x === undefined || !srcLinks.length) continue;
    if (isSumSrc && (n.summaryStatus === 'generating' || n.summaryStatus === 'error')) continue;
    const hot = state.loadHoverSumId === n.id;
    const kindCls = isSumSrc ? '' : ' concl';
    for (const tid of srcLinks) {
      const tgt = byId.get(tid);
      if (!tgt || tgt.x === undefined) continue;
      const x1 = isMM ? n.x + n.w : n.x + n.w / 2;
      const y1 = isMM ? n.y + n.h / 2 : n.y + n.h;
      const x2 = isMM ? tgt.x : tgt.x + tgt.w / 2;
      const y2 = isMM ? tgt.y + tgt.h / 2 : tgt.y;
      const dist = Math.hypot(x2 - x1, y2 - y1);
      const bend = Math.max(40, Math.min(160, dist * 0.35));
      const d = isMM
        ? `M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`
        : `M${x1},${y1} C${x1},${y1 + bend} ${x2},${y2 - bend} ${x2},${y2}`;
      const lKey = `load:${n.id}->${tid}`;
      const lTip = `${isSumSrc ? '摘要' : '結論'}載入連線：${turnDisplayTitle(n.id, isSumSrc ? 'AI 摘要' : '節點').slice(0, 24)} → ${turnDisplayTitle(tid, '節點').slice(0, 24)}（點擊跳躍置中，再點一次跳回）`;
      edgeKeys.push(`load|${isSumSrc ? 's' : 'c'}|${hot ? 1 : 0}|${d}`);
      tracePaths.push(`<path class="load-edge${kindCls}${hot ? ' is-hot' : ''}" data-edge-key="${esc(lKey)}" d="${d}"/>`);
      tracePaths.push(`<path class="edge-hit load-hit" data-edge-key="${esc(lKey)}" data-edge-from="${esc(n.id)}" data-edge-to="${esc(tid)}" data-x1="${x1}" data-y1="${y1}" data-x2="${x2}" data-y2="${y2}" d="${d}"><title>${esc(lTip)}</title></path>`);
      traceDots.push(`<circle class="load-dot${kindCls}${hot ? ' is-hot' : ''}" cx="${x2}" cy="${y2}" r="4"/>`);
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
  renderPinBar();
  drawMinimap();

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
  if (!nodes || !nodes.length) return;
  const c = $('canvas').getBoundingClientRect();
  if (c.width < 60 || c.height < 60) return;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of (nodes || [])) {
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
  minimapPoke();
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
async function openTerminalAt({ from, branch = false, auto = false, ack = [] } = {}) {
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
    const d = await post(groupUrl('open'), { from, branch, auto, cols, rows, ack, skipPostCompactHint: costHintOff('postcompact') });
    if (!state.current || state.current.key !== groupKey) {
      if (pendingKey) state.termPreviews.delete(pendingKey);
      return;
    }
    if (d.needConfirm) {
      if (pendingKey) state.termPreviews.delete(pendingKey);
      state.resumedTarget = null;
      state.lastTreeVisualSig = '';
      renderTree();
      const info = d.needConfirm;
      const choice = await askCostConfirm(info, { highlightId: info.compactId || '' });
      if (choice === 'alt' && info.compactId) return openTerminalAt({ from: info.compactId, branch: true, ack: [...ack, info.type] });
      if (choice === 'ok') return openTerminalAt({ from, branch, auto, ack: [...ack, info.type] });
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
      if (!auto && from && !d.skipped) {
        pasteLoadedSummariesOnOpen(from, d.term, { reused: !!d.reused });
      }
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

// 分岔／續聊前的 Token 成本提示（不強制）；回傳 'ok'（照原意繼續）、'alt'（改用建議節點）或 'cancel'
const COST_HINT_OFF_KEY = 'smind.costHintOff';
function costHintOff(key) {
  try { return !!(JSON.parse(localStorage.getItem(COST_HINT_OFF_KEY) || '{}') || {})[key]; } catch { return false; }
}
function setCostHintOff(key) {
  try {
    const cur = JSON.parse(localStorage.getItem(COST_HINT_OFF_KEY) || '{}') || {};
    cur[key] = true;
    localStorage.setItem(COST_HINT_OFF_KEY, JSON.stringify(cur));
  } catch { /* 無法儲存時下次仍會提示 */ }
}
function askCostConfirm(info, { highlightId = '' } = {}) {
  const dlg = $('costConfirmDialog');
  if (!dlg || typeof dlg.showModal !== 'function') {
    return Promise.resolve(window.confirm(`${info.title}

${info.body}

${info.tip || ''}`) ? 'ok' : 'cancel');
  }
  $('costConfirmTitle').textContent = info.title || '';
  $('costConfirmBody').textContent = info.body || '';
  $('costConfirmTip').textContent = info.tip || '';
  const okBtn = $('costConfirmOk');
  const altBtn = $('costConfirmAlt');
  okBtn.textContent = info.okLabel || '仍要繼續';
  altBtn.hidden = !info.altLabel;
  altBtn.textContent = info.altLabel || '';
  // 建議選項用主要按鈕樣式；沒有偏好時維持「照原意繼續」為主要按鈕
  okBtn.classList.toggle('primary', !(info.altLabel && info.preferAlt));
  altBtn.classList.toggle('primary', !!(info.altLabel && info.preferAlt));
  const dismissWrap = $('costConfirmDismissWrap');
  const dismissChk = $('costConfirmDismiss');
  dismissWrap.hidden = !info.dismissKey;
  dismissChk.checked = false;
  // 有建議節點時：對話框移到下方、背景只輕微變暗，並把畫布移到建議節點，讓使用者看得到亮框
  dlg.classList.toggle('suggesting', !!highlightId);
  if (highlightId) {
    state.forkSuggestId = highlightId;
    state.collapsed.delete(highlightId);
    state.lastTreeVisualSig = '';
    renderTree();
    const target = state.lastNodes.find(n => n.id === highlightId);
    if (target) focusNode(target);
  }
  return new Promise((resolve) => {
    const onClose = () => {
      dlg.removeEventListener('close', onClose);
      const v = dlg.returnValue;
      if (info.dismissKey && dismissChk.checked && (v === 'ok' || v === 'alt')) setCostHintOff(info.dismissKey);
      if (state.forkSuggestId) {
        state.forkSuggestId = '';
        state.lastTreeVisualSig = '';
        renderTree();
      }
      resolve(v === 'ok' || v === 'alt' ? v : 'cancel');
    };
    dlg.returnValue = '';
    dlg.addEventListener('close', onClose);
    dlg.showModal();
    (info.altLabel && info.preferAlt ? altBtn : $('costConfirmCancel')).focus();
  });
}
window.askCostConfirm = askCostConfirm;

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
  let linkedSumCount = 0;
  for (const t of state.tree.turns) {
    if (t.kind === 'summary' && subIds.has(t.parent)) linkedSumCount++;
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
  if (linkedSumCount > 0) {
    bullets.push(`包含 <b>${linkedSumCount} 個</b>由這些回合產生的 AI 整理摘要節點（可透過下方勾選決定是否一併清除）。`);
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
    if (window.TermPanel && typeof window.TermPanel.syncFromServer === 'function') {
      await window.TermPanel.syncFromServer();
    }
    loadGroups();
    const n = deletedSet.size;
    const extra = [];
    if (res && res.removedSummaries) extra.push(`清 ${res.removedSummaries} 個摘要`);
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
  // 與 lib/summaries.js collectBranchTurnIds 相同：回溯到所在支線的分支起點為止（主幹會越過分岔點延伸）
  const firstConvChildOf = new Map();
  for (const t of state.tree.turns) {
    if (!t || !t.parent || !isConv(t)) continue;
    const prev = byId.get(firstConvChildOf.get(t.parent));
    if (!prev
      || ((t.forkedBranch ? 1 : 0) - (prev.forkedBranch ? 1 : 0)
        || String(t.ts || '').localeCompare(String(prev.ts || ''))) < 0) {
      firstConvChildOf.set(t.parent, t.id);
    }
  }
  const isBranchStart = (t) => isConv(t) && (Boolean(t.forkedBranch) || firstConvChildOf.get(t.parent) !== t.id);
  let count = 0;
  const seen = new Set();
  let curId = turnId;
  while (curId && !seen.has(curId) && count < maxTurns) {
    const cur = byId.get(curId);
    if (!cur) break;
    seen.add(curId);
    count++;
    if (isBranchStart(cur)) break;
    const pid = cur.parent;
    if (!pid || pid === 'root') break;
    const pTurn = byId.get(pid);
    if (!isConv(pTurn)) break;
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
    ? `AI 整理中：透過 ${srcName} 歸納整條支線（${segCount} 回合）重點…`
    : `AI 整理中：透過 ${srcName} 歸納重點…`, 4000);
  try {
    const res = await post(groupUrl('summarize'), { turnId, customPrompt, scope });
    const usedCount = (res && Number(res.turnCount)) || segCount;
    toast(`${usedCount > 1 ? `已整理支線（${usedCount} 回合）` : '已整理本節點'}：新增摘要節點，可拖曳其連結埠把摘要載入到其他節點`, 3200);
    if (res && res.summary && res.summary.id) {
      setTimeout(() => {
        // 使用者已開始拖拉載入 Path 時不要自動平移畫布或切換詳情，以免目標位置跑掉
        if (document.body.classList.contains('hud-linking')) return;
        const node = state.lastNodes.find(n => n.id === res.summary.id);
        if (node) focusNode(node);
        if (!$('detail').classList.contains('hidden') && (state.selected === turnId || state.selected === res.summary.id)) {
          selectTurn(res.summary.id, { ensure: false });
        }
      }, 150);
    }
  } catch (err) {
    toast('AI 整理失敗：' + err.message, 5500);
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
  const skillBadge = e.target.closest('[data-skill-badge]');
  if (skillBadge) {
    e.stopPropagation();
    selectTurn(skillBadge.dataset.skillBadge);
    return;
  }
  const loadJump = e.target.closest('[data-load-jump]');
  if (loadJump) {
    e.stopPropagation();
    const sid = loadJump.dataset.loadJump;
    const node = state.lastNodes.find(n => n.id === sid);
    if (node) focusNode(node, { smooth: true });
    selectTurn(sid);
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
  if (act && act.dataset.act === 'toggle-pin') {
    e.stopPropagation();
    toggleNodePin(id);
    return;
  }
  if (act && act.dataset.act === 'concl') {
    e.stopPropagation();
    toggleConclusion(id);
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
    triggerSummary(id);
    return;
  }
  if (act && act.dataset.act === 'digest-pick') {
    e.stopPropagation();
    openDigestMenu(act, id);
    return;
  }
  if (act && act.dataset.act === 'summary-paste') {
    e.stopPropagation();
    const turn = findTurn(id);
    if (turn) pasteToTerminalOrCopy(formatSummaryPromptClient(turn), 'AI 摘要');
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
  // 同一節點可能是多個 session 的葉節點，交給 focusBySessions 挑「目前／活著／最近用過」的分頁，避免切到別的分頁而看似輸入被清掉
  if (turn && turn.leaves && turn.leaves.length > 0 && window.TermPanel) {
    window.TermPanel.focusBySessions(turn.leaves, { focus: false });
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
$('detailPinBtn').addEventListener('click', () => {
  if (state.selected && state.selected !== 'root') toggleNodePin(state.selected);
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
  if (state.selected && state.selected !== 'root') triggerSummary(state.selected);
});
$('detailMemPickBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  setDetailMoreOpen(false);
  if (state.selected && state.selected !== 'root') {
    openDigestMenu($('detailMoreBtn'), state.selected);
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

function syncOnlyActiveHud() {
  const on = $('onlyActive').checked;
  const wrap = $('onlyActiveWrap');
  wrap.classList.toggle('on', on);
  wrap.title = on ? '只看目前分支：已開啟（點一下顯示全部節點）' : '只看目前分支（隱藏不在目前分支上的節點）';
}
$('onlyActive').addEventListener('change', () => { syncOnlyActiveHud(); renderTree(); fitAll(); });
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
  drawMinimap();
}

function scheduleView() {
  if (viewRaf) return;
  viewRaf = requestAnimationFrame(applyView);
}

let drag = null, dragMoved = false;
elCanvas.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || state.pendingNew || e.target.closest('.canvas-hud, .minimap, .concl-drawer, .new-session-overlay, button')) return;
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
  minimapPoke();
});
window.addEventListener('pointerup', () => {
  if (!drag) return;
  drag = null;
  elCanvas.classList.remove('drag');
  setTimeout(() => { dragMoved = false; }, 0);
});
elCanvas.addEventListener('wheel', (e) => {
  if (e.target.closest('.concl-drawer')) {
    // 抽屜內滾輪改為逐張切換結論卡（循環）
    conclWheel(e);
    return;
  }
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
  minimapPoke();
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
// 右滑窗「載入全文」：記錄目前要求顯示全文的節點（`${groupKey}|${turnId}`），切換節點即失效
let fullDetailFor = null;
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
  renderPinBar();
  return el;
}

function followSelectionTo(id) {
  if (!id || id === 'root') return;
  if (annState.dirty || annEditing()) return;
  if (!$('detail').classList.contains('hidden')) selectTurn(id, { ensure: false });
  else highlightNode(id);
}

async function selectTurn(id, { ensure = true, keepEdgeJump = false } = {}) {
  if (!keepEdgeJump) {
    state.edgeJump = { key: null, originId: null, targetId: null };
  }
  $('annot').classList.remove('hidden');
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
  const isSideOnly = isSub || isDiag || isArt || isSum;
  $('detailBranchBtn').classList.toggle('hidden', id === 'root' || isSideOnly || !canBranch);
  $('detailDeleteTurnBtn').classList.toggle('hidden', id === 'root' || isSideOnly || !canDeleteTurn(id));
  $('detailMemGroup').classList.toggle('hidden', id === 'root' || isSideOnly);
  $('detailSkillBtn').classList.toggle('hidden', id === 'root' || (isSideOnly && !isArt));
  setDetailMoreOpen(false);
  renderTermContextBar();
  if (ensure && el && !isNarrow()) ensureVisible(el);
  renderedDetail = { id: null, headerSig: '', itemSigs: [] };
  if (!state.current || fullDetailFor !== `${state.current.key}|${id}`) fullDetailFor = null;
  lastSideCardRefreshSig = sideCardTreeSig(turn);
  $('detailBody').innerHTML = '<div class="muted">載入中…</div>';
  await loadDetail(id, true);
}

async function loadDetail(id, scrollTop) {
  if (!state.current) return;
  const groupKey = state.current.key;
  const r = await fetch(groupUrl('turn') + `?id=${encodeURIComponent(id)}`);
  if (!r.ok || !state.current || state.current.key !== groupKey || state.selected !== id) return;
  let d = await r.json();
  // 簽章一律以精簡版計算：只有精簡版內容變動時才重新向後端要全文，避免輪詢時反覆整份重新解析
  const wantFull = !!(d.truncated && fullDetailFor === `${groupKey}|${id}`);
  const itemSigs = d.items.map(detailItemSig);
  const diagChildSig = Array.isArray(d.diagrams) && d.diagrams.length
    ? d.diagrams.map(x => `${x.id}:${Math.floor(x.mtimeMs || 0)}:${x.exists ? 1 : 0}`).join(';')
    : '';
  const artChildSig = Array.isArray(d.artifacts) && d.artifacts.length
    ? d.artifacts.map(x => `${x.id}:${Math.floor(x.mtimeMs || 0)}:${x.exists ? 1 : 0}`).join(';')
    : '';
  const sumChildSig = d.summary ? `${d.summary.id}:${d.summary.status}:${d.summary.itemCount}` : '';
  const headerSig = (wantFull ? 'full|' : '') + (d.kind === 'diagram'
    ? `diagram|${d.diagramTypeLabel || ''}|${d.exists ? 1 : 0}|${d.hasSvg ? 1 : 0}|${Math.floor(d.mtimeMs || 0)}|${d.displayPath || ''}`
    : d.kind === 'artifact'
      ? `artifact|${d.artifactType || ''}|${d.exists ? 1 : 0}|${Math.floor(d.mtimeMs || 0)}|${d.displayPath || ''}`
      : d.kind === 'summary'
        ? `summary|${d.summaryStatus || ''}|${d.summaryLayout || ''}|${d.updatedAt || ''}|${d.summaryError || ''}|${(d.summaryItems || []).map(x => `${x.icon}:${x.label}:${x.detail}`).join(';')}|${summaryLinksOf(d.id).join(',')}`
        : `${d.kind}|${d.subagentType || ''}|${d.subagentStatus || ''}|${(d.text || '').length}|${(d.images || []).length}|${diagChildSig}|${artChildSig}|${sumChildSig}|${loadedSummariesFor(d.id).join(',')}|${d.truncated ? 1 : 0}`);
  const sig = `${id}|${headerSig}|${itemSigs.join(',')}`;
  if (sig === detailSig && !scrollTop) return;
  detailSig = sig;
  if (wantFull) {
    try {
      const fr = await fetch(groupUrl('turn') + `?id=${encodeURIComponent(id)}&full=1`);
      if (!fr.ok) throw new Error(`HTTP ${fr.status}`);
      const fd = await fr.json();
      if (!state.current || state.current.key !== groupKey || state.selected !== id) return;
      d = { ...fd, truncated: true, full: true };
    } catch (err) {
      fullDetailFor = null;
      detailSig = '';
      toast(`載入全文失敗：${err.message || err}`, 3200);
      return loadDetail(id, false);
    }
  }
  const kindLabel = d.kind === 'subagent'
    ? (d.subagentType ? `子代理 · ${d.subagentType}` : '子代理')
    : d.kind === 'diagram'
      ? `Archify · ${d.diagramTypeLabel || '說明圖'}`
      : d.kind === 'artifact'
        ? (d.artifactType === 'html' ? 'HTML 文件 / 信件' : 'Markdown 文件')
        : d.kind === 'summary'
          ? `AI 摘要 · ${d.summarySource === 'agy' ? 'agy' : 'Claude'}`
          : ({ prompt: '提問', command: '指令', compact: '壓縮', root: '起點' }[d.kind] || d.kind);
  $('detailKind').innerHTML = `${nodeTypeIcon(d.kind, d.artifactType)}<span>${esc(kindLabel)}</span>`;
  $('detailHeadLabel').textContent = kindLabel;
  fillAnnot(id);
  $('detailTime').textContent = fmtTime(d.ts);

  const body = $('detailBody');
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
          ${(!isGen && !isErr && itemsList.length) ? `<button type="button" class="mini primary-soft btn-ico" data-sum-paste="${esc(d.id)}" title="貼入下方終端機輸入框（不自動送出）">${ico('terminal', 'ico-xs')}<span>貼入終端機</span></button>` : ''}
          ${(!isGen && itemsList.length) ? `<button type="button" class="mini btn-ico" data-sum-copy="${esc(d.id)}" title="複製成 Markdown 重點">${ico('copy', 'ico-xs')}<span>複製 MD</span></button>` : ''}
          ${parentId ? `<button type="button" class="mini btn-ico" data-sum-delete="${esc(parentId)}" title="移除摘要卡">${ico('trash-2', 'ico-xs')}<span>移除</span></button>` : ''}
        </div>
      </div>
      ${mainCard}
      ${(!isGen && !isErr) ? renderSummaryLoadSection(d.id) : ''}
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
        <button type="button" class="mini btn-ico" data-art-save-skill="${esc(d.id)}" title="存成樣本技能：以這份檔案為樣本，讓 AI 起草可重複使用的技能（SKILL.md）">${ico('zap', 'ico-xs')}<span>存成樣本技能</span></button>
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
  if (d.truncated) {
    parts.push(`<div class="detail-diagrams-bar detail-full-bar${d.full ? ' is-full' : ''}">
      <div class="detail-diagrams-label">${ico('file-text', 'ico-xs')}<span>${d.full ? '已顯示全文（含工具輸入與結果，按需讀取、不留快取）' : '部分內容已截斷（為控制記憶體，常駐快取只保留精簡版）'}</span>
        <button type="button" class="mini btn-ico" data-detail-full="${d.full ? 0 : 1}" title="${d.full ? '切回精簡版' : '從原始紀錄重新讀取這個節點的完整內容'}">${ico(d.full ? 'minimize-2' : 'maximize-2', 'ico-xs')}<span>${d.full ? '恢復精簡' : '載入全文'}</span></button>
      </div>
    </div>`);
  }
  const usedSkills = (findTurn(d.id) || {}).skillsUsed || [];
  if (usedSkills.length) {
    parts.push(`<div class="detail-diagrams-bar detail-skills-bar is-used">
      <div class="detail-diagrams-label">${ico('check-circle', 'ico-xs')}<span>本回合實際使用的技能（${usedSkills.length}）</span></div>
      <div class="detail-diagrams-list">${usedSkills.map(name => {
        const sk = skillState.byName.get(name);
        return `<span class="detail-diag-chip skill-chip" title="${esc((sk && sk.description) || '（不在個人技能清單中，可能是專案或外掛技能）')}"><span class="sum-badge skill used">已使用</span><span class="diag-chip-title">/${esc(name)}</span></span>`;
      }).join('')}</div>
    </div>`);
  }
  const appliedSkills = skillsOfTurn(findTurn(d.id));
  if (appliedSkills.length) {
    const agyInfo = skillState.agy;
    const agyLinkHtml = (state.current && state.current.source === 'agy' && agyInfo && agyInfo.available)
      ? (agyInfo.linked
        ? `<div class="skill-agy-link is-linked">${ico('check-circle', 'ico-xs')}<span>Antigravity 已直接讀取技能資料夾（以名稱點名）</span><button type="button" class="mini" data-agy-link="0">解除連結</button></div>`
        : `<div class="skill-agy-link">${ico('alert-circle', 'ico-xs')}<span>目前以文字嵌入技能內容（讀不到附件）</span><button type="button" class="mini primary-soft" data-agy-link="1">讓 Antigravity 直接讀取技能</button></div>`)
      : '';
    parts.push(`<div class="detail-diagrams-bar detail-skills-bar">${agyLinkHtml}
      <div class="detail-diagrams-label">${ico('zap', 'ico-xs')}<span>已套用的技能（${appliedSkills.length}）</span>
        <button type="button" class="mini btn-ico" data-skill-paste="${esc(d.id)}" title="把技能指令貼入下方終端機輸入框（Claude 的 /技能 需位於訊息開頭；不自動送出）">${ico('terminal', 'ico-xs')}<span>貼入終端機</span></button>
      </div>
      <div class="detail-diagrams-list">${appliedSkills.map(name => {
        const sk = skillState.byName.get(name);
        const miss = skillState.loaded && !sk;
        return `<span class="load-chip">
        <span class="detail-diag-chip skill-chip${miss ? ' is-missing' : ''}" title="${esc(miss ? '找不到這個技能（可能已刪除或改名）' : (sk && sk.description) || '')}"><span class="sum-badge skill">技能</span><span class="diag-chip-title">/${esc(name)}${miss ? '（找不到）' : ''}</span></span>
        <button type="button" class="load-chip-x" data-skill-unlink="${esc(name)}" data-skill-target="${esc(d.id)}" title="移除此技能" aria-label="移除技能 ${esc(name)}">${ico('x', 'ico-xs')}</button>
      </span>`;
      }).join('')}</div>
    </div>`);
  }
  const loadedSums = loadedSummariesFor(d.id);
  if (loadedSums.length) {
    parts.push(`<div class="detail-diagrams-bar detail-loaded-bar">
      <div class="detail-diagrams-label">${ico('link', 'ico-xs')}<span>已載入的摘要／結論（${loadedSums.length}）</span>
        <button type="button" class="mini btn-ico detail-loaded-paste" data-load-paste="${esc(d.id)}" title="把已載入的摘要與結論貼入下方終端機輸入框（不自動送出）">${ico('terminal', 'ico-xs')}<span>貼入終端機</span></button>
      </div>
      <div class="detail-diagrams-list">${loadedSums.map(sid => `<span class="load-chip">
        <button type="button" class="detail-diag-chip" data-diag-jump="${esc(sid)}" title="跳至來源節點"><span class="sum-badge${String(sid).startsWith('sum-') ? '' : ' concl'}">${String(sid).startsWith('sum-') ? '摘要' : '結論'}</span><span class="diag-chip-title">${esc(turnDisplayTitle(sid, String(sid).startsWith('sum-') ? 'AI 摘要' : '節點'))}</span></button>
        <button type="button" class="load-chip-x" data-load-unlink="${esc(sid)}" data-load-target="${esc(d.id)}" title="解除載入" aria-label="解除載入">${ico('x', 'ico-xs')}</button>
      </span>`).join('')}</div>
    </div>`);
  }
  if (d.summary) {
    parts.push(`<div class="detail-diagrams-bar detail-summary-bar">
      <div class="detail-diagrams-label">${ico('sparkles', 'ico-xs')}<span>本回合 AI 整理摘要</span></div>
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
  if (t.kind === 'summary') return `s:${t.id}:${t.summaryStatus || ''}:${t.updatedAt || ''}:${t.summaryError || ''}:${(t.summaryItems || []).length}:${(t.summaryLinks || []).join(',')}`;
  // 對話節點：已載入的摘要清單變動時也要刷新詳情
  return `l:${t.id}:${loadedSummariesFor(t.id).join(',')}:${skillsOfTurn(t).join(',')}:${(t.skillsUsed || []).join(',')}`;
}
function refreshDetailIfLive() {
  if ($('detail').classList.contains('hidden') || !state.selected) return;
  const t = findTurn(state.selected);
  if (!t) return;
  const isLiveTurn = t.leaves.some(id => state.tree.status[id] && (state.tree.status[id].alive || state.tree.status[id].external));
  const isLiveSub = t.kind === 'subagent' && (t.running || (t.sessionId && state.tree.status[t.sessionId] && (state.tree.status[t.sessionId].alive || state.tree.status[t.sessionId].external)));
  let isChangedSideCard = false;
  {
    const curSig = sideCardTreeSig(t);
    if (curSig !== lastSideCardRefreshSig) {
      lastSideCardRefreshSig = curSig;
      isChangedSideCard = true;
    } else if ((t.kind === 'summary' && t.summaryStatus === 'generating')) {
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
let knownTags = [];
function annEditing() {
  return document.activeElement === $('annTitle') || $('tagDialog').open || $('noteDialog').open;
}
function setAnnStateText(txt) {
  document.querySelectorAll('[data-ann-state]').forEach(el => { el.textContent = txt; });
}
function turnAnn(id) {
  const t = findTurn(id);
  return (t && t.ann) || { title: '', note: '', tags: [] };
}
function fillAnnot(id) {
  const root = id === 'root';
  $('annot').classList.toggle('hidden', root);
  if (root) { annState.id = null; setAnnStateText(''); return; }
  if (annState.id === id && (annState.dirty || annEditing())) return;
  if (annState.id && annState.id !== id && annState.dirty) saveAnnot();
  const a = turnAnn(id);
  annState.id = id;
  annState.tags = [...a.tags];
  annState.dirty = false;
  $('annTitle').value = a.title;
  $('annNote').value = a.note;
  renderAnnTags();
  setAnnStateText(a.updatedAt ? `已儲存 · ${fmtTime(a.updatedAt)}` : '');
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
      $('annTagInput').focus();
    });
    box.insertBefore(el, input);
  }
  renderTagSuggest();
  renderAnnMeta();
}
// 右欄標題下方的精簡摘要列：tag chips 與備註預覽，點擊開啟對應視窗
function renderAnnMeta() {
  const tags = annState.tags;
  const note = $('annNote').value.trim();
  // 全域 tag 介面已隱藏（資料仍保留在 annotations.json），摘要列只顯示備註
  let html = '';
  if (note) {
    const oneLine = note.replace(/\s+/g, ' ');
    html += `<button type="button" class="ann-note-peek" data-ann-open="note" title="${esc(note.slice(0, 400))}">${ico('sticky-note', 'ico-xs')}<span>${esc(oneLine.slice(0, 120))}</span></button>`;
  }
  $('annMeta').innerHTML = html;
  $('detailTagCnt').textContent = tags.length ? String(tags.length) : '';
  $('detailNoteCnt').textContent = note ? '•' : '';
  $('noteDialogCount').textContent = note ? `${$('annNote').value.length} 字` : '';
}
function renderTagSuggest() {
  const box = $('tagSuggest');
  const have = new Set(annState.tags.map(t => t.toLowerCase()));
  const list = knownTags.filter(t => !have.has(t.name.toLowerCase())).slice(0, 40);
  box.innerHTML = list.map(t => `<button type="button" class="chip-tag chip-tag-add" data-add-tag="${esc(t.name)}" title="加入 #${esc(t.name)}">#${esc(t.name)}<span class="chip-cnt">${t.n}</span></button>`).join('');
  $('tagSuggestWrap').classList.toggle('hidden', !list.length);
}
function annNodeLabel() {
  const id = annState.id;
  const title = $('annTitle').value.trim();
  if (title) return title;
  const t = id && findTurn(id);
  return t && t.text ? String(t.text).replace(/\s+/g, ' ').slice(0, 80) : '';
}
function openAnnDialog(kind) {
  if (!annState.id) return;
  setDetailMoreOpen(false);
  const dlg = $(kind === 'tag' ? 'tagDialog' : 'noteDialog');
  $(kind === 'tag' ? 'tagDialogNode' : 'noteDialogNode').textContent = annNodeLabel();
  if (kind === 'tag') renderTagSuggest();
  renderAnnMeta();
  if (!dlg.open) dlg.showModal();
  const field = $(kind === 'tag' ? 'annTagInput' : 'annNote');
  setTimeout(() => {
    field.focus();
    if (kind === 'note') field.setSelectionRange(field.value.length, field.value.length);
  }, 0);
}
function queueSave(ms = 600) {
  annState.dirty = true;
  setAnnStateText('編輯中…');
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
    if (annState.id === id) setAnnStateText(d.ann ? `已儲存 · ${fmtTime(d.ann.updatedAt)}` : '已清除');
    loadTags();
    state.groupsEtag = '';
    loadGroups({ force: true });
  } catch (err) {
    annState.dirty = true;
    setAnnStateText('儲存失敗：' + err.message);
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
$('annNote').addEventListener('input', () => { renderAnnMeta(); queueSave(); });
$('annNote').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); $('noteDialog').close(); }
});
$('annTitle').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); $('annTitle').blur(); } });
$('annTagInput').addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter' || e.key === ',' || e.key === '，') { e.preventDefault(); addTagFromInput(); }
  else if (e.key === 'Backspace' && !$('annTagInput').value && annState.tags.length) { annState.tags.pop(); renderAnnTags(); queueSave(0); }
});
$('annTagInput').addEventListener('change', () => { if ($('annTagInput').value.trim()) addTagFromInput(); });
['annTitle', 'annNote'].forEach(k => $(k).addEventListener('blur', () => { if (annState.dirty) saveAnnot(); }));
$('annTags').addEventListener('click', (e) => { if (e.target === $('annTags')) $('annTagInput').focus(); });
$('tagSuggest').addEventListener('click', (e) => {
  const b = e.target.closest('[data-add-tag]');
  if (!b) return;
  $('annTagInput').value = b.dataset.addTag;
  $('annTagInput').focus();
  addTagFromInput();
});
$('annMeta').addEventListener('click', (e) => {
  const b = e.target.closest('[data-ann-open]');
  if (b) openAnnDialog(b.dataset.annOpen);
});
$('detailTagBtn').addEventListener('click', () => openAnnDialog('tag'));
$('detailNoteBtn').addEventListener('click', () => openAnnDialog('note'));
$('tagDialog').addEventListener('close', () => {
  if ($('annTagInput').value.trim()) addTagFromInput();
  if (annState.dirty) saveAnnot();
});
$('noteDialog').addEventListener('close', () => { if (annState.dirty) saveAnnot(); });

// ---------- 右欄「⋯」節點動作選單 ----------
function syncDetailPinBtn() {
  const btn = $('detailPinBtn');
  if (!btn) return;
  const t = state.selected && state.selected !== 'root' ? findTurn(state.selected) : null;
  const canPin = !!(t && t.kind !== 'root' && t.kind !== 'ghost');
  btn.classList.toggle('hidden', !canPin);
  const pinned = !!(t && t.ann && t.ann.pinned);
  btn.setAttribute('aria-pressed', String(pinned));
  btn.classList.toggle('is-on', pinned);
  $('detailPinLbl').textContent = pinned ? '移除書籤' : '加入書籤';
  btn.title = pinned ? '從終端機上方的書籤列移除此節點' : '加入終端機上方的書籤列，之後可一鍵跳回此節點';
}
function detailMoreItems() {
  return [...$('detailMoreMenu').querySelectorAll('button')].filter(b => b.offsetParent !== null);
}
function setDetailMoreOpen(open) {
  const menu = $('detailMoreMenu');
  const btn = $('detailMoreBtn');
  if (!open) {
    if (menu.classList.contains('hidden')) return;
    menu.classList.add('hidden');
    btn.setAttribute('aria-expanded', 'false');
    return;
  }
  syncDetailPinBtn();
  // 危險區分隔線只在「刪除」可見時顯示
  $('detailDangerSep').classList.toggle('hidden', $('detailDeleteTurnBtn').classList.contains('hidden'));
  menu.classList.remove('hidden');
  const r = btn.getBoundingClientRect();
  const mw = menu.offsetWidth || 220;
  const mh = menu.offsetHeight || 200;
  const left = Math.max(8, Math.min(r.right - mw, window.innerWidth - mw - 8));
  let top = r.bottom + 4;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 4);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  btn.setAttribute('aria-expanded', 'true');
  const first = detailMoreItems()[0];
  if (first) first.focus({ preventScroll: true });
}
$('detailMoreBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  setDetailMoreOpen($('detailMoreMenu').classList.contains('hidden'));
});
// 點選任一動作後收合選單（各按鈕自身的 handler 先執行）
$('detailMoreMenu').addEventListener('click', (e) => {
  if (e.target.closest('button')) setDetailMoreOpen(false);
});
$('detailMoreMenu').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault(); e.stopPropagation();
    setDetailMoreOpen(false);
    $('detailMoreBtn').focus();
    return;
  }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
    const items = detailMoreItems();
    if (!items.length) return;
    e.preventDefault();
    const i = items.indexOf(document.activeElement);
    let next = 0;
    if (e.key === 'ArrowDown') next = (i + 1) % items.length;
    else if (e.key === 'ArrowUp') next = (i - 1 + items.length) % items.length;
    else if (e.key === 'End') next = items.length - 1;
    items[next].focus();
  }
});
document.addEventListener('pointerdown', (e) => {
  if ($('detailMoreMenu').classList.contains('hidden')) return;
  if (e.target.closest('#detailMoreMenu, #detailMoreBtn')) return;
  setDetailMoreOpen(false);
});
window.addEventListener('resize', () => setDetailMoreOpen(false));
$('detailBody').addEventListener('scroll', () => setDetailMoreOpen(false), { passive: true });
window.addEventListener('beforeunload', () => { if (annState.dirty) saveAnnot(); });

async function loadTags() {
  let tags = [];
  try { tags = await (await fetch('/api/tags')).json(); } catch { return; }
  knownTags = Array.isArray(tags) ? tags : [];
  $('tagList').innerHTML = knownTags.map(t => `<option value="${esc(t.name)}">`).join('');
  const sel = $('tagFilter'), cur = sel.value;
  sel.innerHTML = '<option value="">Tag：全部</option>' + knownTags.map(t => `<option value="${esc(t.name)}">#${esc(t.name)}（${t.n}）</option>`).join('');
  sel.value = knownTags.some(t => t.name === cur) ? cur : '';
  if (sel.value !== cur) { state.tagFilter = sel.value; renderTree(); }
  syncTagFilterHud();
  if ($('tagDialog').open) renderTagSuggest();
}
function syncTagFilterHud() {
  const v = $('tagFilter').value;
  const wrap = $('tagFilterWrap');
  wrap.classList.toggle('on', !!v);
  wrap.title = v ? `Tag 篩選：#${v}（點一下切換或清除）` : '依 Tag 篩選：只突顯有這個 tag 的節點';
}
$('tagFilter').addEventListener('change', () => { state.tagFilter = $('tagFilter').value; syncTagFilterHud(); renderTree(); });
loadTags();

function closeDetail() {
  setDetailMoreOpen(false);
  if (state.selected) state.lastDetailId = state.selected;
  if (annState.dirty) saveAnnot();
  clearTimeout(detailRefreshTimer);
  detailRefreshTimer = null;
  annState.id = null;
  $('detail').classList.add('hidden');
  state.selected = null;
  $('annot').classList.remove('hidden');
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
$('closeDetail').addEventListener('click', () => {
  if ($('detail').classList.contains('hidden')) reopenDetail();
  else closeDetail();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && e.target.closest && e.target.closest('#annot, #annTitle')) { e.target.blur(); return; }
  // 焦點在終端機或 modal dialog 裡時，不要把 Esc 吃掉（終端機裡的 Claude Code 需要 Esc）
  if (e.key === 'Escape' && !e.target.closest('#termPanel, dialog, .rename-input') && !document.querySelector('dialog[open]')) {
    if (isNarrow() && !$('side').classList.contains('hidden')) setSideOpen(false);
    else closeDetail();
  }
});

// ---------- 左右面板拖拉寬度（桌機模式，窄螢幕自動交由抽屜 CSS 控制） ----------
function makeResizable({ panel, handle, key, def, min, dir }) {
  const clamp = (w) => {
    const otherId = panel === 'side' ? 'detail' : 'side';
    const otherEl = $(otherId);
    const otherW = otherEl.classList.contains('hidden') ? 0 : otherEl.offsetWidth;
    const max = Math.max(min, window.innerWidth - otherW - 380);
    return Math.min(max, Math.max(min, Math.round(w)));
  };
  const set = (w) => {
    if (isNarrow()) { $(panel).style.width = ''; return def; }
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
    start = { x: e.clientX, w: $(panel).offsetWidth };
    h.setPointerCapture(e.pointerId);
    h.classList.add('dragging');
    document.body.classList.add('resizing');
  });
  h.addEventListener('pointermove', (e) => {
    if (!start) return;
    set(start.w + dir * (e.clientX - start.x));
  });
  const end = () => {
    if (!start) return;
    start = null;
    h.classList.remove('dragging');
    document.body.classList.remove('resizing');
    store.set(key, String($(panel).offsetWidth));
  };
  h.addEventListener('pointerup', end);
  h.addEventListener('pointercancel', end);
  h.addEventListener('dblclick', () => {
    if (isNarrow()) return;
    store.set(key, String(set(def)));
  });
}
makeResizable({ panel: 'detail', handle: 'detailResizer', key: 'ct.detailW', def: 440, min: 280, dir: -1 });
makeResizable({ panel: 'side', handle: 'sideResizer', key: 'ct.sideW', def: 280, min: 190, dir: 1 });

window.addEventListener('resize', () => {
  if (!isNarrow()) {
    for (const r of resizers) r.restore();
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
  const fullBtn = e.target.closest('[data-detail-full]');
  if (fullBtn) {
    if (!state.current || !state.selected) return;
    const on = fullBtn.dataset.detailFull === '1';
    fullDetailFor = on ? `${state.current.key}|${state.selected}` : null;
    detailSig = '';
    fullBtn.disabled = true;
    if (on) { const lbl = fullBtn.querySelector('span'); if (lbl) lbl.textContent = '載入全文中…'; }
    await loadDetail(state.selected, false);
    return;
  }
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
  const artSaveSkill = e.target.closest('[data-art-save-skill]');
  if (artSaveSkill) {
    openSkillSaveMenu(artSaveSkill, artSaveSkill.dataset.artSaveSkill);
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
  const sumPaste = e.target.closest('[data-sum-paste]');
  if (sumPaste) {
    const t = findTurn(sumPaste.dataset.sumPaste);
    if (t) pasteToTerminalOrCopy(formatSummaryPromptClient(t), 'AI 摘要');
    return;
  }
  const loadPaste = e.target.closest('[data-load-paste]');
  if (loadPaste) {
    const tid = loadPaste.dataset.loadPaste;
    (async () => {
      const text = await buildLoadedPrompt(tid);
      const ok = await confirmLongPaste(text, `「${turnDisplayTitle(tid, '節點').slice(0, 24)}」已載入的摘要與結論`);
      if (ok) pasteToTerminalOrCopy(ok, '已載入的內容');
    })();
    return;
  }
  const agyLink = e.target.closest('[data-agy-link]');
  if (agyLink) {
    setAgySkillLink(agyLink.dataset.agyLink === '1');
    return;
  }
  const skillUnlink = e.target.closest('[data-skill-unlink]');
  if (skillUnlink) {
    setSkillLink(skillUnlink.dataset.skillUnlink, skillUnlink.dataset.skillTarget, { unlink: true });
    return;
  }
  const skillPaste = e.target.closest('[data-skill-paste]');
  if (skillPaste) {
    (async () => {
      const text = await buildSkillPrompt(skillsOfTurn(findTurn(skillPaste.dataset.skillPaste)));
      if (text) pasteToTerminalOrCopy(text, '技能');
    })();
    return;
  }
  const loadUnlink = e.target.closest('[data-load-unlink]');
  if (loadUnlink) {
    setLoadLink(loadUnlink.dataset.loadUnlink, loadUnlink.dataset.loadTarget, { unlink: true });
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

// ---------- AI 整理摘要節點：貼入終端機、拖曳 Path「載入」到其他節點、整理選項選單 ----------
async function pasteToTerminalOrCopy(mdText, label = 'AI 摘要') {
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
    toast('找不到開啟中的終端機，請先按「接續」開啟終端機', 3500);
  }
}

function summaryLinksOf(sumId) {
  const t = findTurn(sumId);
  return (t && Array.isArray(t.summaryLinks)) ? t.summaryLinks : [];
}

// 回傳已載入到某對話節點的摘要節點 id 清單
function loadedSummariesFor(turnId) {
  if (!state.tree || !turnId) return [];
  return computeSummaryLoadMap(state.tree).get(turnId) || [];
}

function formatSummaryPromptClient(t) {
  if (!t || t.kind !== 'summary') return '';
  const src = t.parent ? turnDisplayTitle(t.parent, '').slice(0, 48) : '';
  const lines = [`【參考摘要】${t.text || 'AI 摘要'}${src ? `（來源：${src}）` : ''}`];
  for (const it of (t.summaryItems || [])) {
    lines.push(`- ${it.label}${it.detail ? `：${it.detail}` : ''}`);
  }
  return lines.join('\n');
}

// 一般對話節點的回覆原文（精簡版被截斷時改抓全文）
async function fetchTurnReplyText(turnId) {
  if (!state.current || !turnId) return '';
  const base = groupUrl('turn') + `?id=${encodeURIComponent(turnId)}`;
  let r = await fetch(base);
  if (!r.ok) throw new Error('讀取節點內容失敗');
  let d = await r.json();
  if (d && d.truncated) {
    const r2 = await fetch(base + '&full=1');
    if (r2.ok) d = await r2.json();
  }
  return (Array.isArray(d && d.items) ? d.items : [])
    .filter(it => it && it.t === 'text' && it.text && it.text.trim())
    .map(it => it.text.trim())
    .join('\n\n');
}

// 單一載入來源要貼入的文字：AI 摘要用重點條列，一般節點用該回合 Claude 回覆原文
async function formatLoadSourceText(srcId) {
  const t = findTurn(srcId);
  if (!t) return '';
  if (t.kind === 'summary') return formatSummaryPromptClient(t);
  const reply = await fetchTurnReplyText(srcId);
  if (!reply) return '';
  const title = turnDisplayTitle(srcId, '').slice(0, 60);
  return `【參考結論】${title}\n${reply}`;
}

async function buildLoadedPrompt(turnId) {
  const ids = loadedSummariesFor(turnId);
  const blocks = (await Promise.all(ids.map(id => formatLoadSourceText(id).catch(() => '')))).filter(Boolean);
  if (!blocks.length) return '';
  return `以下是先前整理好的重點與結論，請作為接下來對話的背景脈絡：\n\n${blocks.join('\n\n')}`;
}

// 超過門檻的內容先開預覽視窗讓使用者確認或刪改；回傳最終文字，取消則回傳 null
const PASTE_PREVIEW_CHARS = 4000;
function confirmLongPaste(text, info = '') {
  const s = String(text || '');
  if (!s.trim() || s.length <= PASTE_PREVIEW_CHARS) return Promise.resolve(s.trim() ? s : null);
  const dlg = $('pastePreviewDialog');
  const ta = $('pastePreviewText');
  ta.value = s;
  $('pastePreviewInfo').textContent = info;
  const syncCount = () => { $('pastePreviewCount').textContent = `${ta.value.length.toLocaleString()} 字（超過 ${PASTE_PREVIEW_CHARS.toLocaleString()} 字，貼入前請確認）`; };
  syncCount();
  ta.oninput = syncCount;
  dlg.returnValue = '';
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => {
      ta.oninput = null;
      resolve(dlg.returnValue === 'ok' && ta.value.trim() ? ta.value : null);
    }, { once: true });
    dlg.showModal();
    ta.focus();
    ta.setSelectionRange(0, 0);
    ta.scrollTop = 0;
  });
}

// 載入連結的統一入口：來源是 AI 摘要走摘要連結，其餘走結論連結
function setLoadLink(srcId, targetTurnId, opts = {}) {
  const t = findTurn(srcId);
  if ((t && t.kind === 'summary') || String(srcId || '').startsWith('sum-')) return setSummaryLink(srcId, targetTurnId, opts);
  return setConclusionLink(srcId, targetTurnId, opts);
}

async function setConclusionLink(srcId, targetTurnId, { unlink = false } = {}) {
  if (!state.current || !srcId || !targetTurnId) return false;
  const title = turnDisplayTitle(targetTurnId, '節點').slice(0, 24);
  try {
    const res = await post(groupUrl('conclusion'), unlink ? { turnId: srcId, unlink: targetTurnId } : { turnId: srcId, link: targetTurnId });
    const cur = findTurn(srcId);
    if (cur && res && res.ann) cur.ann = res.ann;
    state.lastTreeVisualSig = '';
    renderTree();
    refreshDetailIfLive();
    if (unlink) {
      toast(`已解除「${title}」的結論載入`, 2200);
    } else if (res && res.changed === false) {
      toast('這個結論已載入此節點', 2000);
    } else {
      const activeId = state.tree ? resolveTermActiveNodeId(state.tree) : null;
      if (activeId === targetTurnId && state.activeTerm && state.activeTerm.alive) {
        const text = await formatLoadSourceText(srcId);
        const ok = await confirmLongPaste(text, `結論「${turnDisplayTitle(srcId, '節點').slice(0, 24)}」`);
        if (ok) await pasteToTerminalOrCopy(ok, '結論');
      } else {
        toast(`已將結論載入「${title}」：在該節點接續或開新分支時會自動貼入終端機`, 3400);
      }
    }
    return true;
  } catch (err) {
    toast((unlink ? '解除載入失敗：' : '載入結論失敗：') + err.message, 3500);
    return false;
  }
}

// ---------- 結論抽屜（畫布頂部）：主動丟進來的倉庫，從卡片拉 Path 到畫布上的對話節點 ----------
function conclusionTurns() {
  const tree = state.tree;
  if (!tree || !Array.isArray(tree.turns)) return [];
  return tree.turns
    .filter(t => t.ann && t.ann.concl && (isConvTurn(t) || (t.kind === 'summary' && t.summaryStatus !== 'generating' && t.summaryStatus !== 'error')))
    .sort((a, b) => String(a.ann.concl.at || '').localeCompare(String(b.ann.concl.at || '')));
}
function conclLinksOf(t) {
  if (!t) return [];
  const raw = t.kind === 'summary' ? (t.summaryLinks || []) : ((t.ann && t.ann.concl && t.ann.concl.links) || []);
  return raw.filter(id => !!findTurn(id));
}

const CONCL_OPEN_KEY = 'sm.conclDrawerOpen';
const DRAWER_TAB_KEY = 'sm.drawerTab';
let conclOpen = true;
let drawerTab = 'concl'; // 'concl'＝結論、'skill'＝技能（共用同一個抽屜與輪播）
const CONCL_PER_VIEW = 3; // 結論列一次顯示的卡片數
try { conclOpen = localStorage.getItem(CONCL_OPEN_KEY) !== '0'; } catch { /* 預設展開 */ }
try { if (localStorage.getItem(DRAWER_TAB_KEY) === 'skill') drawerTab = 'skill'; } catch { /* 預設結論 */ }
function setConclDrawerOpen(open) {
  conclOpen = !!open;
  try { localStorage.setItem(CONCL_OPEN_KEY, conclOpen ? '1' : '0'); } catch { /* 忽略 */ }
  $('conclDrawer').classList.toggle('open', conclOpen);
  $('conclToggle').setAttribute('aria-expanded', String(conclOpen && drawerTab === 'concl'));
  $('skillToggle').setAttribute('aria-expanded', String(conclOpen && drawerTab === 'skill'));
}
// 點目前的頁籤＝收合／展開；點另一個頁籤＝切換並展開
function onDrawerTabClick(tab) {
  if (tab === drawerTab) {
    setConclDrawerOpen(!conclOpen);
  } else {
    drawerTab = tab;
    try { localStorage.setItem(DRAWER_TAB_KEY, tab); } catch { /* 忽略 */ }
    conclIdx = 0;
    setConclDrawerOpen(true);
  }
  if (drawerTab === 'skill') loadSkills();
  lastConclSig = null;
  renderConclDrawer();
}

// ---------- 技能（Claude Code Skill）：唯讀列出 ~/.claude/skills，拉 Path 套用到對話節點 ----------
const skillState = { list: [], byName: new Map(), loaded: false, loading: null, at: 0, dir: '', agy: null };
async function loadSkills({ force = false } = {}) {
  if (skillState.loading) return skillState.loading;
  if (!force && skillState.loaded && Date.now() - skillState.at < 5000) return skillState.list;
  skillState.loading = (async () => {
    try {
      const r = await fetch('/api/skills', { cache: 'no-store' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      skillState.list = Array.isArray(d.skills) ? d.skills : [];
      skillState.byName = new Map(skillState.list.map(s => [s.name, s]));
      skillState.dir = d.dir || '';
      skillState.agy = d.agy || null;
      skillState.loaded = true;
      skillState.at = Date.now();
    } catch { /* 讀不到就維持舊清單 */ }
    skillState.loading = null;
    lastConclSig = null;
    renderConclDrawer();
    return skillState.list;
  })();
  return skillState.loading;
}
function skillsOfTurn(t) {
  return (t && t.ann && Array.isArray(t.ann.skills)) ? t.ann.skills : [];
}
function skillUsageCount(name) {
  if (!state.tree) return 0;
  return state.tree.turns.reduce((n, t) => n + (skillsOfTurn(t).includes(name) ? 1 : 0), 0);
}
// 這個對話中實際載入過此技能的回合數（從對話紀錄偵測）
function skillUsedCount(name) {
  if (!state.tree) return 0;
  return state.tree.turns.reduce((n, t) => n + (Array.isArray(t.skillsUsed) && t.skillsUsed.includes(name) ? 1 : 0), 0);
}
const SKILL_MAX_PER_NODE = 6; // Claude Code 一則訊息開頭最多連續載入 6 個技能

async function setSkillLink(name, turnId, { unlink = false } = {}) {
  if (!state.current || !name || !turnId) return false;
  const title = turnDisplayTitle(turnId, '節點').slice(0, 24);
  try {
    const res = await post(groupUrl('skill'), { turnId, skill: name, unlink });
    const cur = findTurn(turnId);
    if (cur && res) cur.ann = res.ann;
    state.lastTreeVisualSig = '';
    lastConclSig = null;
    renderTree();
    refreshDetailIfLive();
    if (unlink) {
      toast(`已從「${title}」移除技能 /${name}`, 2200);
    } else if (res && res.changed === false) {
      toast('這個節點已套用此技能', 2000);
    } else {
      const activeId = state.tree ? resolveTermActiveNodeId(state.tree) : null;
      if (activeId === turnId && state.activeTerm && state.activeTerm.alive) {
        // 該節點的終端機已開著：直接貼入（Claude 的 /技能 只在訊息開頭才生效，請確認輸入列原本是空的）
        const text = await buildSkillPrompt([name]);
        if (text) await pasteToTerminalOrCopy(text, '技能');
      } else {
        toast(`已把 /${name} 套用到「${title}」：在該節點接續或開新分支時會自動帶入`, 3400);
      }
    }
    return true;
  } catch (err) {
    toast((unlink ? '移除技能失敗：' : '套用技能失敗：') + err.message, 3500);
    return false;
  }
}

// 讓 agy 直接讀取個人技能資料夾（修改 agy 的 skills.json，確認後才寫入並先備份）
async function setAgySkillLink(on) {
  await loadSkills({ force: true });
  const info = skillState.agy || {};
  const msg = on
    ? `要讓 Antigravity 直接讀取你的個人技能嗎？

會在 ${info.file || '~/.gemini/config/skills.json'} 新增一筆設定，指向：
${info.target || skillState.dir}

寫入前會先備份原檔；之後可隨時解除。`
    : `要解除 Antigravity 讀取個人技能嗎？

會從 ${info.file || 'skills.json'} 移除指向 ${info.target || skillState.dir} 的設定（先備份原檔），其他設定不變。`;
  if (!window.confirm(msg)) return;
  try {
    const r = await post('/api/skills/agy-link', { link: on });
    skillState.agy = { available: r.available, linked: r.linked, file: r.file, target: r.target };
    refreshDetailIfLive();
    if (state.selected) { renderedDetail = { id: null, headerSig: '', itemSigs: [] }; loadDetail(state.selected, true); }
    toast(on
      ? `已連結：Antigravity 之後會以名稱載入技能${r.backup ? '（原設定已備份）' : ''}`
      : `已解除連結${r.backup ? '（原設定已備份）' : ''}`, 4200);
  } catch (err) {
    toast('變更 Antigravity 設定失敗：' + err.message, 5200);
  }
}

// 依目前對話的引擎組出要貼入的技能文字（設計見 docs/skills-design.md）
// - Claude：「/a /b 」排在訊息最前面；context: fork 的技能會中斷後續連續載入，所以排到最後
// - agy：沒有斜線呼叫，嵌入 SKILL.md 本文並以分隔標記包起來
async function buildSkillPrompt(names, { engine } = {}) {
  const list = (names || []).filter(Boolean);
  if (!list.length) return '';
  await loadSkills();
  const src = engine || (state.current && state.current.source) || 'claude';
  const known = list.filter(n => skillState.byName.has(n));
  const missing = list.filter(n => !skillState.byName.has(n));
  if (missing.length) toast(`找不到技能：${missing.map(n => '/' + n).join('、')}（可能已刪除或改名），已略過`, 4200);
  if (!known.length) return '';
  if (src !== 'agy') {
    const forks = known.filter(n => skillState.byName.get(n).fork);
    if (forks.length > 1) toast(`${forks.map(n => '/' + n).join('、')} 都是分支子代理技能，Claude 只會載入第一個`, 4600);
    const ordered = known.filter(n => !skillState.byName.get(n).fork).concat(forks);
    return ordered.map(n => '/' + n).join(' ') + ' ';
  }
  if (skillState.agy && skillState.agy.linked) {
    // 已讓 agy 讀取 ~/.claude/skills：以名稱點名並附上路徑（agy 可依描述載入，也能直接讀檔與附件）
    const sep = skillState.dir.includes('\\') ? '\\' : '/';
    const lines = known.map(n => `- ${n}（${skillState.dir}${sep}${n}${sep}SKILL.md）`);
    const head = known.length > 1
      ? `請依序套用以下 ${known.length} 個技能完成這次的需求；若規則互相衝突，輸出格式以後面的技能為準：`
      : '請套用以下技能完成這次的需求：';
    return `${head}\n${lines.join('\n')}\n\n`;
  }
  const bodies = await Promise.all(known.map(async (n) => {
    try {
      const r = await fetch(`/api/skills/content?name=${encodeURIComponent(n)}`, { cache: 'no-store' });
      return r.ok ? await r.json() : null;
    } catch { return null; }
  }));
  const ok = bodies.filter(Boolean);
  if (ok.some(b => b.hasFiles)) toast('部分技能含附件檔，以文字嵌入時讀不到附件；可在右側詳情的技能區塊「讓 Antigravity 直接讀取技能」', 5200);
  if (!ok.length) return '';
  const blocks = ok.map(b => `===== 技能：${b.name} =====\n${String(b.body || '').trim()}\n===== 技能 ${b.name} 結束 =====`);
  const head = ok.length > 1
    ? `請依序套用以下 ${ok.length} 個技能的做法；若規則互相衝突，輸出格式以後面的技能為準：`
    : '請套用以下技能的做法：';
  return `${head}\n\n${blocks.join('\n\n')}\n\n`;
}

let lastConclSig = null;
function renderConclDrawer() {
  const box = $('conclDrawer');
  if (!box) return;
  box.classList.toggle('hidden', !state.tree);
  if (!state.tree) return;
  const isSkill = drawerTab === 'skill';
  const concls = conclusionTurns();
  const skillsList = skillState.list;
  const colorOf = (id) => {
    const n = state.lastNodes.find(x => x.id === id);
    return n && n.branchColor !== undefined && n.branchColor !== '' ? n.branchColor : '';
  };
  const sig = (state.current ? state.current.key : '') + '|' + drawerTab + '|' + state.selected + '|' + conclOpen + '|' + (state.loadHoverSumId || '') + '|'
    + concls.map(t => `${t.id}:${turnDisplayTitle(t.id, '')}:${conclLinksOf(t).length}:${colorOf(t.id)}`).join('|') + '#'
    + (isSkill ? `${skillState.loaded ? 1 : 0}:` + skillsList.map(s => `${s.name}:${skillUsageCount(s.name)}:${skillUsedCount(s.name)}:${s.mtimeMs}`).join('|') : skillsList.length);
  if (sig === lastConclSig) return;
  lastConclSig = sig;
  box.classList.toggle('open', conclOpen);
  box.classList.toggle('tab-skill', isSkill);
  const items = isSkill ? skillsList : concls;
  box.classList.toggle('is-empty', !items.length);
  $('conclToggle').setAttribute('aria-expanded', String(conclOpen && !isSkill));
  $('skillToggle').setAttribute('aria-expanded', String(conclOpen && isSkill));
  $('conclToggle').classList.toggle('is-active', !isSkill);
  $('skillToggle').classList.toggle('is-active', isSkill);
  const chev = (active) => (active ? ico(conclOpen ? 'chevron-up' : 'chevron-down', 'ico-xs') : '');
  $('conclToggle').innerHTML = `${ico('flag', 'ico-xs')}<span>結論</span><span class="concl-cnt">${concls.length || ''}</span>${chev(!isSkill)}`;
  $('skillToggle').innerHTML = `${ico('zap', 'ico-xs')}<span>技能</span><span class="concl-cnt">${skillState.loaded ? (skillsList.length || '') : ''}</span>${chev(isSkill)}`;
  const overflow = items.length > CONCL_PER_VIEW;
  // 超過一頁（3 張）時，在第一張／最後一張卡上直接標示頭尾（循環時頭尾相接處一目了然）
  const edgeOf = (i) => (overflow ? (i === 0 ? ' is-head' : (i === items.length - 1 ? ' is-tail' : '')) : '');
  const conclCardHtml = (t, i, clone) => {
    const isSum = t.kind === 'summary';
    const title = turnDisplayTitle(t.id, '') || (isSum ? 'AI 摘要' : '（未命名節點）');
    const links = conclLinksOf(t).length;
    const color = colorOf(t.id);
    const style = color !== '' ? ` style="--pin-c:var(--b${color})"` : '';
    const on = state.selected === t.id || state.loadHoverSumId === t.id;
    // 循環用的複本：外觀與互動同原卡，但不進入鍵盤 Tab 順序、對輔助技術隱藏，避免重複朗讀
    const cloneAttr = clone ? ' aria-hidden="true" data-concl-clone="1"' : '';
    const tab = clone ? ' tabindex="-1"' : '';
    // 標題長度由卡片固定寬度＋CSS「…」截斷，完整標題見 title 提示
    return `<div class="concl-card${on ? ' on' : ''}${edgeOf(i)}${clone ? ' is-clone' : ''}" data-concl-id="${esc(t.id)}"${style}${cloneAttr}>
          <button type="button" class="concl-go" data-concl-go="${esc(t.id)}" title="跳至節點：${esc(title)}"${tab}>
            <span class="concl-kind${isSum ? ' is-sum' : ''}" aria-hidden="true">${isSum ? ico('sparkles', 'ico-xs') : '<span class="concl-dot"></span>'}</span>
            <span class="concl-lbl">${esc(title)}</span>
            ${links ? `<span class="concl-links" title="已載入到 ${links} 個節點">${ico('link', 'ico-xs')}${links}</span>` : ''}
          </button>
          <button type="button" class="concl-port" data-concl-port="${esc(t.id)}" title="按住拖曳 Path 到畫布上的對話節點，把這個${isSum ? '摘要' : '結論'}載入該節點" aria-label="拖曳以載入到其他節點"${tab}>${ico('link', 'ico-xs')}</button>
          <button type="button" class="concl-x" data-concl-off="${esc(t.id)}" title="移出結論抽屜" aria-label="移出結論抽屜：${esc(title)}"${tab}>${ico('x', 'ico-xs')}</button>
        </div>`;
  };
  const skillCardHtml = (s, i, clone) => {
    const used = skillUsageCount(s.name);
    const notes = [];
    if (s.fork) notes.push('以分支子代理執行（context: fork），組合時會排在最後');
    if (!s.modelInvocable) notes.push('只能手動呼叫（Claude 不會自動觸發）');
    if (s.hasFiles) notes.push('含附件檔');
    const usedN = skillUsedCount(s.name);
    if (usedN) notes.push(`此對話中實際使用過 ${usedN} 次`);
    if (s.source) notes.push(s.source.groupKey === (state.current && state.current.key) ? '點擊可跳回來源節點' : '由其他對話存成');
    const tip = `/${s.name}${s.argumentHint ? ' ' + s.argumentHint : ''}\n${s.description || '（沒有描述）'}${notes.length ? '\n\n' + notes.join('；') : ''}`;
    const cloneAttr = clone ? ' aria-hidden="true" data-concl-clone="1"' : '';
    const tab = clone ? ' tabindex="-1"' : '';
    return `<div class="concl-card skill-card${edgeOf(i)}${clone ? ' is-clone' : ''}" data-skill-name="${esc(s.name)}"${cloneAttr}>
          <button type="button" class="concl-go" data-skill-info="${esc(s.name)}" title="${esc(tip)}"${tab}>
            <span class="concl-kind is-skill" aria-hidden="true">${ico('zap', 'ico-xs')}</span>
            <span class="concl-lbl">${esc(s.name)}</span>
            ${used ? `<span class="concl-links" title="此對話中已套用到 ${used} 個節點">${ico('link', 'ico-xs')}${used}</span>` : ''}
          </button>
          <button type="button" class="concl-port skill-port" data-skill-port="${esc(s.name)}" title="按住拖曳 Path 到對話節點，接續或開新分支時會以 /${esc(s.name)} 帶入" aria-label="拖曳以把技能 ${esc(s.name)} 套用到對話節點"${tab}>${ico('link', 'ico-xs')}</button>
        </div>`;
  };
  const cardHtml = isSkill ? skillCardHtml : conclCardHtml;
  const emptyHtml = isSkill
    ? `<div class="concl-empty">${skillState.loaded
      ? `在 <code>${esc(skillState.dir || '~/.claude/skills')}</code> 中沒有可用的技能。建立 <code>技能名稱/SKILL.md</code> 後就會出現在這裡`
      : '讀取技能中…'}</div>`
    : `<div class="concl-empty">按節點卡片上的 ${ico('flag', 'ico-xs')}（或按住拖到這裡）就會放進結論抽屜，之後從卡片右側的 ${ico('link', 'ico-xs')} 拉 Path 到其他節點即可載入</div>`;
  // 無縫循環：在最後一張後面接上前 3 張的複本，滑過尾端時畫面自然接回開頭
  const clones = overflow ? items.slice(0, CONCL_PER_VIEW).map((t, i) => cardHtml(t, i, true)).join('') : '';
  $('conclList').innerHTML = items.length
    ? `<div class="concl-track" id="conclTrack">${items.map((t, i) => cardHtml(t, i, false)).join('')}${clones}</div>`
    : emptyHtml;
  if (!$('conclPrev').firstChild) {
    $('conclPrev').innerHTML = ico('chevron-left', 'ico-xs');
    $('conclNext').innerHTML = ico('chevron-right', 'ico-xs');
  }
  conclCount = overflow ? items.length : 0;
  $('conclBody').classList.toggle('has-overflow', overflow);
  conclIdx = overflow ? ((conclIdx % items.length) + items.length) % items.length : 0;
  conclAnimating = false;
  applyConclTrack(false);
}

// 結論列：一次顯示 3 張卡，超過時顯示 ‹ › 箭頭；箭頭與滑鼠滾輪每次移動一張，並無縫循環。
// 以 transform 移動卡片軌道（而非原生捲動），才能在滑過尾端時接續回開頭而不是「跳」回去。
let conclIdx = 0;          // 目前最左邊那張卡的索引（0..n，n 代表停在第一張的複本上）
let conclCount = 0;        // 真實卡片數（未溢出時為 0，代表不需輪播）
let conclAnimating = false;
function conclStepPx() {
  const track = $('conclTrack');
  const card = track && track.querySelector('.concl-card');
  if (!card) return 0;
  return card.offsetWidth + (parseFloat(getComputedStyle(track).columnGap) || 0);
}
function applyConclTrack(animate) {
  const track = $('conclTrack');
  if (!track) return;
  track.classList.toggle('no-anim', !animate);
  track.style.transform = `translateX(${-conclIdx * conclStepPx()}px)`;
  if (!animate) void track.offsetWidth; // 立即套用，下一次移動才會重新帶動畫
}
function conclStep(dir) {
  if (!conclCount || conclAnimating) return;
  const track = $('conclTrack');
  if (!track) return;
  if (dir < 0 && conclIdx === 0) {
    // 往前越過開頭：先瞬間移到外觀完全相同的「複本開頭」位置，再往前滑一張到最後一張
    conclIdx = conclCount;
    applyConclTrack(false);
  }
  conclIdx += dir > 0 ? 1 : -1;
  conclAnimating = true;
  applyConclTrack(true);
  let timer = null;
  const done = (e) => {
    if (e && (e.target !== track || e.propertyName !== 'transform')) return; // 忽略卡片內按鈕等子元素冒泡上來的 transitionend
    track.removeEventListener('transitionend', done);
    clearTimeout(timer);
    conclAnimating = false;
    if (conclIdx >= conclCount) { conclIdx = 0; applyConclTrack(false); } // 停在複本開頭 → 瞬間換回真正的開頭（畫面不變）
  };
  if (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches) { done(); return; }
  timer = setTimeout(done, 600);
  track.addEventListener('transitionend', done);
}
// 滑鼠滾輪：各家滾輪每格的 delta 差異很大（一般滾輪約 100、高精度滾輪與觸控板是一連串小值），
// 因此累積到門檻才切換一張；切換後的冷卻期內吞掉慣性滾動，避免輕輕一碰就連跳好幾張。
const CONCL_WHEEL_THRESHOLD = 100; // 累積多少滾動量才切換一張
const CONCL_WHEEL_IDLE_MS = 250;   // 停頓超過這段時間就把累積量歸零
const CONCL_WHEEL_LOCK_MS = 420;   // 切換後至少冷卻這麼久
const CONCL_WHEEL_GESTURE_GAP_MS = 180; // 事件流中斷超過這段時間，才算「新的一次滾動」
const CONCL_WHEEL_LOCK_MAX_MS = 900;    // 持續不斷地滾（含慣性）時，最多每這麼久前進一張
let conclWheelAcc = 0;
let conclWheelLast = 0;
let conclWheelStepAt = -Infinity;
function conclWheel(e) {
  e.preventDefault();
  const now = performance.now();
  let d = Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
  if (e.deltaMode === 1) d *= 16;                                  // 以「行」為單位
  else if (e.deltaMode === 2) d *= $('conclList').clientWidth || 300; // 以「頁」為單位
  const idle = now - conclWheelLast;
  conclWheelLast = now;
  // 冷卻：切換後的同一次滾動（含觸控板慣性）不再觸發，直到停頓或超過上限時間
  const sinceStep = now - conclWheelStepAt;
  if (sinceStep < CONCL_WHEEL_LOCK_MS || (idle < CONCL_WHEEL_GESTURE_GAP_MS && sinceStep < CONCL_WHEEL_LOCK_MAX_MS)) {
    conclWheelAcc = 0;
    return;
  }
  if (idle > CONCL_WHEEL_IDLE_MS || (conclWheelAcc && Math.sign(d) !== Math.sign(conclWheelAcc))) conclWheelAcc = 0;
  conclWheelAcc += d;
  if (Math.abs(conclWheelAcc) < CONCL_WHEEL_THRESHOLD) return;
  conclStep(conclWheelAcc > 0 ? 1 : -1);
  conclWheelAcc = 0;
  conclWheelStepAt = now;
}
$('conclPrev').addEventListener('click', () => conclStep(-1));
$('conclNext').addEventListener('click', () => conclStep(1));
// 抽屜寬度隨左右面板變動時，卡片寬度跟著變，需重算軌道位移
if (window.ResizeObserver) new ResizeObserver(() => applyConclTrack(false)).observe($('conclList'));

async function toggleConclusion(id, force) {
  const t = findTurn(id);
  if (!t || !state.current) return;
  const next = typeof force === 'boolean' ? force : !(t.ann && t.ann.concl);
  const prevAnn = t.ann;
  const lostLinks = !next && t.kind !== 'summary' ? conclLinksOf(t).length : 0;
  const optimistic = { ...(t.ann || { title: '', note: '', tags: [] }) };
  if (next) optimistic.concl = (t.ann && t.ann.concl) || { at: new Date().toISOString(), links: [] };
  else delete optimistic.concl;
  t.ann = optimistic;
  state.lastTreeVisualSig = '';
  renderTree();
  try {
    const d = await post(groupUrl('conclusion'), { turnId: id, on: next });
    const cur = findTurn(id);
    if (cur) cur.ann = d.ann;
    state.lastTreeVisualSig = '';
    if (next && !conclOpen) setConclDrawerOpen(true);
    renderTree();
    toast(next
      ? '已放進結論抽屜：從抽屜卡片右側的連結埠拉 Path 到其他節點即可載入'
      : (lostLinks ? `已移出結論抽屜（${lostLinks} 條載入連線一併移除）` : '已移出結論抽屜'), 2800);
  } catch (err) {
    const cur = findTurn(id);
    if (cur) cur.ann = prevAnn;
    state.lastTreeVisualSig = '';
    renderTree();
    toast('結論抽屜更新失敗：' + err.message, 3500);
  }
}

$('conclToggle').addEventListener('click', () => onDrawerTabClick('concl'));
$('skillToggle').addEventListener('click', () => onDrawerTabClick('skill'));
loadSkills();
$('conclList').addEventListener('click', (e) => {
  const off = e.target.closest('[data-concl-off]');
  if (off) { e.stopPropagation(); toggleConclusion(off.dataset.conclOff, false); return; }
  const info = e.target.closest('[data-skill-info]');
  if (info) {
    const s = skillState.byName.get(info.dataset.skillInfo);
    if (!s) return;
    const src = s.source;
    if (src && state.current && src.groupKey === state.current.key && findTurn(src.turnId)) {
      jumpToPinned(src.turnId);
      toast(`已跳到 /${s.name} 的來源節點`, 2000);
      return;
    }
    toast(`/${s.name}：${(s.description || '（沒有描述）').slice(0, 160)}${src ? '　· 來源在其他對話' : ''}　· 按住右側連結埠拖到對話節點即可套用`, 5200);
    return;
  }
  const go = e.target.closest('[data-concl-go]');
  if (go) jumpToPinned(go.dataset.conclGo);
});
$('conclList').addEventListener('pointerover', (e) => {
  if (document.body.classList.contains('hud-linking')) return;  // 拖曳中不重繪，避免換掉拖曳來源元素
  const card = e.target.closest('.concl-card[data-concl-id]');
  const id = card ? card.dataset.conclId : null;
  if ((state.loadHoverSumId || null) === id) return;
  state.loadHoverSumId = id;
  renderTree();
});
$('conclList').addEventListener('pointerleave', () => {
  if (!state.loadHoverSumId) return;
  state.loadHoverSumId = null;
  renderTree();
});

function renderSummaryLoadSection(sumId) {
  const links = summaryLinksOf(sumId);
  const chips = links.map(tid => `<span class="load-chip">
      <button type="button" class="detail-diag-chip" data-diag-jump="${esc(tid)}" title="跳至已載入此摘要的節點"><span class="diag-chip-title">${esc(turnDisplayTitle(tid, '節點').slice(0, 40))}</span></button>
      <button type="button" class="load-chip-x" data-load-unlink="${esc(sumId)}" data-load-target="${esc(tid)}" title="解除載入" aria-label="解除載入到此節點">${ico('x', 'ico-xs')}</button>
    </span>`).join('');
  return `<div class="sum-load-sec">
    <div class="sum-load-head">${ico('link', 'ico-xs')}<span>${links.length ? `已載入到 ${links.length} 個節點` : '尚未載入到任何節點'}</span></div>
    ${links.length ? `<div class="detail-diagrams-list">${chips}</div>` : ''}
    <div class="sum-load-hint muted">拖曳畫布上此摘要節點右緣的連結埠到對話節點即可載入；之後在該節點「接續／新分支」時會自動貼入終端機（不自動送出）。</div>
  </div>`;
}

async function setSummaryLink(sumId, targetTurnId, { unlink = false } = {}) {
  const t = findTurn(sumId);
  const parentId = (t && t.parent) || (String(sumId || '').startsWith('sum-') ? String(sumId).slice(4) : '');
  if (!state.current || !parentId || !targetTurnId) return false;
  const title = turnDisplayTitle(targetTurnId, '節點').slice(0, 24);
  try {
    const res = await post(groupUrl('summary'), unlink
      ? { turnId: parentId, unlink: targetTurnId }
      : { turnId: parentId, link: targetTurnId });
    if (t && res && res.summary && Array.isArray(res.summary.links)) {
      t.summaryLinks = res.summary.links.filter(id => !!findTurn(id));
      state.lastTreeVisualSig = '';
      renderTree();
      refreshDetailIfLive();
    }
    if (unlink) {
      toast(`已解除「${title}」的摘要載入`, 2200);
    } else if (res && res.changed === false) {
      toast('這份摘要已載入此節點', 2000);
    } else {
      const activeId = state.tree ? resolveTermActiveNodeId(state.tree) : null;
      if (activeId === targetTurnId && state.activeTerm && state.activeTerm.alive) {
        await pasteToTerminalOrCopy(formatSummaryPromptClient(findTurn(sumId)), 'AI 摘要');
      } else {
        toast(`已將摘要載入「${title}」：在該節點接續或開新分支時會自動貼入終端機`, 3400);
      }
    }
    return true;
  } catch (err) {
    toast((unlink ? '解除載入失敗：' : '載入摘要失敗：') + err.message, 3500);
    return false;
  }
}

// 從節點接續／開分支時，把已載入的摘要貼入新終端機（等 CLI 啟用 bracketed paste 後才貼，避免換行被當成送出）
async function pasteLoadedSummariesOnOpen(turnId, term, { reused = false } = {}) {
  const cnt = loadedSummariesFor(turnId).length;
  const skillNames = skillsOfTurn(findTurn(turnId));
  if ((!cnt && !skillNames.length) || !term || !term.id) return;
  const what = [cnt ? `${cnt} 份摘要／結論` : '', skillNames.length ? `${skillNames.length} 個技能` : ''].filter(Boolean).join('與');
  if (reused) {
    toast(`此節點已載入 ${what}；終端機沿用既有分頁，如需再次帶入請在詳情頁按「貼入終端機」`, 4200);
    return;
  }
  if (!window.TermPanel || typeof window.TermPanel.pasteWhenReady !== 'function') return;
  // 技能一定要排在最前面：Claude 的 /技能 只在訊息開頭才會載入
  const [skillText, built] = await Promise.all([
    buildSkillPrompt(skillNames),
    cnt ? buildLoadedPrompt(turnId) : Promise.resolve(''),
  ]);
  const text = await confirmLongPaste(skillText + built, `「${turnDisplayTitle(turnId, '節點').slice(0, 24)}」已載入的 ${what}`);
  if (!text) return;
  toast(`已載入 ${what}，終端機就緒後會自動貼入…`, 2600);
  const res = await window.TermPanel.pasteWhenReady(term.id, text);
  if (res && res.ok) {
    toast(`已把載入的 ${what} 貼入終端機（尚未送出，確認後按 Enter）`, 3200);
  } else {
    try {
      await navigator.clipboard.writeText(text);
      toast('終端機尚未就緒，已把載入的摘要複製到剪貼簿，可直接貼上', 4200);
    } catch {
      toast('終端機尚未就緒，請稍後在詳情頁按「貼入終端機」', 4200);
    }
  }
}

// ---- AI 整理選項（整理方向、擷取範圍） ----
let digestMenuState = null; // { turnId, scope }

function closeDigestMenu() {
  digestMenuState = null;
  const menu = $('digestMenu');
  if (menu) menu.classList.add('hidden');
}

function syncDigestScopeBtns() {
  const bar = $('digestScopeBar');
  if (!bar || !digestMenuState) return;
  bar.querySelectorAll('[data-extract-scope]').forEach((el) => {
    const on = el.dataset.extractScope === digestMenuState.scope;
    el.classList.toggle('is-active', on);
    el.setAttribute('aria-pressed', String(on));
  });
}

function openDigestMenu(anchorEl, turnId) {
  const menu = $('digestMenu');
  if (!menu || !turnId) return;
  digestMenuState = { turnId, scope: 'branch' };
  const segCount = countBranchSegmentTurns(turnId);
  const scopeBar = $('digestScopeBar');
  scopeBar.classList.toggle('hidden', segCount <= 1);
  const brBtn = scopeBar.querySelector('[data-extract-scope="branch"]');
  if (brBtn) brBtn.textContent = `整條支線 (${segCount} 回合)`;
  syncDigestScopeBtns();
  const sumTurn = findTurn(`sum-${turnId}`);
  $('digestPrompt').value = (sumTurn && sumTurn.customPrompt) || '';
  menu.classList.remove('hidden');
  const rect = anchorEl ? anchorEl.getBoundingClientRect() : { left: 16, bottom: 60, right: 200, top: 20 };
  const mw = menu.offsetWidth || 260;
  const mh = menu.offsetHeight || 180;
  let left = rect.left;
  if (left + mw > window.innerWidth - 10) left = Math.max(10, rect.right - mw);
  left = Math.max(10, Math.min(left, window.innerWidth - mw - 10));
  let top = rect.bottom + 6;
  if (top + mh > window.innerHeight - 10) top = Math.max(10, rect.top - mh - 6);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  setTimeout(() => $('digestPrompt').focus(), 0);
}

function runDigestFromMenu() {
  if (!digestMenuState) return;
  const { turnId, scope } = digestMenuState;
  const customPrompt = $('digestPrompt').value.trim();
  closeDigestMenu();
  triggerSummary(turnId, { customPrompt, scope });
}

$('digestScopeBar').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-extract-scope]');
  if (!btn || !digestMenuState) return;
  digestMenuState.scope = btn.dataset.extractScope === 'turn' ? 'turn' : 'branch';
  syncDigestScopeBtns();
});
$('digestRunBtn').addEventListener('click', runDigestFromMenu);
$('digestCancelBtn').addEventListener('click', closeDigestMenu);
$('digestPrompt').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); closeDigestMenu(); return; }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    runDigestFromMenu();
  }
});
document.addEventListener('mousedown', (e) => {
  if (!digestMenuState) return;
  if (e.target.closest('#digestMenu, [data-act="digest-pick"], #detailMemPickBtn')) return;
  closeDigestMenu();
});
window.addEventListener('resize', closeDigestMenu);

// ---------- 存成技能（第二階段）：小選單輸入一句說明 → AI 起草 → 確認畫面 → 寫入 SKILL.md ----------
let skillSaveState = null; // { turnId, scope }
let skillDraftReq = 0;     // 起草請求序號：取消或重開後，忽略較早請求的結果
let skillDraftCtx = null;  // 目前確認畫面對應的 { turnId, scope, updateName }

// 從產出物進入時：回到產生它的回合，再沿著沒有分岔的後續回合往下（與伺服器 skillBranchContext 一致）
function skillBaseTurnId(id) {
  const t = findTurn(id);
  if (!(t && t.kind === 'artifact' && t.parent) || !state.tree) return id;
  let cur = t.parent;
  for (let i = 0; i < 30; i++) {
    const kids = state.tree.turns.filter(x => isConvTurn(x) && x.parent === cur);
    if (kids.length !== 1) break;
    cur = kids[0].id;
  }
  return cur;
}
function closeSkillSaveMenu() {
  skillSaveState = null;
  $('skillSaveMenu').classList.add('hidden');
}
function syncSkillScopeBtns() {
  $('skillScopeBar').querySelectorAll('[data-skill-scope]').forEach((el) => {
    const on = !!skillSaveState && el.dataset.skillScope === skillSaveState.scope;
    el.classList.toggle('is-active', on);
    el.setAttribute('aria-pressed', String(on));
  });
}
function openSkillSaveMenu(anchorEl, turnId) {
  const menu = $('skillSaveMenu');
  if (!turnId || !state.current) return;
  closeDigestMenu();
  skillSaveState = { turnId, scope: 'branch' };
  const segCount = countBranchSegmentTurns(skillBaseTurnId(turnId));
  $('skillScopeBar').classList.toggle('hidden', segCount <= 1);
  const brBtn = $('skillScopeBar').querySelector('[data-skill-scope="branch"]');
  if (brBtn) brBtn.textContent = `整條支線 (${segCount} 回合)`;
  syncSkillScopeBtns();
  const sel = $('skillTarget');
  sel.innerHTML = '<option value="">建立新技能</option>' + skillState.list
    .map(s => `<option value="${esc(s.name)}">更新 /${esc(s.name)}</option>`).join('');
  sel.value = '';
  loadSkills().then(() => {
    if (!skillSaveState || sel.value) return;
    sel.innerHTML = '<option value="">建立新技能</option>' + skillState.list
      .map(s => `<option value="${esc(s.name)}">更新 /${esc(s.name)}</option>`).join('');
  });
  const t = findTurn(turnId);
  $('skillHint').value = '';
  $('skillHint').placeholder = (t && t.kind === 'artifact')
    ? `例如：保存「${turnDisplayTitle(turnId, '這份文件').slice(0, 16)}」的版面與樣式，內容每次不同`
    : '例如：保存信件的版面與樣式，內容每次不同／保存「只講進度、不分析細節」的做法';
  menu.classList.remove('hidden');
  const rect = anchorEl ? anchorEl.getBoundingClientRect() : { left: 16, bottom: 60, right: 200, top: 20 };
  const mw = menu.offsetWidth || 280;
  const mh = menu.offsetHeight || 200;
  let left = Math.max(10, Math.min(rect.left, window.innerWidth - mw - 10));
  if (rect.left + mw > window.innerWidth - 10) left = Math.max(10, rect.right - mw);
  let top = rect.bottom + 6;
  if (top + mh > window.innerHeight - 10) top = Math.max(10, rect.top - mh - 6);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  setTimeout(() => $('skillHint').focus(), 0);
}

function setSkillDraftBusy(text) {
  $('skillDraftLoading').classList.toggle('hidden', !text);
  if (text) $('skillDraftLoadingText').textContent = text;
  $('skillDraftFields').classList.toggle('hidden', !!text);
  $('skillDraftSave').disabled = !!text;
}
function showSkillDraftError(msg) {
  const el = $('skillDraftError');
  el.textContent = msg || '';
  el.classList.toggle('hidden', !msg);
}

async function runSkillDraft() {
  if (!skillSaveState || !state.current) return;
  const { turnId, scope } = skillSaveState;
  const hint = $('skillHint').value.trim();
  const updateName = $('skillTarget').value || '';
  closeSkillSaveMenu();
  const req = ++skillDraftReq;
  skillDraftCtx = { turnId, scope, updateName };
  const dlg = $('skillDraftDialog');
  showSkillDraftError('');
  $('skillDraftMeta').textContent = '';
  $('skillDraftTitle').querySelector('span').textContent = updateName ? `更新技能 /${updateName}` : '存成技能';
  setSkillDraftBusy(updateName
    ? `AI 正在比對既有的 /${updateName} 與這段對話，起草修訂版…（約 30～90 秒）`
    : 'AI 正在閱讀對話並起草技能…（Sonnet 約需 30～90 秒，可以先做別的事）');
  if (!dlg.open) dlg.showModal();
  try {
    const d = await post(groupUrl('skill-draft'), { turnId, scope, hint, updateName });
    if (req !== skillDraftReq || !dlg.open) return; // 已取消或重新起草
    fillSkillDraft(d);
  } catch (err) {
    if (req !== skillDraftReq || !dlg.open) return;
    setSkillDraftBusy('');
    $('skillDraftFields').classList.add('hidden');
    $('skillDraftLoading').classList.remove('hidden');
    $('skillDraftLoadingText').textContent = '起草失敗：' + err.message;
    $('skillDraftSave').disabled = true;
  }
}

function fillSkillDraft(d) {
  const dr = d.draft || {};
  const upd = d.update || null;
  skillDraftCtx = { turnId: d.turnId || (skillDraftCtx && skillDraftCtx.turnId), scope: (skillDraftCtx && skillDraftCtx.scope) || 'branch', updateName: upd ? upd.name : '' };
  $('skillName').readOnly = !!upd;
  $('skillChangesBox').classList.toggle('hidden', !(upd && dr.changes));
  $('skillChanges').textContent = (upd && dr.changes) || '';
  $('skillLocBox').classList.toggle('hidden', !!upd);
  $('skillDraftSave').textContent = upd ? '更新技能' : '儲存技能';
  $('skillName').value = dr.name || '';
  $('skillDesc').value = dr.description || '';
  $('skillArgHint').value = dr.argumentHint || '';
  $('skillBody').value = dr.body || '';
  $('skillManualOnly').checked = !!(upd && upd.manualOnly);
  const samples = Array.isArray(d.samples) ? d.samples : [];
  const rows = samples.map(s => `<label class="skill-opt skill-sample"><input type="checkbox" data-skill-sample="${esc(s.id)}"${s.checked ? ' checked' : ''}>
      <span class="art-badge ${s.type === 'html' ? 'html' : 'md'}">${s.type === 'html' ? 'HTML' : 'MD'}</span>
      <span class="skill-sample-name" title="${esc(s.displayPath || '')}">${esc(s.title || s.displayPath || s.as)}</span>
      <code>examples/${esc(s.as)}</code></label>`);
  if (d.replyAvailable) {
    rows.push(`<label class="skill-opt skill-sample"><input type="checkbox" id="skillIncludeReply"${samples.length ? '' : ' checked'}>
      <span>把這個回合的 AI 回覆存成樣本</span><code>examples/sample-output.md</code></label>`);
  }
  $('skillSamples').innerHTML = rows.join('');
  $('skillSamplesBox').classList.toggle('hidden', !rows.length);
  const loc = d.locations || {};
  $('skillLocPersonal').textContent = loc.personal || '~/.claude/skills';
  $('skillLocProject').textContent = loc.project || '';
  $('skillLocProjectWrap').classList.toggle('hidden', !loc.project);
  document.querySelector('input[name="skillLoc"][value="personal"]').checked = true;
  $('skillDraftMeta').textContent = `由 ${d.model === 'agy' ? 'Antigravity' : (d.model || 'AI')} 起草 · 讀取 ${d.turnCount || 1} 個回合 · ${upd ? '更新前會先備份原檔' : '確認後才會寫入'}`;
  setSkillDraftBusy('');
  showSkillDraftError('');
  (upd ? $('skillBody') : $('skillName')).focus();
}

async function saveSkillDraft() {
  if (!skillDraftCtx || !state.current) return;
  const name = $('skillName').value.trim().replace(/^\//, '');
  if (!/^[a-z0-9][a-z0-9-]{1,47}$/.test(name)) { showSkillDraftError('名稱只能使用英文小寫、數字與連字號（2～48 字元）'); $('skillName').focus(); return; }
  if (!$('skillDesc').value.trim()) { showSkillDraftError('請填寫描述：Claude 依描述判斷何時使用這個技能'); $('skillDesc').focus(); return; }
  if (!$('skillBody').value.trim()) { showSkillDraftError('SKILL.md 本文不可為空'); $('skillBody').focus(); return; }
  const location = (document.querySelector('input[name="skillLoc"]:checked') || {}).value || 'personal';
  const sampleIds = [...$('skillSamples').querySelectorAll('[data-skill-sample]')].filter(el => el.checked).map(el => el.dataset.skillSample);
  const includeReply = !!($('skillIncludeReply') && $('skillIncludeReply').checked);
  $('skillDraftSave').disabled = true;
  showSkillDraftError('');
  try {
    const isUpdate = !!skillDraftCtx.updateName;
    const r = await post(groupUrl(isUpdate ? 'skill-update' : 'skill-create'), {
      turnId: skillDraftCtx.turnId, scope: skillDraftCtx.scope, updateName: skillDraftCtx.updateName || '',
      name, description: $('skillDesc').value, argumentHint: $('skillArgHint').value,
      body: $('skillBody').value, manualOnly: $('skillManualOnly').checked,
      sampleIds, includeReply, location,
    });
    $('skillDraftDialog').close();
    skillDraftCtx = null;
    if (r.updated) {
      await loadSkills({ force: true });
      toast(`已更新 /${name}${(r.files || []).length > 1 ? `，新增 ${(r.files || []).length - 1} 個樣本檔` : ''}。原版本已備份到 ${r.backup || '~/.session-mind/skill-backups'}`, 6000);
      return;
    }
    if (r.location === 'project') {
      toast(`已建立專案技能 /${name}（${(r.files || []).length} 個檔案）。專案技能不會列在技能頁籤，請在終端機直接輸入 /${name}`, 5200);
    } else {
      await loadSkills({ force: true });
      if (drawerTab !== 'skill') onDrawerTabClick('skill');
      else if (!conclOpen) setConclDrawerOpen(true);
      toast(`已建立技能 /${name}（${(r.files || []).length} 個檔案），已出現在技能頁籤，可直接拖到節點套用`, 4600);
    }
  } catch (err) {
    showSkillDraftError(err.message);
    $('skillDraftSave').disabled = false;
  }
}

$('skillScopeBar').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-skill-scope]');
  if (!btn || !skillSaveState) return;
  skillSaveState.scope = btn.dataset.skillScope === 'turn' ? 'turn' : 'branch';
  syncSkillScopeBtns();
});
$('skillSaveRunBtn').addEventListener('click', runSkillDraft);
$('skillSaveCancelBtn').addEventListener('click', closeSkillSaveMenu);
$('skillHint').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); closeSkillSaveMenu(); return; }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); runSkillDraft(); }
});
document.addEventListener('mousedown', (e) => {
  if (!skillSaveState) return;
  if (e.target.closest('#skillSaveMenu, #detailSkillBtn, [data-art-save-skill]')) return;
  closeSkillSaveMenu();
});
window.addEventListener('resize', closeSkillSaveMenu);
$('skillDraftCancel').addEventListener('click', () => { skillDraftReq++; skillDraftCtx = null; $('skillDraftDialog').close(); });
$('skillDraftDialog').addEventListener('cancel', () => { skillDraftReq++; skillDraftCtx = null; });
$('skillDraftSave').addEventListener('click', saveSkillDraft);
$('skillName').addEventListener('input', () => showSkillDraftError(''));
$('detailSkillBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  setDetailMoreOpen(false);
  if (state.selected && state.selected !== 'root') openSkillSaveMenu($('detailMoreBtn'), state.selected);
});

// 滑過摘要節點時強調它的載入連線
$('nodes').addEventListener('pointerover', (e) => {
  const el = e.target.closest('.node.summary.has-loads');
  const next = el ? el.dataset.id : null;
  if (next === (state.loadHoverSumId || null)) return;
  state.loadHoverSumId = next;
  renderTree();
});
$('nodes').addEventListener('pointerleave', () => {
  if (!state.loadHoverSumId) return;
  state.loadHoverSumId = null;
  renderTree();
});

// ---- 從摘要節點的連結埠拖拉 Path，放到對話節點上完成「載入」 ----
(() => {
  const DRAG_THRESHOLD = 4;
  const EDGE = 44; // 拖到畫布邊緣自動平移
  let link = null;
  let overlay = null;

  // 模式：sum＝摘要節點連結埠、card＝結論抽屜卡片連結埠（拖到對話節點＝載入）；grip＝節點上的結論鈕（拖進抽屜＝放入，拖到結論卡＝把該結論載入此節點）
  const SRC_SEL = {
    sum: (id) => `#nodes .sum-link-port[data-link-port="${CSS.escape(id)}"]`,
    card: (id) => `#conclList .concl-port[data-concl-port="${CSS.escape(id)}"]`,
    skill: (name) => `#conclList .skill-port[data-skill-port="${CSS.escape(name)}"]`,
    grip: (id) => `#nodes .node-concl-btn[data-concl-grip="${CSS.escape(id)}"]`,
  };
  const drawerTarget = (hit, srcId) => {
    const drawer = hit.closest('#conclDrawer');
    if (!drawer) return null;
    const src = findTurn(srcId);
    const already = !!(src && src.ann && src.ann.concl);
    return { el: drawer, id: srcId, kind: 'drawer', ok: !already, reason: already ? '已在結論抽屜中' : '' };
  };
  const nodeAt = (x, y) => {
    if (!link) return null;
    const hit = document.elementFromPoint(x, y);
    if (!hit) return null;
    const src = findTurn(link.sumId);
    if (link.mode === 'grip') {
      const card = hit.closest('#conclList .concl-card[data-concl-id]');
      if (card) {
        const cid = card.dataset.conclId;
        const ct = findTurn(cid);
        let ok = Boolean(src && isConvTurn(src));
        let reason = ok ? '' : '只能把結論載入到對話回合節點';
        if (ok && cid === link.sumId) { ok = false; reason = '不能把結論載入到它自己'; }
        if (ok && ct && ct.kind === 'summary' && ct.parent === link.sumId) { ok = false; reason = '不能載入到摘要的來源節點'; }
        return { el: card, id: cid, kind: 'card', ok, reason };
      }
      const dt = drawerTarget(hit, link.sumId);
      if (dt && !dt.ok) dt.reason = '已在結論抽屜中（拖到某張結論卡上，可把那個結論載入這個節點）';
      return dt;
    }
    if (link.mode === 'sum') {
      const dt = drawerTarget(hit, link.sumId);
      if (dt) return dt;
    }
    const el = hit.closest('#nodes .node[data-id]');
    if (!el) return null;
    const turn = findTurn(el.dataset.id);
    if (link.mode === 'skill') {
      // 技能模式：link.sumId 是技能名稱
      let ok = Boolean(turn && isConvTurn(turn) && !/\bghost-/.test(el.className));
      let reason = ok ? '' : '只能把技能套用到對話回合節點';
      const cur = skillsOfTurn(turn);
      if (ok && cur.includes(link.sumId)) { ok = false; reason = '這個節點已套用此技能'; }
      if (ok && cur.length >= SKILL_MAX_PER_NODE) { ok = false; reason = `每個節點最多套用 ${SKILL_MAX_PER_NODE} 個技能`; }
      return { el, id: el.dataset.id, kind: 'node', ok, reason };
    }
    let ok = Boolean(turn && isConvTurn(turn) && !/\bghost-/.test(el.className));
    let reason = ok ? '' : '只能載入到對話回合節點';
    if (ok && turn.id === link.sumId) { ok = false; reason = '不能載入到它自己'; }
    if (ok && src && src.kind === 'summary' && src.parent === turn.id) { ok = false; reason = '不能載入到摘要的來源節點'; }
    return { el, id: el.dataset.id, kind: 'node', ok, reason };
  };

  const ensureOverlay = () => {
    if (overlay) return overlay;
    overlay = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    overlay.setAttribute('class', 'hud-link-overlay kind-sum');
    overlay.setAttribute('aria-hidden', 'true');
    overlay.innerHTML = '<path/><circle r="5"/><circle r="5"/><text class="hud-link-tip"></text>';
    document.body.appendChild(overlay);
    return overlay;
  };

  const setTarget = (tgt) => {
    const prev = link.target;
    if (prev && (!tgt || prev.el !== tgt.el)) prev.el.classList.remove('link-drop-target', 'link-drop-invalid');
    link.target = tgt;
    if (tgt) tgt.el.classList.add(tgt.ok ? 'link-drop-target' : 'link-drop-invalid');
  };

  const draw = () => {
    if (!link || !link.active) return;
    const svg = ensureOverlay();
    if (!link.srcEl.isConnected) {
      // 拖曳途中節點可能因串流更新被重繪，重新抓取同一張摘要的連結埠
      const fresh = document.querySelector(SRC_SEL[link.mode](link.sumId));
      if (fresh) {
        fresh.classList.add('is-link-src');
        link.srcEl = fresh;
      }
    }
    const r = link.srcEl.isConnected ? link.srcEl.getBoundingClientRect() : link.srcRect;
    link.srcRect = r;
    const x1 = r.left + r.width / 2;
    const y1 = r.top + r.height / 2;
    const x2 = link.x, y2 = link.y;
    const dx = Math.max(40, Math.abs(x2 - x1) * 0.45) * (x2 >= x1 ? 1 : -1);
    svg.querySelector('path').setAttribute('d', `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx * 0.4},${y2} ${x2},${y2}`);
    const [c1, c2] = svg.querySelectorAll('circle');
    c1.setAttribute('cx', x1); c1.setAttribute('cy', y1);
    c2.setAttribute('cx', x2); c2.setAttribute('cy', y2);
    const tgt = link.target;
    const tip = svg.querySelector('text');
    const tipOk = (t) => {
      if (t.kind === 'drawer') return '放開以放進結論抽屜';
      if (t.kind === 'card') return `放開：把「${turnDisplayTitle(t.id, '結論').slice(0, 16)}」載入這個節點`;
      if (link.mode === 'skill') return `放開以把 /${link.sumId} 套用到「${turnDisplayTitle(t.id, '節點').slice(0, 16)}」`;
      return `放開以載入到「${turnDisplayTitle(t.id, '節點').slice(0, 18)}」`;
    };
    tip.textContent = tgt
      ? (tgt.ok ? tipOk(tgt) : tgt.reason)
      : (link.mode === 'grip' ? '拖到上方結論抽屜（或抽屜裡的某張結論卡）'
        : (link.mode === 'skill' ? `拖到對話節點上套用 /${link.sumId}`
          : (link.mode === 'card' ? '拖到對話節點上載入此結論' : '拖到對話節點上載入此摘要')));
    tip.setAttribute('x', x2 + 12);
    tip.setAttribute('y', y2 - 10);
    svg.classList.toggle('has-target', Boolean(tgt && tgt.ok));
  };

  const autoPan = () => {
    if (!link || !link.active) return;
    const c = elCanvas.getBoundingClientRect();
    let vx = 0, vy = 0;
    // 拖往抽屜時不平移畫布；指標還在抽屜上時也不平移
    const dr = $('conclDrawer').getBoundingClientRect();
    const overDrawer = link.x >= dr.left && link.x <= dr.right && link.y >= dr.top && link.y <= dr.bottom;
    if (link.mode !== 'grip' && !overDrawer && link.x >= c.left && link.x <= c.right && link.y >= c.top && link.y <= c.bottom) {
      if (link.x < c.left + EDGE) vx = (c.left + EDGE - link.x) / EDGE;
      else if (link.x > c.right - EDGE) vx = -(link.x - (c.right - EDGE)) / EDGE;
      if (link.y < c.top + EDGE) vy = (c.top + EDGE - link.y) / EDGE;
      else if (link.y > c.bottom - EDGE) vy = -(link.y - (c.bottom - EDGE)) / EDGE;
    }
    if (vx || vy) {
      state.followLive = false;
      state.view.x += vx * 14;
      state.view.y += vy * 14;
      scheduleView();
      setTarget(nodeAt(link.x, link.y));
      draw();
    }
    link.raf = requestAnimationFrame(autoPan);
  };

  const start = () => {
    link.active = true;
    stopSmoothPan();
    window.getSelection().removeAllRanges();
    document.body.classList.add('hud-linking');
    // 拖曳期間把指標鎖在 body：來源元素若因重繪被換掉，後續 move／up 事件仍會送達
    try { document.body.setPointerCapture(link.pid); } catch { /* 不支援就算了 */ }
    if (link.mode !== 'card' && link.mode !== 'skill') $('conclDrawer').classList.add('drop-ready');
    link.srcEl.classList.add('is-link-src');
    const node = link.srcEl.closest('.node');
    if (node) node.classList.add('is-link-src-node');
    const ov = ensureOverlay();
    ov.setAttribute('class', `hud-link-overlay ${link.mode === 'sum' ? 'kind-sum' : (link.mode === 'skill' ? 'kind-skill' : 'kind-concl')}`);
    ov.style.display = '';
    link.raf = requestAnimationFrame(autoPan);
  };

  const cleanup = () => {
    if (!link) return;
    if (link.raf) cancelAnimationFrame(link.raf);
    if (link.target) link.target.el.classList.remove('link-drop-target', 'link-drop-invalid');
    if (link.srcEl) {
      link.srcEl.classList.remove('is-link-src');
      const node = link.srcEl.closest('.node');
      if (node) node.classList.remove('is-link-src-node');
    }
    document.body.classList.remove('hud-linking');
    try { if (document.body.hasPointerCapture(link.pid)) document.body.releasePointerCapture(link.pid); } catch { /* 忽略 */ }
    $('conclDrawer').classList.remove('drop-ready');
    if (overlay) overlay.style.display = 'none';
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', onCancel, true);
    window.removeEventListener('keydown', onKey, true);
    link = null;
  };

  // 拖拉結束後瀏覽器會在共同祖先上補發 click，攔下以免誤觸畫布或節點的點擊行為
  const swallowNextClick = () => {
    const stop = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
    window.addEventListener('click', stop, { capture: true, once: true });
    setTimeout(() => window.removeEventListener('click', stop, { capture: true }), 0);
  };

  function onMove(e) {
    if (!link || e.pointerId !== link.pid) return;
    link.x = e.clientX; link.y = e.clientY;
    if (!link.active) {
      if (Math.hypot(e.clientX - link.sx, e.clientY - link.sy) < DRAG_THRESHOLD) return;
      if (!state.current || !state.tree) { cleanup(); return; }
      start();
    }
    e.preventDefault();
    setTarget(nodeAt(e.clientX, e.clientY));
    draw();
  }

  function onUp(e) {
    if (!link || e.pointerId !== link.pid) return;
    const { active, target, sumId, mode } = link;
    cleanup();
    swallowNextClick();
    if (!active) {
      if (mode === 'grip') { toggleConclusion(sumId); return; }
      if (mode === 'card') { toast('按住連結埠拖曳到畫布上的對話節點，即可把這個結論載入該節點', 2600); return; }
      if (mode === 'skill') { toast(`按住連結埠拖曳到對話節點，即可套用 /${sumId}`, 2600); return; }
      // 單擊連結埠：選取摘要節點並提示操作方式
      selectTurn(sumId);
      toast('按住連結埠拖曳到對話節點，即可把這份摘要載入該節點', 2600);
      return;
    }
    if (!target) return;
    if (!target.ok) { toast(target.reason, 2200); return; }
    if (mode === 'skill') { setSkillLink(sumId, target.id); return; }
    if (target.kind === 'drawer') toggleConclusion(sumId, true);
    else if (target.kind === 'card') setLoadLink(target.id, sumId);
    else setLoadLink(sumId, target.id);
  }

  function onCancel(e) { if (link && e.pointerId === link.pid) cleanup(); }
  function onKey(e) {
    if (e.key !== 'Escape' || !link) return;
    e.preventDefault();
    e.stopPropagation();
    const wasActive = link.active;
    cleanup();
    if (wasActive) swallowNextClick();
  }

  const begin = (e, mode, id, el) => {
    e.preventDefault();
    e.stopPropagation();
    link = {
      mode, sumId: id, srcEl: el, srcRect: el.getBoundingClientRect(),
      pid: e.pointerId, sx: e.clientX, sy: e.clientY, x: e.clientX, y: e.clientY,
      active: false, target: null, raf: 0,
    };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    window.addEventListener('keydown', onKey, true);
  };
  $('conclList').addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || link) return;
    const sport = e.target.closest('.skill-port[data-skill-port]');
    if (sport) { begin(e, 'skill', sport.dataset.skillPort, sport); return; }
    const port = e.target.closest('.concl-port[data-concl-port]');
    if (port) begin(e, 'card', port.dataset.conclPort, port);
  });
  elNodes.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || link) return;
    const grip = e.target.closest('.node-concl-btn[data-concl-grip]');
    if (grip) { begin(e, 'grip', grip.dataset.conclGrip, grip); return; }
    const port = e.target.closest('.sum-link-port[data-link-port]');
    if (!port) return;
    e.preventDefault();
    e.stopPropagation();
    link = {
      mode: 'sum', sumId: port.dataset.linkPort, srcEl: port, srcRect: port.getBoundingClientRect(),
      pid: e.pointerId, sx: e.clientX, sy: e.clientY, x: e.clientX, y: e.clientY,
      active: false, target: null, raf: 0,
    };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    window.addEventListener('keydown', onKey, true);
  }, true);
})();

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


// ---------- 啟動 ----------
(async function init() {
  if (isNarrow()) $('side').classList.add('hidden');
  syncDrawerBackdrop();
  setLayout(store.get('ct.layout', 'mindmap'), { fit: false });
  syncOnlyActiveHud();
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
      const prevActive = state.activeTerm;
      state.termLiveGroups = map;
      state.activeTerm = activeMeta || null;
      // 同一個終端機分頁的群組被伺服器改綁（例如在 Claude 內執行 /clear 產生新 session），
      // 若畫布正顯示舊群組，就自動跟著切換到新群組，才能持續抓到新節點
      if (activeMeta && prevActive && prevActive.id === activeMeta.id
          && activeMeta.groupKey && prevActive.groupKey && activeMeta.groupKey !== prevActive.groupKey
          && state.current && state.current.key === prevActive.groupKey) {
        const newKey = activeMeta.groupKey;
        loadGroups({ force: true }).catch(() => {}).then(() => {
          if (!state.current || state.current.key !== prevActive.groupKey) return;
          const g = state.groups.find(x => x.key === newKey)
            || { key: newKey, source: 'claude', title: '新對話', cwd: activeMeta.cwd || '', sessions: activeMeta.sessionId ? [activeMeta.sessionId] : [] };
          openGroup(g, { autoTerm: false });
        });
      }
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
