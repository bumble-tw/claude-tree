'use strict';
const $ = (id) => document.getElementById(id);
const NODE_W = 270, COL_GAP = 300, ROW_GAP = 112;

const state = {
  groups: [], current: null, tree: null, es: null, selected: null,
  view: { x: 40, y: 30, k: 1 }, lastCurrentId: null,
  ctx: null,        // 指定接續的回合 id；null = 最新回合
  newBoard: null,   // 新對話畫板：{ prev, sending, sessionId }
  followLive: true, // 有新回合時自動捲過去；手動平移或縮放後暫停，按 ⌖ 或送出後恢復
  watching: null,   // 剛送出的 session id（顯示它的執行結果）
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
const oneLine = (s, n = 40) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };
const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* 無法儲存就算了 */ } },
};

// Markdown：用 marked（GFM：表格、清單、程式碼區塊…）轉換，再用 DOMPurify 消毒。
if (window.DOMPurify) {
  // 連結一律開新視窗，避免把整個 app 視窗導走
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

// 備用的極簡 Markdown（函式庫載入失敗時）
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
  if (!el) { el = document.createElement('div'); el.className = 'toast'; document.body.appendChild(el); }
  el.textContent = msg;
  el.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.style.display = 'none'; }, ms);
}

async function post(url, body) {
  const r = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Claude-Tree': '1' }, body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}
const groupUrl = (action) => `/api/group/${encodeURIComponent(state.current.key)}/${action}`;

// ---------- 群組清單 ----------
async function loadGroups() {
  try { state.groups = await (await fetch('/api/groups')).json(); } catch { return; }
  renderGroupList();
}

function renderGroupList() {
  const q = $('filter').value.trim().toLowerCase();
  const list = state.groups.filter(g => !q || (g.title + ' ' + g.cwd).toLowerCase().includes(q));
  const nb = state.newBoard;
  const pending = nb ? `<li class="sel newrow" data-new="1">
      <div class="t">＋ ${nb.sending ? esc(oneLine(nb.title || '新對話', 40)) : '新對話'}</div>
      <div class="s">${nb.sending ? '<span class="spin">◐</span> 啟動中…' : '尚未送出'}</div>
    </li>` : '';
  $('sessList').innerHTML = pending + list.map(g => `
    <li data-key="${esc(g.key)}" class="${!nb && state.current && state.current.key === g.key ? 'sel' : ''}">
      <div class="t">${esc(g.title)}</div>
      <div class="s">${esc(shortCwd(g.cwd))} · ${g.sessions.length > 1 ? `⑂ ${g.sessions.length} 個 session · ` : ''}${ago(g.mtime)}</div>
    </li>`).join('');
}

$('sessList').addEventListener('click', (e) => {
  const li = e.target.closest('li');
  if (li && li.dataset.new) { $('nbText').focus(); return; }
  const g = li && state.groups.find(x => x.key === li.dataset.key);
  if (!g) return;
  openGroup(g);
});
$('filter').addEventListener('input', renderGroupList);

function openGroup(g) {
  if (state.es) state.es.close();
  state.current = g;
  state.tree = null;
  state.selected = null;
  state.lastCurrentId = null;
  state.followLive = true;
  state.ctx = null;
  state.watching = null;
  if (state.draftEl) state.draftEl.remove();
  state.draft = null; state.draftEl = null;
  closeNewBoard(false);
  closeDetail();
  history.replaceState(null, '', '#' + g.key);
  renderGroupList();
  $('sessTitle').textContent = g.title;
  $('sessSub').textContent = shortCwd(g.cwd);
  const es = new EventSource(groupUrl('stream'));
  state.es = es;
  es.addEventListener('tree', (ev) => {
    state.tree = JSON.parse(ev.data);
    $('sessTitle').textContent = state.tree.title;
    const n = state.tree.sessions.length;
    $('sessSub').textContent = `${shortCwd(state.tree.cwd || g.cwd)}${n > 1 ? ` · ⑂ ${n} 個 session` : ''}`;
    if (state.ctx && !state.tree.turns.some(t => t.id === state.ctx)) state.ctx = null;
    renderTree();
    renderComposer();
    if (state.selected) refreshDetailIfLive();
  });
  es.onopen = () => $('live').classList.add('on');
  es.onerror = () => $('live').classList.remove('on');
}

// ---------- 樹的排版（git 分線式） ----------
// 每個節點的第一個子節點（優先選「目前分支」）沿用同一欄往下，其餘子節點各開新欄。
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
    n.col = col === null ? nextCol++ : col;
    n.row = row;
    placed.push(n);
    n.branches = n.children.length;
    for (let i = n.children.length - 1; i >= 0; i--) stack.push([n.children[i], i === 0 ? n.col : null, row + 1]);
  }
  return { nodes: placed, byId };
}

function sessionLabel(id) {
  const i = state.tree.sessions.findIndex(s => s.id === id);
  return i < 0 ? id.slice(0, 4) : `S${i + 1}`;
}

