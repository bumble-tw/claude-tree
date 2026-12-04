'use strict';
const $ = (id) => document.getElementById(id);
const NODE_W = 270, COL_GAP = 300, ROW_GAP = 112;

const state = {
  sessions: [], current: null, tree: null, es: null, selected: null,
  view: { x: 40, y: 30, k: 1 }, lastCurrentId: null,
};

// ---------- 工具 ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function ago(ms) {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return '剛剛';
  if (s < 3600) return `${Math.floor(s / 60)} 分鐘前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小時前`;
  return `${Math.floor(s / 86400)} 天前`;
}
const fmtTime = (iso) => iso ? new Date(iso).toLocaleString('zh-TW', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
const shortCwd = (cwd) => (cwd || '').replace(/^[A-Za-z]:\\Users\\[^\\]+/, '~').replace(/\\/g, '/');

// 極簡 Markdown：程式碼區塊、行內程式碼、粗體、標題、段落。
function md(src) {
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

// ---------- Session 清單 ----------
async function loadSessions() {
  try {
    const r = await fetch('/api/sessions');
    state.sessions = await r.json();
  } catch { return; }
  renderSessionList();
  if ($('followSession').checked && state.sessions[0]) {
    const top = state.sessions[0];
    if (!state.current || state.current.id !== top.id) openSession(top);
  }
}

function renderSessionList() {
  const q = $('filter').value.trim().toLowerCase();
  const list = state.sessions.filter(s => !q || (s.title + ' ' + s.cwd).toLowerCase().includes(q));
  $('sessList').innerHTML = list.map(s => `
    <li data-id="${esc(s.id)}" data-project="${esc(s.project)}" class="${state.current && state.current.id === s.id ? 'sel' : ''}">
      <div class="t">${esc(s.title)}</div>
      <div class="s">${esc(shortCwd(s.cwd))} · ${ago(s.mtime)}</div>
    </li>`).join('');
}

$('sessList').addEventListener('click', (e) => {
  const li = e.target.closest('li');
  if (!li) return;
  const s = state.sessions.find(x => x.id === li.dataset.id && x.project === li.dataset.project);
  if (!s) return;
  $('followSession').checked = false;  // 手動選擇就停止自動切換
  openSession(s);
});
$('filter').addEventListener('input', renderSessionList);

function openSession(s) {
  if (state.es) state.es.close();
  state.current = s;
  state.tree = null;
  state.selected = null;
  state.lastCurrentId = null;
  closeDetail();
  location.hash = `${s.project}/${s.id}`;
  renderSessionList();
  $('sessTitle').textContent = s.title;
  $('sessSub').textContent = `${shortCwd(s.cwd)} · ${s.id}`;
  composeMsg('');
  refreshPanes();
  const es = new EventSource(`/api/session/${encodeURIComponent(s.project)}/${encodeURIComponent(s.id)}/stream`);
  state.es = es;
  es.addEventListener('tree', (ev) => {
    state.tree = JSON.parse(ev.data);
    if (state.tree.title) $('sessTitle').textContent = state.tree.title;
    renderTree();
    updateDetailActions();
    if (state.selected && $('detail').classList.contains('hidden') === false) refreshDetailIfLive();
  });
  es.onopen = () => $('live').classList.add('on');
  es.onerror = () => $('live').classList.remove('on');
}

// ---------- 樹的排版（git 分線式） ----------
// 每個節點的第一個子節點（優先選「目前分支」）沿用同一欄往下，
// 其餘子節點各開新欄 → 分支會往右長出去。
function layout(turns) {
  const byId = new Map(turns.map(t => [t.id, { ...t, children: [] }]));
  let root = null;
  for (const n of byId.values()) {
    const p = n.parent && byId.get(n.parent);
    if (p) p.children.push(n); else if (!root || n.id === 'root') root = n;
  }
  for (const n of byId.values()) {
    n.children.sort((a, b) => (b.active - a.active) || String(a.ts).localeCompare(String(b.ts)));
  }
  let nextCol = 1;
  const placed = [];
  const stack = root ? [[root, 0, 0]] : [];
  while (stack.length) {
    const [n, col, row] = stack.pop();
    n.col = col === null ? nextCol++ : col;  // 分支在走訪到時才配新欄
    n.row = row;
    placed.push(n);
    n.branches = n.children.length;
    // 反向推入：第一個子節點最先被走訪並沿用同欄
    for (let i = n.children.length - 1; i >= 0; i--) stack.push([n.children[i], i === 0 ? n.col : null, row + 1]);
  }
  return { nodes: placed, byId };
}

function renderTree() {
  const tree = state.tree;
  $('empty').style.display = tree && tree.turns.length > 1 ? 'none' : 'flex';
  if (!tree) return;
  const onlyActive = $('onlyActive').checked;
  const turns = onlyActive ? tree.turns.filter(t => t.active) : tree.turns;
  const { nodes, byId } = layout(turns);

  // 欄位壓縮：只保留實際使用的欄
  const cols = [...new Set(nodes.map(n => n.col))].sort((a, b) => a - b);
  const colIdx = new Map(cols.map((c, i) => [c, i]));
  for (const n of nodes) { n.x = colIdx.get(n.col) * COL_GAP; n.y = n.row * ROW_GAP; }

  const html = nodes.map(n => {
    const cls = ['node', n.kind, n.active ? 'active' : 'dim', n.current ? 'current' : '', state.selected === n.id ? 'sel' : ''].join(' ');
    const tools = n.toolNames.map(([k, v]) => `${esc(k)}×${v}`).join(' ');
    const foot = n.kind === 'root' || n.kind === 'compact' ? '' : `<div class="f">
        <span>${fmtTime(n.ts)}</span>
        ${n.tools ? `<span title="${tools}">🔧 ${n.tools}</span>` : ''}
        ${n.errors ? `<span class="err">✗ ${n.errors}</span>` : ''}
        ${n.interrupted ? '<span class="err">已中斷</span>' : ''}
      </div>`;
    const badge = n.branches > 1 ? `<span class="badge" title="此處有 ${n.branches} 條分支">⑂ ${n.branches}</span>` : '';
    const icon = n.kind === 'compact' ? '⇣ ' : n.kind === 'root' ? '◎ ' : '';
    return `<div class="${cls}" data-id="${esc(n.id)}" style="left:${n.x}px;top:${n.y}px">
      ${badge}<div class="q">${icon}${esc(n.text)}</div>
      ${n.reply ? `<div class="a">${esc(n.reply.replace(/```\w*|[#*`]/g, '').replace(/\s+/g, ' '))}</div>` : ''}
      ${foot}</div>`;
  }).join('');
  $('nodes').innerHTML = html;

  // 先畫節點，量高度後再畫連線
  const els = new Map([...$('nodes').children].map(el => [el.dataset.id, el]));
  let maxX = 0, maxY = 0;
  const paths = [];
  for (const n of nodes) {
    const el = els.get(n.id);
    n.h = el.offsetHeight;
    maxX = Math.max(maxX, n.x + NODE_W); maxY = Math.max(maxY, n.y + n.h);
  }
  for (const n of nodes) {
    const p = n.parent && byId.get(n.parent);
    if (!p || p.x === undefined) continue;
    const x1 = p.x + NODE_W / 2, y1 = p.y + p.h, x2 = n.x + NODE_W / 2, y2 = n.y;
    const my = (y1 + y2) / 2;
    const d = x1 === x2 ? `M${x1},${y1} L${x2},${y2}` : `M${x1},${y1} C${x1},${my} ${x2},${my} ${x2},${y2}`;
    paths.push(`<path class="${n.active && p.active ? 'active' : ''}" d="${d}"/>`);
  }
  const svg = $('edges');
  svg.setAttribute('width', maxX + 40); svg.setAttribute('height', maxY + 40);
  svg.innerHTML = paths.join('');

  // 有新回合就捲過去
  const cur = nodes.find(n => n.current);
  if (cur && cur.id !== state.lastCurrentId) {
    const first = state.lastCurrentId === null;
    state.lastCurrentId = cur.id;
    if (first || $('followNode').checked) focusNode(cur);
  }
}

function focusNode(n) {
  const c = $('canvas').getBoundingClientRect();
  const k = state.view.k;
  state.view.x = c.width / 2 - (n.x + NODE_W / 2) * k;
  state.view.y = c.height * 0.7 - (n.y + (n.h || 60)) * k;
  applyView();
}

$('nodes').addEventListener('click', (e) => {
  const el = e.target.closest('.node');
  if (!el || dragMoved) return;
  selectTurn(el.dataset.id);
});
$('onlyActive').addEventListener('change', renderTree);
$('fitBtn').addEventListener('click', () => {
  const el = document.querySelector('.node.current');
  if (el) focusNode({ x: parseFloat(el.style.left), y: parseFloat(el.style.top), h: el.offsetHeight });
});
$('followSession').addEventListener('change', () => { if ($('followSession').checked) loadSessions(); });
$('toggleSide').addEventListener('click', () => $('side').classList.toggle('hidden'));

// ---------- 平移 / 縮放 ----------
function applyView() {
  const { x, y, k } = state.view;
  $('world').style.transform = `translate(${x}px,${y}px) scale(${k})`;
}
let drag = null, dragMoved = false;
$('canvas').addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  drag = { sx: e.clientX, sy: e.clientY, x: state.view.x, y: state.view.y };
  dragMoved = false;
});
window.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
  if (!dragMoved && Math.hypot(dx, dy) < 4) return;
  dragMoved = true;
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
  e.preventDefault();
  if (e.ctrlKey) {
    const r = $('canvas').getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    const k0 = state.view.k, k = Math.min(2, Math.max(0.2, k0 * Math.exp(-e.deltaY * 0.0015)));
    state.view.x = mx - (mx - state.view.x) * (k / k0);
    state.view.y = my - (my - state.view.y) * (k / k0);
    state.view.k = k;
  } else {
    state.view.x -= e.shiftKey ? e.deltaY : e.deltaX;
    state.view.y -= e.shiftKey ? 0 : e.deltaY;
  }
  applyView();
}, { passive: false });

