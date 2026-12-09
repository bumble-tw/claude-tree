'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;

const SHOT_DIR = path.join(__dirname, 'screenshots');

test.beforeAll(() => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
});

async function waitForDemoTree(page) {
  // 等待前序測試建立的暫存 session 從列表快取過期，確保回到單一示範樹
  await expect.poll(async () => {
    const r = await page.request.get('/api/groups');
    if (!r.ok()) return -1;
    const list = await r.json();
    return Array.isArray(list) ? list.length : -1;
  }, { timeout: 10000 }).toBe(1);
  await page.goto('/');
  await expect(page).toHaveTitle('Session Mind');
  await expect(page.locator('#sessList li')).toHaveCount(1);
  // 1 個 root 節點 + 6 個對話回合節點 = 7 個節點、6 條連線
  await expect(page.locator('#nodes .node')).toHaveCount(7);
  await expect(page.locator('#edges path.edge')).toHaveCount(6);
  await expect(page.locator('#live')).toHaveClass(/\bon\b/);
}

test('核心畫面載入、心智圖／樹狀切換、子樹摺疊與無 JS 錯誤', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });

  await waitForDemoTree(page);

  // 極簡只留標題驗證：左側清單無次行摘要、節點卡片無回覆摘要與底部時間列
  await expect(page.locator('#sessList li .s')).toHaveCount(0);
  await expect(page.locator('#nodes .node .a')).toHaveCount(0);
  await expect(page.locator('#nodes .node .f')).toHaveCount(0);

  // 預設為心智圖模式（由左向右展開）
  await expect(page.locator('#canvas')).toHaveAttribute('data-layout', 'mindmap');
  const rootBox = await page.locator('#nodes .node.root').boundingBox();
  const childBox = await page.locator('#nodes .node', { hasText: '幫我設計一個待辦清單 app' }).boundingBox();
  expect(childBox.x).toBeGreaterThan(rootBox.x + rootBox.width * 0.8);

  // 子樹摺疊與展開
  const branchNode = page.locator('#nodes .node', { hasText: '改用 CLI，Python' });
  await branchNode.hover();
  const foldBtn = branchNode.locator('[data-toggle-collapse]');
  await foldBtn.click();
  await expect(page.locator('#nodes .node')).toHaveCount(5);
  await expect(branchNode.locator('[data-toggle-collapse]')).toHaveText('+2');
  await branchNode.locator('[data-toggle-collapse]').click();
  await expect(page.locator('#nodes .node')).toHaveCount(7);

  // 切換為直向樹狀圖模式再切回心智圖
  await page.locator('#layoutSwitch button[data-layout="tree"]').click();
  await expect(page.locator('#canvas')).toHaveAttribute('data-layout', 'tree');
  const rootTreeBox = await page.locator('#nodes .node.root').boundingBox();
  const childTreeBox = await page.locator('#nodes .node', { hasText: '幫我設計一個待辦清單 app' }).boundingBox();
  expect(childTreeBox.y).toBeGreaterThan(rootTreeBox.y + 40);
  await page.locator('#layoutSwitch button[data-layout="mindmap"]').click();
  await expect(page.locator('#canvas')).toHaveAttribute('data-layout', 'mindmap');

  // 畫布縮放控制列
  await page.locator('#zoomInBtn').click();
  const zoomedText = await page.locator('#zoomResetBtn').textContent();
  expect(zoomedText).not.toBe('100%');
  await page.locator('#zoomResetBtn').click();
  await expect(page.locator('#zoomResetBtn')).toHaveText('100%');
  await page.locator('#fitAllBtn').click();

  // 桌機載入後自動打開右側詳情面板；點其他節點應切換內容
  const detail = page.locator('#detail');
  await expect(detail).not.toHaveClass(/\bhidden\b/);
  await page.locator('#nodes .node', { hasText: '改用 CLI，Python' }).click();
  await expect(page.locator('#detailBody')).toContainText('import typer');
  await page.locator('#closeDetail').click();
  await expect(detail).toHaveClass(/\bhidden\b/);

  // 切換左側欄收合與展開
  const side = page.locator('#side');
  await page.locator('#toggleSide').click();
  await expect(side).toHaveClass(/\bhidden\b/);
  await page.locator('#toggleSide').click();
  await expect(side).not.toHaveClass(/\bhidden\b/);

  // 只看目前分支篩選
  await page.locator('#onlyActive').check();
  const visibleActiveNodes = await page.locator('#nodes .node:visible').count();
  expect(visibleActiveNodes).toBeGreaterThan(0);
  expect(visibleActiveNodes).toBeLessThan(7);
  await page.locator('#onlyActive').uncheck();
  await expect(page.locator('#nodes .node:visible')).toHaveCount(7);

  // 新對話 Dialog 開關與引擎切換（含單純 CLI）
  const dlg = page.locator('#newDialog');
  await page.locator('#newBtn').click();
  await expect(dlg).toBeVisible();
  const agyBtn = page.locator('#nbEngine button[data-engine="agy"]');
  await agyBtn.click();
  await expect(agyBtn).toHaveAttribute('aria-pressed', 'true');
  const shellBtn = page.locator('#nbEngine button[data-engine="shell"]');
  await shellBtn.click();
  await expect(shellBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#nbHint')).toContainText('一般系統終端機');
  await page.locator('#nbCancel').click();
  await expect(dlg).not.toBeVisible();

  // 已移除「接續最新」與「接續目前對話」按鈕
  await expect(page.locator('#termResumeBtn')).toHaveCount(0);
  await expect(page.locator('#termEmptyResume')).toHaveCount(0);

  // 收合與展開終端機面板
  const termToggle = page.locator('#termToggleBtn');
  await termToggle.click();
  await expect(termToggle).toHaveAttribute('aria-expanded', 'false');
  await termToggle.click();
  await expect(termToggle).toHaveAttribute('aria-expanded', 'true');

  // 匯出 JSON：應下載完整樹狀結構，且每個分支節點只含自身對話不重複前導內容
  const exportBtn = page.locator('#exportJsonBtn');
  await expect(exportBtn).toBeEnabled();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    exportBtn.click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/\.json$/);
  const dlPath = await download.path();
  const exported = JSON.parse(fs.readFileSync(dlPath, 'utf8'));
  expect(exported.schema).toBe('session-mind/tree-export/v1');
  expect(exported.group.nodeCount).toBe(6);
  expect(exported.nodes).toHaveLength(7);
  const pyNode = exported.nodes.find(n => n.prompt && n.prompt.includes('改用 CLI，Python'));
  expect(pyNode).toBeTruthy();
  expect(pyNode.reply).toContain('import typer');
  expect(pyNode.reply).not.toContain('React');

  expect(errors).toEqual([]);
});

test('新對話可選擇「單純 CLI」啟動系統終端機，返回對話後不再遮罩並可正常關閉', async ({ page }) => {
  await waitForDemoTree(page);

  await page.locator('#newBtn').click();
  await expect(page.locator('#newDialog')).toBeVisible();
  await page.locator('#nbEngine button[data-engine="shell"]').click();
  await page.locator('#nbCwd').fill(process.cwd());
  await page.locator('#newDialog button[type="submit"]').click();

  // 應開啟 CLI 終端機分頁與對應的霧面等待畫面
  const cliTab = page.locator('#termTabs .term-tab-wrap').filter({ hasText: 'CLI' });
  await expect(cliTab).toHaveCount(1);
  await expect(cliTab.locator('.src-badge.shell')).toHaveText('CLI');
  await expect(page.locator('#newSessionOverlay')).not.toHaveClass(/\bhidden\b/);
  await expect(page.locator('#nsoBadge')).toHaveText('單純 CLI');
  await expect(page.locator('#nsoTitle')).toHaveText('終端機已就緒');

  // 點擊「返回上一個對話」解除遮罩，再點 CLI 分頁不會重新遮住心智圖
  await page.locator('#nsoBackBtn').click();
  await expect(page.locator('#newSessionOverlay')).toHaveClass(/\bhidden\b/);
  await cliTab.locator('.term-tab').click();
  await expect(page.locator('#newSessionOverlay')).toHaveClass(/\bhidden\b/);

  // 關閉 CLI 分頁
  await cliTab.locator('.term-tab-x').click();
  await expect(cliTab).toHaveCount(0);
});

test('內嵌終端機按 Ctrl+Enter 與 Shift+Enter 應送出換行（LF），按 Enter 才送出（CR）', async ({ page }) => {
  const sentInputs = [];
  await page.routeWebSocket(/\/ws\/term\/term-newline-test/, (ws) => {
    ws.send(JSON.stringify({
      type: 'init',
      term: { id: 'term-newline-test', engine: 'claude', label: '測試終端機', cwd: '/tmp', alive: true },
      data: '',
    }));
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'input') sentInputs.push(msg.data);
    });
  });

  await waitForDemoTree(page);
  await page.evaluate(() => {
    window.TermPanel.openOrFocus({
      id: 'term-newline-test',
      engine: 'claude',
      label: '測試終端機',
      cwd: '/tmp',
      alive: true,
    });
  });

  const termTextarea = page.locator('#termStage .xterm-helper-textarea');
  await expect(termTextarea).toBeAttached();
  await page.locator('#termStage .xterm').click();
  await expect(termTextarea).toBeFocused();

  await page.keyboard.type('a');
  await page.keyboard.press('Control+Enter');
  await page.keyboard.type('b');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('c');
  await page.keyboard.press('Enter');

  await expect.poll(() => sentInputs.join('')).toBe('a\nb\nc\r');
});

test('左側原生修改 session 標題並同步寫回 .jsonl 紀錄檔', async ({ page }) => {
  const demoFile = path.join(__dirname, 'fixture', 'C--demo', 'demo.jsonl');
  const origContent = fs.readFileSync(demoFile, 'utf8');
  const newTitle = '待辦清單（原生同步測試）';

  try {
    await waitForDemoTree(page);

    // 點擊左側對話列的編輯按鈕進行行內改名
    const firstItem = page.locator('#sessList li').first();
    await firstItem.hover();
    await firstItem.locator('[data-rename]').click();

    const input = firstItem.locator('input.rename-input');
    await expect(input).toBeVisible();
    await input.fill(newTitle);
    await input.press('Enter');

    // 左側清單、頂部標題與心智圖根節點應立即同步更新
    await expect(firstItem.locator('.t')).toHaveText(newTitle);
    await expect(page.locator('#sessTitle')).toHaveText(newTitle);
    await expect(page.locator('#nodes .node.root .q')).toHaveText(newTitle);

    // 驗證確實以 Claude Code 原生 custom-title 格式寫回 .jsonl 檔案
    const lines = fs.readFileSync(demoFile, 'utf8').trim().split('\n');
    const lastRec = JSON.parse(lines[lines.length - 1]);
    expect(lastRec).toEqual({ type: 'custom-title', customTitle: newTitle, sessionId: 'demo' });

    // 重新整理頁面後仍應從原生 .jsonl 讀回新標題
    await page.reload();
    await expect(page.locator('#sessList li .t').first()).toHaveText(newTitle);
    await expect(page.locator('#nodes .node.root .q')).toHaveText(newTitle);
  } finally {
    fs.writeFileSync(demoFile, origContent, 'utf8');
  }
});