function renderTree() {
  const tree = state.tree;
  $('empty').style.display = state.newBoard || (tree && tree.turns.length > 1) ? 'none' : 'flex';
  if (!tree) return;
  const onlyActive = $('onlyActive').checked;
  let turns = onlyActive ? tree.turns.filter(t => t.active) : tree.turns;
  // 草稿卡當成一個虛擬子節點參與排版（排在最後 → 長在新的一欄，像一條新分支）
  const draft = state.draft && turns.some(t => t.id === state.draft.from) ? state.draft : null;
  if (draft) turns = turns.concat([{ id: '__draft', parent: draft.from, kind: 'draft', ts: '9999', active: false, current: false,
    leaves: [], toolNames: [], text: '', reply: '' }]);
  const shown = new Set(turns.map(t => t.id));
  for (const s of tree.sessions) {
    const q = (tree.status[s.id] && tree.status[s.id].queue) || [];
    let parent = s.leaf;
    if (!shown.has(parent)) continue;
    q.forEach((item, i) => {
      const id = `__q:${s.id}|${item.id}`;
      turns = turns.concat([{ id, parent, kind: 'queued', ts: '9998', active: true, current: false, leaves: [], toolNames: [],
        text: item.text, reply: '', qsid: s.id, qid: item.id, qn: q.length, qi: i }]);
      parent = id;
    });
  }
  const { nodes: allNodes, byId } = layout(turns);
  const nodes = allNodes.filter(n => n.kind !== 'draft');
  const draftNode = allNodes.find(n => n.kind === 'draft');
  const multi = tree.sessions.length > 1;

  const cols = [...new Set(allNodes.map(n => n.col))].sort((a, b) => a - b);
  const colIdx = new Map(cols.map((c, i) => [c, i]));
  for (const n of allNodes) { n.x = colIdx.get(n.col) * COL_GAP; n.y = n.row * ROW_GAP; }

  $('nodes').innerHTML = nodes.map(n => {
    if (n.kind === 'queued') {
      return `<div class="node queued" data-id="${esc(n.id)}" style="left:${n.x}px;top:${n.y}px">
        <div class="qh">⧗ 排隊中${n.qn > 1 ? `（${n.qi + 1}/${n.qn}）` : ''}<button type="button" data-act="unqueue" title="取消這則排隊訊息">✕</button></div>
        <div class="q">${esc(n.text)}</div>
        <div class="f"><span>${n.qn > 1 ? '回合結束後與其他排隊訊息合併送出' : '目前回合結束後自動送出'}</span></div>
      </div>`;
    }
    const tagOff = state.tagFilter && !(n.ann && n.ann.tags.some(t => t.toLowerCase() === state.tagFilter.toLowerCase()));
    const cls = ['node', n.kind, n.active ? 'active' : 'dim', n.current ? 'current' : '', n.ann && n.ann.title ? 'named' : '',
      tagOff ? 'tagoff' : '', state.tagFilter && !tagOff ? 'tagon' : '',
      n.leaves.some(id => tree.status[id] && tree.status[id].running) ? 'running' : '',
      state.selected === n.id ? 'sel' : '', state.ctx === n.id ? 'ctx' : ''].join(' ');
    const tools = n.toolNames.map(([k, v]) => `${esc(k)}×${v}`).join(' ');
    const ann = n.ann || null;
    const annTags = ann && ann.tags.length ? `<span class="ntags">${ann.tags.map(t => `<i>#${esc(t)}</i>`).join('')}</span>` : '';
    const foot = n.kind === 'root' || n.kind === 'compact' ? (annTags ? `<div class="f">${annTags}</div>` : '') : `<div class="f">
        <span>${fmtTime(n.ts)}</span>
        ${ann && ann.note ? `<span title="${esc(ann.note.slice(0, 400))}">📝</span>` : ''}
        ${annTags}
        ${n.images ? `<span title="附加的圖片">🖼 ${n.images}</span>` : ''}
        ${n.tools ? `<span title="${tools}">🔧 ${n.tools}</span>` : ''}
        ${n.errors ? `<span class="err">✗ ${n.errors}</span>` : ''}
        ${n.interrupted ? '<span class="err">已中斷</span>' : ''}
      </div>`;
    const tags = n.leaves.map(id => {
      const st = tree.status[id];
      const run = st && st.running;
      const ext = st && st.external;
      const extTitle = ext ? ` · 正在 ${ext.entrypoint === 'claude-vscode' ? 'VS Code' : '終端機'} 中開著（pid ${ext.pid}）` : '';
      return (multi || run || ext) ? `<span class="tag ${run ? 'run' : ''} ${ext ? 'ext' : ''}" title="session ${esc(id)}${extTitle}">${run ? '⏳ ' : ext ? '🖥 ' : ''}${sessionLabel(id)}${run ? ' 執行中' : ext ? ' 終端機' : ''}</span>` : '';
    }).join('');
    const badge = n.branches > 1 ? `<span class="badge" title="此處有 ${n.branches} 條分支">⑂ ${n.branches}</span>` : '';
    const icon = n.kind === 'compact' ? '⇣ ' : n.kind === 'root' ? '◎ ' : '';
    const acts = n.kind === 'root' ? '' : `<div class="acts">
        <button class="act-branch" data-act="branch" title="在這個節點下開一條新分支，直接在樹上輸入問題">⑂ 新分支</button>
        ${n.kind === 'prompt' ? '<button data-act="edit" title="在這個提問旁開一條新分支，帶入原文字讓你修改後重問">✎ 重問</button>' : ''}
      </div>`;
    return `<div class="${cls}" data-id="${esc(n.id)}" style="left:${n.x}px;top:${n.y}px">
      ${badge}${n.ann && n.ann.title
        ? `<div class="q" title="${esc(n.text.slice(0, 300))}">${icon}<span class="nt">${esc(n.ann.title)}</span></div>`
        : `<div class="q">${icon}${esc(n.text)}</div>`}
      ${n.reply ? `<div class="a">${esc(n.reply.replace(/```\w*|[#*`]/g, '').replace(/\s+/g, ' '))}</div>` : ''}
      ${foot && tags ? foot.replace(/<\/div>\s*$/,`<span class="tags">${tags}</span></div>`) : foot + (tags ? `<div class="tags">${tags}</div>` : '')}${acts}</div>`;
  }).join('');

  const els = new Map([...$('nodes').children].map(el => [el.dataset.id, el]));
  let maxX = 0, maxY = 0;
  const paths = [];
  // 草稿卡在獨立圖層，重畫時不會被清掉（保留輸入中的文字與游標）
  const dEl = state.draftEl;
  if (dEl && draftNode) {
    dEl.style.left = draftNode.x + 'px';
    dEl.style.top = draftNode.y + 'px';
    if (!dEl.isConnected) $('draftLayer').appendChild(dEl);
    els.set('__draft', dEl);
  } else if (dEl && !draftNode && dEl.isConnected) dEl.remove();
  for (const n of allNodes) {
    const el = els.get(n.id);
    n.h = el ? el.offsetHeight : 60;
    maxX = Math.max(maxX, n.x + NODE_W); maxY = Math.max(maxY, n.y + n.h);
  }
  for (const n of allNodes) {
    const p = n.parent && byId.get(n.parent);
    if (!p || p.x === undefined) continue;
    const x1 = p.x + NODE_W / 2, y1 = p.y + p.h, x2 = n.x + NODE_W / 2, y2 = n.y;
    const my = (y1 + y2) / 2;
    const d = x1 === x2 ? `M${x1},${y1} L${x2},${y2}` : `M${x1},${y1} C${x1},${my} ${x2},${my} ${x2},${y2}`;
    const cls = n.kind === 'draft' ? 'draft' : n.kind === 'queued' ? 'queued' : (n.active && p.active ? 'active' : '');
    paths.push(`<path class="${cls}" d="${d}"/>`);
  }
  const svg = $('edges');
  svg.setAttribute('width', maxX + 40); svg.setAttribute('height', maxY + 40);
  svg.innerHTML = paths.join('');

  const cur = nodes.find(n => n.current);
  if (cur && cur.id !== state.lastCurrentId) {
    const first = state.lastCurrentId === null;
    state.lastCurrentId = cur.id;
    if (first || state.followLive) focusNode(cur);
  }
}

