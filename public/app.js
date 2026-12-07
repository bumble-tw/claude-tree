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

const state = {
  groups: [], current: null, tree: null, es: null, selected: null,
  view: { x: 40, y: 30, k: 1 }, lastCurrentId: null,
  followLive: true, // 有新回合時自動捲過去；手動平移或縮放後暫停，按 ⌖ 或開啟終端機後恢復
  autoSelectLatest: false, // 切換對話後自動載入最新節點的內容（桌機模式）
  tagFilter: '',
  srcFilter: '', // '' | 'claude' | 'agy'
  layout: 'mindmap', // 'mindmap'（橫向心智圖） | 'tree'（直向樹狀）
  collapsed: new Set(), // 摺疊子樹的節點 id
  lastNodes: [],
  renamingKey: null, // 正在左側行內改名的對話群組 key
  pendingNew: null, // 剛開新對話、尚未送出第一則提問前的霧面等待狀態 { termId, engine, cwd }
  pendingTabs: new Map(), // termId -> { termId, engine, cwd }
  lastGroupListSig: '',
  lastTreeVisualSig: '',
};

// ---------- 工具 ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const isNarrow = () => NARROW_MQ.matches;

function ago(ms) {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return '剛剛';
  if (s < 3600) return `${Math.floor(s / 60)} 分鐘前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小時前`;
  return `${Math.floor(s / 86400)} 天前`;
}
const fmtTime = (iso) => iso ? new Date(iso).toLocaleString('zh-TW', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
const shortCwd = (cwd) => (cwd || '').replace(/^[A-Za-z]:\\Users\\[^\\]+/, '~').replace(/^\/Users\/[^/]+/, '~').replace(/\\/g, '/');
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
function md(src) {
  if (window.marked && window.DOMPurify) {
    try { return DOMPurify.sanitize(marked.parse(String(src), { gfm: true, breaks: true })); } catch { /* 改用簡易版 */ }
  }
  return mdLite(src);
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

// ---------- 群組清單（含 Claude / agy 來源篩選） ----------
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

$('srcFilter').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-src]');
  if (b) setSrcFilter(b.dataset.src);
});

async function loadGroups() {
  try { state.groups = await (await fetch('/api/groups')).json(); } catch { return; }
  renderGroupList();
}

function filteredGroups() {
  const q = $('filter').value.trim().toLowerCase();
  return state.groups.filter(g => {
    const src = g.source || 'claude';
    if (state.srcFilter && src !== state.srcFilter) return false;
    if (q && !(g.title + ' ' + g.cwd + ' ' + src).toLowerCase().includes(q)) return false;
    return true;
  });
}

function renderGroupList(force = false) {
  const counts = { '': state.groups.length, claude: 0, agy: 0 };
  for (const g of state.groups) counts[g.source === 'agy' ? 'agy' : 'claude']++;
  for (const el of $('srcFilter').querySelectorAll('[data-cnt]')) {
    const n = counts[el.dataset.cnt] || 0;
    el.textContent = n ? String(n) : '';
  }
  // 正在行內改名時不重繪列表，避免中斷輸入游標
  if (state.renamingKey) return;
  const list = filteredGroups();
  const curKey = state.pendingNew ? '' : (state.current ? state.current.key : '');
  const sig = curKey + '|' + state.srcFilter + '|' + $('filter').value + '|' +
    list.map(g => `${g.key}:${g.source}:${g.title}:${g.sessions.length}:${Math.floor(g.mtime / 60000)}`).join('\n');
  if (!force && sig === state.lastGroupListSig) return;
  state.lastGroupListSig = sig;
  const editIco = ico('pencil', 'ico-xs');
  $('sessList').innerHTML = list.map(g => {
    const src = g.source === 'agy' ? 'agy' : 'claude';
    const srcName = src === 'agy' ? 'Antigravity (agy)' : 'Claude Code';
    const tipParts = [g.title, srcName];
    if (g.cwd) tipParts.push(shortCwd(g.cwd));
    if (g.sessions.length > 1) tipParts.push(`${g.sessions.length} 分支`);
    tipParts.push(ago(g.mtime));
    return `
    <li data-key="${esc(g.key)}" class="${curKey === g.key ? 'sel' : ''}" title="${esc(tipParts.join(' · '))}">
      <div class="row-t">
        <span class="src-dot ${src}" aria-hidden="true"></span>
        <span class="t">${esc(g.title)}</span>
        <button type="button" class="rename-btn" data-rename="${esc(g.key)}" aria-label="重新命名 ${esc(g.title)}" title="重新命名（原生同步）">${editIco}</button>
      </div>
    </li>`;
  }).join('') || '<li class="muted empty-list">沒有符合條件的對話</li>';
}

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
  const renameBtn = e.target.closest('[data-rename]');
  if (renameBtn) {
    e.stopPropagation();
    startRenameGroup(renameBtn.dataset.rename);
    return;
  }
  const li = e.target.closest('li[data-key]');
  const g = li && state.groups.find(x => x.key === li.dataset.key);
  if (!g) return;
  openGroup(g);
  if (isNarrow()) setSideOpen(false);
});
$('sessList').addEventListener('dblclick', (e) => {
  const li = e.target.closest('li[data-key]');
  if (li && !e.target.closest('.rename-input')) {
    e.stopPropagation();
    startRenameGroup(li.dataset.key);
  }
});
$('filter').addEventListener('input', renderGroupList);

