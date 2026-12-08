'use strict';
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-sum-test-'));
process.env.SESSION_MIND_DATA_DIR = tmpDataDir;

const summaries = require('../lib/summaries');

after(() => {
  summaries.setRunner(null);
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
});

describe('summaries: AI 輸出解析、CLI 組裝與持久化儲存', () => {
  it('parseSummaryOutput 能解析 structured_output、result 內嵌 JSON 與圍欄 JSON', () => {
    const p1 = summaries.parseSummaryOutput(JSON.stringify({
      session_id: 'conv-abc',
      structured_output: {
        title: '三項架構結論',
        layout: 'list',
        items: [
          { icon: 'zap', label: '快取層', detail: '用 LRU 快取檔案中繼資料' },
          { icon: 'shield', label: '沙盒預覽', detail: '隔離 HTML 信件腳本執行' },
          { icon: 'unknown-ico', label: '未知圖示回退', detail: '應自動回退為 sparkles' },
        ],
      },
    }));
    assert.equal(p1.conversationId, 'conv-abc');
    assert.equal(p1.data.title, '三項架構結論');
    assert.equal(p1.data.layout, 'list');
    assert.equal(p1.data.items.length, 3);
    assert.equal(p1.data.items[2].icon, 'sparkles');

    const p2 = summaries.parseSummaryOutput(JSON.stringify({
      result: '```json\n{"title":"寄信三步驟","layout":"steps","items":[{"icon":"mail","label":"擬草稿","detail":"先確認主旨"},{"icon":"send","label":"寄出","detail":"貼入 Gmail"}]}\n```',
    }));
    assert.equal(p2.data.title, '寄信三步驟');
    assert.equal(p2.data.layout, 'steps');
    assert.equal(p2.data.items.length, 2);
  });

  it('buildCliInvocation 應依 session 來源自動對應 claude 或 agy 無頭參數', () => {
    const cInv = summaries.buildCliInvocation({ source: 'claude' });
    assert.ok(cInv.args.includes('-p'));
    assert.ok(cInv.args.includes('--no-session-persistence'));
    assert.ok(cInv.args.includes('--output-format'));

    const aInv = summaries.buildCliInvocation({ source: 'agy' });
    assert.ok(aInv.args.includes('-p'));
    assert.ok(aInv.args.includes('--disable-slash-commands'));
    assert.ok(aInv.args.includes('--effort'));
  });

  it('generate 應觸發狀態切換、持久化至 summaries.json，並支援手動更新與刪除', async () => {
    const events = [];
    summaries.setRunner(async ({ source, prompt }) => {
      assert.equal(source, 'agy');
      assert.ok(prompt.includes(summaries.INTERNAL_MARKER));
      assert.ok(prompt.includes('歸納三個概念'));
      return {
        data: {
          title: '三個核心概念',
          layout: 'compare',
          items: [
            { icon: 'lightbulb', label: '概念一', detail: '非破壞性支線附加' },
            { icon: 'layers', label: '概念二', detail: '依節點 uuid 持久化' },
            { icon: 'target', label: '概念三', detail: '一鍵縮小節省空間' },
          ],
        },
        conversationId: 'ephemeral-agy-conv',
      };
    });

    const saved = await summaries.generate({
      parentTurnId: 'turn-uuid-1001',
      groupKey: 'agy-conv1',
      source: 'agy',
      detail: {
        id: 'turn-uuid-1001',
        text: '幫我歸納三個概念',
        items: [{ t: 'text', text: '1. 非破壞性 2. 持久化 3. 可縮小' }],
      },
      onStateChange: () => {
        const fl = summaries.getInFlight('turn-uuid-1001');
        events.push(fl ? fl.status : 'ready');
      },
    });

    assert.deepEqual(events, ['generating', 'ready']);
    assert.equal(saved.id, 'sum-turn-uuid-1001');
    assert.equal(saved.source, 'agy');
    assert.equal(saved.layout, 'compare');
    assert.equal(saved.items.length, 3);

    // 確認已寫入磁碟 summaries.json
    const disk = JSON.parse(fs.readFileSync(summaries.FILE, 'utf8'));
    assert.equal(disk.items['turn-uuid-1001'].title, '三個核心概念');

    // 手動微調
    const edited = summaries.setManual('turn-uuid-1001', {
      title: '手動微調標題',
      layout: 'steps',
      items: [{ icon: 'check-circle', label: '已完成', detail: '驗收通過' }],
    }, { groupKey: 'agy-conv1', source: 'agy' });
    assert.equal(edited.title, '手動微調標題');
    assert.equal(edited.layout, 'steps');

    // 內部 agy prompt 偵測
    assert.equal(summaries.isInternalAgyConversation('', `${summaries.INTERNAL_MARKER}\nhello`), true);
    assert.equal(summaries.isInternalAgyConversation('', '一般對話提問'), false);

    // 刪除
    assert.equal(summaries.remove('turn-uuid-1001'), true);
    assert.equal(summaries.get('turn-uuid-1001'), null);
  });
});