function focusNode(n) {
  const c = $('canvas').getBoundingClientRect();
  const k = state.view.k;
  state.view.x = c.width / 2 - (n.x + NODE_W / 2) * k;
  state.view.y = c.height * 0.7 - (n.y + (n.h || 60)) * k;
  applyView();
}

// 點節點 = 看內容 + 設定「從這裡接續」；節點上的按鈕各自處理。
$('nodes').addEventListener('click', (e) => {
  const el = e.target.closest('.node');
  if (!el || dragMoved) return;
  const id = el.dataset.id;
  const act = e.target.closest('[data-act]');
  if (el.classList.contains('queued')) {
    if (act && act.dataset.act === 'unqueue') {
      const [sessionId, queueId] = id.slice(4).split('|');
      post(groupUrl('unqueue'), { sessionId, queueId }).then(() => toast('已取消這則排隊訊息')).catch(err => toast('取消失敗：' + err.message));
    }
    return;
  }
  if (act && act.dataset.act === 'branch') { openDraft(id, ''); return; }
  if (act && act.dataset.act === 'edit') { reAsk(id); return; }
  if (id !== 'root') continueFrom(id);
  else { state.ctx = null; renderComposer(); }
  selectTurn(id);
});

function continueFrom(id) {
  state.ctx = id;
  renderTree(); renderComposer();
}

async function reAsk(id) {
  const t = state.tree && state.tree.turns.find(x => x.id === id);
  if (!t) return;
  let text = t.text;
  try { text = (await (await fetch(groupUrl('turn') + `?id=${encodeURIComponent(id)}`)).json()).text || t.text; } catch { /* 用摘要 */ }
  if (t.parent === 'root') {
    // 第一個提問沒有上一個回合可接，重問等於開新對話
    toast('這是第一個提問，重問等於開新對話');
    openNewBoard({ cwd: state.tree.cwd, text });
    return;
  }
  openDraft(t.parent, text, id);
}

// ---------- 節點上的草稿卡（在這裡開新分支提問） ----------
// ---------- 貼上：長文字與圖片用簡短代號表示（像 Claude Code 的 [Pasted text #1 +42 lines]） ----------
const PASTE_LINES = 10, PASTE_CHARS = 800;
const IMG_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
function newPasteStore() { return { n: 0, texts: new Map(), images: new Map() }; }
const textToken = (n, lines) => `[Pasted text #${n} +${lines} lines]`;
const imageToken = (n) => `[Image #${n}]`;
const textTokenRe = (n) => new RegExp(`\\[Pasted text #${n} \\+\\d+ lines\\]`, 'g');

function insertAtCursor(ta, s) {
  ta.setRangeText(s, ta.selectionStart, ta.selectionEnd, 'end');
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}

function readImage(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result));
    fr.onerror = reject;
    fr.readAsDataURL(file);
  });
}

// 把 textarea 接上貼上／拖放處理；bar 顯示目前附加的項目。回傳重畫 bar 的函式。
function attachPaste(ta, store, bar) {
  const addImages = async (files) => {
    for (const f of files) {
      if (!IMG_TYPES.includes(f.type)) { toast(`不支援的圖片格式：${f.type || f.name}`); continue; }
      if (f.size > 20e6) { toast('圖片太大（上限 20 MB）'); continue; }
      const url = await readImage(f);
      const n = ++store.n;
      store.images.set(n, url);
      insertAtCursor(ta, imageToken(n) + ' ');
    }
  };
  ta.addEventListener('paste', (e) => {
    const cd = e.clipboardData;
    if (!cd) return;
    const files = [...cd.items].filter(i => i.kind === 'file' && i.type.startsWith('image/')).map(i => i.getAsFile()).filter(Boolean);
    if (files.length) { e.preventDefault(); addImages(files); return; }
    const text = cd.getData('text/plain');
    const lines = text.split(/\r\n|\r|\n/).length;
    if (lines > PASTE_LINES || text.length > PASTE_CHARS) {
      e.preventDefault();
      const n = ++store.n;
      store.texts.set(n, text.replace(/\r\n?/g, '\n'));
      insertAtCursor(ta, textToken(n, lines));
    }
  });
  ta.addEventListener('dragover', (e) => { if ([...e.dataTransfer.types].includes('Files')) e.preventDefault(); });
  ta.addEventListener('drop', (e) => {
    const files = [...e.dataTransfer.files].filter(f => f.type.startsWith('image/'));
    if (!files.length) return;
    e.preventDefault();
    ta.focus();
    addImages(files);
  });
  const render = () => renderAttach(ta, store, bar);
  ta.addEventListener('input', render);
  bar.addEventListener('click', (e) => {
    const x = e.target.closest('[data-rm]');
    if (!x) return;
    const [kind, n] = x.dataset.rm.split(':');
    if (kind === 'img') { ta.value = ta.value.split(imageToken(n) + ' ').join('').split(imageToken(n)).join(''); store.images.delete(Number(n)); }
    else { ta.value = ta.value.replace(textTokenRe(n), ''); store.texts.delete(Number(n)); }
    render();
    ta.focus();
  });
  return render;
}