test('有新對話回合寫入時，高亮外框與詳情面板自動跳到最新節點', async ({ page }) => {
  const demoFile = path.join(__dirname, 'fixture', 'C--demo', 'demo.jsonl');
  const origContent = fs.readFileSync(demoFile, 'utf8');

  try {
    await waitForDemoTree(page);
    await expect(page.locator('#nodes .node.sel')).toContainText('改成存 SQLite');

    // 1. 詳情面板開著時追加新一輪對話 → 外框與詳情同步跳到新節點
    const turn1User = JSON.stringify({
      type: 'user',
      uuid: '11111111-1111-4111-8111-111111111111',
      parentUuid: '3865b28c-7b80-48e1-8fa9-8befa3b3615f',
      timestamp: '2026-12-04T05:25:00Z',
      sessionId: 'demo',
      cwd: 'C:\\demo',
      message: { role: 'user', content: '加入匯出 JSON 功能' },
    });
    const turn1Asst = JSON.stringify({
      type: 'assistant',
      uuid: '22222222-2222-4222-8222-222222222222',
      parentUuid: '11111111-1111-4111-8111-111111111111',
      timestamp: '2026-12-04T05:25:05Z',
      sessionId: 'demo',
      cwd: 'C:\\demo',
      message: { id: 'msg-new-1', content: [{ type: 'text', text: '已加入匯出 JSON 函式。' }] },
    });
    fs.appendFileSync(demoFile, '\n' + turn1User + '\n' + turn1Asst + '\n', 'utf8');

    await expect(page.locator('#nodes .node')).toHaveCount(8, { timeout: 5000 });
    await expect(page.locator('#nodes .node.sel')).toHaveCount(1);
    await expect(page.locator('#nodes .node.sel')).toContainText('加入匯出 JSON 功能');
    await expect(page.locator('#detailBody')).toContainText('已加入匯出 JSON 函式');

    // 2. 關閉詳情面板後再追加一輪 → 外框仍自動跳到最新節點，但不強行彈出詳情面板
    await page.locator('#closeDetail').click();
    await expect(page.locator('#detail')).toHaveClass(/\bhidden\b/);

    const turn2User = JSON.stringify({
      type: 'user',
      uuid: '33333333-3333-4333-8333-333333333333',
      parentUuid: '22222222-2222-4222-8222-222222222222',
      timestamp: '2026-12-04T05:26:00Z',
      sessionId: 'demo',
      cwd: 'C:\\demo',
      message: { role: 'user', content: '再補上匯入功能' },
    });
    fs.appendFileSync(demoFile, turn2User + '\n', 'utf8');

    await expect(page.locator('#nodes .node')).toHaveCount(9, { timeout: 5000 });
    await expect(page.locator('#nodes .node.sel')).toContainText('再補上匯入功能');
    await expect(page.locator('#detail')).toHaveClass(/\bhidden\b/);
  } finally {
    fs.writeFileSync(demoFile, origContent, 'utf8');
  }
});

test('Claude 子代理（subagent）應即時長出子分支節點，點開右側可檢視子對話詳情', async ({ page }) => {
  const demoDir = path.join(__dirname, 'fixture', 'C--demo');
  const demoFile = path.join(demoDir, 'demo.jsonl');
  const subDir = path.join(demoDir, 'demo', 'subagents');
  const subFile = path.join(subDir, 'agent-e2e01.jsonl');
  const origContent = fs.readFileSync(demoFile, 'utf8');

  try {
    await waitForDemoTree(page);

    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(subFile, [
      JSON.stringify({
        isSidechain: true, sessionId: 'demo', agentId: 'e2e01',
        type: 'user', uuid: 'sub-e2e-u1', parentUuid: null, timestamp: '2026-12-04T05:27:01Z',
        message: { role: 'user', content: '檢查資料庫 schema 索引' },
      }),
      JSON.stringify({
        isSidechain: true, sessionId: 'demo', agentId: 'e2e01',
        type: 'assistant', uuid: 'sub-e2e-a1', parentUuid: 'sub-e2e-u1', timestamp: '2026-12-04T05:27:02Z',
        message: {
          id: 'sub-e2e-m1',
          content: [
            { type: 'tool_use', id: 'sub-e2e-t1', name: 'Grep', input: { pattern: 'CREATE TABLE' } },
            { type: 'text', text: '已確認 todos 表索引完整。' },
          ],
        },
      }),
      JSON.stringify({
        isSidechain: true, sessionId: 'demo', agentId: 'e2e01',
        type: 'user', uuid: 'sub-e2e-u2', parentUuid: 'sub-e2e-a1', timestamp: '2026-12-04T05:27:03Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'sub-e2e-t1', content: 'CREATE TABLE todos (...)' }] },
      }),
    ].join('\n') + '\n', 'utf8');

    const agentCall = JSON.stringify({
      type: 'assistant',
      uuid: '44444444-4444-4444-8444-444444444444',
      parentUuid: '3865b28c-7b80-48e1-8fa9-8befa3b3615f',
      timestamp: '2026-12-04T05:27:00Z',
      sessionId: 'demo',
      cwd: 'C:\\demo',
      message: {
        id: 'msg-sub-call',
        content: [{
          type: 'tool_use', id: 'toolu-sub-e2e01', name: 'Agent',
          input: { description: '背景檢查資料庫索引', subagent_type: 'Explore', prompt: '檢查資料庫 schema 索引' },
        }],
      },
    });
    const agentProg = JSON.stringify({
      type: 'progress',
      uuid: '55555555-5555-4555-8555-555555555555',
      parentUuid: '44444444-4444-4444-8444-444444444444',
      parentToolUseID: 'toolu-sub-e2e01',
      timestamp: '2026-12-04T05:27:02Z',
      data: { type: 'agent_progress', agentId: 'e2e01' },
    });
    fs.appendFileSync(demoFile, '\n' + agentCall + '\n' + agentProg + '\n', 'utf8');

    const subNode = page.locator('#nodes .node.subagent');
    await expect(subNode).toHaveCount(1, { timeout: 5000 });
    await expect(subNode).toContainText('背景檢查資料庫索引');
    await expect(subNode.locator('.sub-badge')).toHaveText('Explore');
    await expect(subNode.locator('.sub-tools')).toContainText('工具 ×1');
    await expect(page.locator('#edges path.subagent-edge')).toHaveCount(1);

    // 點擊子代理節點 → 右側顯示子代理詳情且隱藏「開新分支」鈕
    await subNode.click();
    await expect(page.locator('#detail')).not.toHaveClass(/\bhidden\b/);
    await expect(page.locator('#detailKind')).toContainText('子代理 · Explore');
    await expect(page.locator('#detailBranchBtn')).toHaveClass(/\bhidden\b/);
    await expect(page.locator('#detailBody')).toContainText('檢查資料庫 schema 索引');
    await expect(page.locator('#detailBody')).toContainText('已確認 todos 表索引完整');
  } finally {
    fs.writeFileSync(demoFile, origContent, 'utf8');
    fs.rmSync(path.join(demoDir, 'demo'), { recursive: true, force: true });
  }
});

test('窄螢幕響應式抽屜不擠壓畫布並支援互斥與遮罩收合', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 720 });
  await waitForDemoTree(page);

  // 初始兩側抽屜皆預設收合，中央畫布享有完整寬度
  await expect(page.locator('#side')).toHaveClass(/\bhidden\b/);
  await expect(page.locator('#detail')).toHaveClass(/\bhidden\b/);
  const canvasBox = await page.locator('#canvas').boundingBox();
  expect(canvasBox.width).toBeGreaterThanOrEqual(880);

  // 打開左側清單抽屜 → 出現遮罩
  await page.locator('#toggleSide').click();
  await expect(page.locator('#side')).not.toHaveClass(/\bhidden\b/);
  await expect(page.locator('#drawerBackdrop')).not.toHaveClass(/\bhidden\b/);

  // 點擊遮罩收合抽屜
  await page.locator('#drawerBackdrop').click({ position: { x: 600, y: 300 } });
  await expect(page.locator('#side')).toHaveClass(/\bhidden\b/);
  await expect(page.locator('#drawerBackdrop')).toHaveClass(/\bhidden\b/);

  // 點擊節點打開右側詳情抽屜
  await page.locator('#nodes .node', { hasText: '改用 CLI，Python' }).click();
  await expect(page.locator('#detail')).not.toHaveClass(/\bhidden\b/);
  await expect(page.locator('#drawerBackdrop')).not.toHaveClass(/\bhidden\b/);
  await page.locator('#closeDetail').click();
  await expect(page.locator('#detail')).toHaveClass(/\bhidden\b/);
});

test('右拉欄可拖拉成浮動視窗覆蓋終端機右側並拖回停靠，且終端機可獨自置底全寬展開與右拉欄並排', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 860 });
  await waitForDemoTree(page);

  const detail = page.locator('#detail');
  const canvas = page.locator('#canvas');
  const term = page.locator('#termPanel');
  const wideBtn = page.locator('#termWideBtn');
  const floatBtn = page.locator('#detailFloatBtn');

  await expect(detail).not.toHaveClass(/\bhidden\b/);
  await expect(detail).not.toHaveClass(/\bfloating\b/);

  // 1. 預設模式：右拉欄延伸到底部，終端機夾在左右兩欄之間
  const initDetailBox = await detail.boundingBox();
  const initCanvasBox = await canvas.boundingBox();
  const initTermBox = await term.boundingBox();
  expect(initDetailBox.height).toBeGreaterThan(initCanvasBox.height + 100);
  expect(initTermBox.width).toBeLessThan(1360 - 400);

  // 2. 切換終端機「獨自置底全寬展開」→ CLI 橫跨整個底部，右拉欄改與畫布並排
  await wideBtn.click();
  await expect(wideBtn).toHaveAttribute('aria-pressed', 'true');
  const wideTermBox = await term.boundingBox();
  const wideCanvasBox = await canvas.boundingBox();
  const wideDetailBox = await detail.boundingBox();
  expect(wideTermBox.x).toBeLessThanOrEqual(2);
  expect(wideTermBox.width).toBeGreaterThanOrEqual(1356);
  expect(Math.abs(wideDetailBox.height - wideCanvasBox.height)).toBeLessThanOrEqual(2);
  expect(wideDetailBox.y + wideDetailBox.height).toBeLessThanOrEqual(wideTermBox.y + 2);

  // 切回預設並列模式
  await wideBtn.click();
  await expect(wideBtn).toHaveAttribute('aria-pressed', 'false');

  // 3. 拖拉右拉欄標題列拉出成為浮動視窗 → 終端機自動展開吃滿右側，詳情視窗浮動覆蓋在上方
  const head = page.locator('#detailHead');
  const headBox = await head.boundingBox();
  await page.mouse.move(headBox.x + 80, headBox.y + headBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(headBox.x - 160, headBox.y + 180, { steps: 10 });
  await page.mouse.up();

  await expect(detail).toHaveClass(/\bfloating\b/);
  await expect(floatBtn).toHaveAttribute('aria-pressed', 'true');
  const floatTermBox = await term.boundingBox();
  expect(floatTermBox.width).toBeGreaterThan(initTermBox.width + 300);
  const floatedDetailBox = await detail.boundingBox();
  expect(floatedDetailBox.y).toBeGreaterThan(150);

  // 4. 拖回視窗右緣自動停靠回右側欄
  const fHeadBox = await head.boundingBox();
  await page.mouse.move(fHeadBox.x + 80, fHeadBox.y + fHeadBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(1350, fHeadBox.y + fHeadBox.height / 2, { steps: 10 });
  await expect(page.locator('#detailDockHint')).not.toHaveClass(/\bhidden\b/);
  await page.mouse.up();

  await expect(detail).not.toHaveClass(/\bfloating\b/);
  await expect(floatBtn).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('#detailDockHint')).toHaveClass(/\bhidden\b/);

  // 5. 按鈕一鍵切換浮動並重新整理驗證狀態持久化
  await floatBtn.click();
  await expect(detail).toHaveClass(/\bfloating\b/);
  await page.reload();
  await expect(page.locator('#detail')).toHaveClass(/\bfloating\b/);
});