function syncHeaderFromCurrent() {
  if (state.tree) {
    $('sessTitle').textContent = state.tree.title;
    const srcName = state.tree.source === 'agy' ? 'Antigravity (agy)' : 'Claude Code';
    const n = state.tree.sessions.length;
    const sub = [srcName, shortCwd(state.tree.cwd || (state.current && state.current.cwd)), n > 1 ? `${n} 個 session` : ''].filter(Boolean).join(' · ');
    $('sessSub').textContent = sub;
  } else if (state.current) {
    $('sessTitle').textContent = state.current.title;
    const initSrc = state.current.source === 'agy' ? 'Antigravity (agy)' : 'Claude Code';
    $('sessSub').textContent = [initSrc, shortCwd(state.current.cwd)].filter(Boolean).join(' · ');
  } else {
    $('sessTitle').textContent = 'Session Mind';
    $('sessSub').textContent = '';
  }
}

function enterPendingNew({ termId, engine, cwd }) {
  const info = { termId, engine: engine === 'agy' ? 'agy' : 'claude', cwd: cwd || '' };
  if (termId) state.pendingTabs.set(termId, info);
  state.pendingNew = info;
  closeDetail();
  const engName = info.engine === 'agy' ? 'Antigravity (agy)' : 'Claude Code';
  $('sessTitle').textContent = '新對話';
  $('sessSub').textContent = [engName, shortCwd(info.cwd)].filter(Boolean).join(' · ');
  $('exportJsonBtn').disabled = true;
  const badge = $('nsoBadge');
  badge.textContent = engName;
  badge.classList.toggle('agy', info.engine === 'agy');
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

function openGroup(g, { autoTerm = true } = {}) {
  if (state.es) state.es.close();
  clearPendingNew({ restoreHeader: false });
  state.current = g;
  $('exportJsonBtn').disabled = false;
  state.tree = null;
  state.selected = null;
  state.lastCurrentId = null;
  state.lastTreeVisualSig = '';
  state.collapsed.clear();
  state.followLive = true;
  state.autoSelectLatest = !isNarrow();
  closeDetail();
  history.replaceState(null, '', '#' + g.key);
  renderGroupList();
  // 只切換到該對話已存在的終端機分頁，不在瀏覽歷史時自動啟動新 CLI 子程序，避免記憶體累積
  if (autoTerm && window.TermPanel) window.TermPanel.focusByGroup(g.key, { focus: false });
  $('sessTitle').textContent = g.title;
  const initSrc = g.source === 'agy' ? 'Antigravity (agy)' : 'Claude Code';
  $('sessSub').textContent = [initSrc, shortCwd(g.cwd)].filter(Boolean).join(' · ');
  const es = new EventSource(groupUrl('stream'));
  state.es = es;
  es.addEventListener('tree', (ev) => {
    state.tree = JSON.parse(ev.data);
    if (!state.pendingNew) syncHeaderFromCurrent();
    renderTree();
    if (state.selected && !state.pendingNew) refreshDetailIfLive();
  });
  es.onopen = () => $('live').classList.add('on');
  es.onerror = () => $('live').classList.remove('on');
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
  for (const n of byId.values()) {
    // 主線對話排在最前面（保持筆直主幹），子代理節點則作為分支並列展開
    n.children.sort((a, b) =>
      ((a.kind === 'subagent') - (b.kind === 'subagent')) ||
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
  const depthX = new Map();
  let curX = 0;
  const maxDepth = nodes.reduce((m, n) => Math.max(m, n.depth), 0);
  for (let d = 0; d <= maxDepth; d++) {
    depthX.set(d, curX);
    const maxW = nodes.filter(n => n.depth === d).reduce((m, n) => Math.max(m, n.w), d === 0 ? ROOT_W : NODE_W);
    curX += maxW + MM_H_GAP;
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

function nodeTypeIcon(kind) {
  if (kind === 'root') return ico('compass', 'ico-sm');
  if (kind === 'command') return ico('terminal', 'ico-xs');
  if (kind === 'compact') return ico('layers', 'ico-xs');
  if (kind === 'subagent') return ico('bot', 'ico-xs');
  return ico('message-square', 'ico-xs');
}

function computeTreeVisualSig(tree, onlyActive, isMM) {
  const collapsedStr = state.collapsed.size ? [...state.collapsed].sort().join(',') : '';
  const head = `${state.layout}|${onlyActive ? 1 : 0}|${state.tagFilter}|${tree.canBranch !== false ? 1 : 0}|${collapsedStr}|${isMM ? 1 : 0}`;
  const parts = [head];
  for (const t of tree.turns) {
    if (onlyActive && !t.active) continue;
    const isRunning = (t.kind === 'subagent' ? !!t.running : t.leaves.some(id => tree.status[id] && tree.status[id].running)) ? 1 : 0;
    const annTitle = t.ann && t.ann.title ? t.ann.title : '';
    const annTags = t.ann && t.ann.tags && t.ann.tags.length ? t.ann.tags.join(',') : '';
    parts.push(`${t.id}\x1f${t.parent || ''}\x1f${t.kind}\x1f${t.active ? 1 : 0}\x1f${t.current ? 1 : 0}\x1f${t.errors ? 1 : 0}\x1f${t.interrupted ? 1 : 0}\x1f${t.tools || 0}\x1f${t.leaves.length}\x1f${isRunning}\x1f${t.subagentStatus || ''}\x1f${t.subagentType || ''}\x1f${annTitle}\x1f${annTags}\x1f${t.text}`);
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

  // Pass 1：極簡只留標題的心智圖／樹狀節點 DOM（詳細內容點開右側面板檢視）
  $('nodes').innerHTML = nodes.map(n => {
    const isSub = n.kind === 'subagent';
    const tagOff = state.tagFilter && !(n.ann && n.ann.tags.some(t => t.toLowerCase() === state.tagFilter.toLowerCase()));
    const isRunning = isSub ? !!n.running : n.leaves.some(id => tree.status[id] && tree.status[id].running);
    const hasErr = !!(n.errors || n.interrupted);
    const cls = [
      'node',
      n.kind,
      n.active ? 'active' : 'dim',
      n.current ? 'current' : '',
      n.ann && n.ann.title ? 'named' : '',
      n.branches > 1 ? 'hub' : '',
      n.isCollapsed ? 'folded' : '',
      hasErr ? 'has-err' : '',
      tagOff ? 'tagoff' : '',
      state.tagFilter && !tagOff ? 'tagon' : '',
      isRunning ? 'running' : '',
      state.selected === n.id ? 'sel' : '',
    ].filter(Boolean).join(' ');

    const ann = n.ann || null;
    const branchPill = n.branches > 1
      ? `<span class="branch-pill" title="此處分岔出 ${n.branches} 條路線">${ico('git-branch', 'ico-xs')}<span>${n.branches}</span></span>`
      : '';

    const isLeaf = n.leaves.length > 0;
    const canBranch = tree.canBranch !== false;
    const acts = (n.kind === 'root' || isSub || (!isLeaf && !canBranch)) ? '' : `<div class="acts">
      ${isLeaf ? `<button type="button" class="act-resume" data-act="resume" title="在下方終端機接續這條分支">${ico('play', 'ico-xs')}<span>接續</span></button>` : ''}
      ${canBranch ? `<button type="button" class="${isLeaf ? '' : 'act-resume'}" data-act="branch" title="從這個節點複製出新分支，並在下方終端機接續">${ico('git-branch', 'ico-xs')}<span>新分支</span></button>` : ''}
    </div>`;

    const collapseBtn = n.children.length > 0 && n.kind !== 'root'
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

    const tipParts = [ann && ann.title ? `${ann.title} — ${n.text.slice(0, 120)}` : n.text.slice(0, 160)];
    if (isSub) tipParts.push(`子代理：${n.subagentType || 'Subagent'}${isRunning ? '（執行中）' : ''}`);
    if (n.ts) tipParts.push(fmtTime(n.ts));
    if (n.tools) tipParts.push(`工具×${n.tools}`);

    const styleAttr = isSub ? '' : ` style="--branch:var(--b${n.branchColor})"`;
    return `<div class="${cls}" data-id="${esc(n.id)}" title="${esc(tipParts.join(' · '))}"${styleAttr}>
      <div class="node-head">
        <span class="node-ico ${n.kind}">${nodeTypeIcon(n.kind)}</span>
        ${titleHtml}
        ${branchPill}
      </div>
      ${subMetaHtml}${acts}${collapseBtn}
    </div>`;
  }).join('');

  // Pass 2：讀取真實尺寸並執行心智圖或樹狀圖排版
  const els = new Map([...$('nodes').children].map(el => [el.dataset.id, el]));
  for (const n of nodes) {
    const el = els.get(n.id);
    n.w = el ? el.offsetWidth : (n.kind === 'root' ? ROOT_W : NODE_W);
    n.h = el ? el.offsetHeight : 68;
  }

  if (isMM) layoutMindmap(root, nodes);
  else layoutTree(root, nodes);

  let maxX = 0, maxY = 0;
  for (const n of nodes) {
    const el = els.get(n.id);
    if (el) {
      el.style.left = n.x + 'px';
      el.style.top = n.y + 'px';
    }
    maxX = Math.max(maxX, n.x + n.w);
    maxY = Math.max(maxY, n.y + n.h);
  }

  // Pass 3：繪製心智圖曲線／樹狀連線與分支連接埠圓點
  const paths = [];
  const ports = [];
  for (const n of nodes) {
    const p = n.parent && byId.get(n.parent);
    if (!p || p.x === undefined) continue;
    const activeEdge = n.active && p.active;
    const isSub = n.kind === 'subagent';
    const edgeColor = isSub ? 'var(--b5)' : `var(--b${n.branchColor})`;
    const edgeCls = [
      activeEdge ? 'edge active' : 'edge dim',
      isSub ? 'subagent-edge' : '',
      (isSub && n.running) ? 'running' : '',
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

    paths.push(`<path class="${edgeCls}" style="--branch:${edgeColor}" d="${d}"/>`);
    ports.push(`<circle class="port ${activeEdge ? 'active' : 'dim'}${isSub ? ' subagent-port' : ''}" style="--branch:${edgeColor}" cx="${px2}" cy="${py2}" r="3.5"/>`);
  }

  const svg = $('edges');
  svg.setAttribute('width', maxX + 80);
  svg.setAttribute('height', maxY + 80);
  svg.innerHTML = paths.join('') + ports.join('');
  state.lastNodes = nodes;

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
  if (act && act.dataset.act === 'resume') { openTerminalAt({ from: id, branch: false }); return; }
  if (act && act.dataset.act === 'branch') { openTerminalAt({ from: id, branch: true }); return; }
  selectTurn(id);
  // 若這個葉節點已經有開啟中的終端機分頁，直接切換過去；不自動啟動新 CLI 子程序
  const turn = state.tree && state.tree.turns.find(t => t.id === id);
  if (turn && turn.leaves && turn.leaves.length > 0 && window.TermPanel) {
    for (const sid of turn.leaves) {
      if (window.TermPanel.focusBySession(sid, { focus: false })) break;
    }
  }
});

$('detailBranchBtn').addEventListener('click', () => {
  if (state.selected && state.selected !== 'root') openTerminalAt({ from: state.selected, branch: true });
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

// ---------- 平移 / 縮放 ----------
function applyView() {
  const { x, y, k } = state.view;
  $('world').style.transform = `translate(${x}px,${y}px) scale(${k})`;
  // 點陣畫布微移同步
  const canvas = $('canvas');
  const grid = Math.max(12, 22 * k);
  canvas.style.backgroundSize = `${grid}px ${grid}px`;
  canvas.style.backgroundPosition = `${x % grid}px ${y % grid}px`;
  $('zoomResetBtn').textContent = `${Math.round(k * 100)}%`;
}

let drag = null, dragMoved = false;
$('canvas').addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || state.pendingNew || e.target.closest('.canvas-hud, .new-session-overlay, button')) return;
  drag = { sx: e.clientX, sy: e.clientY, x: state.view.x, y: state.view.y };
  dragMoved = false;
});
window.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
  if (!dragMoved && Math.hypot(dx, dy) < 4) return;
  dragMoved = true;
  state.followLive = false;
  window.getSelection().removeAllRanges();
  $('canvas').classList.add('drag');
  state.view.x = drag.x + dx; state.view.y = drag.y + dy;
  applyView();
});
window.addEventListener('pointerup', () => {
  drag = null;
  $('canvas').classList.remove('drag');
  setTimeout(() => { dragMoved = false; }, 0);
});
$('canvas').addEventListener('wheel', (e) => {
  if (state.pendingNew) return;
  e.preventDefault();
  state.followLive = false;
  if (e.ctrlKey || e.metaKey) {
    const r = $('canvas').getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    const k0 = state.view.k, k = Math.min(2, Math.max(0.25, k0 * Math.exp(-e.deltaY * 0.0015)));
    state.view.x = mx - (mx - state.view.x) * (k / k0);
    state.view.y = my - (my - state.view.y) * (k / k0);
    state.view.k = k;
  } else {
    state.view.x -= e.shiftKey ? e.deltaY : e.deltaX;
    state.view.y -= e.shiftKey ? 0 : e.deltaY;
  }
  applyView();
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

// ---------- 詳細內容 ----------
let detailSig = '';
function highlightNode(id) {
  state.selected = id;
  document.querySelectorAll('.node.sel').forEach(el => el.classList.remove('sel'));
  const el = document.querySelector(`.node[data-id="${CSS.escape(id)}"]`);
  if (el) el.classList.add('sel');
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
  const turn = state.tree && state.tree.turns.find(x => x.id === id);
  const isSub = !!(turn && turn.kind === 'subagent');
  $('detailBranchBtn').classList.toggle('hidden', id === 'root' || isSub || !canBranch);
  if (ensure && el && !isNarrow()) ensureVisible(el);
  $('detailBody').innerHTML = '<div class="muted">載入中…</div>';
  await loadDetail(id, true);
}

async function loadDetail(id, scrollTop) {
  if (!state.current) return;
  const groupKey = state.current.key;
  const r = await fetch(groupUrl('turn') + `?id=${encodeURIComponent(id)}`);
  if (!r.ok || !state.current || state.current.key !== groupKey || state.selected !== id) return;
  const d = await r.json();
  const sig = id + ':' + d.items.length + ':' + (d.subagentStatus || '');
  if (sig === detailSig && !scrollTop) return;
  detailSig = sig;
  const kindLabel = d.kind === 'subagent'
    ? (d.subagentType ? `子代理 · ${d.subagentType}` : '子代理')
    : ({ prompt: '提問', command: '指令', compact: '壓縮', root: '起點' }[d.kind] || d.kind);
  $('detailKind').innerHTML = `${nodeTypeIcon(d.kind)}<span>${esc(kindLabel)}</span>`;
  fillAnnot(id);
  $('detailTime').textContent = fmtTime(d.ts);
  const parts = [];
  const imgs = (d.images || []).filter(src => /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(src))
    .map(src => `<a href="${src}" target="_blank" rel="noopener noreferrer"><img src="${src}" alt="附加圖片"></a>`).join('');
  if (d.kind !== 'root') parts.push(`<div class="msg user">${esc(d.text)}${imgs ? `<div class="imgs">${imgs}</div>` : ''}</div>`);
  for (const it of d.items) {
    if (it.t === 'user') parts.push(`<div class="msg user">${esc(it.text)}</div>`);
    else if (it.t === 'text') parts.push(`<div class="msg text md">${md(it.raw ? it.text.replace(/\\/g, '\\\\') : it.text)}</div>`);
    else if (it.t === 'note') parts.push(`<div class="msg note">${ico('alert-circle', 'ico-xs')}<span>${esc(it.text)}</span></div>`);
    else if (it.t === 'tool') {
      const err = it.result && it.result.error;
      parts.push(`<details class="tool"><summary>${ico('wrench', 'ico-xs tool-ico')}<b>${esc(it.name)}</b> ${err ? `<span class="err">${ico('alert-circle', 'ico-xs')}</span> ` : ''}<span class="tool-sum">${esc(it.summary)}</span></summary><div>
        <div class="lbl">輸入</div><pre>${esc(it.input)}</pre>
        ${it.result ? `<div class="lbl">結果</div><pre>${esc(it.result.text)}</pre>` : '<div class="lbl">（尚無結果）</div>'}
      </div></details>`);
    }
  }
  if (!d.items.length && d.kind !== 'root') {
    const emptyMsg = d.kind === 'subagent'
      ? (d.subagentStatus === 'running' ? '（子代理正在執行中，步驟會即時更新…）' : '（找不到這個子代理的詳細執行紀錄）')
      : '（這個回合沒有回覆，或還在進行中）';
    parts.push(`<div class="muted">${emptyMsg}</div>`);
  }
  const body = $('detailBody');
  const atBottom = body.scrollTop + body.clientHeight >= body.scrollHeight - 30;
  body.innerHTML = parts.join('');
  if (scrollTop) body.scrollTop = 0;
  else if (atBottom) body.scrollTop = body.scrollHeight;
}

let detailRefreshTimer = null;
let lastDetailRefreshAt = 0;
function refreshDetailIfLive() {
  if ($('detail').classList.contains('hidden') || !state.selected) return;
  const t = state.tree && state.tree.turns.find(x => x.id === state.selected);
  if (!t) return;
  const isLiveTurn = t.leaves.some(id => state.tree.status[id] && (state.tree.status[id].alive || state.tree.status[id].external));
  const isLiveSub = t.kind === 'subagent' && (t.running || (t.sessionId && state.tree.status[t.sessionId] && (state.tree.status[t.sessionId].alive || state.tree.status[t.sessionId].external)));
  if (!isLiveTurn && !isLiveSub) return;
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
  const t = state.tree && state.tree.turns.find(x => x.id === id);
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
  const body = { id, title: $('annTitle').value, note: $('annNote').value, tags: annState.tags };
  try {
    const d = await post('/api/annotate', body);
    const t = state.tree && state.tree.turns.find(x => x.id === id);
    if (t) { t.ann = d.ann; renderTree(); }
    if (annState.id === id) $('annState').textContent = d.ann ? `已儲存 · ${fmtTime(d.ann.updatedAt)}` : '已清除';
    loadTags();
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
  document.querySelectorAll('.node.sel').forEach(el => el.classList.remove('sel'));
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
    const otherW = $(otherId).classList.contains('hidden') ? 0 : $(otherId).offsetWidth;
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
  resizers.push({ restore });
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
  h.addEventListener('pointermove', (e) => { if (start) set(start.w + dir * (e.clientX - start.x)); });
  const end = () => {
    if (!start) return;
    start = null;
    h.classList.remove('dragging');
    document.body.classList.remove('resizing');
    store.set(key, String($(panel).offsetWidth));
  };
  h.addEventListener('pointerup', end);
  h.addEventListener('pointercancel', end);
  h.addEventListener('dblclick', () => { if (!isNarrow()) store.set(key, String(set(def))); });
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
let newEngine = store.get('ct.newEngine', 'claude') === 'agy' ? 'agy' : 'claude';

function setNewEngine(eng) {
  newEngine = eng === 'agy' ? 'agy' : 'claude';
  store.set('ct.newEngine', newEngine);
  for (const b of $('nbEngine').querySelectorAll('button[data-engine]')) {
    const on = b.dataset.engine === newEngine;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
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
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* ignore */ }
    if (!r.ok || !data) throw new Error((data && data.error) || `HTTP ${r.status}`);
    const rawTitle = (data.group && data.group.title) || (state.tree && state.tree.title) || state.current.key;
    const base = String(rawTitle).replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80) || 'session-mind';
    const filename = `${base}.json`;
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    const cnt = (data.group && data.group.nodeCount) || 0;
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
$('nsoBackBtn').addEventListener('click', () => clearPendingNew({ restoreHeader: true }));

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
    else watchNewSession({ sessionId: d.sessionId, termId: d.term.id });
  } catch (err) {
    toast('啟動新對話失敗：' + err.message, 6000);
  }
});

// 不支援 closedby 的瀏覽器（如 Safari）補上點擊外部關閉的 fallback
if (!('closedBy' in HTMLDialogElement.prototype)) {
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  newDialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, newDialog); });
  newDialog.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e, newDialog)) newDialog.close(); });
}