// 只列出輸入框裡還留著代號的項目（使用者刪掉代號就等於移除）
function presentItems(text, store) {
  const items = [];
  for (const [n, url] of store.images) if (text.includes(imageToken(n))) items.push({ kind: 'img', n, url });
  for (const [n, t] of store.texts) if (textTokenRe(n).test(text)) items.push({ kind: 'txt', n, t });
  return items;
}

function renderAttach(ta, store, bar) {
  const items = presentItems(ta.value, store);
  bar.classList.toggle('hidden', !items.length);
  bar.innerHTML = items.map(it => it.kind === 'img'
    ? `<span class="att"><img src="${it.url}" alt=""><span>${imageToken(it.n)}</span><button type="button" data-rm="img:${it.n}" title="移除">✕</button></span>`
    : `<span class="att" title="${esc(it.t.slice(0, 600))}"><span>📄 #${it.n} · ${it.t.split('\n').length} 行</span><button type="button" data-rm="txt:${it.n}" title="移除">✕</button></span>`).join('');
}

// 送出前：把文字代號換回原文，圖片依出現順序取出
function expandPaste(text, store) {
  const out = text.replace(/\[Pasted text #(\d+) \+\d+ lines\]/g, (m, n) => store.texts.has(Number(n)) ? store.texts.get(Number(n)) : m);
  const images = [];
  const re = /\[Image #(\d+)\]/g;
  let m;
  while ((m = re.exec(text))) {
    const url = store.images.get(Number(m[1]));
    const p = url && url.match(/^data:([^;]+);base64,(.*)$/);
    if (p) images.push({ mediaType: p[1], data: p[2] });
  }
  return { text: out, images };
}
function resetPaste(store) { store.n = 0; store.texts.clear(); store.images.clear(); }

function openDraft(from, text, sourceId) {
  closeDraft();
  const t = state.tree.turns.find(x => x.id === from);
  state.draft = { from };
  const el = document.createElement('div');
  el.className = 'draftcard';
  el.innerHTML = `
    <div class="dh">${sourceId ? '✎ 重問' : '⑂ 新分支'}：接在「${esc(oneLine(t.kind === 'root' ? '開頭' : t.text, 22))}」之後</div>
    <textarea rows="3" placeholder="輸入問題，Enter 送出、Shift+Enter 換行、Esc 取消，可貼上圖片"></textarea>
    <div class="attach hidden"></div>
    <div class="db"><span class="hint muted"></span><button type="button" data-d="cancel">取消</button><button type="button" data-d="send" class="primary">送出</button></div>`;
  const ta = el.querySelector('textarea');
  ta.value = text || '';
  state.draft.paste = newPasteStore();
  attachPaste(ta, state.draft.paste, el.querySelector('.attach'));
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); sendDraft(); }
    else if (e.key === 'Escape') { e.preventDefault(); closeDraft(); }
  });
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-d]');
    if (b && b.dataset.d === 'cancel') closeDraft();
    if (b && b.dataset.d === 'send') sendDraft();
  });
  state.draftEl = el;
  if ($('onlyActive').checked && !t.active) $('onlyActive').checked = false;
  renderTree();
  ensureVisible(el);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
}

function closeDraft() {
  if (state.draftEl) state.draftEl.remove();
  state.draft = null;
  state.draftEl = null;
  if (state.tree) renderTree();
}

async function sendDraft() {
  const el = state.draftEl;
  if (!el || !state.draft) return;
  const ta = el.querySelector('textarea');
  const { text, images } = expandPaste(ta.value.trim(), state.draft.paste);
  if (!text.trim()) { ta.focus(); return; }
  if (state.draft.sending) return;  // 連按 Enter 不重複送出
  state.draft.sending = true;
  const btn = el.querySelector('[data-d="send"]');
  btn.disabled = true;
  el.querySelector('.hint').textContent = '送出中…';
  try {
    const d = await post(groupUrl('send'), {
      text, images, from: state.draft.from, branch: true, model: $('modelSel').value || undefined, effort: $('effortSel').value || undefined, permissionMode: $('permSel').value,
    });
    state.watching = d.sessionId;
    state.ctx = null;
    state.followLive = true;
    closeDraft();
    renderComposer();
    if (d.forked) toast(forkMsg(d, '已開新分支（新的 session），回覆會出現在這條分支上'), 5000);
  } catch (err) {
    if (state.draft) state.draft.sending = false;
    btn.disabled = false;
    el.querySelector('.hint').textContent = '';
    toast('送出失敗：' + err.message, 6000);
  }
}
$('onlyActive').addEventListener('change', renderTree);
$('fitBtn').addEventListener('click', () => {
  state.followLive = true;
  const el = document.querySelector('.node.current');
  if (el) focusNode({ x: parseFloat(el.style.left), y: parseFloat(el.style.top), h: el.offsetHeight });
});
$('toggleSide').addEventListener('click', () => $('side').classList.toggle('hidden'));

// ---------- 平移 / 縮放 ----------
function applyView() {
  const { x, y, k } = state.view;
  $('world').style.transform = `translate(${x}px,${y}px) scale(${k})`;
}
let drag = null, dragMoved = false;
$('canvas').addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || e.target.closest('.draftcard, #newBoard')) return;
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
  if (e.target.closest('.draftcard textarea, #newBoard')) return;  // 讓草稿卡裡的文字可以捲動
  e.preventDefault();
  state.followLive = false;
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

