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

describe('memories: 跨對話多暫存記憶區、AI 擷取與最終定案總結', () => {
  it('支援手動與反白新增、狀態切換、編輯、刪除、跨 session 共享與持久化至 memories.json (v2)', () => {
    const gkA = 'g-mem-session-a';
    const gkB = 'g-mem-session-b';
    const e1 = memories.addEntry(gkA, {
      groupTitle: '對話 A',
      turnId: 'turn-1001',
      turnLabel: '節點一',
      text: '先暫定使用 REST API 傳遞暫存條目',
      origin: 'selection',
    });
    assert.ok(e1.id.startsWith('mem-'));
    assert.equal(e1.status, 'tentative');
    assert.equal(e1.origin, 'selection');
    assert.equal(e1.groupKey, gkA);
    assert.equal(e1.groupTitle, '對話 A');

    // 跨 session 可讀取同一份暫存記憶
    const stateFromB = memories.getGroupState(gkB);
    assert.equal(stateFromB.working.length, 1);
    assert.equal(stateFromB.working[0].id, e1.id);
    assert.equal(stateFromB.working[0].groupKey, gkA);

    const updated = memories.updateEntry(gkB, e1.id, {
      text: '拍板改用統一 /memory 端點並自動推播 SSE',
      status: 'decided',
    });
    assert.equal(updated.status, 'decided');
    assert.equal(updated.text, '拍板改用統一 /memory 端點並自動推播 SSE');

    const disk = JSON.parse(fs.readFileSync(memories.FILE, 'utf8'));
    assert.equal(disk.version, 2);
    assert.equal(disk.slots[0].working.length, 1);
    assert.equal(disk.slots[0].working[0].status, 'decided');

    assert.equal(memories.removeEntry(gkA, e1.id), true);
    assert.equal(memories.getGroupState(gkA).working.length, 0);
  });

  it('支援多暫存區新增、改名、切換、指定目標存入、移動條目與刪除保護', () => {
    const slot2 = memories.createSlot({ name: '架構決策' });
    assert.ok(slot2.id.startsWith('slot-'));
    assert.equal(memories.getGlobalState().activeSlotId, slot2.id);

    const renamed = memories.renameSlot(slot2.id, '後端架構');
    assert.equal(renamed.name, '後端架構');

    // 指定存入預設暫存區（而非目前 active 的 slot2）
    const inDefault = memories.addEntry('g-s1', {
      slotId: memories.DEFAULT_SLOT_ID,
      activate: false,
      text: '預設暫存區的筆記',
      origin: 'manual',
    });
    assert.equal(memories.getGlobalState().activeSlotId, slot2.id);
    assert.equal(memories.getGlobalState().working.length, 0);

    // 透過 newSlotName 即時建立第三暫存區並存入
    const inThird = memories.addEntry('g-s2', {
      newSlotName: '前端清單',
      text: 'UI 改為多暫存區分頁',
      origin: 'manual',
    });
    const st3 = memories.getGlobalState();
    assert.equal(st3.slots.length, 3);
    assert.equal(st3.working.length, 1);
    assert.equal(st3.working[0].id, inThird.id);
    const slot3Id = st3.activeSlotId;

    // 移動條目從預設暫存區到「後端架構」
    memories.moveEntry(inDefault.id, slot2.id, { fromSlotId: memories.DEFAULT_SLOT_ID, activate: true });
    const stAfterMove = memories.getGlobalState();
    assert.equal(stAfterMove.activeSlotId, slot2.id);
    assert.equal(stAfterMove.working.length, 1);
    assert.equal(stAfterMove.working[0].id, inDefault.id);
    const defSlot = stAfterMove.slots.find(s => s.id === memories.DEFAULT_SLOT_ID);
    assert.equal(defSlot.working.length, 0);

    // 刪除多餘暫存區，但至少保留最後一個
    assert.equal(memories.deleteSlot(slot3Id), true);
    assert.equal(memories.deleteSlot(slot2.id), true);
    assert.equal(memories.getGlobalState().slots.length, 1);
    assert.throws(() => memories.deleteSlot(memories.DEFAULT_SLOT_ID), /至少需保留一個暫存區/);
  });

  it('extractFromTurn 應只帶入目標暫存區脈絡、送出 INTERNAL_MARKER 並寫入指定暫存區', async () => {
    const gk = 'agy-mem-extract';
    const otherSlot = memories.createSlot({ name: '其他主題', activate: false });
    memories.addEntry(gk, {
      slotId: otherSlot.id,
      activate: false,
      turnId: 'turn-other',
      text: '不應混入的另一暫存區條目',
    });
    memories.addEntry(gk, {
      slotId: memories.DEFAULT_SLOT_ID,
      activate: true,
      turnId: 'turn-a1',
      turnLabel: '第一步討論',
      text: '暫定暫存區支援多暫存區跨對話保存',
      status: 'tentative',
      origin: 'manual',
    });

    const states = [];
    memories.setRunner(async ({ kind, source, prompt }) => {
      assert.equal(kind, 'extract');
      assert.equal(source, 'agy');
      assert.ok(prompt.includes(summaries.INTERNAL_MARKER));
      assert.ok(prompt.includes('M1 [暫定] 暫定暫存區支援多暫存區跨對話保存'));
      assert.ok(!prompt.includes('不應混入的另一暫存區條目'));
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
      groupTitle: '按鈕命名討論',
      slotId: memories.DEFAULT_SLOT_ID,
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
    assert.equal(added[0].groupTitle, '按鈕命名討論');
    assert.equal(states[0].ext, 1);
    assert.equal(states[states.length - 1].ext, 0);
    assert.equal(states[states.length - 1].work, 2);

    // 清理測試暫存區
    memories.clearWorking(gk, memories.DEFAULT_SLOT_ID);
    memories.deleteSlot(otherSlot.id);
  });

  it('digestTurn 應以單次 AI 呼叫同時生成摘要圖卡並把重點收入指定暫存區', async () => {
    const gk = 'g-mem-digest';
    const slot = memories.createSlot({ name: '整理主題', activate: false });
    memories.addEntry(gk, { slotId: slot.id, turnId: 'turn-d0', text: '既有條目：採用單次呼叫', status: 'tentative' });

    let calls = 0;
    const states = [];
    memories.setRunner(async ({ kind, prompt, schema }) => {
      calls++;
      assert.equal(kind, 'digest');
      assert.ok(prompt.includes(summaries.INTERNAL_MARKER));
      assert.ok(prompt.includes('「整理主題」'));
      assert.ok(prompt.includes('M1 [暫定] 既有條目：採用單次呼叫'));
      assert.ok(prompt.includes('合併摘要與暫存'));
      assert.deepEqual(schema.required, ['card', 'entries']);
      return {
        data: {
          card: {
            title: '合併整理定案',
            layout: 'steps',
            items: [
              { icon: 'zap', label: '單次呼叫', detail: '一次產出圖卡與暫存條目' },
              { icon: 'not-an-icon', label: '雙向對應', detail: '圖卡標示已收入的條目' },
            ],
          },
          entries: [
            { text: '「摘要」與「AI 暫存」合併為「AI 整理」，預設同時收入暫存區', status: 'decided' },
          ],
        },
        conversationId: '',
      };
    });

    const out = await memories.digestTurn({
      groupKey: gk,
      groupTitle: '合併討論',
      slotId: slot.id,
      turnId: 'turn-d1',
      turnLabel: '合併按鈕',
      source: 'claude',
      detail: { id: 'turn-d1', text: '合併摘要與暫存', items: [{ t: 'text', text: '結論：合併摘要與暫存為單一按鈕。' }] },
      onStateChange: () => {
        const fl = summaries.getInFlight('turn-d1');
        const st = memories.getGroupState(gk);
        states.push({ sum: fl ? fl.status : 'ready', ext: st.extracting.length });
      },
    });

    assert.equal(calls, 1);
    assert.equal(out.summary.id, 'sum-turn-d1');
    assert.equal(out.summary.layout, 'steps');
    assert.equal(out.summary.items.length, 2);
    assert.equal(out.summary.items[1].icon, summaries.normalizeIcon('not-an-icon'));
    assert.equal(summaries.get('turn-d1').title, '合併整理定案');
    assert.equal(out.entries.length, 1);
    assert.equal(out.entries[0].status, 'decided');
    assert.equal(out.entries[0].origin, 'ai');
    assert.equal(out.entries[0].turnId, 'turn-d1');
    assert.equal(out.slotId, slot.id);
    assert.equal(memories.getGlobalState().activeSlotId, slot.id);
    assert.equal(states[0].sum, 'generating');
    assert.equal(states[0].ext, 1);
    assert.deepEqual(states[states.length - 1], { sum: 'ready', ext: 0 });

    // AI 失敗時：圖卡標記 error、暫存區不新增條目
    memories.setRunner(async () => { throw new Error('模擬 CLI 失敗'); });
    await assert.rejects(memories.digestTurn({
      groupKey: gk,
      slotId: slot.id,
      turnId: 'turn-d2',
      detail: { id: 'turn-d2', text: '失敗案例', items: [] },
    }), /模擬 CLI 失敗/);
    assert.equal(summaries.getInFlight('turn-d2').status, 'error');
    assert.equal(memories.getGlobalState().slots.find(x => x.id === slot.id).working.length, 2);

    memories.setRunner(null);
    summaries.remove('turn-d1');
    summaries.remove('turn-d2');
    memories.deleteSlot(slot.id);
  });

  it('synthesize 應整合跨 session 條目、只將本對話節點列入 sourceTurnIds，並支援手動微調、匯出與移除', async () => {
    const gk = 'g-mem-synth';
    const otherGk = 'g-mem-other';
    const synSlot = memories.createSlot({ name: '跨對話定案' });
    const m1 = memories.addEntry(gk, { slotId: synSlot.id, turnId: 'turn-1', turnLabel: '第一輪', text: '暫定用方案 A', status: 'discarded' });
    const m2 = memories.addEntry(otherGk, { slotId: synSlot.id, groupTitle: '前置設計對話', turnId: 'turn-x9', turnLabel: '前置共識', text: '從其他對話帶來的核心約束', status: 'decided' });
    const m3 = memories.addEntry(gk, { slotId: synSlot.id, turnId: 'turn-2', turnLabel: '第二輪', text: '改採方案 B 支援反白收錄', status: 'decided' });
    const m4 = memories.addEntry(gk, { slotId: synSlot.id, turnId: 'turn-3', turnLabel: '第三輪', text: '總結後同時釘上畫布並可貼入終端機', status: 'decided' });
    assert.ok(m1 && m2 && m3 && m4);

    memories.setRunner(async ({ kind, prompt }) => {
      assert.equal(kind, 'synthesize');
      assert.ok(prompt.includes('已作廢／被推翻'));
      assert.ok(prompt.includes('前置設計對話'));
      assert.ok(prompt.includes('改採方案 B'));
      assert.ok(prompt.includes('貼入終端機'));
      return {
        data: {
          title: '跨對話最終定案總結',
          overview: '整合跨對話與各節點修正後的最新共識，可直接作為實作依據。',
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
      slotId: synSlot.id,
      source: 'claude',
    });

    assert.ok(syn.id.startsWith('syn-'));
    assert.equal(syn.parent, 'turn-3');
    assert.equal(syn.slotId, synSlot.id);
    assert.equal(syn.slotName, '跨對話定案');
    // 只收錄本對話存在的節點到 sourceTurnIds，不混入其他對話的 turn-x9
    assert.deepEqual(syn.sourceTurnIds, ['turn-2', 'turn-3']);
    assert.equal(syn.sourceEntries.length, 4);
    assert.equal(syn.sourceEntries[1].groupKey, otherGk);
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
    assert.equal(list[0].slotName, '跨對話定案');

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
    assert.equal(memories.clearWorking(gk, synSlot.id), true);
    assert.equal(memories.getGroupState(gk).working.length, 0);
    assert.equal(memories.removeSynthesis(gk, edited.id), true);
    assert.equal(memories.getGroupState(gk).syntheses.length, 0);
    memories.deleteSlot(synSlot.id);
  });

  it('應自動將舊版 v1 memories.json 遷移至 v2 多暫存區格式並保留定案總結', () => {
    const legacy = {
      version: 1,
      groups: {
        'g-legacy-1': {
          working: [{ id: 'mem-old-1', turnId: 'turn-1', turnLabel: '舊節點', text: '舊版暫存一', status: 'tentative', origin: 'manual' }],
          syntheses: [{ id: 'syn-old-1', parent: 'turn-1', title: '舊定案', overview: 'ok', points: [], openQuestions: [] }],
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        'g-legacy-2': {
          working: [{ id: 'mem-old-2', turnId: 'turn-2', turnLabel: '舊節點二', text: '舊版暫存二', status: 'decided', origin: 'ai' }],
          syntheses: [],
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
      },
    };
    fs.writeFileSync(memories.FILE, JSON.stringify(legacy), 'utf8');
    memories.reloadFromDisk();

    const st = memories.getGlobalState();
    assert.equal(st.slots.length, 2);
    assert.equal(st.slots[0].working[0].text, '舊版暫存一');
    assert.equal(st.slots[0].working[0].groupKey, 'g-legacy-1');
    assert.equal(st.slots[1].working[0].text, '舊版暫存二');
    assert.equal(st.slots[1].working[0].groupKey, 'g-legacy-2');
    assert.equal(memories.getGroupState('g-legacy-1').syntheses.length, 1);
  });
});
