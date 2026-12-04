// A 方案：在原本的 WezTerm 分頁操作 Claude Code 的回溯選單（Esc Esc）。
//
// 選單長這樣（目前分支上的提問，最新在下，預設停在 (current)）：
//   Rewind
//   Restore the code and/or conversation to the point before…
//     第一個提問
//     第二個提問
//   ❯ (current)
// 選定後出現選項，挑「Restore conversation」（只還原對話，不動程式碼），
// 對話會回到「該提問送出之前」，而該提問文字會被放回輸入框。
'use strict';
const wez = require('./wez');

const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const key = (s) => norm(String(s || '').split('\n').find(l => l.trim()) || '').slice(0, 18);

function screenLines(text) { return text.split('\n').map(l => l.replace(/\s+$/, '')); }

// 回溯選單中目前反白的那一行（「Rewind」標題之後的 ❯ 行）。
function menuSelection(text) {
  const lines = screenLines(text);
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].trim() === 'Rewind') { start = i; break; }
  if (start < 0) return null;
  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i].match(/^\s*❯\s?(.*)$/);
    if (m) return norm(m[1]);
  }
  return null;
}

// 輸入框內容：最後兩條橫線之間、以 ❯ 開頭的區塊。
function inputBoxText(text) {
  const lines = screenLines(text);
  const rules = [];
  lines.forEach((l, i) => { if (/^─{20,}$/.test(l.trim())) rules.push(i); });
  if (rules.length < 2) return null;
  const a = rules[rules.length - 2], b = rules[rules.length - 1];
  const t = norm(lines.slice(a + 1, b).join(' ').replace(/^\s*❯/, ''));
  return /^Try "/.test(t) ? '' : t; // 空輸入框時顯示的提示文字
}

async function waitFor(paneId, pred, timeout = 3000) {
  const t0 = Date.now();
  let txt = '';
  while (Date.now() - t0 < timeout) {
    txt = await wez.getText(paneId);
    if (pred(txt)) return txt;
    await wez.sleep(150);
  }
  return null;
}

async function cancel(paneId) {
  await wez.sendKeys(paneId, ['esc']);
  await wez.sleep(200);
  const t = await wez.getText(paneId);
  if (/^\s*Rewind\s*$/m.test(t)) await wez.sendKeys(paneId, ['esc']);
}

/**
 * @param paneId   WezTerm pane
 * @param prompts  目前分支上的提問（舊→新），每個 { id, text }
 * @param targetId 要回到「它之前」的那個提問
 * @param keepText true：保留回填的舊提問文字（重問模式）；false：清空輸入框（接續模式）
 */
async function rewindBefore(paneId, prompts, targetId, keepText) {
  const idx = prompts.findIndex(p => p.id === targetId);
  if (idx < 0) throw new Error('目標提問不在目前分支上');
  const want = key(prompts[idx].text);

  let screen = await wez.getText(paneId);
  if (/esc to interrupt/i.test(screen)) throw new Error('Claude 正在執行中，請等它完成（或先在終端機中斷）再回溯');
  if (/^\s*Rewind\s*$/m.test(screen)) await cancel(paneId);

  // 先清空輸入框，避免 Esc 的行為被輸入中的文字影響
  await wez.sendKeys(paneId, ['\x15']);
  await wez.sendKeys(paneId, ['esc', 'esc'], 250);
  screen = await waitFor(paneId, t => /^\s*Rewind\s*$/m.test(t) && menuSelection(t) !== null);
  if (!screen) throw new Error('沒有打開回溯選單（這個分頁可能不是閒置中的 Claude Code）');

  // 預期往上移動的格數；以畫面上反白的文字驗證，不符就逐格搜尋
  const expected = prompts.length - idx;
  const matches = async () => {
    const sel = menuSelection(await wez.getText(paneId));
    return !!(sel && want && sel.startsWith(want));
  };
  let found = false;
  // 第一輪往上：預期位置前 3 格內不讀畫面，之後逐格比對
  let pos = 0;
  for (; pos < expected + 5 && !found; pos++) {
    await wez.sendKeys(paneId, ['up'], 50);
    if (pos + 1 >= expected - 2) found = await matches();
  }
  // 第二輪往下逐格找（選單項目數和紀錄不一致時）
  for (let i = 0; i < pos + 2 && !found; i++) {
    await wez.sendKeys(paneId, ['down'], 50);
    found = await matches();
  }
  if (!found) {
    await cancel(paneId);
    throw new Error('在回溯選單中找不到這個提問（選單內容可能和紀錄不一致），已取消');
  }

  await wez.sendKeys(paneId, ['enter']);
  screen = await waitFor(paneId, t => /\d\.\s+(Restore|Never mind)/.test(t));
  if (!screen) { await cancel(paneId); throw new Error('沒有出現還原選項，已取消'); }

  // 找出「只還原對話」那一項（不還原程式碼）
  const opts = screenLines(screen).map(l => l.match(/^\s*(❯)?\s*(\d)\.\s+(.*)$/)).filter(Boolean);
  const target = opts.find(m => /^Restore conversation\s*$/i.test(m[3].trim()));
  const cur = opts.find(m => m[1]);
  if (!target || !cur) { await cancel(paneId); throw new Error('找不到「Restore conversation」選項，已取消'); }
  const moves = Number(target[2]) - Number(cur[2]);
  await wez.sendKeys(paneId, Array(Math.abs(moves)).fill(moves > 0 ? 'down' : 'up'), 80);
  await wez.sendKeys(paneId, ['enter']);
  screen = await waitFor(paneId, t => !/^\s*Rewind\s*$/m.test(t), 4000);
  if (!screen) throw new Error('回溯沒有完成，請到終端機確認');

  if (!keepText) {
    for (let i = 0; i < 8; i++) {
      const box = inputBoxText(await wez.getText(paneId));
      if (box === '' || box === null) break;
      await wez.sendKeys(paneId, ['\x15', '\x7f'], 60);
    }
  }
  return { restoredBefore: prompts[idx].text };
}

module.exports = { rewindBefore, menuSelection, inputBoxText };