// ---------- 詳細內容 ----------
let detailSig = '';
async function selectTurn(id) {
  state.selected = id;
  document.querySelectorAll('.node.sel').forEach(el => el.classList.remove('sel'));
  const el = document.querySelector(`.node[data-id="${CSS.escape(id)}"]`);
  if (el) el.classList.add('sel');
  $('detail').classList.remove('hidden');
  updateDetailActions();
  $('detailBody').innerHTML = '<div class="muted">載入中…</div>';
  await loadDetail(id, true);
}

async function loadDetail(id, scrollTop) {
  const s = state.current;
  if (!s) return;
  const r = await fetch(`/api/session/${encodeURIComponent(s.project)}/${encodeURIComponent(s.id)}/turn?id=${encodeURIComponent(id)}`);
  if (!r.ok || state.selected !== id) return;
  const d = await r.json();
  const sig = id + ':' + d.items.length;
  if (sig === detailSig && !scrollTop) return;
  detailSig = sig;
  const kindName = { prompt: '提問', command: '指令', compact: '壓縮', root: '開頭' }[d.kind] || d.kind;
  $('detailKind').textContent = kindName;
  $('detailTime').textContent = fmtTime(d.ts);
  const parts = [];
  if (d.kind !== 'root') parts.push(`<div class="msg user">${esc(d.text)}</div>`);
  for (const it of d.items) {
    if (it.t === 'text') parts.push(`<div class="msg text">${md(it.text)}</div>`);
    else if (it.t === 'note') parts.push(`<div class="msg note">⚠ ${esc(it.text)}</div>`);
    else if (it.t === 'tool') {
      const err = it.result && it.result.error;
      parts.push(`<details class="tool"><summary><b>${esc(it.name)}</b> ${err ? '<span class="err">✗</span> ' : ''}${esc(it.summary)}</summary><div>
        <div class="lbl">輸入</div><pre>${esc(it.input)}</pre>
        ${it.result ? `<div class="lbl">結果</div><pre>${esc(it.result.text)}</pre>` : '<div class="lbl">（尚無結果）</div>'}
      </div></details>`);
    }
  }
  if (!d.items.length && d.kind !== 'root') parts.push('<div class="muted">（這個回合沒有回覆，或還在進行中）</div>');
  const body = $('detailBody');
  const atBottom = body.scrollTop + body.clientHeight >= body.scrollHeight - 30;
  body.innerHTML = parts.join('');
  if (scrollTop) body.scrollTop = 0;
  else if (atBottom) body.scrollTop = body.scrollHeight;
}