// 右側面板打開後畫布變窄，把選取的節點（含下方按鈕）平移回可見範圍。
function ensureVisible(el) {
  const c = $('canvas').getBoundingClientRect();
  const r = el.getBoundingClientRect();
  const pad = 24;
  let dx = 0, dy = 0;
  if (r.right + pad > c.right) dx = c.right - pad - r.right;
  if (r.left + dx - pad < c.left) dx = c.left + pad - r.left;
  if (r.bottom + 20 + pad > c.bottom) dy = c.bottom - pad - 20 - r.bottom;
  if (r.top + dy - pad < c.top) dy = c.top + pad - r.top;
  if (!dx && !dy) return;
  state.view.x += dx; state.view.y += dy;
  applyView();
}

// ---------- 詳細內容 ----------
let detailSig = '';
async function selectTurn(id) {
  state.selected = id;
  document.querySelectorAll('.node.sel').forEach(el => el.classList.remove('sel'));
  const el = document.querySelector(`.node[data-id="${CSS.escape(id)}"]`);
  if (el) el.classList.add('sel');
  $('detail').classList.remove('hidden');
  if (el) ensureVisible(el);
  $('detailBody').innerHTML = '<div class="muted">載入中…</div>';
  await loadDetail(id, true);
}

async function loadDetail(id, scrollTop) {
  if (!state.current) return;
  const r = await fetch(groupUrl('turn') + `?id=${encodeURIComponent(id)}`);
  if (!r.ok || state.selected !== id) return;
  const d = await r.json();
  const sig = id + ':' + d.items.length;
  if (sig === detailSig && !scrollTop) return;
  detailSig = sig;
  $('detailKind').textContent = { prompt: '提問', command: '指令', compact: '壓縮', root: '開頭' }[d.kind] || d.kind;
  fillAnnot(id);
  $('detailTime').textContent = fmtTime(d.ts);
  const parts = [];
  const imgs = (d.images || []).filter(src => /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(src))
    .map(src => `<a href="${src}" target="_blank"><img src="${src}" alt=""></a>`).join('');
  if (d.kind !== 'root') parts.push(`<div class="msg user">${esc(d.text)}${imgs ? `<div class="imgs">${imgs}</div>` : ''}</div>`);
  for (const it of d.items) {
    if (it.t === 'text') parts.push(`<div class="msg text md">${md(it.raw ? it.text.replace(/\\/g, '\\\\') : it.text)}</div>`);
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
  if (t && t.leaves.some(id => state.tree.status[id] && state.tree.status[id].running)) loadDetail(state.selected, false);
}

// ---------- 節點標註（標題、備註、tags） ----------
const annState = { id: null, tags: [], timer: null, dirty: false };
function turnAnn(id) {
  const t = state.tree && state.tree.turns.find(x => x.id === id);
  return (t && t.ann) || { title: '', note: '', tags: [] };
}
// 切換節點時填入；正在編輯同一個節點時不覆蓋（避免即時更新蓋掉輸入中的文字）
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
    el.innerHTML = `#${esc(t)}<button type="button" title="移除">✕</button>`;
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

// tag 清單：自動完成＋上方的篩選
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
  annState.id = null;
  $('detail').classList.add('hidden');
  state.selected = null;
  detailSig = '';
  document.querySelectorAll('.node.sel').forEach(el => el.classList.remove('sel'));
}
$('closeDetail').addEventListener('click', closeDetail);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && e.target.closest && e.target.closest('#annot')) { e.target.blur(); return; }
  if (e.key === 'Escape' && document.activeElement !== $('input') && !e.target.closest('.draftcard')) closeDetail();
});

// ---------- 左右面板拖拉寬度 ----------
// side：拖把在右緣，往右拉變寬；detail：拖把在左緣，往左拉變寬。
function makeResizable({ panel, handle, key, def, min, dir }) {
  const set = (w) => {
    const max = Math.max(min + 40, window.innerWidth - 420);
    w = Math.min(max, Math.max(min, Math.round(w)));
    $(panel).style.width = w + 'px';
    return w;
  };
  set(Number(store.get(key, def)) || def);
  const h = $(handle);
  let start = null;
  h.addEventListener('pointerdown', (e) => {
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
  h.addEventListener('dblclick', () => store.set(key, String(set(def))));
}
makeResizable({ panel: 'detail', handle: 'detailResizer', key: 'ct.detailW', def: 460, min: 280, dir: -1 });
makeResizable({ panel: 'side', handle: 'sideResizer', key: 'ct.sideW', def: 290, min: 180, dir: 1 });

// 輸入框高度：拖拉輸入區上緣，往上拉變高
(() => {
  const DEF = 52, ta = $('input'), h = $('inputResizer');
  const set = (px) => {
    const max = Math.max(DEF, Math.round(window.innerHeight * 0.6));
    px = Math.min(max, Math.max(44, Math.round(px)));
    ta.style.height = px + 'px';
    return px;
  };
  const saved = Number(store.get('ct.inputH', 0));
  if (saved) set(saved);
  let start = null;
  h.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    start = { y: e.clientY, h: ta.offsetHeight };
    h.setPointerCapture(e.pointerId);
    h.classList.add('dragging');
    document.body.classList.add('resizing-v');
  });
  h.addEventListener('pointermove', (e) => { if (start) set(start.h - (e.clientY - start.y)); });
  const end = () => {
    if (!start) return;
    start = null;
    h.classList.remove('dragging');
    document.body.classList.remove('resizing-v');
    store.set('ct.inputH', String(ta.offsetHeight));
  };
  h.addEventListener('pointerup', end);
  h.addEventListener('pointercancel', end);
  h.addEventListener('dblclick', () => { ta.style.height = ''; store.set('ct.inputH', ''); });
  window.addEventListener('resize', () => { if (ta.style.height) set(ta.offsetHeight); });
})();

// ---------- 輸入框 ----------
$('modelSel').value = store.get('ct.model', '');
$('permSel').value = store.get('ct.perm', 'auto');
$('effortSel').value = store.get('ct.effort', '');
$('effortSel').addEventListener('change', () => store.set('ct.effort', $('effortSel').value));
$('modelSel').addEventListener('change', () => store.set('ct.model', $('modelSel').value));
$('permSel').addEventListener('change', () => store.set('ct.perm', $('permSel').value));