test('左側清單支援時間／專案分組、精簡雙行與緊湊模式、釘選、封存與批次整理', async ({ page }) => {
  const extraDir = path.join(__dirname, 'fixture', 'C--alpha-repo');
  const extraFile = path.join(extraDir, 'extra-sess.jsonl');
  const dataDir = path.join(__dirname, '.empty-data');

  try {
    fs.mkdirSync(extraDir, { recursive: true });
    fs.writeFileSync(extraFile, [
      JSON.stringify({
        type: 'user',
        uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        parentUuid: null,
        timestamp: new Date().toISOString(),
        sessionId: 'extra-sess',
        cwd: 'C:\\projects\\alpha-repo',
        message: { role: 'user', content: [{ type: 'text', text: '# 測試專案 Alpha 對話標題' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        parentUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        timestamp: new Date().toISOString(),
        sessionId: 'extra-sess',
        cwd: 'C:\\projects\\alpha-repo',
        message: { id: 'msg-alpha-1', content: [{ type: 'text', text: '收到！' }] },
      }),
    ].join('\n') + '\n', 'utf8');

    await page.goto('/');
    await expect(page.locator('#sessList li')).toHaveCount(2, { timeout: 6000 });

    // 1. 驗證陣列型 content 標題清理與雙行 metadata（含專案名與時間）
    const alphaItem = page.locator('#sessList li', { hasText: '測試專案 Alpha 對話標題' });
    await expect(alphaItem).toHaveCount(1);
    await expect(alphaItem.locator('.meta-proj')).toHaveText('alpha-repo');
    await expect(alphaItem.locator('.meta-time')).not.toBeEmpty();

    // 2. 切換緊湊單行模式 → 隱藏 .row-meta，再切回標準雙行
    await page.locator('#densityBtn').click();
    await expect(page.locator('#side')).toHaveClass(/\bcompact\b/);
    await expect(alphaItem.locator('.row-meta')).toHaveCount(0);
    await page.locator('#densityBtn').click();
    await expect(page.locator('#side')).not.toHaveClass(/\bcompact\b/);
    await expect(alphaItem.locator('.row-meta')).toHaveCount(1);

    // 3. 切換依專案分組 → 出現 alpha-repo 與 demo 兩個分組標題，且分組內不再重複顯示專案名
    await page.locator('#groupMode button[data-group="project"]').click();
    await expect(page.locator('#sessList .sess-group-head', { hasText: 'alpha-repo' })).toHaveCount(1);
    await expect(page.locator('#sessList .sess-group-head', { hasText: 'demo' })).toHaveCount(1);
    await expect(alphaItem.locator('.meta-proj')).toHaveCount(0);

    // 摺疊 alpha-repo 分組 → 項目隱藏，再展開
    const alphaHead = page.locator('#sessList .sess-group-head', { hasText: 'alpha-repo' });
    await alphaHead.click();
    await expect(alphaHead).toHaveAttribute('aria-expanded', 'false');
    await expect(alphaItem).toHaveCount(0);
    await alphaHead.click();
    await expect(alphaHead).toHaveAttribute('aria-expanded', 'true');
    await expect(alphaItem).toHaveCount(1);

    // 切回時間分組並測試專案下拉篩選
    await page.locator('#groupMode button[data-group="time"]').click();
    await page.locator('#projFilter').selectOption('c:/projects/alpha-repo');
    await expect(page.locator('#sessList li')).toHaveCount(1);
    await expect(alphaItem).toHaveCount(1);
    await page.locator('#projFilter').selectOption('');
    await expect(page.locator('#sessList li')).toHaveCount(2);

    // 4. 釘選對話 → 移入「已釘選」分組，重新整理後仍保持釘選
    await alphaItem.hover();
    await alphaItem.locator('[data-pin]').click();
    await expect(page.locator('#sessList .sess-group[data-sec="sec:pinned"] li')).toHaveCount(1);
    await page.reload();
    await expect(page.locator('#sessList .sess-group[data-sec="sec:pinned"] li', { hasText: '測試專案 Alpha 對話標題' })).toHaveCount(1);

    // 5. 狀態篩選「已釘選」只顯示釘選項目
    await page.locator('#statusFilter').selectOption('pinned');
    await expect(page.locator('#sessList li')).toHaveCount(1);
    await page.locator('#statusFilter').selectOption('');
    await expect(page.locator('#sessList li')).toHaveCount(2);

    // 6. 封存對話 → 移出一般清單、左下角計數為 1，切到已封存視圖可還原
    const pinnedAlpha = page.locator('#sessList li', { hasText: '測試專案 Alpha 對話標題' });
    await pinnedAlpha.hover();
    await pinnedAlpha.locator('[data-archive]').click();
    await expect(page.locator('#sessList li')).toHaveCount(1);
    await expect(page.locator('#archivedCount')).toHaveText('1');

    await page.locator('#toggleArchiveBtn').click();
    await expect(page.locator('#archiveBanner')).not.toHaveClass(/\bhidden\b/);
    await expect(page.locator('#sessList li', { hasText: '測試專案 Alpha 對話標題' })).toHaveCount(1);
    const archivedAlpha = page.locator('#sessList li', { hasText: '測試專案 Alpha 對話標題' });
    await archivedAlpha.hover();
    await archivedAlpha.locator('[data-archive]').click();
    await expect(page.locator('#archivedCount')).toHaveText('0');
    await page.locator('#archiveBackBtn').click();
    await expect(page.locator('#sessList li')).toHaveCount(2);

    // 7. 批次整理模式：全選 → 批次封存 → 切換已封存 → 批次還原
    await page.locator('#batchModeBtn').click();
    await expect(page.locator('#batchBar')).not.toHaveClass(/\bhidden\b/);
    await page.locator('#batchSelectAll').check();
    await expect(page.locator('#batchCount')).toHaveText('已選 2');
    await page.locator('#batchArchiveBtn').click();
    await expect(page.locator('#archivedCount')).toHaveText('2');
    await expect(page.locator('#sessList li')).toHaveCount(0);

    await page.locator('#toggleArchiveBtn').click();
    await expect(page.locator('#sessList li')).toHaveCount(2);
    await page.locator('#batchSelectAll').check();
    await page.locator('#batchArchiveBtn').click();
    await expect(page.locator('#archivedCount')).toHaveText('0');
    await page.locator('#batchDoneBtn').click();
    await page.locator('#archiveBackBtn').click();
    await expect(page.locator('#sessList li')).toHaveCount(2);
  } finally {
    fs.rmSync(extraDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Archify 說明圖支線：畫布縮圖卡片、右側互動檢視、全螢幕彈窗與無障礙檢查', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });

  const extraDir = path.join(__dirname, 'fixture', 'C--archify-demo');
  const projDir = path.join(extraDir, 'workspace');
  const diagFile = path.join(projDir, 'docs', 'system-arch.html');
  const sessFile = path.join(extraDir, 'archify-sess.jsonl');

  const archifyHtml = `<!doctype html>
<html lang="zh-Hant" data-theme="light">
<head>
  <meta charset="utf-8">
  <meta name="archify:type" content="architecture">
  <title>訂單快取架構圖 — Archify</title>
  <style>
    :root { --bg: #faf9f6; --ink: #1f1e1b; --card: #ffffff; --brand: #7a42b3; }
    html[data-theme="dark"] { --bg: #161513; --ink: #f0eee8; --card: #262521; --brand: #be95f4; }
    body { margin: 0; font-family: system-ui, sans-serif; background: var(--bg); color: var(--ink); }
    .node-box { fill: var(--card); stroke: var(--brand); stroke-width: 2; }
    .node-txt { fill: var(--ink); font-size: 16px; font-weight: 600; }
  </style>
</head>
<body>
  <svg id="archify-svg" class="diagram-svg" viewBox="0 0 600 300">
    <rect class="node-box" x="30" y="90" width="150" height="80" rx="12"/>
    <text class="node-txt" x="105" y="135" text-anchor="middle">API Gateway</text>
    <line x1="180" y1="130" x2="250" y2="130" stroke="var(--brand)" stroke-width="2.5"/>
    <rect class="node-box" x="250" y="90" width="140" height="80" rx="12"/>
    <text class="node-txt" x="320" y="135" text-anchor="middle">Redis Cache</text>
    <line x1="390" y1="130" x2="450" y2="130" stroke="var(--brand)" stroke-width="2.5"/>
    <rect class="node-box" x="450" y="90" width="120" height="80" rx="12"/>
    <text class="node-txt" x="510" y="135" text-anchor="middle">PostgreSQL</text>
  </svg>
  <script>
    const theme = localStorage.getItem('archify-theme') || 'light';
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('archify-theme', theme);
  </script>
</body>
</html>`;

  try {
    fs.mkdirSync(path.dirname(diagFile), { recursive: true });
    fs.writeFileSync(diagFile, archifyHtml, 'utf8');
    fs.writeFileSync(sessFile, [
      JSON.stringify({
        type: 'user',
        uuid: '11111111-1111-4111-8111-111111111111',
        parentUuid: null,
        timestamp: new Date(Date.now() + 2000).toISOString(),
        sessionId: 'archify-sess',
        cwd: projDir,
        message: { role: 'user', content: '請用 Archify 畫一張訂單快取架構圖' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: '22222222-2222-4222-8222-222222222222',
        parentUuid: '11111111-1111-4111-8111-111111111111',
        timestamp: new Date(Date.now() + 3000).toISOString(),
        sessionId: 'archify-sess',
        cwd: projDir,
        message: {
          id: 'msg-archify-1',
          content: [
            {
              type: 'tool_use',
              id: 'toolu-archify-1',
              name: 'Bash',
              input: { command: 'node ~/.claude/skills/archify/bin/archify.mjs finalize architecture /tmp/order.json docs/system-arch.html --json' },
            },
            { type: 'text', text: '已使用 Archify 產出架構圖：`docs/system-arch.html`' },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: '33333333-3333-4333-8333-333333333333',
        parentUuid: '22222222-2222-4222-8222-222222222222',
        timestamp: new Date(Date.now() + 4000).toISOString(),
        sessionId: 'archify-sess',
        cwd: projDir,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu-archify-1', content: '{"ok":true,"outputPath":"docs/system-arch.html"}' }],
        },
      }),
    ].join('\n') + '\n', 'utf8');

    await page.goto('/');
    const sessItem = page.locator('#sessList li', { hasText: '請用 Archify 畫一張訂單快取架構圖' });
    await expect(sessItem).toHaveCount(1, { timeout: 6000 });
    await sessItem.click();

    // 1. 畫布應出現 Archify 支線節點、連線與成功載入的 SVG 縮圖
    const diagNode = page.locator('#nodes .node.diagram');
    await expect(diagNode).toHaveCount(1, { timeout: 6000 });
    await expect(diagNode).toContainText('訂單快取架構圖');
    await expect(diagNode.locator('.diag-badge')).toHaveText('架構圖');
    await expect(page.locator('#edges path.diagram-edge')).toHaveCount(1);

    const thumbImg = diagNode.locator('img.diag-thumb');
    await expect(thumbImg).toBeVisible();
    await expect.poll(async () => thumbImg.evaluate(el => el.complete && el.naturalWidth > 0)).toBe(true);

    // 2. 父回合詳情應顯示「本回合產出的 Archify 說明圖」快速跳轉列
    const parentNode = page.locator('#nodes .node.prompt', { hasText: '請用 Archify 畫一張訂單快取架構圖' });
    await parentNode.click();
    await expect(page.locator('#detailBody .detail-diagrams-bar')).toBeVisible();
    await page.locator('#detailBody .detail-diag-chip').click();

    // 3. 切到圖表節點後，右側詳情應顯示 Archify 互動 iframe 並隱藏開新分支鈕
    await expect(page.locator('#detailKind')).toContainText('Archify · 架構圖');
    await expect(page.locator('#detailBranchBtn')).toHaveClass(/\bhidden\b/);
    const detailIframe = page.locator('#detailBody iframe.diag-iframe');
    await expect(detailIframe).toBeVisible();
    await expect(detailIframe).toHaveAttribute('src', /\/diagram\?.*mode=embed/);

    // 4. 點擊全螢幕鈕開啟互動 Modal，驗證 iframe 載入並可正常關閉
    await page.locator('#detailBody [data-diag-expand]').click();
    const modal = page.locator('#diagramDialog');
    await expect(modal).toBeVisible();
    await expect(page.locator('#diagModalTitle')).toHaveText('訂單快取架構圖');
    await expect(page.locator('#diagModalFrame')).toHaveAttribute('src', /\/diagram\?.*mode=embed/);

    // 5. 無障礙檢查（淺色＋深色主題，包含畫布圖表支線卡片、詳情面板與全螢幕彈窗皆零 serious/critical 違規）
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(220);
      const results = await new AxeBuilder({ page })
        .exclude('iframe')
        .withTags(['wcag2a', 'wcag2aa'])
        .analyze();
      const severe = results.violations.filter(v => v.impact === 'critical' || v.impact === 'serious');
      expect(severe, `${scheme} 主題 Archify 全螢幕彈窗存在 serious/critical 無障礙違規`).toEqual([]);
    }

    await page.locator('#diagModalClose').click();
    await expect(modal).not.toBeVisible();
    await expect(page.locator('#diagModalFrame')).toHaveAttribute('src', 'about:blank');

    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(220);
      const results = await new AxeBuilder({ page })
        .exclude('iframe')
        .withTags(['wcag2a', 'wcag2aa'])
        .analyze();
      const severe = results.violations.filter(v => v.impact === 'critical' || v.impact === 'serious');
      expect(severe, `${scheme} 主題 Archify 畫布支線與詳情面板存在 serious/critical 無障礙違規`).toEqual([]);
    }

    expect(errors).toEqual([]);
  } finally {
    fs.rmSync(extraDir, { recursive: true, force: true });
  }
});

test('擷取淺色／深色／心智圖／樹狀／窄螢幕視覺快照', async ({ page }) => {
  const shot = (name) => page.screenshot({ path: path.join(SHOT_DIR, name), animations: 'disabled' });

  // 1. 淺色桌面版（心智圖預設，全景＋右側詳情）
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 1360, height: 860 });
  await waitForDemoTree(page);
  await page.locator('#nodes .node', { hasText: '改用 CLI，Python' }).click();
  await expect(page.locator('#detail')).not.toHaveClass(/\bhidden\b/);
  await page.locator('#fitAllBtn').click();
  await shot('01-light-mindmap.png');

  // 2. 深色桌面版（心智圖）
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(200);
  await shot('02-dark-mindmap.png');

  // 3. 淺色直向樹狀圖模式
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForTimeout(200);
  await page.locator('#layoutSwitch button[data-layout="tree"]').click();
  await page.locator('#fitAllBtn').click();
  await shot('03-light-tree.png');
  await page.locator('#layoutSwitch button[data-layout="mindmap"]').click();

  // 4. 新對話 Dialog（深色）
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(200);
  await page.locator('#newBtn').click();
  await expect(page.locator('#newDialog')).toBeVisible();
  await shot('04-dialog-dark.png');
  await page.locator('#nbCancel').click();
  await expect(page.locator('#newDialog')).not.toBeVisible();

  // 5. 窄螢幕（900x720，畫布完整無擠壓）
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 900, height: 720 });
  await page.waitForTimeout(200);
  await page.locator('#fitAllBtn').click();
  await shot('05-narrow-canvas.png');

  // 6. 窄螢幕打開左側抽屜
  await page.locator('#toggleSide').click();
  await expect(page.locator('#side')).not.toHaveClass(/\bhidden\b/);
  await shot('06-narrow-drawer.png');
});

test('無障礙（A11y）稽核：淺色與深色主題零 serious／critical 違規', async ({ page }, testInfo) => {
  const report = {};
  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme });
    await waitForDemoTree(page);
    await page.locator('#nodes .node', { hasText: '改用 CLI，Python' }).click();
    await expect(page.locator('#detail')).not.toHaveClass(/\bhidden\b/);

    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();

    report[scheme] = results.violations.map((v) => ({
      id: v.id,
      impact: v.impact,
      help: v.help,
      nodes: v.nodes.map(n => n.html.slice(0, 120)),
    }));
  }

  await testInfo.attach('a11y-report.json', {
    body: JSON.stringify(report, null, 2),
    contentType: 'application/json',
  });

  console.log('A11y report:', JSON.stringify(report));

  for (const scheme of ['light', 'dark']) {
    const severe = report[scheme].filter((v) => v.impact === 'critical' || v.impact === 'serious');
    expect(severe, `${scheme} 主題存在 serious/critical 無障礙違規`).toEqual([]);
  }
});

