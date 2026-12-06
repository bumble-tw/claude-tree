'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { AgySessionState, assembleAgy } = require('../lib/parse-agy');

function makeState(records) {
  const s = new AgySessionState('conv-test', '/tmp/fake.jsonl');
  for (const r of records) s.ingest(JSON.stringify(r));
  return s;
}

describe('parse-agy: assembleAgy', () => {
  it('正常線性對話應依序串接且全部為 active', () => {
    const s = makeState([
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-05T06:00:00Z', content: '<USER_REQUEST>第一題</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-05T06:00:02Z', content: '第一答' },
      { step_index: 2, type: 'USER_INPUT', created_at: '2026-12-05T06:01:00Z', content: '<USER_REQUEST>第二題</USER_REQUEST>' },
      { step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-12-05T06:01:02Z', content: '第二答' },
    ]);
    const a = assembleAgy(s);
    assert.equal(a.out.length, 3);
    assert.deepEqual(a.out.map(t => [t.id, t.parent, t.active]), [
      ['root', null, true],
      ['agy-conv-test-0', 'root', true],
      ['agy-conv-test-2', 'agy-conv-test-0', true],
    ]);
  });

  it('雙進程同時寫入造成 step_index 重複回溯時，不覆蓋節點、無循環且正確形成分支', () => {
    const s = makeState([
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-05T06:00:00Z', content: '<USER_REQUEST>起始題</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-05T06:00:05Z', content: '起始答' },
      // 主進程：step 2 -> 3 -> 4 -> 5
      { step_index: 2, type: 'USER_INPUT', created_at: '2026-12-05T06:10:00Z', content: '<USER_REQUEST>原進度 A</USER_REQUEST>' },
      { step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-12-05T06:10:05Z', content: '答 A' },
      { step_index: 4, type: 'USER_INPUT', created_at: '2026-12-05T06:20:00Z', content: '<USER_REQUEST>原進度 B</USER_REQUEST>' },
      { step_index: 5, type: 'PLANNER_RESPONSE', created_at: '2026-12-05T06:20:05Z', content: '答 B' },
      // 另一進程從 step 1 後回溯重寫 step 2 -> 3（與原進度 A 撞 step_index）
      { step_index: 2, type: 'USER_INPUT', created_at: '2026-12-05T06:50:00Z', content: '<USER_REQUEST>分岔 push</USER_REQUEST>' },
      { step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-12-05T06:50:05Z', content: '已 push' },
      // 原進程接著從 step 6 繼續
      { step_index: 6, type: 'USER_INPUT', created_at: '2026-12-05T06:55:00Z', content: '<USER_REQUEST>原進度 C</USER_REQUEST>' },
      { step_index: 7, type: 'PLANNER_RESPONSE', created_at: '2026-12-05T06:55:05Z', content: '答 C' },
    ]);

    const a = assembleAgy(s);
    const byId = new Map(a.out.map(t => [t.id, t]));

    // 共 1 個 root + 5 個使用者提問 = 6 個節點，一個都不漏
    assert.equal(a.out.length, 6);
    assert.equal(byId.get('agy-conv-test-2').text, '原進度 A');
    assert.equal(byId.get('agy-conv-test-2').parent, 'agy-conv-test-0');
    assert.equal(byId.get('agy-conv-test-2-b2').text, '分岔 push');
    assert.equal(byId.get('agy-conv-test-2-b2').parent, 'agy-conv-test-0');
    assert.equal(byId.get('agy-conv-test-2-b2').active, false);

    // 原進度 C（step 6）應準確接在原進度 B（endStep 5）後面，而非錯接到分岔 push
    assert.equal(byId.get('agy-conv-test-6').parent, 'agy-conv-test-4');
    assert.equal(byId.get('agy-conv-test-6').active, true);
    assert.equal(byId.get('agy-conv-test-6').current, true);

    // 確認整棵樹無任何循環參照，所有節點皆可回溯到 root
    for (const t of a.out) {
      const seen = new Set();
      let cur = t;
      while (cur && cur.parent) {
        assert.equal(seen.has(cur.id), false, `偵測到循環節點：${cur.id}`);
        seen.add(cur.id);
        cur = byId.get(cur.parent);
      }
      assert.equal(cur.id, 'root');
    }
  });

  it('ingest 應立即截斷大型原始輸出，且無變動時 assembleAgy 重用快取結果', () => {
    const huge = 'X'.repeat(50_000);
    const s = makeState([
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-05T06:00:00Z', content: `<USER_REQUEST>${huge}</USER_REQUEST>` },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-05T06:00:02Z',
        tool_calls: [{ name: 'read_file', args: { Path: '"/tmp/a.txt"', Payload: JSON.stringify(huge) } }],
        content: huge,
      },
      { step_index: 2, type: 'GENERIC', source: 'MODEL', created_at: '2026-12-05T06:00:03Z', content: huge },
    ]);

    // 確認記憶體中步驟已截斷，不保存原始 50KB 巨字串
    const serialized = JSON.stringify(s.steps);
    assert.ok(serialized.length < 15_000, `步驟未截斷，長度為 ${serialized.length}`);

    const a1 = assembleAgy(s);
    const a2 = assembleAgy(s);
    assert.equal(a1, a2, '資料未變更時應直接命中快取');

    // 新增一步後快取應失效並重新組裝
    s.ingest(JSON.stringify({ step_index: 3, type: 'USER_INPUT', created_at: '2026-12-05T06:01:00Z', content: '<USER_REQUEST>下一題</USER_REQUEST>' }));
    const a3 = assembleAgy(s);
    assert.notEqual(a3, a1, '新增步驟後應重新組裝');
    assert.equal(a3.out.length, 3);
  });
});