// ---------- 新對話畫板：左側清單多一列，中間換成空白畫板＋起始卡片 ----------
const nbPaste = newPasteStore();
attachPaste($('nbText'), nbPaste, $('nbAttach'));

function openNewBoard({ cwd, text } = {}) {
  if (state.newBoard && state.newBoard.sending) { $('nbText').focus(); return; }
  const prev = state.current;
  if (state.es) { state.es.close(); state.es = null; }
  if (state.draftEl) state.draftEl.remove();
  state.draft = null; state.draftEl = null;
  closeDetail();
  state.newBoard = { prev, sending: false };
  state.current = null; state.tree = null; state.ctx = null; state.watching = null;
  $('nodes').innerHTML = ''; $('edges').innerHTML = ''; $('draftLayer').innerHTML = '';
  // 最近用過的工作目錄（依更新時間）
  const cwds = [...new Set(state.groups.map(g => g.cwd).filter(Boolean))];
  $('cwdList').innerHTML = cwds.slice(0, 30).map(c => `<option value="${esc(c)}">`).join('');
  $('nbCwd').value = cwd || (prev && prev.cwd) || cwds[0] || '';
  $('nbText').value = text || '';
  resetPaste(nbPaste);
  $('nbAttach').classList.add('hidden');
  $('nbSend').disabled = false;
  $('nbCancel').disabled = false;
  $('nbHint').textContent = '模型、effort、權限沿用下方的設定';
  $('newBoard').classList.remove('hidden');
  $('composer').classList.add('newboard');
  $('sessTitle').textContent = '新對話';
  $('sessSub').textContent = '尚未送出';
  history.replaceState(null, '', '#');
  renderGroupList(); renderTree(); renderComposer();
  $(cwd || !$('nbCwd').value ? 'nbCwd' : 'nbText').focus();
  if (text) $('nbText').focus();
}

// reopen：取消時回到原本的對話
function closeNewBoard(reopen) {
  const nb = state.newBoard;
  if (!nb) return;
  state.newBoard = null;
  $('newBoard').classList.add('hidden');
  $('composer').classList.remove('newboard');
  if (reopen) {
    if (nb.prev) openGroup(nb.prev);
    else { $('sessTitle').textContent = 'Claude Tree'; $('sessSub').textContent = ''; renderGroupList(); renderTree(); renderComposer(); }
  }
}

async function startNewConversation() {
  const nb = state.newBoard;
  if (!nb || nb.sending) return;
  const cwd = $('nbCwd').value.trim();
  const { text, images } = expandPaste($('nbText').value.trim(), nbPaste);
  if (!cwd) { $('nbCwd').focus(); toast('請先填工作目錄'); return; }
  if (!text.trim()) { $('nbText').focus(); return; }
  nb.sending = true;
  nb.title = text;
  $('nbSend').disabled = true;
  $('nbCancel').disabled = true;
  $('nbHint').innerHTML = '<span class="spin">◐</span> 啟動中…第一筆紀錄寫入後就會切換過去';
  renderGroupList();
  try {
    const d = await post('/api/new', {
      cwd, text, images, model: $('modelSel').value || undefined, effort: $('effortSel').value || undefined, permissionMode: $('permSel').value,
    });
    nb.sessionId = d.sessionId;
    await openWhenReady(d.sessionId);
    if (state.newBoard === nb) {  // 等太久沒出現：讓使用者可以再試
      nb.sending = false;
      $('nbSend').disabled = false;
      $('nbCancel').disabled = false;
      $('nbHint').textContent = '對話沒有出現，請檢查工作目錄後再試';
      renderGroupList();
    }
  } catch (err) {
    nb.sending = false;
    $('nbSend').disabled = false;
    $('nbCancel').disabled = false;
    $('nbHint').textContent = '';
    renderGroupList();
    toast('開始對話失敗：' + err.message, 6000);
  }
}

$('newBtn').addEventListener('click', () => openNewBoard());
$('nbSend').addEventListener('click', startNewConversation);
$('nbCancel').addEventListener('click', () => closeNewBoard(true));
$('nbText').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); startNewConversation(); }
  else if (e.key === 'Escape' && !(state.newBoard && state.newBoard.sending)) { e.preventDefault(); closeNewBoard(true); }
});
$('nbCwd').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); $('nbText').focus(); }
  else if (e.key === 'Escape' && !(state.newBoard && state.newBoard.sending)) { e.preventDefault(); closeNewBoard(true); }
});

function ctxTurn() {
  if (!state.tree) return null;
  const id = state.ctx || (state.tree.turns.find(t => t.current) || {}).id;
  return state.tree.turns.find(t => t.id === id) || null;
}

// 排隊中的訊息（狀態列上，可個別取消）
function queueHtml(st) {
  const items = Object.entries(st).flatMap(([sid, v]) => (v.queue || []).map(q => ({ sid, ...q })));
  if (!items.length) return '';
  return ` · <span class="queue">⧗ 排隊 ${items.length} 則（畫板上可取消）</span>`;
}
$('statusLine').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-unq]');
  if (!b || !state.current) return;
  const [sessionId, queueId] = b.dataset.unq.split('|');
  await post(groupUrl('unqueue'), { sessionId, queueId }).catch(() => {});
  toast('已取消這則排隊訊息');
});

