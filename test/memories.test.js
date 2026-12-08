'use strict';
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-mem-test-'));
process.env.SESSION_MIND_DATA_DIR = tmpDataDir;

const memories = require('../lib/memories');
const summaries = require('../lib/summaries');
const { buildExportJson } = require('../lib/export');

after(() => {
  memories.setRunner(null);
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
});

describe('memories: 跨節點暫存記憶區、AI 擷取與最終定案總結', () => {
  it('支援手動與反白新增、狀態切換、編輯、刪除與持久化至 memories.json', () => {
    const gk = 'g-mem-basic';
    const e1 = memories.addEntry(gk, {
      turnId: 'turn-1001',
      turnLabel: '節點一',
      text: '先暫定使用 REST API 傳遞暫存條目',
      origin: 'selection',
    });
    assert.ok(e1.id.startsWith('mem-'));
    assert.equal(e1.status, 'tentative');
    assert.equal(e1.origin, 'selection');

    const updated = memories.updateEntry(gk, e1.id, {
      text: '拍板改用統一 /memory 端點並自動推播 SSE',
      status: 'decided',
    });
    assert.equal(updated.status, 'decided');
    assert.equal(updated.text, '拍板改用統一 /memory 端點並自動推播 SSE');

    const disk = JSON.parse(fs.readFileSync(memories.FILE, 'utf8'));
    assert.equal(disk.groups[gk].working.length, 1);
    assert.equal(disk.groups[gk].working[0].status, 'decided');

    assert.equal(memories.removeEntry(gk, e1.id), true);
    assert.equal(memories.getGroupState(gk).working.length, 0);
  });

  it('extractFromTurn 應帶入既有暫存脈絡、送出 INTERNAL_MARKER 並寫入 AI 擷取條目', async () => {
    const gk = 'agy-mem-extract';
    memories.addEntry(gk, {
      turnId: 'turn-a1',
      turnLabel: '第一步討論',
      text: '暫定暫存區支援每對話獨立保存',
      status: 'tentative',
      origin: 'manual',
    });

    const states = [];
    memories.setRunner(async ({ kind, source, prompt }) => {
      assert.equal(kind, 'extract');
      assert.equal(source, 'agy');
      assert.ok(prompt.includes(summaries.INTERNAL_MARKER));
      assert.ok(prompt.includes('M1 [暫定] 暫定暫存區支援每對話獨立保存'));
      assert.ok(prompt.includes('按鈕命名為 AI 暫存'));
      return {
        data: {
          entries: [
            { text: '畫布按鈕命名為「AI 暫存」，詳情頁為「AI 擷取暫存」', status: 'decided' },
          ],
        },
        conversationId: 'ephemeral-mem-agy-1',
      };
    });

    const added = await memories.extractFromTurn({
      groupKey: gk,
      turnId: 'turn-a2',
      turnLabel: '按鈕命名定案',
      source: 'agy',
      detail: {
        id: 'turn-a2',
        text: '討論按鈕命名',
        items: [{ t: 'text', text: '結論：按鈕命名為 AI 暫存，表達 AI 會自動擷取重點。' }],
      },
      onStateChange: () => {
        const st = memories.getGroupState(gk);
        states.push({ ext: st.extracting.length, work: st.working.length });
      },
    });

    assert.equal(added.length, 1);
    assert.equal(added[0].origin, 'ai');
    assert.equal(added[0].status, 'decided');
    assert.equal(added[0].turnId, 'turn-a2');
    assert.equal(states[0].ext, 1);
    assert.equal(states[states.length - 1].ext, 0);
    assert.equal(states[states.length - 1].work, 2);
  });

  it('synthesize 應依時間序整合有效條目、掛載於最後來源節點、並支援手動微調、匯出與移除', async () => {
    const gk = 'g-mem-synth';
    const m1 = memories.addEntry(gk, { turnId: 'turn-1', turnLabel: '第一輪', text: '暫定用方案 A', status: 'discarded' });
    const m2 = memories.addEntry(gk, { turnId: 'turn-2', turnLabel: '第二輪', text: '改採方案 B 支援反白收錄', status: 'decided' });
    const m3 = memories.addEntry(gk, { turnId: 'turn-3', turnLabel: '第三輪', text: '總結後同時釘上畫布並可貼入終端機', status: 'decided' });
    assert.ok(m1 && m2 && m3);

    memories.setRunner(async ({ kind, prompt }) => {
      assert.equal(kind, 'synthesize');
      assert.ok(prompt.includes('已作廢／被推翻'));
      assert.ok(prompt.includes('改採方案 B'));
      assert.ok(prompt.includes('貼入終端機'));
      return {
        data: {
          title: '跨節點暫存功能定案',
          overview: '採用方案 B，支援 AI 擷取與反白收錄，最終總結同時釘上畫布與貼入終端機。',
          points: [
            { label: '雙軌收錄', detail: '畫布節點支援 AI 暫存，詳情頁支援反白即收' },
            { label: '雙向落地', detail: '產出定案總結卡並支援 Bracketed Paste 貼入終端機' },
          ],
          openQuestions: ['是否需要匯出單張定案為獨立 MD 檔案'],
        },
        conversationId: '',
      };
    });

    const syn = await memories.synthesize({
      groupKey: gk,
      source: 'claude',
    });

    assert.ok(syn.id.startsWith('syn-'));
    assert.equal(syn.parent, 'turn-3');
    assert.deepEqual(syn.sourceTurnIds, ['turn-2', 'turn-3']);
    assert.equal(syn.points.length, 2);
    assert.equal(syn.openQuestions.length, 1);

    // listSynthesesForTurns 能對應到 turnsMap
    const turns = new Map([
      ['root', { id: 'root', parent: null, kind: 'root', text: 'root' }],
      ['turn-2', { id: 'turn-2', parent: 'root', kind: 'prompt', text: '第二輪', items: [] }],
      ['turn-3', { id: 'turn-3', parent: 'turn-2', kind: 'prompt', text: '第三輪', items: [] }],
    ]);
    const list = memories.listSynthesesForTurns(gk, turns);
    assert.equal(list.length, 1);
    assert.equal(list[0].status, 'ready');

    // 手動微調定案
    const edited = memories.updateSynthesis(gk, syn.id, {
      title: '定案最終版',
      overview: '精簡總綱',
      points: [{ label: '唯一原則', detail: '一切以簡單好懂為優先' }],
      openQuestions: [],
    });
    assert.equal(edited.title, '定案最終版');
    assert.equal(edited.openQuestions.length, 0);

    // Markdown 格式化
    const md = memories.formatSynthesisMarkdown(edited);
    assert.ok(md.includes('## 定案最終版'));
    assert.ok(md.includes('**唯一原則**'));

    // 匯出 JSON 支援 synthesis 節點
    turns.set(edited.id, {
      id: edited.id,
      parent: edited.parent,
      kind: 'synthesis',
      text: edited.title,
      synthesisSource: edited.source,
      synthesisOverview: edited.overview,
      synthesisPoints: edited.points,
      synthesisQuestions: edited.openQuestions,
      sourceTurnIds: edited.sourceTurnIds,
      customPrompt: edited.customPrompt,
      updatedAt: edited.updatedAt,
      items: [],
    });
    const exported = buildExportJson({ key: gk, source: 'claude', title: '測試群組', cwd: '/tmp', turns });
    const synNode = exported.nodes.find(n => n.kind === 'synthesis');
    assert.ok(synNode);
    assert.equal(synNode.synthesis.overview, '精簡總綱');
    assert.deepEqual(synNode.synthesis.sourceTurnIds, ['turn-2', 'turn-3']);

    // 清除暫存區與刪除定案卡
    assert.equal(memories.clearWorking(gk), true);
    assert.equal(memories.getGroupState(gk).working.length, 0);
    assert.equal(memories.removeSynthesis(gk, edited.id), true);
    assert.equal(memories.getGroupState(gk).syntheses.length, 0);
  });
});