test('節點觸發 AI 摘要圖卡支線、自動偵測 MD/HTML 產出卡片與個別／全域縮小開關', async ({ page }) => {
  const demoDir = path.join(__dirname, 'fixture', 'C--demo');
  const demoFile = path.join(demoDir, 'demo.jsonl');
  const origContent = fs.readFileSync(demoFile, 'utf8');
  const tmpFilesDir = path.join(demoDir, '_e2e-artifacts');
  const mailMd = path.join(tmpFilesDir, 'client-followup.md');
  const mailHtml = path.join(tmpFilesDir, 'client-followup.html');

  try {
    await waitForDemoTree(page);

    fs.mkdirSync(tmpFilesDir, { recursive: true });
    fs.writeFileSync(mailMd, '# 客戶週報寄信草稿\n\n各位夥伴好：\n本週已完成三項功能上線，詳情請見下方清單。', 'utf8');
    fs.writeFileSync(mailHtml, '<!doctype html><html><head><title>客戶週報寄信 HTML</title></head><body><h2>週報摘要</h2><p>您好，附件為最新進度。</p></body></html>', 'utf8');

    // 追加一輪產出 .md 與 .html 信件草稿的對話回合
    const turnUser = JSON.stringify({
      type: 'user',
      uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      parentUuid: '3865b28c-7b80-48e1-8fa9-8befa3b3615f',
      timestamp: '2026-12-04T05:30:00Z',
      sessionId: 'demo',
      cwd: demoDir,
      message: { role: 'user', content: '把今天討論的三個寄信重點整理成 md 與 html' },
    });
    const turnAsst = JSON.stringify({
      type: 'assistant',
      uuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      parentUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      timestamp: '2026-12-04T05:30:04Z',
      sessionId: 'demo',
      cwd: demoDir,
      message: {
        id: 'msg-art-1',
        content: [
          { type: 'tool_use', id: 'tu-art-md', name: 'Write', input: { file_path: mailMd, content: '...' } },
          { type: 'tool_use', id: 'tu-art-html', name: 'Write', input: { file_path: mailHtml, content: '...' } },
          { type: 'text', text: '已整理完成並寫入 MD 與 HTML 草稿。' },
        ],
      },
    });
    const turnRes = JSON.stringify({
      type: 'user',
      uuid: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      parentUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      timestamp: '2026-12-04T05:30:05Z',
      sessionId: 'demo',
      cwd: demoDir,
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu-art-md', content: 'ok' },
          { type: 'tool_result', tool_use_id: 'tu-art-html', content: 'ok' },
        ],
      },
    });
    fs.appendFileSync(demoFile, '\n' + turnUser + '\n' + turnAsst + '\n' + turnRes + '\n', 'utf8');

    // 1. 畫布應自動出現 MD 與 HTML 兩張支線卡片
    const mdCard = page.locator('#nodes .node.artifact.art-md');
    const htmlCard = page.locator('#nodes .node.artifact.art-html');
    await expect(mdCard).toHaveCount(1, { timeout: 6000 });
    await expect(htmlCard).toHaveCount(1, { timeout: 6000 });
    await expect(mdCard).toContainText('客戶週報寄信草稿');
    await expect(htmlCard).toContainText('客戶週報寄信 HTML');
    await expect(htmlCard.locator('iframe.art-html-frame')).toHaveCount(1);

    // 點開 MD 卡片右側應渲染 Markdown 並提供複製寄信用按鈕
    await mdCard.click();
    await expect(page.locator('#detailBody .detail-art-md')).toContainText('本週已完成三項功能上線', { timeout: 5000 });
    await expect(page.locator('#detailBody [data-art-copy-rich]')).toBeVisible();

    // 2. 從畫布節點「AI 整理 ▾」選單選「只產生摘要圖卡」，開出獨立摘要圖卡支線且不寫入暫存區
    const targetNode = page.locator('#nodes .node', { hasText: '把今天討論的三個寄信重點整理成 md 與 html' });
    await targetNode.hover();
    await targetNode.locator('[data-act="digest-pick"]').click();
    await expect(page.locator('#memTargetCardOnlyBtn')).toBeVisible();
    await page.locator('#memTargetCardOnlyBtn').click();

    const sumCard = page.locator('#nodes .node.summary');
    await expect(sumCard).toHaveCount(1, { timeout: 6000 });
    await expect(sumCard.locator('.sum-item')).toHaveCount(3, { timeout: 6000 });
    await expect(sumCard).toContainText('核心結論三重點');

    // 3. 單張卡片的「縮小／展開」開關應切換 .is-minimized 並持久化
    await sumCard.locator('[data-act="toggle-min"]').click();
    await expect(sumCard).toHaveClass(/\bis-minimized\b/);
    await expect(sumCard.locator('.sum-item')).toHaveCount(0);

    // 重新整理後縮小狀態仍應保留
    await page.reload();
    await expect(page.locator('#nodes .node.summary')).toHaveClass(/\bis-minimized\b/, { timeout: 6000 });

    // 4. 工具列「縮小卡片／展開卡片」按鈕可一鍵全部縮小與全部展開
    const minAllBtn = page.locator('#toggleMinCardsBtn');
    await expect(minAllBtn).toBeEnabled();
    await minAllBtn.click(); // 目前有未縮小的 MD/HTML，點一次全部縮小
    await expect(page.locator('#nodes .node.artifact.art-md')).toHaveClass(/\bis-minimized\b/);
    await expect(page.locator('#nodes .node.artifact.art-html')).toHaveClass(/\bis-minimized\b/);
    await expect(minAllBtn).toContainText('展開卡片');

    await minAllBtn.click(); // 再點一次全部展開
    await expect(page.locator('#nodes .node.summary')).not.toHaveClass(/\bis-minimized\b/);
    await expect(page.locator('#nodes .node.artifact.art-md')).not.toHaveClass(/\bis-minimized\b/);
    await expect(minAllBtn).toContainText('縮小卡片');

    // 5. 測試移除摘要圖卡，恢復乾淨狀態
    await page.locator('#nodes .node.summary').hover();
    await page.locator('#nodes .node.summary [data-act="summary-delete"]').click();
    await expect(page.locator('#nodes .node.summary')).toHaveCount(0, { timeout: 5000 });
  } finally {
    fs.writeFileSync(demoFile, origContent, 'utf8');
    fs.rmSync(tmpFilesDir, { recursive: true, force: true });
    await page.evaluate(() => localStorage.removeItem('smind.minCards.v1')).catch(() => {});
  }
});