function renderComposer() {
  const chip = $('ctxChip');
  if (state.newBoard) {
    chip.textContent = '新對話的設定：';
    chip.title = '';
    chip.classList.remove('custom');
    $('ctxReset').classList.add('hidden');
  } else {
    const t = ctxTurn();
    chip.textContent = t ? `${state.ctx ? '從這裡接續' : '接續最新'}：${oneLine(t.kind === 'root' ? '（開頭）' : t.text)}` : '尚未選擇對話';
    chip.title = t ? t.text : '';
    chip.classList.toggle('custom', !!state.ctx);
    $('ctxReset').classList.toggle('hidden', !state.ctx);
  }
  // 執行狀態
  const tree = state.tree;
  const st = tree ? tree.status : {};
  const running = Object.entries(st).filter(([, v]) => v.running);
  const line = $('statusLine');
  line.classList.remove('err');
  $('stopBtn').classList.toggle('hidden', running.length === 0);
  if (running.length) {
    const secs = Math.round((Date.now() - running[0][1].since) / 1000);
    line.innerHTML = `<span class="spin">◐</span> Claude 執行中（${running.map(([id]) => sessionLabel(id)).join('、')}，${secs} 秒）` + queueHtml(st);
  } else if (state.watching && st[state.watching]) {
    const r = st[state.watching];
    if (r.error) { line.textContent = '✗ ' + oneLine(r.error, 200); line.classList.add('err'); }
    else if (r.stopped) line.textContent = '已停止';
    else line.textContent = `✓ 完成${r.cost ? `（$${r.cost.toFixed(4)}）` : ''}`;
    if (r.denials && r.denials.length) {
      line.textContent += ` · 有 ${r.denials.length} 個工具被權限擋下：${oneLine(r.denials.join('；'), 120)}（可改權限模式後再試）`;
      line.classList.add('err');
    }
  } else line.textContent = '';
}
setInterval(() => { if (state.tree && Object.values(state.tree.status).some(v => v.running)) renderComposer(); }, 1000);

$('ctxReset').addEventListener('click', () => {
  state.ctx = null;
  renderTree(); renderComposer();
});

// ---------- 「/」指令自動完成 ----------
const cmdState = { cwd: null, list: [], items: [], idx: 0, open: false, loading: null };

async function loadCommands(cwd) {
  cwd = cwd || '';
  if (cmdState.cwd === cwd && cmdState.list.length) return;
  cmdState.cwd = cwd;
  const p = fetch(`/api/commands?cwd=${encodeURIComponent(cwd)}`).then(r => r.json()).then(d => {
    if (cmdState.cwd === cwd) cmdState.list = d.commands || [];
  }).catch(() => {});
  cmdState.loading = p;
  return p;
}
const composerCwd = () => (state.newBoard ? $('nbCwd').value.trim() : (state.tree && state.tree.cwd) || (state.current && state.current.cwd) || '');

// 只在輸入框開頭輸入「/指令」時觸發（和 Claude Code 一樣）
function slashQuery() {
  const ta = $('input');
  const before = ta.value.slice(0, ta.selectionStart);
  const m = before.match(/^\/([^\s]*)$/);
  return m ? m[1].toLowerCase() : null;
}

async function updateCmdMenu() {
  const q = slashQuery();
  if (q === null) return closeCmdMenu();
  await loadCommands(composerCwd());
  if (slashQuery() === null) return closeCmdMenu();
  const scored = [];
  for (const c of cmdState.list) {
    const n = c.name.toLowerCase();
    const base = n.includes(':') ? n.split(':').pop() : n;
    const s = !q ? 2 : n.startsWith(q) || base.startsWith(q) ? 0 : n.includes(q) ? 1 : (c.desc || '').toLowerCase().includes(q) ? 3 : -1;
    if (s >= 0) scored.push([s, c]);
  }
  scored.sort((a, b) => a[0] - b[0]);
  cmdState.items = scored.map(x => x[1]).slice(0, 80);
  if (cmdState.idx >= cmdState.items.length) cmdState.idx = 0;
  cmdState.open = true;
  renderCmdMenu();
}

function renderCmdMenu() {
  const ul = $('cmdMenu');
  ul.classList.remove('hidden');
  if (!cmdState.items.length) {
    ul.innerHTML = '<li class="empty-row">沒有符合的指令（對話送出一次後，清單會更新成完整版本）</li>';
    return;
  }
  const kindName = { skill: 'skill', command: '指令', builtin: '內建' };
  ul.innerHTML = cmdState.items.map((c, i) => `<li data-i="${i}" class="${i === cmdState.idx ? 'on' : ''}" title="${esc(c.desc)}">
      <span class="n">/${esc(c.name)}</span><span class="d">${esc(c.desc)}</span><span class="k">${c.info ? '查詢' : c.local ? '我的' : kindName[c.kind] || ''}</span></li>`).join('');
  const on = ul.querySelector('li.on');
  if (on) on.scrollIntoView({ block: 'nearest' });
}

function closeCmdMenu() {
  cmdState.open = false;
  cmdState.idx = 0;
  $('cmdMenu').classList.add('hidden');
}

function applyCmd(c) {
  const ta = $('input');
  const rest = ta.value.slice(ta.selectionStart).replace(/^\S*/, '');
  ta.value = `/${c.name} ${rest.replace(/^\s+/, '')}`;
  const pos = c.name.length + 2;
  ta.setSelectionRange(pos, pos);
  closeCmdMenu();
  ta.focus();
}

$('cmdMenu').addEventListener('mousedown', (e) => {
  const li = e.target.closest('li[data-i]');
  if (!li) return;
  e.preventDefault();  // 不讓輸入框失去焦點
  applyCmd(cmdState.items[Number(li.dataset.i)]);
});
$('input').addEventListener('input', updateCmdMenu);
$('input').addEventListener('click', updateCmdMenu);
$('input').addEventListener('blur', () => setTimeout(closeCmdMenu, 150));