function refreshDetailIfLive() {
  const t = state.tree && state.tree.turns.find(x => x.id === state.selected);
  if (t && t.current) loadDetail(state.selected, false);
}

function closeDetail() {
  $('detail').classList.add('hidden');
  state.selected = null;
  detailSig = '';
  document.querySelectorAll('.node.sel').forEach(el => el.classList.remove('sel'));
}
$('closeDetail').addEventListener('click', closeDetail);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDetail(); });

// ---------- 動作 API ----------
const sessUrl = (s, action) => `/api/session/${encodeURIComponent(s.project)}/${encodeURIComponent(s.id)}/${action}`;
async function post(action, body) {
  const s = state.current;
  if (!s) throw new Error('尚未選擇 session');
  const r = await fetch(sessUrl(s, action), {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Claude-Tree': '1' }, body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}

let toastTimer;
function toast(msg, ms = 3500) {
  let el = document.querySelector('.toast');
  if (!el) { el = document.createElement('div'); el.className = 'toast'; document.body.appendChild(el); }
  el.textContent = msg;
  el.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.style.display = 'none'; }, ms);
}
function composeMsg(msg, isErr) {
  $('composeMsg').textContent = msg || '';
  $('composeMsg').classList.toggle('err', !!isErr);
}

// ---------- WezTerm 分頁 ----------
async function refreshPanes() {
  const s = state.current;
  const sel = $('paneSel');
  if (!s) { sel.innerHTML = ''; return; }
  let d;
  try { d = await (await fetch(sessUrl(s, 'panes'))).json(); } catch { d = { panes: [], matched: null }; }
  if (state.current !== s) return;
  const opts = ['<option value="">（未指定）</option>'].concat(d.panes.map(p =>
    `<option value="${p.paneId}" ${p.paneId === d.matched ? 'selected' : ''}>${esc(p.title || '(無標題)')} · pane ${p.paneId}</option>`));
  sel.innerHTML = opts.join('');
  if (d.error) composeMsg('找不到 WezTerm：' + d.error, true);
  else if (d.matched === null) composeMsg('沒有自動對到分頁，請手動選擇', true);
  else composeMsg('');
}
$('paneSel').addEventListener('change', async () => {
  const v = $('paneSel').value;
  if (v === '') return;
  try { await post('bind', { paneId: Number(v) }); composeMsg(''); } catch (e) { composeMsg(e.message, true); }
});
$('paneRefresh').addEventListener('click', refreshPanes);
const currentPane = () => ($('paneSel').value === '' ? null : Number($('paneSel').value));

// ---------- 輸入框 ----------
$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
});
$('composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('input').value.trim();
  if (!text) return;
  const paneId = currentPane();
  if (paneId === null) { composeMsg('請先選擇要送到哪個 WezTerm 分頁', true); return; }
  $('sendBtn').disabled = true;
  try {
    await post('send', { paneId, text });
    $('input').value = '';
    composeMsg('已送出');
    $('followNode').checked = true;
  } catch (err) { composeMsg('送出失敗：' + err.message, true); }
  finally { $('sendBtn').disabled = false; $('input').focus(); }
});

