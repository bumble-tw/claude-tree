'use strict';
const fs = require('fs');
const path = require('path');
const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;

const SHOT_DIR = path.join(__dirname, 'screenshots');

test.beforeAll(() => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
});

async function waitForDemoTree(page) {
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

  // 新對話 Dialog 開關與引擎切換
  const dlg = page.locator('#newDialog');
  await page.locator('#newBtn').click();
  await expect(dlg).toBeVisible();
  const agyBtn = page.locator('#nbEngine button[data-engine="agy"]');
  await agyBtn.click();
  await expect(agyBtn).toHaveAttribute('aria-pressed', 'true');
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
