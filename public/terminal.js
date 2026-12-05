// 內嵌終端機面板（xterm.js + WebSocket）：取代自製輸入框，直接操作原生互動式 Claude Code CLI。
'use strict';

window.TermPanel = (() => {
  const $ = (id) => document.getElementById(id);
  const store = {
    get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
  };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // 深色暖調終端機配色，與 Claude Code TUI 呈現效果一致且對比清晰
  const DARK_THEME = {
    background: '#141412',
    foreground: '#ecebe6',
    cursor: '#e07a56',
    cursorAccent: '#141412',
    selectionBackground: 'rgba(224, 122, 86, 0.32)',
    black: '#24231f',
    red: '#e06c75',
    green: '#7bc275',
    yellow: '#e5c07b',
    blue: '#7aa2f7',
    magenta: '#c678dd',
    cyan: '#56b6c2',
    white: '#d8d6cf',
    brightBlack: '#938f86',
    brightRed: '#ff7a6b',
    brightGreen: '#98d892',
    brightYellow: '#f0d399',
    brightBlue: '#9ab8ff',
    brightMagenta: '#da98ef',
    brightCyan: '#7ad0db',
    brightWhite: '#ffffff',
  };

  const tabs = new Map(); // termId -> { meta, term, fit, ws, slotEl, busyTimer }
  let activeId = null;
  let collapsed = store.get('ct.termCollapsed', '0') === '1';
  let onSelectTabCb = null;
  let onNotifyCb = null;
  let postFn = null;

  function notify(msg, ms = 3500) {
    if (onNotifyCb) onNotifyCb(msg, ms);
  }

  function wsUrl(id) {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}/ws/term/${encodeURIComponent(id)}`;
  }

  function setCollapsed(next) {
    collapsed = !!next;
    $('termPanel').classList.toggle('collapsed', collapsed);
    const btn = $('termToggleBtn');
    btn.innerHTML = window.Icons
      ? window.Icons.svg(collapsed ? 'chevron-up' : 'chevron-down', 'ico-sm')
      : (collapsed ? '▴' : '▾');
    btn.setAttribute('aria-expanded', String(!collapsed));
    store.set('ct.termCollapsed', collapsed ? '1' : '0');
    if (!collapsed) fitActive();
  }

  function renderTabs() {
    const list = [...tabs.values()];
    $('termEmpty').classList.toggle('hidden', list.length > 0);
    const active = activeId ? tabs.get(activeId) : null;
    $('termRestartBtn').classList.toggle('hidden', !active || active.meta.alive);
    const closeIco = window.Icons ? window.Icons.svg('x', 'ico-xs') : '✕';
    $('termTabs').innerHTML = list.map(({ meta }) => {
      const dotCls = !meta.alive ? 'dead' : (meta.busy ? 'busy' : '');
      const eng = meta.engine === 'agy' ? 'agy' : 'claude';
      const isOn = meta.id === activeId;
      const title = `[${eng}] ${meta.label}\n${meta.cwd}${meta.alive ? '' : `（已結束，代碼 ${meta.exitCode ?? '?'}）`}`;
      return `<div class="term-tab-wrap ${isOn ? 'on' : ''}" title="${esc(title)}">
        <button type="button" class="term-tab" aria-pressed="${isOn}" data-id="${esc(meta.id)}">
          <span class="dot ${dotCls}" aria-hidden="true"></span>
          <span class="src-badge ${eng}">${eng === 'agy' ? 'agy' : 'C'}</span>
          <span class="lbl">${esc(meta.label)}</span>
        </button>
        <button type="button" class="term-tab-x" data-close="${esc(meta.id)}" aria-label="關閉分頁 ${esc(meta.label)}" title="關閉終端機分頁">${closeIco}</button>
      </div>`;
    }).join('');
  }

  function fitActive() {
    if (collapsed || !activeId) return;
    const entry = tabs.get(activeId);
    if (!entry) return;
    try {
      entry.fit.fit();
      if (entry.ws && entry.ws.readyState === 1) {
        entry.ws.send(JSON.stringify({ type: 'resize', cols: entry.term.cols, rows: entry.term.rows }));
      }
    } catch { /* container might be hidden */ }
  }

  function selectTab(id, { focus = true, notifyParent = true } = {}) {
    if (!tabs.has(id)) return;
    activeId = id;
    if (collapsed) setCollapsed(false);
    for (const [tid, entry] of tabs) {
      entry.slotEl.classList.toggle('hidden', tid !== id);
    }
    renderTabs();
    requestAnimationFrame(() => {
      fitActive();
      const entry = tabs.get(id);
      if (focus && entry) entry.term.focus();
    });
    if (notifyParent && onSelectTabCb) {
      const entry = tabs.get(id);
      if (entry) onSelectTabCb(entry.meta);
    }
  }

  function createSlot(meta) {
    if (tabs.has(meta.id)) {
      const existing = tabs.get(meta.id);
      Object.assign(existing.meta, meta);
      renderTabs();
      return existing;
    }
    const slotEl = document.createElement('div');
    slotEl.className = 'term-slot hidden';
    $('termStage').appendChild(slotEl);

    const term = new window.Terminal({
      cursorBlink: true,
      fontSize: 13,
      lineHeight: 1.25,
      fontFamily: '"Cascadia Mono", "JetBrains Mono", "SF Mono", Menlo, Consolas, monospace',
      scrollback: 5000,
      theme: DARK_THEME,
      allowProposedApi: true,
    });
    const fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);
    if (window.WebLinksAddon) {
      term.loadAddon(new window.WebLinksAddon.WebLinksAddon((e, uri) => {
        window.open(uri, '_blank', 'noopener,noreferrer');
      }));
    }
    term.open(slotEl);

    // 複製／貼上捷徑：有選取文字時 Ctrl+C / Cmd+C 複製，沒選取時 Ctrl+C 照常送中斷訊號給 Claude
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true;
      const isMac = navigator.platform.toUpperCase().includes('MAC');
      const mod = isMac ? e.metaKey : (e.ctrlKey && e.shiftKey);
      const key = e.key.toLowerCase();
      if ((mod && key === 'c') || (e.ctrlKey && !e.shiftKey && !e.metaKey && key === 'c' && term.hasSelection())) {
        const sel = term.getSelection();
        if (sel) {
          navigator.clipboard.writeText(sel).catch(() => {});
          term.clearSelection();
          return false;
        }
      }
      // 讓瀏覽器原生處理貼上事件（xterm 會自動接住 paste 送進 PTY）
      if (mod && key === 'v') return false;
      return true;
    });

    const entry = { meta: { ...meta }, term, fit, ws: null, slotEl, busyTimer: null };
    tabs.set(meta.id, entry);

    term.onData((data) => {
      if (entry.ws && entry.ws.readyState === 1) {
        entry.ws.send(JSON.stringify({ type: 'input', data }));
      }
    });

    connectWs(entry);
    renderTabs();
    return entry;
  }

  function connectWs(entry) {
    if (entry.ws) { try { entry.ws.close(); } catch { /* ignore */ } }
    const ws = new WebSocket(wsUrl(entry.meta.id));
    entry.ws = ws;
    ws.addEventListener('open', () => {
      if (entry.meta.id === activeId) fitActive();
    });
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'init') {
        if (msg.term) Object.assign(entry.meta, msg.term);
        if (msg.data) entry.term.write(msg.data);
        renderTabs();
        if (entry.meta.id === activeId) fitActive();
      } else if (msg.type === 'data') {
        entry.term.write(msg.data);
        if (entry.meta.alive) {
          if (!entry.meta.busy) { entry.meta.busy = true; renderTabs(); }
          clearTimeout(entry.busyTimer);
          entry.busyTimer = setTimeout(() => { entry.meta.busy = false; renderTabs(); }, 2500);
        }
      } else if (msg.type === 'exit') {
        entry.meta.alive = false;
        entry.meta.busy = false;
        entry.meta.exitCode = msg.exitCode;
        clearTimeout(entry.busyTimer);
        renderTabs();
      } else if (msg.type === 'error') {
        entry.term.writeln(`\r\n\x1b[31m${msg.message}\x1b[0m`);
      }
    });
  }

  async function closeTab(id) {
    const entry = tabs.get(id);
    if (!entry) return;
    if (postFn) await postFn(`/api/terminals/${encodeURIComponent(id)}/close`, {}).catch(() => {});
    clearTimeout(entry.busyTimer);
    if (entry.ws) { try { entry.ws.close(); } catch { /* ignore */ } }
    entry.term.dispose();
    entry.slotEl.remove();
    tabs.delete(id);
    if (activeId === id) {
      const next = [...tabs.keys()].pop() || null;
      activeId = null;
      if (next) selectTab(next, { focus: true, notifyParent: false });
      else renderTabs();
    } else {
      renderTabs();
    }
  }

  async function restartActive() {
    if (!activeId || !postFn) return;
    const entry = tabs.get(activeId);
    if (!entry || entry.meta.alive) return;
    try {
      const d = await postFn(`/api/terminals/${encodeURIComponent(activeId)}/restart`, {});
      if (d.term) Object.assign(entry.meta, d.term);
      renderTabs();
      fitActive();
      entry.term.focus();
    } catch (err) {
      notify('重啟失敗：' + err.message, 5000);
    }
  }

  // 估算目前面板能放幾欄幾列（新開 PTY 時一起送給後端）
  function estimateSize() {
    const rect = $('termStage').getBoundingClientRect();
    const cols = rect.width > 100 ? Math.max(40, Math.floor((rect.width - 20) / 8)) : 100;
    const rows = rect.height > 60 ? Math.max(8, Math.floor((rect.height - 16) / 17)) : 20;
    return { cols, rows };
  }

  function openOrFocus(meta, { focus = true } = {}) {
    createSlot(meta);
    selectTab(meta.id, { focus, notifyParent: false });
  }

  function focusBySession(sessionId) {
    for (const [id, entry] of tabs) {
      if (entry.meta.sessionId === sessionId) {
        selectTab(id, { focus: true, notifyParent: false });
        return true;
      }
    }
    return false;
  }

  async function syncFromServer() {
    let list;
    try { list = await (await fetch('/api/terminals')).json(); } catch { return; }
    const ids = new Set(list.map(t => t.id));
    for (const meta of list) {
      if (tabs.has(meta.id)) Object.assign(tabs.get(meta.id).meta, meta);
      else createSlot(meta);
    }
    for (const id of [...tabs.keys()]) {
      if (!ids.has(id)) {
        const entry = tabs.get(id);
        clearTimeout(entry.busyTimer);
        if (entry.ws) { try { entry.ws.close(); } catch { /* ignore */ } }
        entry.term.dispose();
        entry.slotEl.remove();
        tabs.delete(id);
        if (activeId === id) activeId = null;
      }
    }
    if (!activeId && list.length) selectTab(list[list.length - 1].id, { focus: false, notifyParent: false });
    else renderTabs();
  }

  function initHeightResizer() {
    const panel = $('termPanel'), h = $('termResizer'), DEF = 320;
    const set = (px) => {
      const max = Math.max(180, Math.round(window.innerHeight * 0.75));
      px = Math.min(max, Math.max(120, Math.round(px)));
      panel.style.height = px + 'px';
      return px;
    };
    const saved = Number(store.get('ct.termH', 0));
    if (saved) set(saved);
    if (collapsed) setCollapsed(true);

    let start = null;
    h.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      start = { y: e.clientY, h: panel.offsetHeight };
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
      store.set('ct.termH', String(panel.offsetHeight));
      fitActive();
    };
    h.addEventListener('pointerup', end);
    h.addEventListener('pointercancel', end);
    h.addEventListener('dblclick', () => { store.set('ct.termH', String(set(DEF))); fitActive(); });
  }

  function init({ post, onSelectTab, onNotify } = {}) {
    postFn = post;
    onSelectTabCb = onSelectTab;
    onNotifyCb = onNotify;
    initHeightResizer();

    $('termToggleBtn').addEventListener('click', () => setCollapsed(!collapsed));
    $('termRestartBtn').addEventListener('click', restartActive);
    $('termTabs').addEventListener('click', (e) => {
      const x = e.target.closest('[data-close]');
      if (x) { e.stopPropagation(); closeTab(x.dataset.close); return; }
      const tab = e.target.closest('.term-tab[data-id]');
      if (tab) selectTab(tab.dataset.id, { focus: true, notifyParent: true });
    });

    // 容器尺寸變動時（拖拉左右面板、上下把手、縮放視窗）自動重新 fit 並同步 PTY 欄列數
    let fitTimer = null;
    const ro = new ResizeObserver(() => {
      clearTimeout(fitTimer);
      fitTimer = setTimeout(fitActive, 40);
    });
    ro.observe($('termStage'));

    syncFromServer();
    setInterval(syncFromServer, 5000);
  }

  return { init, openOrFocus, focusBySession, estimateSize, syncFromServer, fitActive };
})();