// ---------- 分岔 ----------
function updateDetailActions() {
  const t = state.tree && state.tree.turns.find(x => x.id === state.selected);
  const canFork = !!t && t.kind !== 'root';
  $('forkBtn').disabled = !canFork;
  const onActive = !!t && t.active && t.kind !== 'root' && t.kind !== 'compact';
  const offMsg = '這個節點不在目前分支上，Claude Code 的回溯選單選不到，請用「分岔到新分頁」';
  $('rewindBtn').disabled = !onActive;
  $('rewindBtn').title = onActive ? '在原分頁回溯到這個回合結束時，之後的新提問會從這裡長出分支' : offMsg;
  $('editBtn').disabled = !(onActive && t.kind === 'prompt');
  $('editBtn').title = onActive ? '在原分頁回到這個提問之前，原文字會放回終端機輸入框讓你修改' : offMsg;
}

$('forkBtn').addEventListener('click', async () => {
  const turnId = state.selected;
  if (!turnId) return;
  $('forkBtn').disabled = true;
  toast('正在建立分岔並開新分頁…');
  try {
    const d = await post('fork', { turnId, paneId: currentPane() });
    toast('已在 WezTerm 新分頁開啟分岔對話，可以直接在下方輸入接續提問', 5000);
    $('followSession').checked = false;
    await loadSessions();
    const s = state.sessions.find(x => x.id === d.session.id) || { ...d.session, mtime: Date.now() };
    openSession(s);
  } catch (e) { toast('分岔失敗：' + e.message, 6000); }
  finally { updateDetailActions(); }
});

async function doRewind(mode) {
  const turnId = state.selected;
  const paneId = currentPane();
  if (!turnId) return;
  if (paneId === null) { toast('請先在下方選擇這個 session 所在的 WezTerm 分頁'); return; }
  $('rewindBtn').disabled = $('editBtn').disabled = true;
  toast('正在原分頁執行回溯，請勿操作終端機…', 15000);
  try {
    const d = await post('rewind', { turnId, paneId, mode });
    toast(d.message || '已回溯', 5000);
    $('followNode').checked = true;
    if (mode === 'continue') $('input').focus();
  } catch (e) { toast('回溯失敗：' + e.message, 8000); }
  finally { updateDetailActions(); }
}
$('rewindBtn').addEventListener('click', () => doRewind('continue'));
$('editBtn').addEventListener('click', () => doRewind('edit'));

// ---------- 啟動 ----------
(async function init() {
  applyView();
  const m = location.hash.slice(1).split('/');
  if (m.length === 2) $('followSession').checked = false;
  await loadSessions();
  if (m.length === 2) {
    const s = state.sessions.find(x => x.project === m[0] && x.id === m[1]);
    if (s) { $('followSession').checked = false; openSession(s); }
  }
  setInterval(loadSessions, 3000);
})();