async function removeSummaryCards(page) {
  const headers = { origin: 'http://127.0.0.1:4399', 'x-session-mind': '1' };
  const ids = await page.locator('#nodes .node.summary').evaluateAll(els => els.map(e => e.dataset.id)).catch(() => []);
  if (!ids.length) return;
  const r = await page.request.get('/api/groups');
  const list = r.ok() ? await r.json() : [];
  const key = list[0] && list[0].key;
  if (!key) return;
  for (const id of ids) {
    await page.request.post(`/api/group/${encodeURIComponent(key)}/summary`, {
      headers,
      data: { turnId: String(id).replace(/^sum-/, ''), delete: true },
    }).catch(() => {});
  }
  await expect(page.locator('#nodes .node.summary')).toHaveCount(0, { timeout: 5000 }).catch(() => {});
}

async function resetMemoryStore(page) {
  const headers = { origin: 'http://127.0.0.1:4399', 'x-session-mind': '1' };
  const stRes = await page.request.get('/api/memory').catch(() => null);
  if (stRes && stRes.ok()) {
    const mem = await stRes.json();
    for (const s of (mem.slots || [])) {
      if (s.id !== 'slot-default') {
        await page.request.post('/api/memory', { headers, data: { op: 'slot-delete', id: s.id } }).catch(() => {});
      }
    }
    await page.request.post('/api/memory', { headers, data: { op: 'clear', slotId: 'slot-default' } }).catch(() => {});
    await page.request.post('/api/memory', { headers, data: { op: 'slot-activate', id: 'slot-default' } }).catch(() => {});
  }
}

