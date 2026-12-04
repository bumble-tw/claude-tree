// 查詢類指令（/usage、/context…）的輸出排版。
// Claude Code 的輸出有兩種：Markdown（/context：標題＋表格）和純文字（/usage：一行一項）。
// 認得的格式轉成進度條、分段長條圖；認不得的照原樣顯示，不會遺失內容。
'use strict';

const INFO_COLORS = ['#c96442', '#5b6cc9', '#3f9b7a', '#c9a142', '#9a5bc9', '#4aa3c9', '#c95b8a', '#7a8a3f', '#8a6d5b', '#5bc9b8'];

const escInfo = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// 依使用比例決定顏色：低＝綠、中＝黃、高＝紅
function levelClass(p) { return p >= 80 ? 'hi' : p >= 50 ? 'mid' : 'lo'; }

function meter(label, pct, note) {
  const p = Math.max(0, Math.min(100, pct));
  return `<div class="im-meter">
    <div class="im-row"><span class="im-label">${escInfo(label)}</span><span class="im-pct ${levelClass(p)}">${pct}%</span></div>
    <div class="im-track"><div class="im-fill ${levelClass(p)}" style="width:${p}%"></div></div>
    ${note ? `<div class="im-note">${escInfo(note)}</div>` : ''}
  </div>`;
}

// ---------- 純文字（/usage 等） ----------
function renderPlain(text) {
  const blocks = text.replace(/\r/g, '').split(/\n\s*\n/).map(b => b.split('\n').filter(l => l.trim()));
  const out = [];
  for (const lines of blocks) {
    if (!lines.length) continue;
    const meters = [], rows = [];
    let head = null;
    lines.forEach((line, i) => {
      const t = line.trim();
      let m;
      if ((m = t.match(/^(.+?):\s*(\d+(?:\.\d+)?)%\s*used(?:\s*[·•]\s*(.+))?$/i))) meters.push(meter(m[1], Number(m[2]), m[3]));
      else if ((m = t.match(/^(\d+(?:\.\d+)?)%\s+(.+)$/))) rows.push(`<li class="im-share"><span class="im-mini"><i style="width:${Math.min(100, Number(m[1]))}%"></i></span><b>${m[1]}%</b><span>${escInfo(m[2])}</span></li>`);
      else if ((m = t.match(/^([^:·]{2,30}):\s+(.+)$/)) && i > 0) rows.push(`<li class="im-kv"><span class="k">${escInfo(m[1])}</span><span>${escInfo(m[2])}</span></li>`);
      else if (i === 0 && lines.length > 1) head = t;
      else rows.push(`<li class="im-line">${escInfo(t)}</li>`);
    });
    if (meters.length && !head && !rows.length) { out.push(`<section class="im-sec">${meters.join('')}</section>`); continue; }
    if (!meters.length && !rows.length && head === null) continue;
    // 只有一行的區塊（例如開頭的說明）當成提示文字
    if (lines.length === 1 && !meters.length) { out.push(`<p class="im-lead">${escInfo(lines[0].trim())}</p>`); continue; }
    const [title, sub] = head ? head.split(/\s*[·•]\s*/).reduce((a, s, i) => (i === 0 ? [s, []] : [a[0], a[1].concat(s)]), ['', []]) : ['', []];
    out.push(`<section class="im-sec">
      ${head ? `<h4>${escInfo(title)}${sub.length ? `<span>${sub.map(escInfo).join(' · ')}</span>` : ''}</h4>` : ''}
      ${meters.join('')}${rows.length ? `<ul>${rows.join('')}</ul>` : ''}
    </section>`);
  }
  return out.join('') || `<pre class="im-pre">${escInfo(text)}</pre>`;
}

// ---------- Markdown（/context 等） ----------
function parseSize(s) {
  const m = String(s).replace(/[~<,\s]/g, '').match(/^([\d.]+)([km]?)$/i);
  if (!m) return 0;
  return Number(m[1]) * ({ k: 1e3, m: 1e6 }[m[2].toLowerCase()] || 1);
}

function enhanceMarkdown(root) {
  // 「Tokens: 29.5k / 1m (3%)」→ 進度條
  for (const p of root.querySelectorAll('p')) {
    const m = p.textContent.match(/Tokens:\s*([\d.]+[km]?)\s*\/\s*([\d.]+[km]?)\s*\((\d+(?:\.\d+)?)%\)/i);
    if (!m) continue;
    const model = ((p.textContent.match(/Model:\s*(.+?)\s*(?:Tokens:|$)/) || [])[1] || '').trim();
    const box = document.createElement('div');
    box.innerHTML = meter('Context 使用量', Number(m[3]), `${m[1]} / ${m[2]} tokens${model ? ` · ${model}` : ''}`);
    p.replaceWith(box.firstElementChild);
  }
  // 有「Percentage」欄的表格 → 分段長條圖＋圖例
  for (const table of root.querySelectorAll('table')) {
    const heads = [...table.querySelectorAll('th')].map(th => th.textContent.trim().toLowerCase());
    const pi = heads.indexOf('percentage');
    if (pi < 0) continue;
    const ti = heads.indexOf('tokens');
    const rows = [...table.querySelectorAll('tbody tr')].map(tr => [...tr.children].map(td => td.textContent.trim()));
    const items = rows.map((r) => ({ name: r[0], tokens: ti >= 0 ? r[ti] : '', pct: parseFloat(r[pi]) || 0 }));
    const free = items.filter(it => /free space/i.test(it.name));
    const used = items.filter(it => !/free space/i.test(it.name)).sort((a, b) => b.pct - a.pct);
    const color = new Map(used.map((it, i) => [it.name, INFO_COLORS[i % INFO_COLORS.length]]));
    const bar = used.map(it => `<i style="width:${it.pct}%;background:${color.get(it.name)}" title="${escInfo(it.name)} ${it.pct}%"></i>`).join('');
    const legend = used.concat(free).map(it => `<li${/free space/i.test(it.name) ? ' class="free"' : ''}>
      <span class="sw" style="background:${color.get(it.name) || 'transparent'}"></span>
      <span class="nm">${escInfo(it.name)}</span><span class="tk">${escInfo(it.tokens)}</span><span class="pc">${it.pct}%</span></li>`).join('');
    const box = document.createElement('div');
    box.className = 'im-stack';
    box.innerHTML = `<div class="im-stackbar">${bar}</div><ul class="im-legend">${legend}</ul>`;
    table.replaceWith(box);
  }
  // 其餘「### 標題＋表格」收合起來，標題後面加上筆數
  for (const h of [...root.querySelectorAll('h3')]) {
    const next = h.nextElementSibling;
    if (!next || next.tagName !== 'TABLE') continue;
    const n = next.querySelectorAll('tbody tr').length;
    const d = document.createElement('details');
    d.className = 'im-more';
    d.innerHTML = `<summary>${escInfo(h.textContent)}<span>${n} 項</span></summary>`;
    h.replaceWith(d);
    d.appendChild(next);
  }
  // 第一個 h2 和浮動視窗標題重複，拿掉
  const h2 = root.querySelector('h2');
  if (h2 && h2 === root.firstElementChild) h2.remove();
}

function renderInfo(el, text) {
  const isMd = /^#{1,6}\s|^\|.+\|\s*$/m.test(text);
  if (!isMd) { el.innerHTML = renderPlain(text); return; }
  el.innerHTML = md(text);
  enhanceMarkdown(el);
}
