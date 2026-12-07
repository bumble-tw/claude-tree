'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { SessionState, assemble } = require('../lib/parse');
const { AgySessionState, assembleAgy } = require('../lib/parse-agy');
const { buildExportJson, sanitizeFilename } = require('../lib/export');

function makeClaudeState(id, records, opts = {}) {
  const s = new SessionState(`/tmp/${id}.jsonl`, opts);
  for (const r of records) s.ingest(JSON.stringify(r));
  return s;
}

describe('export: buildExportJson', () => {
  it('分岔多條分支時每個節點只出現一次、保留完整未截斷對話且不重複前導節點內容', () => {
    const longRootReply = '主線架構說明：' + 'A'.repeat(6500) + '（尾端標記-ROOT）';
    const longBranchReply = 'Credential 專有名詞解釋：' + 'B'.repeat(5500) + '（尾端標記-BRANCH）';

    // 原始 session（根節點 u1 -> 主線分支 u2）
    const baseRecords = [
      { uuid: 'u1', parentUuid: null, type: 'user', timestamp: '2026-12-07T02:00:00Z', cwd: '/proj/demo', message: { content: '幫我了解專案架構' } },
      { uuid: 'a1', parentUuid: 'u1', type: 'assistant', timestamp: '2026-12-07T02:00:05Z', message: { id: 'm1', content: [{ type: 'text', text: longRootReply }] } },
    ];
    const s1 = makeClaudeState('s1', [
      ...baseRecords,
      { uuid: 'u2', parentUuid: 'a1', type: 'user', timestamp: '2026-12-07T02:01:00Z', message: { content: 'site_inventory 是什麼？' } },
      { uuid: 'a2', parentUuid: 'u2', type: 'assistant', timestamp: '2026-12-07T02:01:05Z', message: { id: 'm2', content: [{ type: 'text', text: '它是 SharePoint 站台清單表。' }] } },
    ], { full: true });

    // 分岔 session（檔案開頭複製了 u1/a1，再從 a1 分岔出 u3）
    const s2 = makeClaudeState('s2', [
      ...baseRecords,
      { uuid: 'u3', parentUuid: 'a1', type: 'user', timestamp: '2026-12-07T02:02:00Z', message: { content: 'credential 是什麼名詞？' } },
      { uuid: 'a3', parentUuid: 'u3', type: 'assistant', timestamp: '2026-12-07T02:02:05Z', message: { id: 'm3', content: [{ type: 'text', text: longBranchReply }] } },
    ], { full: true });

    const a = assemble([s1, s2]);
    const exp = buildExportJson({
      key: 'g-u1',
      source: 'claude',
      title: '專案架構導覽',
      cwd: '/proj/demo',
      sessions: ['s1', 's2'],
      turns: a.turns,
      getAnnotation: (id) => (id === 'u3' ? { title: 'Credential', note: '獨立名詞卡', tags: ['glossary'], updatedAt: '2026-12-07T02:03:00Z' } : null),
    });

    assert.equal(exp.schema, 'session-mind/tree-export/v1');
    assert.equal(exp.group.sessionCount, 2);
    assert.equal(exp.group.nodeCount, 3);
    assert.equal(exp.nodes.length, 4); // root + u1 + u2 + u3，u1 不重複

    const byId = new Map(exp.nodes.map(n => [n.id, n]));
    assert.deepEqual(byId.get('root').children, ['u1']);
    assert.deepEqual(byId.get('u1').children, ['u2', 'u3']);
    assert.equal(byId.get('u1').depth, 1);
    assert.equal(byId.get('u2').depth, 2);
    assert.equal(byId.get('u3').depth, 2);
    assert.equal(byId.get('u3').parentId, 'u1');

    // 確認未截斷（超過預設 4000 字上限仍保留尾端標記）
    assert.equal(byId.get('u1').reply, longRootReply);
    assert.ok(byId.get('u1').reply.endsWith('（尾端標記-ROOT）'));
    assert.equal(byId.get('u3').reply, longBranchReply);
    assert.ok(byId.get('u3').reply.endsWith('（尾端標記-BRANCH）'));

    // 分支節點不包含前導節點內容
    assert.equal(byId.get('u3').prompt, 'credential 是什麼名詞？');
    assert.ok(!byId.get('u3').reply.includes('主線架構說明'));

    // 標註資訊完整保留
    assert.equal(byId.get('u3').title, 'Credential');
    assert.deepEqual(byId.get('u3').annotation.tags, ['glossary']);
    assert.equal(byId.get('u3').annotation.note, '獨立名詞卡');
  });

  it('AgySessionState full 模式匯出也不截斷長對話', () => {
    const hugePrompt = '提問：' + 'P'.repeat(5000) + '-END';
    const hugeReply = '回覆：' + 'R'.repeat(6000) + '-END';
    const s = new AgySessionState('conv-1', '/tmp/transcript.jsonl', { full: true });
    s.ingest(JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-07T02:00:00Z', content: `<USER_REQUEST>${hugePrompt}</USER_REQUEST>` }));
    s.ingest(JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-07T02:00:05Z', content: hugeReply }));
    const a = assembleAgy(s);
    const exp = buildExportJson({
      key: 'agy-conv-1',
      source: 'agy',
      title: a.title,
      cwd: '',
      sessions: ['conv-1'],
      turns: a.turns,
    });
    const turn = exp.nodes.find(n => n.kind !== 'root');
    assert.equal(turn.prompt, hugePrompt);
    assert.equal(turn.reply, hugeReply);
  });

  it('sanitizeFilename 應清理非法檔名字元並保留中文標題', () => {
    assert.equal(sanitizeFilename('architecture:rolling/request?.md 說明'), 'architecture_rolling_request_.md 說明');
    assert.equal(sanitizeFilename('   ', 'fallback'), 'fallback');
  });

  it('可針對 test/fixture/C--demo/demo.jsonl 匯出完整分支樹 JSON', () => {
    const file = path.resolve(__dirname, 'fixture', 'C--demo', 'demo.jsonl');
    const s = new SessionState(file, { full: true });
    s.update();
    const a = assemble([s]);
    const exp = buildExportJson({
      key: 'g-demo',
      source: 'claude',
      title: a.title,
      cwd: s.launchCwd,
      sessions: [s.id],
      turns: a.turns,
    });
    assert.equal(exp.schema, 'session-mind/tree-export/v1');
    assert.equal(exp.group.nodeCount, 6);
    assert.equal(exp.nodes.length, 7);
    const pyNode = exp.nodes.find(n => n.prompt && n.prompt.includes('改用 CLI，Python'));
    assert.ok(pyNode);
    assert.equal(pyNode.reply.includes('import typer'), true);
    assert.ok(!pyNode.reply.includes('React'));
  });

  it('子節點應依 ts 時間排序、補上 sessions 葉節點對照，並在含工具前過渡句時產出 finalReply', () => {
    const baseRecords = [
      { uuid: 'u1', parentUuid: null, type: 'user', timestamp: '2026-12-07T02:00:00Z', cwd: '/proj/demo', message: { content: '根問題' } },
      { uuid: 'a1', parentUuid: 'u1', type: 'assistant', timestamp: '2026-12-07T02:00:05Z', message: { id: 'm1', content: [{ type: 'text', text: '根回覆' }] } },
    ];
    // 故意把較晚分岔（02:05）放在陣列前面、較早分岔（02:01）放後面，驗證會依 ts 排序
    const sLate = makeClaudeState('s-late', [
      ...baseRecords,
      { uuid: 'u-late', parentUuid: 'a1', type: 'user', timestamp: '2026-12-07T02:05:00Z', message: { content: '較晚的分支' } },
      {
        uuid: 'a-late-1', parentUuid: 'u-late', type: 'assistant', timestamp: '2026-12-07T02:05:02Z',
        message: { id: 'm-l1', content: [{ type: 'text', text: 'Let me check the file first...' }, { type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'doc.md' } }] },
      },
      { uuid: 'tr-1', parentUuid: 'a-late-1', type: 'user', timestamp: '2026-12-07T02:05:03Z', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } },
      {
        uuid: 'a-late-2', parentUuid: 'tr-1', type: 'assistant', timestamp: '2026-12-07T02:05:08Z',
        message: { id: 'm-l2', content: [{ type: 'text', text: '## 正式結論\n這是工具查完後的正文。' }] },
      },
    ], { full: true });
    const sEarly = makeClaudeState('s-early', [
      ...baseRecords,
      { uuid: 'u-early', parentUuid: 'a1', type: 'user', timestamp: '2026-12-07T02:01:00Z', message: { content: '較早的分支' } },
      { uuid: 'a-early', parentUuid: 'u-early', type: 'assistant', timestamp: '2026-12-07T02:01:05Z', message: { id: 'm-e1', content: [{ type: 'text', text: '純文字無工具回覆' }] } },
    ], { full: true });
    const sRootOnly = makeClaudeState('s-root', baseRecords, { full: true });

    const states = [sLate, sEarly, sRootOnly];
    const a = assemble(states);
    const exp = buildExportJson({
      key: 'g-u1',
      source: 'claude',
      title: '排序與過渡句測試',
      cwd: '/proj/demo',
      sessions: states.map(s => ({ id: s.id, leafId: s.leaf })),
      turns: a.turns,
    });

    const byId = new Map(exp.nodes.map(n => [n.id, n]));
    // 1. children 依 ts 排序：u-early (02:01) 必須在 u-late (02:05) 前面
    assert.deepEqual(byId.get('u1').children, ['u-early', 'u-late']);
    assert.deepEqual(exp.nodes.map(n => n.id), ['root', 'u1', 'u-early', 'u-late']);

    // 2. group.sessions 與 node.leafSessions 可 100% 核對（含停在主節點 u1 的 s-root）
    assert.equal(exp.group.sessionCount, 3);
    assert.equal(exp.group.sessions.length, 3);
    assert.deepEqual(byId.get('u1').leafSessions, ['s-root']);
    assert.deepEqual(byId.get('u-early').leafSessions, ['s-early']);
    assert.deepEqual(byId.get('u-late').leafSessions, ['s-late']);

    // 3. 含過渡句的節點同時保留完整 reply 與純淨 finalReply；純文字節點不重複輸出 finalReply
    assert.ok(byId.get('u-late').reply.includes('Let me check the file first...'));
    assert.ok(byId.get('u-late').reply.includes('## 正式結論'));
    assert.equal(byId.get('u-late').finalReply, '## 正式結論\n這是工具查完後的正文。');
    assert.equal('finalReply' in byId.get('u-early'), false);
  });
});