test('跨節點暫存記憶區：AI 暫存擷取、詳情反白收錄、脈絡線與最終定案總結卡完整流程', async ({ page }) => {
  await resetMemoryStore(page);
  await page.setViewportSize({ width: 1360, height: 860 });
  await waitForDemoTree(page);

  const memHud = page.locator('#memHud');
  const memCard = page.locator('#memHudCard');
  await expect(memHud).toBeVisible();

  try {
    // 1. 畫布節點 hover 點擊「AI 整理」→ 一次呼叫同時開出摘要圖卡、展開暫存記憶區新增 M1、節點亮出 M1 徽章
    const firstNode = page.locator('#nodes .node', { hasText: '幫我設計一個待辦清單 app' }).first();
    await firstNode.hover();
    const aiStageBtn = firstNode.locator('[data-act="digest"]');
    await expect(aiStageBtn).toContainText('AI 整理');
    await aiStageBtn.click();

    await expect(memCard).not.toHaveClass(/\bhidden\b/, { timeout: 5000 });
    await expect(page.locator('#memHudList .mem-item:not(.is-extracting)')).toHaveCount(1, { timeout: 6000 });
    await expect(page.locator('#memHudCount')).toHaveText('1');
    await expect(firstNode.locator('.node-mem-badge')).toContainText('M1');
    // 同一次整理產生的摘要圖卡應標示已收入的暫存條目
    const firstId = await firstNode.getAttribute('data-id');
    const firstSum = page.locator(`#nodes .node.summary[data-id="sum-${firstId}"]`);
    await expect(firstSum).toHaveCount(1, { timeout: 6000 });
    await expect(firstSum.locator('.sum-mem-link')).toContainText('M1', { timeout: 6000 });

    // 2. 先收合暫存卡，點開第二個節點，從右側詳情頁按「AI 整理」→ 自動重新展開並新增 M2
    await page.locator('#memHudClose').click();
    await expect(memCard).toHaveClass(/\bhidden\b/);
    const secondNode = page.locator('#nodes .node', { hasText: '改用 CLI，Python' }).first();
    await secondNode.click();
    await expect(page.locator('#detailMemExtractBtn')).toBeVisible();
    await expect(page.locator('#detailMemExtractBtn')).toContainText('AI 整理');
    await page.locator('#detailMemExtractBtn').click();
    await expect(memCard).not.toHaveClass(/\bhidden\b/, { timeout: 5000 });
    await expect(page.locator('#memHudList .mem-item:not(.is-extracting)')).toHaveCount(2, { timeout: 6000 });
    await expect(secondNode.locator('.node-mem-badge')).toContainText('M2');

    // 3. 在右側詳情頁反白一段文字 → 浮出「＋ 收入暫存」按鈕並收錄為 M3（反白來源）
    await expect(page.locator('#detailBody .md')).toBeVisible({ timeout: 5000 });
    await page.evaluate(() => {
      const target = document.querySelector('#detailBody .md');
      const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node && node.textContent.trim().length < 6) node = walker.nextNode();
      if (!node) return;
      const range = document.createRange();
      range.setStart(node, 0);
      range.setEnd(node, Math.min(node.textContent.length, 16));
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.getElementById('detailBody').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    const selPopup = page.locator('#selMemPopup');
    await expect(selPopup).not.toHaveClass(/\bhidden\b/, { timeout: 3000 });
    await selPopup.click();
    await expect(page.locator('#memHudList .mem-item')).toHaveCount(3, { timeout: 5000 });
    await expect(page.locator('#memHudList .mem-item').nth(2)).toContainText('反白');

    // 4. 切換條目狀態（暫定 → 定案）並開啟畫布脈絡線
    const firstStatusBtn = page.locator('#memHudList .mem-item').first().locator('[data-mem-cycle]');
    await expect(firstStatusBtn).toHaveText('暫定');
    await firstStatusBtn.click();
    await expect(firstStatusBtn).toHaveText('定案', { timeout: 4000 });

    await page.locator('#memTraceBtn').click();
    await expect(page.locator('#memTraceBtn')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#edges path.mem-trace-edge')).toHaveCount(1, { timeout: 4000 });

    // 5. 按下「AI 彙整總結」→ 畫布出現定案總結卡，右側呈現完整要點與「貼入終端機」鈕
    await page.locator('#memSynthBtn').click();
    const synCard = page.locator('#nodes .node.synthesis');
    await expect(synCard).toHaveCount(1, { timeout: 6000 });
    await expect(synCard).toContainText('跨節點最終定案總結');
    await expect(synCard.locator('.syn-src-chip')).toHaveCount(2);
    await expect(page.locator('#detailBody [data-syn-paste]')).toBeVisible({ timeout: 5000 });

    // 6. 暫存記憶區展開＋定案總結卡同時呈現在畫布時，淺色與深色主題皆無 serious/critical 無障礙違規
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(180);
      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa'])
        .analyze();
      const severe = results.violations.filter(v => v.impact === 'critical' || v.impact === 'serious');
      expect(severe, `${scheme} 主題暫存記憶區與定案總結卡存在 serious/critical 無障礙違規`).toEqual([]);
    }
  } finally {
    // 清理測試資料，避免汙染後續測試
    const delInDetail = page.locator('#detailBody [data-syn-delete]');
    if (await delInDetail.isVisible().catch(() => false)) {
      await delInDetail.click().catch(() => {});
      await expect(page.locator('#nodes .node.synthesis')).toHaveCount(0, { timeout: 4000 }).catch(() => {});
    }
    const clearEnabled = await page.locator('#memClearBtn').isEnabled().catch(() => false);
    if (clearEnabled) {
      await page.locator('#memClearBtn').click().catch(() => {});
      await expect(page.locator('#memHudCount')).toHaveText('0', { timeout: 4000 }).catch(() => {});
    }
    await removeSummaryCards(page);
  }
});

test('跨對話多暫存記憶區：新增／改名／切換暫存區、各入口指定目標暫存區與跨 session 顯示', async ({ page }) => {
  await resetMemoryStore(page);
  await page.setViewportSize({ width: 1360, height: 860 });
  await waitForDemoTree(page);

  const memHud = page.locator('#memHud');
  const memCard = page.locator('#memHudCard');
  await expect(memHud).toBeVisible();

  const createdSlots = [];
  try {
    // 1. 展開暫存記憶區，新增一個名為「架構設計」的新暫存區，並手動加入一筆條目
    if (await memCard.evaluate(el => el.classList.contains('hidden'))) {
      await page.locator('#memHudToggle').click();
    }
    await expect(memCard).not.toHaveClass(/\bhidden\b/);
    await expect(page.locator('#memSlotTabs .mem-slot-tab')).toHaveCount(1);
    await expect(page.locator('#memSlotDeleteBtn')).toBeDisabled();

    await page.locator('#memSlotAddBtn').click();
    await expect(page.locator('#memSlotEditor')).not.toHaveClass(/\bhidden\b/);
    await page.locator('#memSlotNameInput').fill('架構設計');
    await page.locator('#memSlotEditorOk').click();

    await expect(page.locator('#memSlotTabs .mem-slot-tab')).toHaveCount(2, { timeout: 4000 });
    await expect(page.locator('#memSlotTabs .mem-slot-tab.is-active')).toContainText('架構設計');
    await expect(page.locator('#memSlotDeleteBtn')).toBeEnabled();

    // 重新命名「架構設計」→「後端架構」
    await page.locator('#memSlotRenameBtn').click();
    await page.locator('#memSlotNameInput').fill('後端架構');
    await page.locator('#memSlotEditorOk').click();
    await expect(page.locator('#memSlotTabs .mem-slot-tab.is-active')).toContainText('後端架構', { timeout: 4000 });

    // 2. 在畫布節點 hover 點擊「AI 整理 ▾」箭頭，指定把重點存入「預設暫存區」（而非目前 active 的「後端架構」）
    const firstNode = page.locator('#nodes .node', { hasText: '幫我設計一個待辦清單 app' }).first();
    await firstNode.hover();
    await firstNode.locator('[data-act="digest-pick"]').click();
    const targetMenu = page.locator('#memTargetMenu');
    await expect(targetMenu).not.toHaveClass(/\bhidden\b/, { timeout: 3000 });
    await expect(targetMenu.locator('.mem-target-item')).toHaveCount(2);

    // 檢查目標選單展開時在淺色與深色主題下無無障礙嚴重違規
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(120);
      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa'])
        .analyze();
      const severe = results.violations.filter(v => v.impact === 'critical' || v.impact === 'serious');
      expect(severe, `${scheme} 主題多暫存區與目標選單存在 serious/critical 無障礙違規`).toEqual([]);
    }
    await page.emulateMedia({ colorScheme: 'light' });

    await targetMenu.locator('.mem-target-item', { hasText: '預設暫存區' }).click();
    await expect(targetMenu).toHaveClass(/\bhidden\b/);
    await expect(page.locator('#memSlotTabs .mem-slot-tab.is-active')).toContainText('預設暫存區', { timeout: 5000 });
    await expect(page.locator('#memHudList .mem-item:not(.is-extracting)')).toHaveCount(1, { timeout: 6000 });

    // 3. 先收合暫存卡避免遮住畫布節點，點開第二個節點，在詳情頁反白文字後點選「▾」指定存入「後端架構」
    await page.locator('#memHudClose').click();
    await expect(memCard).toHaveClass(/\bhidden\b/);
    const secondNode = page.locator('#nodes .node', { hasText: '改用 CLI，Python' }).first();
    await secondNode.click();
    await expect(page.locator('#detailBody .md')).toBeVisible({ timeout: 5000 });
    await page.evaluate(() => {
      const target = document.querySelector('#detailBody .md');
      const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node && node.textContent.trim().length < 6) node = walker.nextNode();
      if (!node) return;
      const range = document.createRange();
      range.setStart(node, 0);
      range.setEnd(node, Math.min(node.textContent.length, 16));
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.getElementById('detailBody').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    await expect(page.locator('#selMemPopup')).not.toHaveClass(/\bhidden\b/, { timeout: 3000 });
    await page.locator('#selMemPickBtn').click();
    await expect(targetMenu).not.toHaveClass(/\bhidden\b/, { timeout: 3000 });
    await targetMenu.locator('.mem-target-item', { hasText: '後端架構' }).click();
    await expect(page.locator('#memSlotTabs .mem-slot-tab.is-active')).toContainText('後端架構', { timeout: 5000 });
    await expect(page.locator('#memHudList .mem-item')).toHaveCount(1, { timeout: 5000 });
    await expect(page.locator('#memHudList .mem-item').first()).toContainText('反白');

    // 4. 在詳情頁「AI 整理 ▾」直接新建第三暫存區「UI 清單」並存入
    await page.locator('#detailMemPickBtn').click();
    await expect(targetMenu).not.toHaveClass(/\bhidden\b/, { timeout: 3000 });
    await page.locator('#memTargetNewBtn').click();
    await page.locator('#memTargetNewInput').fill('UI 清單');
    await page.locator('#memTargetNewSubmit').click();
    await expect(page.locator('#memSlotTabs .mem-slot-tab')).toHaveCount(3, { timeout: 5000 });
    await expect(page.locator('#memSlotTabs .mem-slot-tab.is-active')).toContainText('UI 清單', { timeout: 5000 });
    await expect(page.locator('#memHudList .mem-item:not(.is-extracting)')).toHaveCount(1, { timeout: 6000 });

    // 5. 透過全域 /api/memory 寫入一筆來自其他 session 的條目，驗證跨 session 顯示與來源標籤
    const crossRes = await page.request.post('/api/memory', {
      headers: { origin: 'http://127.0.0.1:4399', 'x-session-mind': '1' },
      data: {
        op: 'add',
        groupKey: 'g-other-session-demo',
        groupTitle: '另一個對話',
        turnId: 'turn-ext-1',
        turnLabel: '跨對話節點',
        text: '這是來自另一個 session 的共享定義',
        origin: 'manual',
      },
    });
    expect(crossRes.ok()).toBeTruthy();
    await removeSummaryCards(page);
    await page.reload();
    await waitForDemoTree(page);
    await page.locator('#memHudToggle').click();
    await expect(page.locator('#memSlotTabs .mem-slot-tab')).toHaveCount(3, { timeout: 5000 });
    await expect(page.locator('#memHudList .mem-sess-badge')).toContainText('另一個對話', { timeout: 5000 });
    await expect(page.locator('#memHudList')).toContainText('這是來自另一個 session 的共享定義');
  } finally {
    await removeSummaryCards(page);
    await resetMemoryStore(page);
    void createdSlots;
  }
});

test('分支樣式與摺疊鈕防遮擋：首個分支與分支根節點樣式呼應，且心智圖／樹狀模式收納鈕皆不蓋到動作按鈕', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 860 });
  await waitForDemoTree(page);

  const rootForkNode = page.locator('#nodes .node', { hasText: '幫我設計一個待辦清單 app' }).first();
  const firstBranchNode = page.locator('#nodes .node', { hasText: '改用 CLI，Python' }).first();

  // 1. 分支根節點應具備 .branch-root 與對應分支色點；首個分支應具備 .branch-start 與「分支 1」徽章且非主線色 --b0
  await expect(rootForkNode).toHaveClass(/\bbranch-root\b/);
  await expect(rootForkNode.locator('.branch-root-pill .branch-dot')).toHaveCount(1);
  await expect(firstBranchNode).toHaveClass(/\bbranch-start\b/);
  await expect(firstBranchNode.locator('.branch-start-pill')).toContainText('分支 1');
  const branchVar = await firstBranchNode.evaluate(el => el.style.getPropertyValue('--branch').trim());
  expect(branchVar).not.toBe('var(--b0)');
  expect(branchVar).toMatch(/^var\(--b[1-5]\)$/);

  // 2. 在心智圖與樹狀兩種模式下，hover 有子節點的節點時，.collapse-btn 與 .acts 幾何上絕不重疊
  const assertNoOverlap = async (modeName) => {
    await firstBranchNode.hover();
    const actsBox = await firstBranchNode.locator('.acts').boundingBox();
    const foldBox = await firstBranchNode.locator('.collapse-btn').boundingBox();
    expect(actsBox, `${modeName} 模式應顯示 .acts`).toBeTruthy();
    expect(foldBox, `${modeName} 模式應顯示 .collapse-btn`).toBeTruthy();
    const overlapX = Math.min(actsBox.x + actsBox.width, foldBox.x + foldBox.width) - Math.max(actsBox.x, foldBox.x);
    const overlapY = Math.min(actsBox.y + actsBox.height, foldBox.y + foldBox.height) - Math.max(actsBox.y, foldBox.y);
    expect(overlapX > 0 && overlapY > 0, `${modeName} 模式下分支收納鈕與節點動作按鈕重疊 (overlapX=${overlapX}, overlapY=${overlapY})`).toBe(false);
  };

  await assertNoOverlap('心智圖');
  await page.locator('#layoutSwitch button[data-layout="tree"]').click();
  await page.waitForTimeout(200);
  await assertNoOverlap('樹狀');
  await page.locator('#layoutSwitch button[data-layout="mindmap"]').click();
});

