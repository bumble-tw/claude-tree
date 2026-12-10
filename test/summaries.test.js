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

  it('claude 摘要以精簡 system prompt 在獨立空目錄執行，不帶入專案 CLAUDE.md；agy 維持原工作目錄', () => {
    const projectDir = __dirname;
    const cInv = summaries.buildCliInvocation({ source: 'claude', cwd: projectDir });
    if (!cInv.shell) {
      const i = cInv.args.indexOf('--system-prompt');
      assert.ok(i >= 0, '應帶 --system-prompt');
      assert.ok(cInv.args[i + 1].length < 200, 'system prompt 應保持精簡');
      assert.ok(cInv.args.includes('--json-schema'));
    }
    assert.notEqual(cInv.cwd, projectDir);
    assert.match(cInv.cwd, /cli-sandbox$/);

    const aInv = summaries.buildCliInvocation({ source: 'agy', cwd: projectDir });
    assert.equal(aInv.cwd, projectDir);
    assert.ok(!aInv.args.includes('--system-prompt'));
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

    // 載入連結：可串到其他節點、重複串聯不變更、重新編輯時保留、可解除
    assert.equal(summaries.setLink('turn-uuid-1001', 'turn-uuid-2002').changed, true);
    assert.equal(summaries.setLink('turn-uuid-1001', 'turn-uuid-2002').changed, false);
    assert.throws(() => summaries.setLink('turn-uuid-1001', 'turn-uuid-1001'), /來源節點/);
    assert.throws(() => summaries.setLink('turn-uuid-none', 'turn-uuid-2002'), /找不到/);
    summaries.setManual('turn-uuid-1001', { title: '再次微調', items: [{ label: 'x', detail: 'y' }] });
    assert.deepEqual(summaries.get('turn-uuid-1001').links, ['turn-uuid-2002']);
    const listed = summaries.listForTurns(new Map([['turn-uuid-1001', {}]]));
    assert.deepEqual(listed[0].links, [], '指向不在此樹中的節點的連結不應輸出');
    assert.deepEqual(summaries.listForTurns(new Map([['turn-uuid-1001', {}], ['turn-uuid-2002', {}]]))[0].links, ['turn-uuid-2002']);
    assert.equal(summaries.setLink('turn-uuid-1001', 'turn-uuid-2002', { unlink: true }).changed, true);
    assert.deepEqual(summaries.get('turn-uuid-1001').links, []);

    // 內部 agy prompt 偵測
    assert.equal(summaries.isInternalAgyConversation('', `${summaries.INTERNAL_MARKER}\nhello`), true);
    assert.equal(summaries.isInternalAgyConversation('', '一般對話提問'), false);

    // 刪除
    assert.equal(summaries.remove('turn-uuid-1001'), true);
    assert.equal(summaries.get('turn-uuid-1001'), null);
  });

  it('collectBranchTurnIds 應回溯至所在支線的分支起點或壓縮點（主幹越過分岔點延伸），並產出分支脈絡 Prompt', () => {
    const turns = new Map([
      ['root', { id: 'root', parent: null, kind: 'root' }],
      ['t1', { id: 't1', parent: 'root', kind: 'prompt', ts: '2026-01-01T00:00:01Z' }],
      ['t2', { id: 't2', parent: 't1', kind: 'prompt', ts: '2026-01-01T00:00:02Z' }], // 分岔點：m 為主幹，b1/b2 為支線
      ['m1', { id: 'm1', parent: 't2', kind: 'prompt', ts: '2026-01-01T00:00:03Z' }],
      ['m2', { id: 'm2', parent: 'm1', kind: 'prompt', ts: '2026-01-01T00:00:04Z' }],
      // b1 時間較早但為明確「新分支」，排序上仍在主幹之後
      ['b1-1', { id: 'b1-1', parent: 't2', kind: 'prompt', ts: '2026-01-01T00:00:00Z', forkedBranch: true }],
      ['b1-2', { id: 'b1-2', parent: 'b1-1', kind: 'prompt', ts: '2026-01-01T00:00:05Z' }],
      ['b1-3', { id: 'b1-3', parent: 'b1-2', kind: 'prompt', ts: '2026-01-01T00:00:06Z' }],
      ['b2-1', { id: 'b2-1', parent: 't2', kind: 'prompt', ts: '2026-01-01T00:00:07Z' }],
      ['c1', { id: 'c1', parent: 'b2-1', kind: 'compact', ts: '2026-01-01T00:00:08Z' }],
      ['b2-2', { id: 'b2-2', parent: 'c1', kind: 'prompt', ts: '2026-01-01T00:00:09Z' }],
      ['b2-3', { id: 'b2-3', parent: 'b2-2', kind: 'prompt', ts: '2026-01-01T00:00:10Z' }],
      // 從葉節點 m2 分岔：雖是唯一子節點，但 forkedBranch 應視為分支起點（僅以 forkedIds 提供）
      ['f1', { id: 'f1', parent: 'm2', kind: 'prompt', ts: '2026-01-01T00:00:11Z' }],
      ['f2', { id: 'f2', parent: 'f1', kind: 'prompt', ts: '2026-01-01T00:00:12Z' }],
    ]);
    const forkedIds = new Set(['f1']);

    // 支線停在分支起點（不含分岔點 t2）
    assert.deepEqual(summaries.collectBranchTurnIds(turns, 'b1-3', { forkedIds }), ['b1-1', 'b1-2', 'b1-3']);
    // 主幹節點越過分岔點 t2 一路延伸至根
    assert.deepEqual(summaries.collectBranchTurnIds(turns, 'm2', { forkedIds }), ['t1', 't2', 'm1', 'm2']);
    // 單回合分支僅回傳自己
    assert.deepEqual(summaries.collectBranchTurnIds(turns, 'b2-1', { forkedIds }), ['b2-1']);
    // 遇到 compact 邊界即停止回溯
    assert.deepEqual(summaries.collectBranchTurnIds(turns, 'b2-3', { forkedIds }), ['b2-2', 'b2-3']);
    // 從葉節點開出的唯一子分支也要停在分支起點，不可回溯進主幹
    assert.deepEqual(summaries.collectBranchTurnIds(turns, 'f2', { forkedIds }), ['f1', 'f2']);
    // 未提供 forkedIds 時，f1 是 m2 唯一子節點，會視為主幹延續
    assert.deepEqual(summaries.collectBranchTurnIds(turns, 'f2'), ['t1', 't2', 'm1', 'm2', 'f1', 'f2']);
    // 受 maxTurns 上限限制
    assert.deepEqual(summaries.collectBranchTurnIds(turns, 'b1-3', { maxTurns: 2, forkedIds }), ['b1-2', 'b1-3']);

    // buildBranchTranscriptText 與 buildSummaryPrompt 應包含連續分支回合脈絡
    const branchDetails = [
      { id: 'b1-1', text: '問題一', items: [{ t: 'text', text: '草案 A' }] },
      { id: 'b1-2', text: '改一下', items: [{ t: 'text', text: '修正為方案 B' }] },
      { id: 'b1-3', text: '好，就這樣', items: [{ t: 'text', text: '已依方案 B 定案' }] },
    ];
    const prompt = summaries.buildSummaryPrompt(branchDetails[2], '', branchDetails);
    assert.ok(prompt.includes('連續 3 個對話回合'));
    assert.ok(prompt.includes('支線第 1/3 回合'));
    assert.ok(prompt.includes('支線第 3/3 回合'));
    assert.ok(prompt.includes('修正為方案 B'));
  });
});
