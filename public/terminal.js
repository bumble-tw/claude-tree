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

  const tabs = new Map(); // termId -> { meta, term, fit, ws, slotEl, busyTimer, ... }
  let activeId = null;
  let collapsed = store.get('ct.termCollapsed', '0') === '1';
  let termWide = store.get('ct.termWide', '0') === '1';
  let onSelectTabCb = null;
  let onCloseTabCb = null;
  let onNotifyCb = null;
  let onTermsChangeCb = null;
  let postFn = null;
  let lastTabsSig = '';
  let lastLiveSig = '';
  let lastTermsEtag = '';
  let autoHibEnabled = true;
  let autoHibMs = 45 * 60 * 1000;

  const ACK_BATCH_BYTES = 8192;
  const ACK_FLUSH_MS = 120;
  // 最末欄與右側 14px 捲軸之間保留最小安全間距，避免高 DPI／縮放／寬字元貼邊或被捲軸遮擋
  const RIGHT_GUTTER_PX = 6;
  const SCROLLBAR_FALLBACK_PX = 14;

  function syncTabVisibility() {
    const pageVisible = !document.hidden;
    for (const [tid, entry] of tabs) {
      const isVis = pageVisible && !collapsed && tid === activeId;
      if (entry.term) {
        try { entry.term.options.cursorBlink = isVis; } catch { /* ignore */ }
      }
      if (entry.ws && entry.ws.readyState === 1 && entry.lastSentVisible !== isVis) {
        entry.lastSentVisible = isVis;
        try { entry.ws.send(JSON.stringify({ type: 'visibility', visible: isVis })); } catch { /* ignore */ }
      }
    }
  }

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
    syncTabVisibility();
    if (!collapsed) fitActive();
  }

  function setTermWide(next) {
    termWide = !!next;
    const mainEl = document.querySelector('.main');
    if (mainEl) mainEl.classList.toggle('term-wide', termWide);
    const btn = $('termWideBtn');
    if (btn) {
      btn.classList.toggle('on', termWide);
      btn.setAttribute('aria-pressed', String(termWide));
      btn.title = termWide
        ? '恢復終端機與右拉欄並列（目前為置底全寬展開）'
        : '終端機置底全寬展開（右拉欄改與畫布並排）';
    }
    store.set('ct.termWide', termWide ? '1' : '0');
    requestAnimationFrame(() => fitActive());
  }

  function getLiveGroupMap() {
    const map = new Map();
    for (const { meta } of tabs.values()) {
      if (!meta || !meta.alive || !meta.groupKey) continue;
      const prev = map.get(meta.groupKey);
      map.set(meta.groupKey, { busy: !!(prev && prev.busy) || !!meta.busy });
    }
    return map;
  }

  function getActiveMeta() {
    const active = activeId ? tabs.get(activeId) : null;
    return active && active.meta ? { ...active.meta } : null;
  }

  function notifyLiveChange() {
    if (!onTermsChangeCb) return;
    const map = getLiveGroupMap();
    const active = getActiveMeta();
    const activeSig = active
      ? `${active.id}:${active.sessionId || ''}:${active.groupKey || ''}:${active.alive ? 1 : 0}:${active.busy ? 1 : 0}`
      : '';
    const sig = activeSig + '#' + [...map.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k}:${v.busy ? 1 : 0}`).join('|');
    if (sig === lastLiveSig) return;
    lastLiveSig = sig;
    onTermsChangeCb(map, active);
  }

  const DEFAULT_IDLE_WARN_MS = 40 * 60 * 1000; // 40 分鐘（避開 Claude Code 55 分鐘背景自動壓縮）
  const MULTI_CLAUDE_TAB_HINT = 3;             // 同時開啟 3 個以上 Claude 分頁即提供「關其他分頁」快捷鈕

  function getIdleInfo(meta, now = Date.now()) {
    const isClaude = meta && meta.alive && (!meta.engine || meta.engine === 'claude');
    if (!isClaude || meta.busy) return { idleMs: 0, idleMin: 0, warn: false };
    const lastAt = meta.lastActivityAt || meta.lastActiveAt || meta.startedAt || now;
    const warnMs = Number(meta.idleWarnMs) > 0 ? Number(meta.idleWarnMs) : DEFAULT_IDLE_WARN_MS;
    const idleMs = Math.max(0, now - lastAt);
    return { idleMs, idleMin: Math.floor(idleMs / 60000), warn: idleMs >= warnMs };
  }

  function updateIdleActionBtn(list, now = Date.now()) {
    const btn = $('termCloseIdleBtn');
    const lbl = $('termCloseIdleLbl');
    if (!btn || !lbl) return;
    const liveClaude = list.filter(({ meta }) => meta && meta.alive && (!meta.engine || meta.engine === 'claude'));
    const idleWarnTabs = liveClaude.filter(({ meta }) => getIdleInfo(meta, now).warn);
    const otherLiveNonBusy = liveClaude.filter(({ meta }) => meta.id !== activeId && !meta.busy);
    if (idleWarnTabs.length > 0) {
      btn.classList.remove('hidden');
      btn.classList.add('is-warn');
      btn.dataset.mode = 'idle';
      lbl.textContent = `清理閒置 (${idleWarnTabs.length})`;
      btn.title = `有 ${idleWarnTabs.length} 個 Claude 分頁已閒置逾 40 分鐘；點擊一鍵關閉以避免滿 55 分鐘觸發背景 auto-compact 與 1h Cache 重建`;
    } else if (liveClaude.length >= MULTI_CLAUDE_TAB_HINT && otherLiveNonBusy.length > 0) {
      btn.classList.remove('hidden', 'is-warn');
      btn.dataset.mode = 'others';
      lbl.textContent = `關其他分頁 (${otherLiveNonBusy.length})`;
      btn.title = `目前同時開啟 ${liveClaude.length} 個 Claude 分頁；探索完畢的分支建議隨手關閉，避免閒置 55 分鐘集體觸發背景壓縮`;
    } else {
      btn.classList.add('hidden');
      btn.classList.remove('is-warn');
      btn.dataset.mode = '';
    }
  }

  function updateAutoHibBtn() {
    const btn = $('termAutoHibBtn');
    if (!btn) return;
    const mins = Math.max(1, Math.round(autoHibMs / 60000));
    btn.classList.toggle('on', autoHibEnabled);
    btn.setAttribute('aria-pressed', String(autoHibEnabled));
    btn.title = autoHibEnabled
      ? `閒置自動休眠已開啟：Claude 分頁閒置滿 ${mins} 分鐘自動休眠（保留分頁與畫面、點一下喚醒），避免 55 分鐘集體背景壓縮`
      : `閒置自動休眠已關閉：點擊開啟（滿 ${mins} 分鐘自動休眠防集體背景壓縮）`;
  }

  async function toggleAutoHibernate() {
    if (!postFn) return;
    const next = !autoHibEnabled;
    try {
      const res = await postFn('/api/terminals/auto-hibernate', { enabled: next });
      if (res) {
        autoHibEnabled = !!res.enabled;
        if (Number(res.ms) > 0) autoHibMs = Number(res.ms);
      } else {
        autoHibEnabled = next;
      }
      updateAutoHibBtn();
      const mins = Math.max(1, Math.round(autoHibMs / 60000));
      notify(autoHibEnabled
        ? `已開啟閒置自動休眠（Claude 分頁閒置滿 ${mins} 分鐘自動休眠，避開 55 分鐘背景壓縮）`
        : '已關閉閒置自動休眠（改由手動關閉分頁）', 3600);
    } catch (err) {
      notify('切換自動休眠失敗：' + err.message, 4000);
    }
  }

  function renderTabs(force = false) {
    const now = Date.now();
    const list = [...tabs.values()];
    $('termEmpty').classList.toggle('hidden', list.length > 0);
    const active = activeId ? tabs.get(activeId) : null;
    const restartBtn = $('termRestartBtn');
    const restartLbl = $('termRestartLbl');
    const isActiveHib = !!(active && !active.meta.alive && active.meta.hibernated);
    restartBtn.classList.toggle('hidden', !active || active.meta.alive);
    restartBtn.classList.toggle('is-wake', isActiveHib);
    if (restartLbl) restartLbl.textContent = isActiveHib ? '喚醒續聊' : '重啟';
    restartBtn.title = isActiveHib
      ? '從自動休眠狀態喚醒並以 --resume 無縫接續對話'
      : '重新啟動這個已結束的終端機分頁';
    updateIdleActionBtn(list, now);
    updateAutoHibBtn();
    const sig = activeId + '|' + (autoHibEnabled ? 1 : 0) + '|' + list.map(({ meta, disconnected }) => {
      const idle = getIdleInfo(meta, now);
      return `${meta.id}:${meta.alive ? 1 : 0}:${meta.hibernated ? 1 : 0}:${meta.busy ? 1 : 0}:${disconnected ? 1 : 0}:${meta.engine}:${meta.label}:${meta.exitCode ?? ''}:${idle.warn ? idle.idleMin : 0}`;
    }).join('|');
    notifyLiveChange();
    if (!force && sig === lastTabsSig) return;
    lastTabsSig = sig;
    renderSwitchBtn(list, active, now);
    const closeIco = window.Icons ? window.Icons.svg('x', 'ico-xs') : '✕';
    $('termTabs').innerHTML = list.map(({ meta, disconnected }) => {
      const idle = getIdleInfo(meta, now);
      const isHib = !meta.alive && !!meta.hibernated;
      const dotCls = isHib ? 'hibernated' : (!meta.alive ? 'dead' : (meta.busy ? 'busy' : (idle.warn ? 'idle-warn' : '')));
      const eng = meta.engine === 'agy' ? 'agy' : (meta.engine === 'shell' ? 'shell' : 'claude');
      const badgeText = eng === 'agy' ? 'agy' : (eng === 'shell' ? 'CLI' : 'C');
      const engLabel = eng === 'agy' ? 'agy' : (eng === 'shell' ? 'CLI' : 'claude');
      const isOn = meta.id === activeId;
      const connHint = disconnected ? '（重新連線中…）' : '';
      const idleHint = isHib
        ? '\n已自動休眠（防止 55 分鐘背景自動壓縮）；點「喚醒續聊」即可無縫接續'
        : (idle.warn
          ? `\n⚠ 已閒置 ${idle.idleMin} 分鐘：Claude Code 閒置達 55 分鐘將觸發背景 auto-compact 與後續 1h Cache 重建，若不再續聊建議關閉此分頁`
          : '');
      const statusSuffix = meta.alive ? '' : (isHib ? '（已休眠）' : `（已結束，代碼 ${meta.exitCode ?? '?'}）`);
      const title = `[${engLabel}] ${meta.label}${connHint}\n${meta.cwd}${statusSuffix}${idleHint}`;
      const stateBadge = isHib
        ? '<span class="hib-badge" title="已自動休眠，點喚醒即可無縫續聊">休眠</span>'
        : (idle.warn ? `<span class="idle-badge" title="已閒置 ${idle.idleMin} 分鐘，接近 55 分鐘自動壓縮門檻">${idle.idleMin}m</span>` : '');
      return `<div class="term-tab-wrap ${isOn ? 'on' : ''}${isHib ? ' is-hibernated' : (idle.warn ? ' is-idle-warn' : '')}" title="${esc(title)}">
        <button type="button" class="term-tab" aria-pressed="${isOn}" data-id="${esc(meta.id)}">
          <span class="dot ${dotCls}" aria-hidden="true"></span>
          <span class="src-badge ${eng}">${badgeText}</span>
          <span class="lbl">${esc(meta.label)}${disconnected ? ' ⟳' : ''}</span>
          ${stateBadge}
        </button>
        <button type="button" class="term-tab-x" data-close="${esc(meta.id)}" aria-label="關閉分頁 ${esc(meta.label)}" title="關閉終端機分頁">${closeIco}</button>
      </div>`;
    }).join('');
  }

  // 終端機切換鈕：顯示目前分頁名稱與分頁數，點開下拉選單才列出所有分頁（切換／關閉）
  function renderSwitchBtn(list, active, now) {
    const btn = $('termSwitchBtn');
    if (!btn) return;
    btn.classList.toggle('hidden', list.length === 0);
    if (!list.length) setSwitchMenuOpen(false);
    const meta = active ? active.meta : null;
    const dot = $('termSwitchDot');
    if (dot) {
      const idle = meta ? getIdleInfo(meta, now) : { warn: false };
      const isHib = !!(meta && !meta.alive && meta.hibernated);
      dot.className = 'dot ' + (!meta ? 'dead' : (isHib ? 'hibernated' : (!meta.alive ? 'dead' : (meta.busy ? 'busy' : (idle.warn ? 'idle-warn' : '')))));
    }
    const lbl = $('termSwitchLbl');
    if (lbl) lbl.textContent = meta ? meta.label : '終端機';
    const cnt = $('termSwitchCnt');
    if (cnt) cnt.textContent = list.length > 1 ? String(list.length) : '';
    btn.title = meta
      ? `目前終端機：${meta.label}
${meta.cwd || ''}
點擊切換或關閉終端機分頁（共 ${list.length} 個）`
      : `切換或關閉終端機分頁（共 ${list.length} 個）`;
  }

  function setSwitchMenuOpen(open) {
    const menu = $('termSwitchMenu');
    const btn = $('termSwitchBtn');
    if (!menu || !btn) return;
    menu.classList.toggle('hidden', !open);
    btn.setAttribute('aria-expanded', String(!!open));
  }

  function computeSafeDimensions(entry) {
    const dims = entry.fit.proposeDimensions();
    if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) return null;
    let cols = dims.cols;
    const rows = dims.rows;
    try {
      const core = entry.term._core;
      const cellW = core && core._renderService && core._renderService.dimensions && core._renderService.dimensions.css
        ? core._renderService.dimensions.css.cell.width
        : 0;
      const parentEl = entry.term.element && entry.term.element.parentElement;
      if (cellW > 0 && parentEl) {
        const slotW = parentEl.clientWidth || parseFloat(getComputedStyle(parentEl).width) || 0;
        const termCs = getComputedStyle(entry.term.element);
        const padX = (parseFloat(termCs.paddingLeft) || 0) + (parseFloat(termCs.paddingRight) || 0);
        const sbW = entry.term.options.scrollback === 0
          ? 0
          : ((entry.term.options.overviewRuler && entry.term.options.overviewRuler.width) || SCROLLBAR_FALLBACK_PX);
        const usableW = Math.max(0, slotW - padX - sbW - RIGHT_GUTTER_PX);
        if (usableW > 0) {
          cols = Math.max(2, Math.min(cols, Math.floor(usableW / cellW)));
        }
      }
    } catch { /* fallback to FitAddon proposed cols */ }
    return { cols: Math.max(2, cols), rows: Math.max(1, rows) };
  }

  function fitActive(forceSend = false) {
    if (collapsed || !activeId) return;
    const entry = tabs.get(activeId);
    if (!entry || !entry.mounted || !entry.fit || !entry.term) return;
    try {
      const next = computeSafeDimensions(entry);
      if (next) {
        if (entry.term.cols !== next.cols || entry.term.rows !== next.rows) {
          if (entry.term._core && entry.term._core._renderService && typeof entry.term._core._renderService.clear === 'function') {
            entry.term._core._renderService.clear();
          }
          entry.term.resize(next.cols, next.rows);
        }
      } else {
        entry.fit.fit();
      }
      const cols = entry.term.cols;
      const rows = entry.term.rows;
      if (entry.ws && entry.ws.readyState === 1 && (forceSend || cols !== entry.lastCols || rows !== entry.lastRows)) {
        entry.lastCols = cols;
        entry.lastRows = rows;
        entry.ws.send(JSON.stringify({ type: 'resize', cols, rows }));
      }
    } catch { /* container might be hidden */ }
  }

  function selectTab(id, { focus = true, notifyParent = true } = {}) {
    if (!tabs.has(id)) return;
    const target = tabs.get(id);
    activeId = id;
    target.lastSelectedAt = Date.now();
    if (collapsed) setCollapsed(false);
    // 先隱藏其他分頁再掛載目標分頁，確保 term.open(slotEl) 在可見容器內執行，
    // 避免 xterm v6 DomRenderer 在 display:none 下量測字寬為 0 導致異常 letter-spacing 並裁切右側文字。
    for (const [tid, entry] of tabs) {
      if (entry.slotEl) entry.slotEl.classList.toggle('hidden', tid !== id);
    }
    if (!target.mounted) mountEntry(target, { visible: true });
    else if (target.slotEl) target.slotEl.classList.remove('hidden');
    syncTabVisibility();
    renderTabs();
    requestAnimationFrame(() => {
      fitActive();
      const entry = tabs.get(id);
      if (focus && entry && entry.term) entry.term.focus();
    });
    if (notifyParent && onSelectTabCb) {
      const entry = tabs.get(id);
      if (entry) onSelectTabCb(entry.meta);
    }
  }

  function disposeEntry(entry) {
    entry.disposed = true;
    clearTimeout(entry.busyTimer);
    clearTimeout(entry.reconnectTimer);
    clearTimeout(entry.ackTimer);
    if (entry.ws) { try { entry.ws.close(1000, 'disposed'); } catch { /* ignore */ } entry.ws = null; }
    if (entry.term) { entry.term.dispose(); entry.term = null; }
    if (entry.slotEl) { entry.slotEl.remove(); entry.slotEl = null; }
    entry.fit = null;
    entry.mounted = false;
  }

  function mountEntry(entry, { visible = false } = {}) {
    if (entry.mounted || entry.disposed) return entry;
    const slotEl = document.createElement('div');
    slotEl.className = visible ? 'term-slot' : 'term-slot hidden';
    $('termStage').appendChild(slotEl);

    const isVis = !document.hidden && !collapsed && entry.meta.id === activeId;
    const term = new window.Terminal({
      cursorBlink: isVis,
      fontSize: 13,
      lineHeight: 1.25,
      fontFamily: '"Cascadia Mono", "JetBrains Mono", "SF Mono", Menlo, Consolas, monospace',
      scrollback: 2000,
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

    // 終端機快捷鍵：
    // - Ctrl+Enter / Shift+Enter 送出 LF（\n，等同 Ctrl+J）做換行，避免 xterm 預設送出 CR（\r）直接送出訊息
    // - 有選取文字時 Ctrl+C / Cmd+C 複製，沒選取時 Ctrl+C 照常送中斷訊號給 CLI
    term.attachCustomKeyEventHandler((e) => {
      const isEnter = e.key === 'Enter' || e.keyCode === 13;
      const isNewlineCombo = isEnter && !e.altKey && !e.metaKey && (e.ctrlKey || e.shiftKey);
      if (isNewlineCombo && !e.isComposing && e.keyCode !== 229) {
        if (e.type === 'keydown') {
          e.preventDefault();
          term.input('\n', true);
          return false;
        }
        if (e.type === 'keypress') {
          e.preventDefault();
          return false;
        }
        return true;
      }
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

    entry.term = term;
    entry.fit = fit;
    entry.slotEl = slotEl;
    entry.mounted = true;

    term.onData((data) => {
      entry.meta.lastActivityAt = Date.now();
      if (!entry.meta.alive && entry.meta.hibernated && !entry.waking) {
        entry.waking = true;
        restartTab(entry.meta.id).finally(() => { entry.waking = false; });
        return;
      }
      if (entry.ws && entry.ws.readyState === 1) {
        entry.ws.send(JSON.stringify({ type: 'input', data }));
      } else if (!entry.disposed && (!entry.ws || entry.ws.readyState >= 2)) {
        // 斷線時立即嘗試重連，避免鍵盤輸入被靜默丟棄
        clearTimeout(entry.reconnectTimer);
        entry.reconnectAttempt = 0;
        connectWs(entry);
      }
    });

    connectWs(entry);
    return entry;
  }

  function createSlot(meta, { mount = true } = {}) {
    if (tabs.has(meta.id)) {
      const existing = tabs.get(meta.id);
      Object.assign(existing.meta, meta);
      if (mount && !existing.mounted) mountEntry(existing);
      renderTabs();
      return existing;
    }
    const entry = {
      meta: { ...meta },
      term: null,
      fit: null,
      ws: null,
      slotEl: null,
      mounted: false,
      busyTimer: null,
      lastBusyBumpAt: 0,
      reconnectTimer: null,
      reconnectAttempt: 0,
      ackPending: 0,
      ackTimer: null,
      hasInited: false,
      disconnected: false,
      disposed: false,
      lastCols: 0,
      lastRows: 0,
      lastSentVisible: null,
    };
    tabs.set(meta.id, entry);
    if (mount) mountEntry(entry);
    renderTabs();
    return entry;
  }

  function flushAck(entry) {
    clearTimeout(entry.ackTimer);
    entry.ackTimer = null;
    if (!entry.ackPending) return;
    const bytes = entry.ackPending;
    entry.ackPending = 0;
    if (entry.ws && entry.ws.readyState === 1) {
      try { entry.ws.send(JSON.stringify({ type: 'ack', bytes })); } catch { /* ignore */ }
    }
  }

  function scheduleAck(entry, len) {
    entry.ackPending += len;
    if (entry.ackPending >= ACK_BATCH_BYTES) {
      flushAck(entry);
    } else if (!entry.ackTimer) {
      entry.ackTimer = setTimeout(() => flushAck(entry), ACK_FLUSH_MS);
    }
  }

  function handlePtyData(entry, ws, data) {
    const len = typeof data === 'string' ? data.length : 0;
    if (!len || !entry.term) return;
    entry.lastOutputAt = Date.now();
    entry.term.write(data, () => {
      if (entry.ws === ws && !entry.disposed) scheduleAck(entry, len);
    });
    if (entry.meta.alive) {
      const now = Date.now();
      if (now - (entry.meta.startedAt || 0) > 2000) entry.meta.lastActivityAt = now;
      if (!entry.meta.busy) {
        entry.meta.busy = true;
        entry.lastBusyBumpAt = now;
        renderTabs();
        clearTimeout(entry.busyTimer);
        entry.busyTimer = setTimeout(() => { entry.meta.busy = false; renderTabs(); }, 2500);
      } else if (now - entry.lastBusyBumpAt > 400) {
        entry.lastBusyBumpAt = now;
        clearTimeout(entry.busyTimer);
        entry.busyTimer = setTimeout(() => { entry.meta.busy = false; renderTabs(); }, 2500);
      }
    }
  }

  function connectWs(entry) {
    if (entry.disposed || !entry.mounted) return;
    clearTimeout(entry.reconnectTimer);
    entry.reconnectTimer = null;
    if (entry.ws) {
      try { entry.ws.close(1000, 'reconnect'); } catch { /* ignore */ }
    }
    const ws = new WebSocket(wsUrl(entry.meta.id));
    entry.ws = ws;
    entry.lastSentVisible = null;
    ws.addEventListener('open', () => {
      if (entry.ws !== ws || entry.disposed) return;
      entry.reconnectAttempt = 0;
      entry.disconnected = false;
      entry.ackPending = 0;
      entry.lastCols = 0;
      entry.lastRows = 0;
      const isVis = !document.hidden && !collapsed && entry.meta.id === activeId;
      entry.lastSentVisible = isVis;
      try { ws.send(JSON.stringify({ type: 'visibility', visible: isVis })); } catch { /* ignore */ }
      renderTabs();
      if (entry.meta.id === activeId) fitActive(true);
    });
    ws.addEventListener('message', (ev) => {
      if (entry.ws !== ws || entry.disposed) return;
      // 快速通道：'0' 前綴代表後端直傳的 PTY 原始資料，不走 JSON.parse
      if (typeof ev.data === 'string' && ev.data[0] === '0') {
        handlePtyData(entry, ws, ev.data.slice(1));
        return;
      }
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'init') {
        if (msg.term) Object.assign(entry.meta, msg.term);
        if (entry.hasInited) entry.term.reset();
        entry.hasInited = true;
        if (msg.data) entry.term.write(msg.data);
        renderTabs();
        if (entry.meta.id === activeId) fitActive();
      } else if (msg.type === 'data') {
        handlePtyData(entry, ws, msg.data);
      } else if (msg.type === 'hibernate') {
        entry.meta.alive = false;
        entry.meta.hibernated = true;
        entry.meta.hibernatedAt = msg.hibernatedAt || Date.now();
        entry.meta.busy = false;
        clearTimeout(entry.busyTimer);
        renderTabs();
      } else if (msg.type === 'exit') {
        entry.meta.alive = false;
        entry.meta.hibernated = false;
        entry.meta.busy = false;
        entry.meta.exitCode = msg.exitCode;
        clearTimeout(entry.busyTimer);
        renderTabs();
      } else if (msg.type === 'error') {
        entry.term.writeln(`\r\n\x1b[31m${msg.message}\x1b[0m`);
      }
    });
    ws.addEventListener('close', (ev) => {
      if (entry.ws !== ws || entry.disposed) return;
      clearTimeout(entry.ackTimer);
      entry.ackTimer = null;
      entry.ackPending = 0;
      if (ev.code === 1000 || ev.code === 1008) return;
      entry.disconnected = true;
      renderTabs();
      const delay = Math.min(5000, 500 * Math.pow(2, entry.reconnectAttempt));
      entry.reconnectAttempt++;
      entry.reconnectTimer = setTimeout(() => {
        if (!entry.disposed && tabs.has(entry.meta.id)) connectWs(entry);
      }, delay);
    });
    ws.addEventListener('error', () => {
      if (entry.ws !== ws) return;
      try { ws.close(); } catch { /* ignore */ }
    });
  }

  async function closeTab(id) {
    const entry = tabs.get(id);
    if (!entry) return;
    const closedMeta = { ...entry.meta };
    if (postFn) await postFn(`/api/terminals/${encodeURIComponent(id)}/close`, {}).catch(() => {});
    disposeEntry(entry);
    tabs.delete(id);
    if (activeId === id) {
      const next = [...tabs.keys()].pop() || null;
      activeId = null;
      if (next) selectTab(next, { focus: true, notifyParent: true });
      else renderTabs(true);
    } else {
      renderTabs(true);
    }
    if (onCloseTabCb) onCloseTabCb(closedMeta);
  }

  function closeById(id) {
    if (!id || !tabs.has(id)) return Promise.resolve(false);
    return closeTab(id).then(() => true);
  }

  async function closeIdleTabs() {
    if (!postFn) return;
    const btn = $('termCloseIdleBtn');
    const mode = (btn && btn.dataset.mode) || 'idle';
    const now = Date.now();
    const list = [...tabs.values()];
    const idleNonActive = list.filter(({ meta }) => meta && meta.id !== activeId && getIdleInfo(meta, now).warn);
    const payload = mode === 'others'
      ? { keepActiveId: activeId || '', includeOthers: true, engines: ['claude'] }
      : { keepActiveId: idleNonActive.length > 0 ? (activeId || '') : '', includeOthers: false, engines: ['claude'] };
    try {
      const res = await postFn('/api/terminals/close-idle', payload);
      const closedIds = Array.isArray(res && res.closedIds) ? res.closedIds : [];
      for (const id of closedIds) {
        const entry = tabs.get(id);
        if (!entry) continue;
        const closedMeta = { ...entry.meta };
        disposeEntry(entry);
        tabs.delete(id);
        if (activeId === id) activeId = null;
        if (onCloseTabCb) onCloseTabCb(closedMeta);
      }
      if (!activeId && tabs.size) {
        const next = [...tabs.keys()].pop();
        if (next) selectTab(next, { focus: false, notifyParent: true });
      } else {
        renderTabs(true);
      }
      if (closedIds.length > 0) {
        notify(`已關閉 ${closedIds.length} 個${mode === 'others' ? '其他' : '閒置'} Claude 分頁，避免背景自動壓縮消耗額外 Token`, 4200);
      } else {
        notify('目前沒有需要清理的閒置分頁', 2400);
      }
    } catch (err) {
      notify('清理閒置分頁失敗：' + err.message, 4500);
    }
  }

  async function restartTab(id, { confirmed = false } = {}) {
    if (!id || !postFn) return false;
    const entry = tabs.get(id);
    if (!entry || entry.meta.alive) return false;
    try {
      const d = await postFn(`/api/terminals/${encodeURIComponent(id)}/restart`, confirmed ? { confirmed: true } : {});
      if (d.needConfirm) {
        const choice = typeof window.askCostConfirm === 'function' ? await window.askCostConfirm(d.needConfirm) : 'ok';
        return choice === 'ok' ? restartTab(id, { confirmed: true }) : false;
      }
      if (d.term) Object.assign(entry.meta, d.term);
      renderTabs(true);
      if (id === activeId) {
        fitActive();
        if (entry.term) entry.term.focus();
      }
      return true;
    } catch (err) {
      notify('喚醒／重啟失敗：' + err.message, 5000);
      return false;
    }
  }

  async function restartActive() {
    if (!activeId) return;
    await restartTab(activeId);
  }

  // 估算目前面板能放幾欄幾列（新開 PTY 時一起送給後端）
  function estimateSize() {
    const stageRect = $('termStage').getBoundingClientRect();
    const panelW = stageRect.width > 100 ? stageRect.width : ($('termPanel').getBoundingClientRect().width || 0);
    // 扣除左右內距（18px）+ 捲軸（14px）+ 右側緩衝（6px）
    const cols = panelW > 100 ? Math.max(40, Math.floor((panelW - 38) / 8)) : 96;
    const rows = stageRect.height > 60 ? Math.max(8, Math.floor((stageRect.height - 16) / 18)) : 20;
    return { cols, rows };
  }

  function openOrFocus(meta, { focus = true } = {}) {
    createSlot(meta, { mount: false });
    selectTab(meta.id, { focus, notifyParent: false });
  }

  function focusById(id, { focus = true, notifyParent = false } = {}) {
    if (!id || !tabs.has(id)) return false;
    selectTab(id, { focus, notifyParent });
    return true;
  }

  function hasLiveTerm(id) {
    const entry = id ? tabs.get(id) : null;
    return !!(entry && entry.meta && entry.meta.alive);
  }

  // 從多個候選 session 中挑出最適合切換的分頁：
  // 目前分頁已符合就不切換（保留正在輸入的內容）；否則優先活著 > 休眠 > 已結束，再依最近使用時間。
  // 同一節點可能同時是多個 session 的葉節點（例如先「接續」又開「新分支」），不可只取第一個符合的分頁。
  function pickTabForSessions(sessionIds) {
    const want = new Set((sessionIds || []).filter(Boolean));
    if (!want.size) return null;
    const active = activeId ? tabs.get(activeId) : null;
    if (active && want.has(active.meta.sessionId)) return activeId;
    const rank = (m) => (m.alive ? 2 : (m.hibernated ? 1 : 0));
    let best = null;
    for (const [id, entry] of tabs) {
      if (!want.has(entry.meta.sessionId)) continue;
      const r = rank(entry.meta);
      const used = Math.max(entry.lastSelectedAt || 0, entry.meta.lastActivityAt || 0);
      if (!best || r > best.r || (r === best.r && used > best.used)) best = { id, r, used };
    }
    return best ? best.id : null;
  }

  function focusBySessions(sessionIds, { focus = true } = {}) {
    const id = pickTabForSessions(sessionIds);
    if (!id) return false;
    if (id !== activeId) selectTab(id, { focus, notifyParent: false });
    else if (focus) { const e = tabs.get(id); if (e && e.term) e.term.focus(); }
    return true;
  }

  function focusBySession(sessionId, { focus = true } = {}) {
    return focusBySessions([sessionId], { focus });
  }

  function focusByGroup(groupKey, { focus = false } = {}) {
    if (!groupKey) return false;
    // 優先切換到同群組中還活著的終端機分頁，避免僅瀏覽歷史時就多開 CLI 子程序
    let fallback = null;
    for (const [id, entry] of tabs) {
      if (entry.meta.groupKey !== groupKey) continue;
      if (entry.meta.alive) {
        selectTab(id, { focus, notifyParent: false });
        return true;
      }
      fallback = id;
    }
    if (fallback) {
      selectTab(fallback, { focus, notifyParent: false });
      return true;
    }
    return false;
  }

  async function syncFromServer() {
    let list;
    try {
      const headers = lastTermsEtag ? { 'If-None-Match': lastTermsEtag } : {};
      const r = await fetch('/api/terminals', { cache: 'no-store', headers });
      if (r.status === 304) return;
      if (!r.ok) return;
      lastTermsEtag = r.headers.get('etag') || '';
      list = await r.json();
    } catch { return; }
    const ids = new Set(list.map(t => t.id));
    if (list.length) {
      const sample = list[0];
      if (typeof sample.autoHibernateEnabled === 'boolean') autoHibEnabled = sample.autoHibernateEnabled;
      if (Number(sample.autoHibernateMs) > 0) autoHibMs = Number(sample.autoHibernateMs);
    }
    for (const meta of list) {
      if (tabs.has(meta.id)) Object.assign(tabs.get(meta.id).meta, meta);
      // 隱藏分頁延遲到真正切過去才建立 xterm 與 WebSocket，節省背景 DOM 與記憶體
      else createSlot(meta, { mount: false });
    }
    for (const id of [...tabs.keys()]) {
      if (!ids.has(id)) {
        const entry = tabs.get(id);
        disposeEntry(entry);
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

  function init({ post, onSelectTab, onCloseTab, onNotify, onTermsChange } = {}) {
    postFn = post;
    onSelectTabCb = onSelectTab;
    onCloseTabCb = onCloseTab;
    onNotifyCb = onNotify;
    onTermsChangeCb = onTermsChange;
    initHeightResizer();
    setTermWide(termWide);

    $('termToggleBtn').addEventListener('click', () => setCollapsed(!collapsed));
    const wideBtn = $('termWideBtn');
    if (wideBtn) wideBtn.addEventListener('click', () => setTermWide(!termWide));
    $('termRestartBtn').addEventListener('click', restartActive);
    const closeIdleBtn = $('termCloseIdleBtn');
    if (closeIdleBtn) closeIdleBtn.addEventListener('click', closeIdleTabs);
    const autoHibBtn = $('termAutoHibBtn');
    if (autoHibBtn) autoHibBtn.addEventListener('click', toggleAutoHibernate);
    updateAutoHibBtn();
    $('termTabs').addEventListener('click', (e) => {
      const x = e.target.closest('[data-close]');
      if (x) { e.stopPropagation(); closeTab(x.dataset.close); return; }
      const tab = e.target.closest('.term-tab[data-id]');
      if (tab) {
        setSwitchMenuOpen(false);
        selectTab(tab.dataset.id, { focus: true, notifyParent: true });
      }
    });
    const switchBtn = $('termSwitchBtn');
    if (switchBtn) {
      switchBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        setSwitchMenuOpen($('termSwitchMenu').classList.contains('hidden'));
      });
      document.addEventListener('click', (e) => {
        if (!e.target.closest('.term-switch')) setSwitchMenuOpen(false);
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !$('termSwitchMenu').classList.contains('hidden')) {
          setSwitchMenuOpen(false);
          switchBtn.focus();
        }
      });
    }

    // 容器尺寸變動或視窗縮放／字型載入完成時自動重新 fit 並同步 PTY 欄列數
    let fitTimer = null;
    const scheduleFit = () => {
      clearTimeout(fitTimer);
      fitTimer = setTimeout(() => fitActive(), 40);
    };
    const ro = new ResizeObserver(scheduleFit);
    ro.observe($('termStage'));
    window.addEventListener('resize', scheduleFit);
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => scheduleFit()).catch(() => {});
    }

    document.addEventListener('visibilitychange', () => {
      const visible = !document.hidden;
      syncTabVisibility();
      if (visible) {
        for (const entry of tabs.values()) {
          if (entry.mounted && !entry.disposed && (!entry.ws || entry.ws.readyState >= 2)) {
            entry.reconnectAttempt = 0;
            connectWs(entry);
          }
        }
        syncFromServer();
      }
    });

    syncFromServer();
    setInterval(() => { if (!document.hidden) syncFromServer(); }, 5000);
    setInterval(() => { if (!document.hidden && tabs.size) renderTabs(); }, 30000);
  }

  function pasteText(text, { groupKey = '' } = {}) {
    const raw = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
    if (!raw) return { ok: false, reason: 'empty' };
    let target = null;
    const active = activeId ? tabs.get(activeId) : null;
    if (groupKey) {
      if (active && active.meta && active.meta.alive && active.meta.groupKey === groupKey) {
        target = active;
      } else {
        for (const entry of tabs.values()) {
          if (entry.meta && entry.meta.alive && entry.meta.groupKey === groupKey) {
            target = entry;
            break;
          }
        }
      }
    }
    if (!target && active && active.meta && active.meta.alive) {
      target = active;
    }
    if (!target) return { ok: false, reason: 'no-terminal' };
    if (collapsed) setCollapsed(false);
    selectTab(target.meta.id, { focus: true, notifyParent: false });
    if (!target.mounted) mountEntry(target);
    if (!target.ws || target.ws.readyState !== 1) {
      return { ok: false, reason: 'disconnected' };
    }
    if (target.term && typeof target.term.paste === 'function') {
      target.term.paste(raw);
      try { target.term.focus(); } catch { /* ignore */ }
    } else {
      const payload = `\x1b[200~${raw}\x1b[201~`;
      target.ws.send(JSON.stringify({ type: 'input', data: payload }));
    }
    return { ok: true, tabId: target.meta.id, label: target.meta.label || '' };
  }

  // 等指定分頁的 CLI 就緒後才貼上，避免多行文字在 CLI 啟動前被當成逐行 Enter 送出：
  // 1) 程式開啟 bracketed paste 模式 → 以 xterm 原生 paste 貼上；
  // 2) Claude 分頁（Windows ConPTY 可能不轉送 ?2004h）→ 等輸出靜止後改送 LF 換行（Claude Code 中 LF 為換行、不會送出）。
  // 逾時回傳 { ok: false }，由呼叫端改用剪貼簿。
  function pasteWhenReady(termId, text, { timeoutMs = 25000, settleMs = 450, quietMs = 1800, minBootMs = 2500 } = {}) {
    const raw = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
    if (!raw || !termId) return Promise.resolve({ ok: false, reason: 'empty' });
    const startedAt = Date.now();
    return new Promise((resolve) => {
      const finish = (mode) => {
        setTimeout(() => {
          const cur = tabs.get(termId);
          if (!cur || !cur.term || !cur.ws || cur.ws.readyState !== 1) { resolve({ ok: false, reason: 'disconnected' }); return; }
          if (mode === 'bracketed' || (cur.term.modes && cur.term.modes.bracketedPasteMode)) {
            cur.term.paste(raw);
          } else {
            cur.ws.send(JSON.stringify({ type: 'input', data: raw }));
          }
          resolve({ ok: true, tabId: termId, label: (cur.meta && cur.meta.label) || '', mode });
        }, settleMs);
      };
      const tick = () => {
        const entry = tabs.get(termId);
        if (!entry || entry.disposed || (entry.meta && entry.meta.alive === false)) {
          resolve({ ok: false, reason: 'closed' });
          return;
        }
        const connected = entry.ws && entry.ws.readyState === 1 && entry.term;
        if (connected && entry.term.modes && entry.term.modes.bracketedPasteMode) { finish('bracketed'); return; }
        const isClaude = entry.meta && (!entry.meta.engine || entry.meta.engine === 'claude');
        const now = Date.now();
        if (connected && isClaude && entry.lastOutputAt && now - startedAt >= minBootMs && now - entry.lastOutputAt >= quietMs) {
          finish('lf');
          return;
        }
        if (now - startedAt > timeoutMs) { resolve({ ok: false, reason: 'timeout' }); return; }
        setTimeout(tick, 300);
      };
      tick();
    });
  }

  return { init, openOrFocus, focusById, closeById, closeIdleTabs, hasLiveTerm, focusBySession, focusBySessions, focusByGroup, pasteText, pasteWhenReady, estimateSize, syncFromServer, fitActive, setTermWide, getLiveGroupMap, getActiveMeta };
})();