test('點擊「接續」與「新分支」應立即彈出預覽節點，且「接續中」與一般 focus (.sel) 明確區隔', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 860 });
  await waitForDemoTree(page);

  const mockTerms = [];
  // 攔截 open 端點回傳模擬的存活終端機（避免測試環境 CLAUDE_BIN=/usr/bin/true 立即結束）
  await page.route('**/api/group/*/open', async (route) => {
    const reqUrl = route.request().url();
    const m = reqUrl.match(/\/api\/group\/([^/]+)\/open/);
    const groupKey = m ? decodeURIComponent(m[1]) : '';
    const postBody = route.request().postDataJSON() || {};
    const isBranch = !!postBody.branch;
    const term = {
      id: isBranch ? 'term-mock-branch-1' : 'term-mock-resume-1',
      engine: 'claude',
      sessionId: isBranch ? 'demo-fork-1' : 'demo',
      groupKey,
      label: isBranch ? '⑂ 新分支 · 待辦清單 app' : 'S1 · 待辦清單 app',
      cwd: 'C:/demo',
      alive: true,
      busy: false,
    };
    if (!mockTerms.some(t => t.id === term.id)) mockTerms.push(term);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, forked: isBranch, term }),
    });
  });
  await page.route('**/api/terminals', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(mockTerms),
    });
  });
  await page.route('**/api/terminals/*/close', async (route) => {
    const m = route.request().url().match(/\/api\/terminals\/([^/]+)\/close/);
    const cid = m ? decodeURIComponent(m[1]) : '';
    const idx = mockTerms.findIndex(t => t.id === cid);
    if (idx >= 0) mockTerms.splice(idx, 1);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });

  const leafNode = page.locator('#nodes .node', { hasText: '改成存 SQLite' }).first();
  const otherNode = page.locator('#nodes .node', { hasText: '幫我設計一個待辦清單 app' }).first();
  const reactNode = page.locator('#nodes .node', { hasText: '用網頁版，React' }).first();
  const ctxBar = page.locator('#termContextBar');

  // 1. 點擊「接續」→ 節點呈現 .term-active，畫布彈出作用中的「接續節點預覽」，CLI 頂部顯示明確對應節點
  await leafNode.hover();
  await leafNode.locator('[data-act="resume"]').click();
  await expect(leafNode).toHaveClass(/\bterm-active\b/, { timeout: 4000 });
  await expect(leafNode.locator('.term-active-pill')).toContainText('接續中');

  const resumeGhost = page.locator('#nodes .node.ghost.ghost-resume');
  await expect(resumeGhost).toHaveCount(1, { timeout: 4000 });
  await expect(resumeGhost).toHaveClass(/\bghost-active\b/);
  await expect(resumeGhost).toContainText('CLI 使用中');
  await expect(ctxBar).not.toHaveClass(/\bhidden\b/);
  await expect(page.locator('#termCtxBadge')).toHaveText('接續預覽');
  await expect(page.locator('#termCtxText')).toContainText('改成存 SQLite');

  // 2. 點擊其他歷史節點一般 focus → CLI 保留原分頁，但狀態列跳出「畫布正檢視他處」提醒
  await page.locator('#fitAllBtn').click();
  await page.waitForTimeout(120);
  await otherNode.click();
  await expect(otherNode).toHaveClass(/\bsel\b/);
  await expect(otherNode).not.toHaveClass(/\bterm-active\b/);
  await expect(leafNode).toHaveClass(/\bterm-active\b/);
  await expect(page.locator('#termCtxDiff')).not.toHaveClass(/\bhidden\b/);
  await expect(page.locator('#termCtxDiff')).toContainText('幫我設計一個待辦清單 app');

  // 3. 再開「新分支」→ 新分支預覽變成作用中，原接續預覽切為背景分頁提示，CLI 狀態列同步改為「新分支預覽」
  await reactNode.hover();
  await reactNode.locator('[data-act="branch"]').click();
  const branchGhost = page.locator('#nodes .node.ghost.ghost-branch');
  await expect(branchGhost).toHaveCount(1, { timeout: 4000 });
  await expect(branchGhost).toHaveClass(/\bghost-active\b/);
  await expect(branchGhost).toHaveClass(/\bbranch-start\b/);
  await expect(reactNode).toHaveClass(/\bbranch-root\b/);
  await expect(resumeGhost).not.toHaveClass(/\bghost-active\b/);
  await expect(resumeGhost).toContainText('背景終端機分頁');
  await expect(page.locator('#termCtxBadge')).toHaveText('⑂ 新分支預覽');
  await expect(page.locator('#termCtxText')).toContainText('用網頁版，React');

  // 4. 直接點擊畫布上的「接續預覽節點」即可切回該終端機分頁並恢復作用中樣式
  await page.locator('#fitAllBtn').click();
  await page.waitForTimeout(120);
  await resumeGhost.click();
  await expect(resumeGhost).toHaveClass(/\bghost-active\b/);
  await expect(branchGhost).not.toHaveClass(/\bghost-active\b/);
  await expect(page.locator('#termCtxBadge')).toHaveText('接續預覽');
  await expect(page.locator('#termTabs .term-tab-wrap.on')).toContainText('S1');

  // 5. 檢查淺色與深色無障礙零嚴重違規
  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(150);
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    const severe = results.violations.filter(v => v.impact === 'critical' || v.impact === 'serious');
    expect(severe, `${scheme} 主題「接續中」、預覽節點與 CLI 對應條存在 serious/critical 無障礙違規`).toEqual([]);
  }
  await page.emulateMedia({ colorScheme: 'light' });

  // 6. 關閉「接續預覽節點」→ 同步關閉其 CLI 分頁，自動退回上一個「新分支」分頁並亮起對應預覽節點
  await resumeGhost.locator('[data-act="ghost-dismiss"]').click();
  await expect(resumeGhost).toHaveCount(0);
  await expect(page.locator('#termTabs .term-tab-wrap')).toHaveCount(1);
  await expect(branchGhost).toHaveClass(/\bghost-active\b/);
  await expect(page.locator('#termCtxBadge')).toHaveText('⑂ 新分支預覽');

  // 7. 再關閉最後一個「新分支預覽節點」→ CLI 呈現無分頁空白提示且隱藏對應條
  await branchGhost.locator('[data-act="ghost-dismiss"]').click();
  await expect(branchGhost).toHaveCount(0);
  await expect(page.locator('#termTabs .term-tab-wrap')).toHaveCount(0);
  await expect(page.locator('#termEmpty')).not.toHaveClass(/\bhidden\b/);
  await expect(ctxBar).toHaveClass(/\bhidden\b/);
});

test('刪除節點與記憶：確認彈窗顯示影響範圍、移除節點與關聯暫存記憶並寫回 .jsonl', async ({ page }) => {
  await resetMemoryStore(page);
  await page.setViewportSize({ width: 1360, height: 860 });

  const fixtureDir = path.join(__dirname, 'fixture', 'C--demo');
  const tmpFile = path.join(fixtureDir, 'prune-ui-temp.jsonl');
  const records = [
    { type: 'user', uuid: 'p-u1', parentUuid: null, timestamp: '2026-12-09T06:00:00Z', sessionId: 'prune-ui-temp', cwd: 'C:\\demo', message: { role: 'user', content: '保留的主線提問' } },
    { type: 'assistant', uuid: 'p-a1', parentUuid: 'p-u1', timestamp: '2026-12-09T06:01:00Z', sessionId: 'prune-ui-temp', cwd: 'C:\\demo', message: { id: 'pm1', content: [{ type: 'text', text: '主線回覆完成' }] } },
    { type: 'user', uuid: 'p-u2', parentUuid: 'p-a1', timestamp: '2026-12-09T06:02:00Z', sessionId: 'prune-ui-temp', cwd: 'C:\\demo', message: { role: 'user', content: '接錯源頭要刪除的節點' } },
    { type: 'assistant', uuid: 'p-a2', parentUuid: 'p-u2', timestamp: '2026-12-09T06:03:00Z', sessionId: 'prune-ui-temp', cwd: 'C:\\demo', message: { id: 'pm2', content: [{ type: 'text', text: '錯誤回覆內容' }] } },
    { type: 'ai-title', aiTitle: '刪除節點測試對話', sessionId: 'prune-ui-temp' },
  ];
  fs.writeFileSync(tmpFile, records.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  try {
    await page.goto('/');
    const targetItem = page.locator('#sessList li', { hasText: '刪除節點測試對話' });
    await expect(targetItem).toBeVisible({ timeout: 8000 });
    await targetItem.click();

    const wrongNode = page.locator('#nodes .node', { hasText: '接錯源頭要刪除的節點' }).first();
    await expect(wrongNode).toBeVisible({ timeout: 5000 });

    // 先對該錯誤節點收錄一筆暫存記憶
    await wrongNode.hover();
    await wrongNode.locator('[data-act="digest"]').click();
    await expect(page.locator('#memHudCount')).toHaveText('1', { timeout: 6000 });
    await page.locator('#memHudClose').click();

    // AI 整理會自動聚焦新摘要圖卡；先點回原節點讓它置中，再點擊節點上的刪除鈕 → 開啟確認彈窗
    await wrongNode.click();
    await wrongNode.hover();
    await wrongNode.locator('[data-act="delete-turn"]').click();
    const dlg = page.locator('#deleteTurnDialog');
    await expect(dlg).toBeVisible();
    await expect(page.locator('#delTurnTarget')).toContainText('接錯源頭要刪除的節點');
    await expect(page.locator('#delTurnImpact')).toContainText('1 筆');

    // 確認彈窗在淺色／深色主題皆無 serious/critical 無障礙違規
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(120);
      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa'])
        .analyze();
      const severe = results.violations.filter(v => v.impact === 'critical' || v.impact === 'serious');
      expect(severe, `${scheme} 主題刪除節點確認彈窗存在 serious/critical 無障礙違規`).toEqual([]);
    }
    await page.emulateMedia({ colorScheme: 'light' });

    // 確認刪除 → 節點消失、暫存記憶同步清空、且 .jsonl 內容已移除
    await page.locator('#delTurnConfirm').click();
    await expect(dlg).not.toBeVisible({ timeout: 4000 });
    await expect(wrongNode).toHaveCount(0, { timeout: 5000 });
    await expect(page.locator('#nodes .node', { hasText: '保留的主線提問' })).toHaveCount(1);
    await expect(page.locator('#memHudCount')).toHaveText('0', { timeout: 5000 });

    const rawAfter = fs.readFileSync(tmpFile, 'utf8');
    expect(rawAfter).toContain('保留的主線提問');
    expect(rawAfter).not.toContain('接錯源頭要刪除的節點');
  } finally {
    try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
    await resetMemoryStore(page);
  }
});