$('input').addEventListener('keydown', (e) => {
  if (cmdState.open && !e.isComposing && e.keyCode !== 229) {
    const n = cmdState.items.length;
    if (e.key === 'ArrowDown' && n) { e.preventDefault(); cmdState.idx = (cmdState.idx + 1) % n; renderCmdMenu(); return; }
    if (e.key === 'ArrowUp' && n) { e.preventDefault(); cmdState.idx = (cmdState.idx - 1 + n) % n; renderCmdMenu(); return; }
    if ((e.key === 'Enter' || e.key === 'Tab') && n && !e.shiftKey) {
      const c = cmdState.items[cmdState.idx];
      // 已經完整輸入指令名稱時，Enter 直接送出
      if (!(e.key === 'Enter' && slashQuery() === c.name.toLowerCase())) { e.preventDefault(); applyCmd(c); return; }
    }
    if (e.key === 'Escape') { e.preventDefault(); closeCmdMenu(); return; }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
});

$('stopBtn').addEventListener('click', async () => {
  const st = state.tree ? state.tree.status : {};
  const back = [];
  for (const [id, v] of Object.entries(st)) {
    if (!v.running && !(v.queue && v.queue.length)) continue;
    const d = await post(groupUrl('stop'), { sessionId: id }).catch(() => null);
    if (d && d.returned) back.push(...d.returned);
  }
  if (back.length) {
    const cur = $('input').value.trim();
    $('input').value = [...back, cur].filter(Boolean).join('\n\n');
    $('input').dispatchEvent(new Event('input'));
    toast(`已停止，${back.length} 則排隊中的訊息放回輸入框`);
  }
});

// ---------- 查詢類指令（/usage、/context…）：結果顯示在浮動視窗，不在樹上新增節點 ----------
async function isInfoCommand(text) {
  const m = text.match(/^\/([\w:.-]+)\s*$/);
  if (!m) return false;
  await loadCommands(composerCwd());
  if (cmdState.loading) await cmdState.loading;
  return cmdState.list.some(c => c.name === m[1] && c.info);
}
let infoSeq = 0, infoLast = '';
async function showInfo(text) {
  const seq = ++infoSeq;
  infoLast = text;
  $('infoTitle').textContent = text;
  $('infoMeta').textContent = '執行中…';
  $('infoPop').classList.add('loading');
  $('infoBody').innerHTML = '<div class="im-skel"><i></i><i></i><i></i></div>';
  $('infoPop').classList.remove('hidden');
  try {
    const body = { text, from: state.ctx || undefined, cwd: state.newBoard ? $('nbCwd').value.trim() : undefined };
    const d = await post(state.current && !state.newBoard ? groupUrl('info') : '/api/info', body);
    if (seq !== infoSeq) return;
    if (d.text) renderInfo($('infoBody'), d.text);
    else $('infoBody').innerHTML = '<div class="muted">（沒有輸出）</div>';
    $('infoMeta').textContent = `查詢結果 · ${new Date().toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' })} · 不會寫進對話`;
  } catch (err) {
    if (seq !== infoSeq) return;
    $('infoBody').innerHTML = `<div class="im-err">執行失敗：${esc(err.message)}</div>`;
    $('infoMeta').textContent = '查詢失敗';
  } finally {
    if (seq === infoSeq) $('infoPop').classList.remove('loading');
  }
}
function closeInfo() { infoSeq++; $('infoPop').classList.add('hidden'); }
$('infoClose').addEventListener('click', closeInfo);
$('infoRefresh').addEventListener('click', () => { if (infoLast) showInfo(infoLast); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('infoPop').classList.contains('hidden')) closeInfo(); });
document.addEventListener('pointerdown', (e) => {
  if (!$('infoPop').classList.contains('hidden') && !e.target.closest('#infoPop') && !e.target.closest('#composer')) closeInfo();
});

const composerPaste = newPasteStore();
const renderComposerAttach = attachPaste($('input'), composerPaste, $('attachBar'));
function clearComposer() {
  $('input').value = '';
  resetPaste(composerPaste);
  renderComposerAttach();
}

let composerSending = false;
function forkMsg(d, fallback) {
  return d.reason === 'external'
    ? '這個 session 正在終端機（WezTerm／VS Code）中開著，為避免兩邊同時寫入同一個檔案，已分岔成新的 session'
    : fallback;
}

$('composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (composerSending) return;  // 連按 Enter 不重複送出
  const { text, images } = expandPaste($('input').value.trim(), composerPaste);
  if (!text.trim()) return;
  composerSending = true;
  try { if (!images.length && await isInfoCommand(text)) { composerSending = false; clearComposer(); closeCmdMenu(); return showInfo(text); } }
  catch { /* 讀不到指令清單就當一般訊息 */ }
  const opts = { text, images, model: $('modelSel').value || undefined, effort: $('effortSel').value || undefined, permissionMode: $('permSel').value };
  $('sendBtn').disabled = true;
  try {
    {
      if (!state.current) throw new Error('請先選擇對話，或按「＋ 新對話」');
      const d = await post(groupUrl('send'), { ...opts, from: state.ctx || undefined });
      clearComposer();
      state.watching = d.sessionId;
      if (d.queued) toast('這條分支正在回覆中，訊息已排隊，這個回合結束後會自動送出', 4000);
      if (d.forked) toast(forkMsg(d, '已從這個節點分岔出新的 session，回覆會出現在新分支上'), 5000);
      state.ctx = null;
      state.followLive = true;
      renderTree(); renderComposer();
    }
  } catch (err) { toast('送出失敗：' + err.message, 6000); }
  finally { composerSending = false; $('sendBtn').disabled = false; $('input').focus(); }
});

// 新對話的 session 檔要等 claude 寫入第一筆才查得到。
async function openWhenReady(sessionId) {
  for (let i = 0; i < 60; i++) {
    const r = await fetch(`/api/find?session=${encodeURIComponent(sessionId)}${i >= 50 ? '&any=1' : ''}`);
    if (r.ok) {
      const { group } = await r.json();
      await loadGroups();
      const g = state.groups.find(x => x.key === group) || { key: group, title: '新對話', cwd: '', sessions: [sessionId] };
      openGroup(g);
      state.watching = sessionId;
      return;
    }
    await new Promise(res => setTimeout(res, 700));
  }
  toast('新對話一直沒有出現，請檢查工作目錄或 claude 是否能執行', 6000);
}

// ---------- 啟動 ----------
(async function init() {
  applyView();
  renderComposer();
  const key = location.hash.slice(1);
  await loadGroups();
  // 開啟網址指定的群組，沒有的話開最近更新的那個
  const g = (key && state.groups.find(x => x.key === key)) || state.groups[0];
  if (g && !state.current) openGroup(g);
  setInterval(loadGroups, 3000);
})();