// 在終端機開始新對話後，一旦使用者送出第一則訊息寫入紀錄檔，自動把樹狀圖切過去
async function watchNewSession({ sessionId, agySince, termId }) {
  const query = sessionId
    ? `session=${encodeURIComponent(sessionId)}`
    : `agySince=${encodeURIComponent(agySince)}&termId=${encodeURIComponent(termId || '')}`;
  for (let i = 0; i < 180; i++) {
    if (termId && !state.pendingTabs.has(termId)) return;
    const r = await fetch(`/api/find?${query}`);
    if (r.ok) {
      const { group } = await r.json();
      if (termId) state.pendingTabs.delete(termId);
      await loadGroups();
      const g = state.groups.find(x => x.key === group) || { key: group, source: sessionId ? 'claude' : 'agy', title: '新對話', cwd: '', sessions: sessionId ? [sessionId] : [] };
      openGroup(g);
      window.TermPanel.syncFromServer();
      return;
    }
    await new Promise(res => setTimeout(res, 1500));
  }
}

// ---------- 啟動 ----------
(async function init() {
  if (isNarrow()) $('side').classList.add('hidden');
  syncDrawerBackdrop();
  setLayout(store.get('ct.layout', 'mindmap'), { fit: false });
  applyView();
  setSrcFilter(store.get('ct.srcFilter', ''));
  window.TermPanel.init({
    post,
    onNotify: toast,
    onSelectTab: (meta) => {
      if (meta.groupKey) {
        if (state.pendingNew) clearPendingNew({ restoreHeader: true });
        if (!state.current || state.current.key !== meta.groupKey) {
          const g = state.groups.find(x => x.key === meta.groupKey);
          if (g) openGroup(g, { autoTerm: false });
        }
      } else if (state.pendingTabs.has(meta.id)) {
        enterPendingNew(state.pendingTabs.get(meta.id));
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
  const g = (key && state.groups.find(x => x.key === key)) || visible[0] || state.groups[0];
  if (g && !state.current) openGroup(g);
  setInterval(() => { if (!document.hidden) loadGroups(); }, 5000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadGroups(); });
})();