test('知識卡：支援 URL／MD／純文字／Obsidian CLAUDE.md 自動偵測、雙層全域＋畫布釘選與 Path 往返鎖定', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-ui-know-'));
  const vaultRoot = path.join(tmpRoot, 'DemoVault');
  const obsFolder = path.join(vaultRoot, 'Architecture');
  fs.mkdirSync(path.join(vaultRoot, '.obsidian'), { recursive: true });
  fs.mkdirSync(obsFolder, { recursive: true });
  fs.writeFileSync(path.join(obsFolder, 'CLAUDE.md'), '# 架構知識庫導覽\n\n先讀 `INDEX.md` 再依需求查筆記。', 'utf8');
  fs.writeFileSync(path.join(obsFolder, 'INDEX.md'), '# 架構索引\n\n- [[api-spec|API 設計規格]]', 'utf8');
  fs.writeFileSync(path.join(obsFolder, 'api-spec.md'), '# API 設計規格\n\n所有端點均驗證本機 Origin。', 'utf8');
  const localMd = path.join(tmpRoot, 'brief.md');
  fs.writeFileSync(localMd, '# 需求摘要\n\n這份本地 MD 檔案會在畫布上以獨立圖卡呈現。', 'utf8');

  async function cleanupKnowledge() {
    const r = await page.request.get('/api/knowledge');
    if (!r.ok()) return;
    const data = await r.json();
    for (const it of (data.items || [])) {
      await page.request.post('/api/knowledge', {
        headers: { 'X-Session-Mind': '1' },
        data: { op: 'delete', id: it.id },
      }).catch(() => {});
    }
  }

  await waitForDemoTree(page);
  await cleanupKnowledge();

  try {
    // 1. 檢查知識卡 HUD 開關零跳動（關閉膠囊與展開卡片左上角座標完全一致）
    const knowToggle = page.locator('#knowHudToggle');
    await expect(knowToggle).toBeVisible();
    const pillBox = await knowToggle.boundingBox();
    await knowToggle.click();
    const cardBox = await page.locator('#knowHudCard').boundingBox();
    expect(Math.abs(cardBox.x - pillBox.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(cardBox.y - pillBox.y)).toBeLessThanOrEqual(1);
    // 已移除舊的「往返知識區」按鈕，改為節點／知識卡選擇下拉欄
    await expect(page.locator('#knowFocusZoneBtn')).toHaveCount(0);
    await expect(page.locator('#knowJumpSelect')).toBeVisible();

    // 2. 檢查節點動作按鈕齊平對齊（所有按鈕高度與垂直中心線一致）
    await page.locator('#knowHudClose').click();
    const firstNode = page.locator('#nodes .node', { hasText: '幫我設計一個待辦清單 app' }).first();
    await firstNode.hover();
    const actsMetrics = await firstNode.locator('.acts > *').evaluateAll((els) => els.map((el) => {
      const r = el.getBoundingClientRect();
      return { h: r.height, cy: r.top + r.height / 2 };
    }));
    // 「摘要」與「AI 暫存」已合併為「AI 整理 ▾」，至少含新分支、AI 整理、知識卡三組
    expect(actsMetrics.length).toBeGreaterThanOrEqual(3);
    for (const m of actsMetrics) {
      expect(Math.abs(m.h - actsMetrics[0].h)).toBeLessThanOrEqual(1.2);
      expect(Math.abs(m.cy - actsMetrics[0].cy)).toBeLessThanOrEqual(1.2);
    }

    // 3. 直接在第一個節點按「知識卡」按鈕 → 貼入 Obsidian 資料夾並自動連結（同時偵測 CLAUDE.md）
    await firstNode.locator('[data-act="know-link"]').click();
    await expect(page.locator('#knowNodeMenu')).not.toHaveClass(/\bhidden\b/);
    await page.locator('#knowNodeAddInput').fill(obsFolder);
    await page.locator('#knowNodeAddSubmit').click();
    await expect(page.locator('#knowledgeCards .kcard.kind-obsidian')).toHaveCount(1, { timeout: 5000 });
    await expect(page.locator('#knowledgeCards .kcard.kind-obsidian .know-claude-badge')).toContainText('CLAUDE.md');
    await expect(firstNode.locator('.node-know-badge')).toContainText('K1');
    await expect(page.locator('#knowEdges path.know-link-edge')).toHaveCount(1);

    // 4. 在第二個節點按「知識卡」按鈕 → 勾選同一張知識卡（多節點引用同張知識圖卡 → 出現 2 條 SVG Path 線條）
    const secondNode = page.locator('#nodes .node', { hasText: '改用 CLI，Python' }).first();
    await secondNode.hover();
    await secondNode.locator('[data-act="know-link"]').click();
    await page.locator('#knowNodeMenuList .know-node-pick-btn').first().click();
    await expect(secondNode.locator('.node-know-badge')).toContainText('K1');
    await expect(page.locator('#knowEdges path.know-link-edge')).toHaveCount(2);
    await page.locator('#knowNodeMenuClose').click();

    // 5. 從節點端點擊 SVG Path 端點 / 節點 K1 徽章 → 跳躍至知識卡並顯示 CLAUDE.md 與 2 個引用節點
    await firstNode.locator('.node-know-badge').click();
    await expect(page.locator('#knowledgeCards .kcard.kind-obsidian')).toHaveClass(/\bis-focus-locked\b/);
    await expect(page.locator('#detailBody')).toContainText('已自動偵測 CLAUDE.md');
    await expect(page.locator('#detailBody')).toContainText('引用此知識卡的節點（2）');

    // 點擊子筆記 api-spec.md 應即時在詳情面板預覽
    await page.locator('#knowFileList button[data-kd-open-file="api-spec.md"]').click();
    await expect(page.locator('#detailBody')).toContainText('所有端點均驗證本機 Origin');

    // 6. 在知識卡 HUD 補新增 MD、URL、純文字，確認 4 種類型都呈現為獨立圖卡且對話節點數維持 7
    await knowToggle.click();
    const addInput = page.locator('#knowAddInput');
    await addInput.fill(localMd);
    await page.locator('#knowAddSubmit').click();
    await expect(page.locator('#knowledgeCards .kcard.kind-markdown')).toHaveCount(1, { timeout: 5000 });

    await addInput.fill('https://docs.anthropic.com/en/docs/claude-code');
    await page.locator('#knowAddSubmit').click();
    await expect(page.locator('#knowledgeCards .kcard.kind-url')).toHaveCount(1, { timeout: 5000 });

    await addInput.fill('上線檢查清單\n確認備份與回滾腳本皆已就緒。');
    await page.locator('#knowAddSubmit').click();
    await expect(page.locator('#knowledgeCards .kcard.kind-text')).toHaveCount(1, { timeout: 5000 });
    await expect(page.locator('#nodes .node')).toHaveCount(7);
    await expect(page.locator('#knowHudCount')).toHaveText('4');

    // 7. 淺色／深色模式 WCAG AA 無障礙檢查（知識卡 HUD + 獨立圖卡 + SVG Path 線條 + 詳情面板）
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(120);
      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa'])
        .analyze();
      const severe = results.violations.filter(v => v.impact === 'critical' || v.impact === 'serious');
      expect(severe, `${scheme} 主題知識卡畫面存在 serious/critical 無障礙違規`).toEqual([]);
    }
    await page.emulateMedia({ colorScheme: 'light' });

    // 8. 從知識卡的 Path 跳躍至引用節點，並測試知識卡區下拉欄跳轉指定節點
    await page.locator('#knowHudClose').click();
    await page.locator('#knowledgeCards .kcard.kind-obsidian .kcard-path').click();
    await expect(page.locator('#knowledgeCards .kcard.kind-obsidian')).not.toHaveClass(/\bis-focus-locked\b/);
    await expect(page.locator('#knowFocusReturnPill')).toHaveClass(/\bhidden\b/);

    await knowToggle.click();
    const jumpOpts = await page.locator('#knowJumpSelect option[value^="node:"]').evaluateAll(els => els.map(e => e.value));
    expect(jumpOpts.length).toBe(2);
    await page.locator('#knowJumpSelect').selectOption(jumpOpts[1]);
    await expect(page.locator('#detailBody')).toContainText('import typer');

    // 9. 雙層範圍驗證：從本畫布移出後，畫布獨立圖卡減少 1 張，但「全域知識庫」分頁仍保留且可再釘選回畫布
    await page.locator('#knowHudList .know-item.kind-url [data-know-toggle-pin]').click();
    await expect(page.locator('#knowledgeCards .kcard')).toHaveCount(3, { timeout: 5000 });
    await page.locator('#knowScopeTabs [data-know-scope="global"]').click();
    await expect(page.locator('#knowHudList .know-item')).toHaveCount(4);
    await page.locator('#knowHudList .know-item.kind-url [data-know-toggle-pin]').click();
    await expect(page.locator('#knowledgeCards .kcard')).toHaveCount(4, { timeout: 5000 });

    expect(errors).toEqual([]);
  } finally {
    await cleanupKnowledge();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('畫布所有節點連線支援點擊快速跳躍並置中，再點一次跳回原節點', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });

  await waitForDemoTree(page);
  // 6 條主樹連線都應配有互動點擊命中層 .edge-hit
  await expect(page.locator('#edges path.edge-hit')).toHaveCount(6);

  // 先選取父節點「幫我設計一個待辦清單 app」並取得其與子節點「改用 CLI，Python」的 id
  const parentNode = page.locator('#nodes .node', { hasText: '幫我設計一個待辦清單 app' }).first();
  const childNode = page.locator('#nodes .node', { hasText: '改用 CLI，Python' }).first();
  const parentId = await parentNode.getAttribute('data-id');
  const childId = await childNode.getAttribute('data-id');
  expect(parentId).toBeTruthy();
  expect(childId).toBeTruthy();

  await parentNode.click();
  await expect(parentNode).toHaveClass(/\bsel\b/);

  const edgeHit = page.locator(`#edges path.edge-hit[data-edge-from="${parentId}"][data-edge-to="${childId}"]`);
  await expect(edgeHit).toHaveCount(1);

  const assertCentered = async (nodeLocator) => {
    await page.waitForTimeout(280);
    const canvasBox = await page.locator('#canvas').boundingBox();
    const nodeBox = await nodeLocator.boundingBox();
    expect(canvasBox).toBeTruthy();
    expect(nodeBox).toBeTruthy();
    const cx = canvasBox.x + canvasBox.width / 2;
    const cy = canvasBox.y + canvasBox.height / 2;
    const nx = nodeBox.x + nodeBox.width / 2;
    const ny = nodeBox.y + nodeBox.height / 2;
    expect(Math.abs(nx - cx)).toBeLessThan(12);
    expect(Math.abs(ny - cy)).toBeLessThan(12);
  };

  // 第 1 次點擊連線：從已選取的父節點跳躍至子節點並置中
  await edgeHit.dispatchEvent('click');
  await expect(childNode).toHaveClass(/\bsel\b/);
  await assertCentered(childNode);

  // 第 2 次點擊同一條連線：立即跳回原節點（父節點）並置中
  await edgeHit.dispatchEvent('click');
  await expect(parentNode).toHaveClass(/\bsel\b/);
  await assertCentered(parentNode);

  // 切換至直向樹狀圖模式後仍可點擊連線精準置中並往返
  await page.locator('#layoutSwitch button[data-layout="tree"]').click();
  await expect(page.locator('#canvas')).toHaveAttribute('data-layout', 'tree');
  const treeEdgeHit = page.locator(`#edges path.edge-hit[data-edge-from="${parentId}"][data-edge-to="${childId}"]`);
  await treeEdgeHit.dispatchEvent('click');
  await expect(childNode).toHaveClass(/\bsel\b/);
  await assertCentered(childNode);
  await treeEdgeHit.dispatchEvent('click');
  await expect(parentNode).toHaveClass(/\bsel\b/);
  await assertCentered(parentNode);

  // 驗證 /api/terminals/close-idle 與 /api/terminals/auto-hibernate API 與 UI 開關
  const idleRes = await page.request.post('/api/terminals/close-idle', {
    headers: { 'X-Session-Mind': '1' },
    data: { minIdleMs: 2400000 },
  });
  expect(idleRes.ok()).toBeTruthy();
  const idleJson = await idleRes.json();
  expect(idleJson.ok).toBe(true);
  expect(typeof idleJson.count).toBe('number');

  const autoHibBtn = page.locator('#termAutoHibBtn');
  await expect(autoHibBtn).toHaveAttribute('aria-pressed', 'true');
  await autoHibBtn.click();
  await expect(autoHibBtn).toHaveAttribute('aria-pressed', 'false');
  await autoHibBtn.click();
  await expect(autoHibBtn).toHaveAttribute('aria-pressed', 'true');

  // 驗證多回合分支終點點擊 AI 整理下拉選單時顯示「整條支線 (N 回合)」／「僅本回合」切換，且預設回傳 scope='branch'
  // 示範樹中「用網頁版，React → 加上拖曳排序」為分岔點（幫我設計一個待辦清單 app）後的 2 回合支線
  const branchLeaf = page.locator('#nodes .node', { hasText: '加上拖曳排序' }).first();
  await branchLeaf.click();
  await page.locator('#detailMemPickBtn').click();
  const scopeBar = page.locator('#memTargetScopeBar');
  await expect(scopeBar).toBeVisible();
  await expect(scopeBar.locator('[data-extract-scope="branch"]')).toContainText('整條支線 (2 回合)');
  await expect(scopeBar.locator('[data-extract-scope="branch"]')).toHaveAttribute('aria-pressed', 'true');
  await scopeBar.locator('[data-extract-scope="turn"]').click();
  await expect(scopeBar.locator('[data-extract-scope="turn"]')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');

  expect(errors).toEqual([]);
});
