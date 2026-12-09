'use strict';
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-prune-test-'));
const trashDir = path.join(tmpDir, 'trash');
process.env.SESSION_MIND_DATA_DIR = tmpDir;

const { SessionState, assemble } = require('../lib/parse');
const { forkSession } = require('../lib/fork');
const prune = require('../lib/prune');
const memories = require('../lib/memories');

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('prune: 刪除對話節點及其子樹與對話記憶', () => {
  it('刪除單一 session 的末尾節點應移除其提問／回覆／快照紀錄並產生備份', async () => {
    const file = path.join(tmpDir, 's-single.jsonl');
    const records = [
      { type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-09T01:00:00Z', sessionId: 's-single', cwd: tmpDir, message: { role: 'user', content: '保留第一題' } },
      { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-09T01:01:00Z', sessionId: 's-single', cwd: tmpDir, message: { id: 'm1', content: [{ type: 'text', text: '回答一' }] } },
      { type: 'user', uuid: 'u2', parentUuid: 'a1', timestamp: '2026-12-09T01:02:00Z', sessionId: 's-single', cwd: tmpDir, message: { role: 'user', content: '接錯源頭的節點' } },
      { type: 'assistant', uuid: 'a2', parentUuid: 'u2', timestamp: '2026-12-09T01:03:00Z', sessionId: 's-single', cwd: tmpDir, message: { id: 'm2', content: [{ type: 'text', text: '錯誤回覆' }] } },
      { type: 'file-history-snapshot', messageId: 'u2', snapshot: {} },
    ];
    fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const s = new SessionState(file);
    await s.updateAsync();
    const asm = assemble([s]);

    const res = await prune.pruneClaudeTurnSubtree({ states: [s], turns: asm.turns, turnId: 'u2', trashDir });
    assert.deepEqual(res.deletedTurnIds, ['u2']);
    assert.deepEqual(res.rewrittenSessions, ['s-single']);
    assert.equal(res.removedSessions.length, 0);
    assert.equal(res.backupFiles.length, 1);
    assert.ok(fs.existsSync(res.backupFiles[0]));

    // 重讀驗證只剩下 u1/a1，u2 與其快照已徹底移除
    const sAfter = new SessionState(file);
    await sAfter.updateAsync();
    const asmAfter = assemble([sAfter]);
    assert.ok(asmAfter.turns.has('u1'));
    assert.ok(!asmAfter.turns.has('u2'));
    const rawAfter = fs.readFileSync(file, 'utf8');
    assert.ok(!rawAfter.includes('接錯源頭的節點'));
    assert.ok(!rawAfter.includes('file-history-snapshot'));

    // 不可刪除僅存的唯一根回合
    await assert.rejects(
      () => prune.pruneClaudeTurnSubtree({ states: [sAfter], turns: asmAfter.turns, turnId: 'u1', trashDir }),
      /無法刪除整個對話的最後一個根回合/
    );
  });

  it('刪除誤開的分岔分支應一併移除孤兒分岔檔，不影響原主線 session，並支援清理關聯暫存記憶', async () => {
    const f1 = path.join(tmpDir, 's-main.jsonl');
    const mainLines = [
      { type: 'user', uuid: 'm-u1', parentUuid: null, timestamp: '2026-12-09T02:00:00Z', sessionId: 's-main', cwd: tmpDir, message: { role: 'user', content: '主線第一題' } },
      { type: 'assistant', uuid: 'm-a1', parentUuid: 'm-u1', timestamp: '2026-12-09T02:01:00Z', sessionId: 's-main', cwd: tmpDir, message: { id: 'mm1', content: [{ type: 'text', text: '主線答覆一' }] } },
      { type: 'user', uuid: 'm-u2', parentUuid: 'm-a1', timestamp: '2026-12-09T02:02:00Z', sessionId: 's-main', cwd: tmpDir, message: { role: 'user', content: '主線第二題' } },
      { type: 'assistant', uuid: 'm-a2', parentUuid: 'm-u2', timestamp: '2026-12-09T02:03:00Z', sessionId: 's-main', cwd: tmpDir, message: { id: 'mm2', content: [{ type: 'text', text: '主線答覆二' }] } },
    ];
    fs.writeFileSync(f1, mainLines.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const s1 = new SessionState(f1);
    await s1.updateAsync();
    const forked = await forkSession(s1, 'm-u1');
    const wrongBranch = [
      { type: 'user', uuid: 'b-u1', parentUuid: 'm-a1', timestamp: '2026-12-09T02:05:00Z', sessionId: forked.id, cwd: tmpDir, message: { role: 'user', content: '誤開分支一' } },
      { type: 'assistant', uuid: 'b-a1', parentUuid: 'b-u1', timestamp: '2026-12-09T02:06:00Z', sessionId: forked.id, cwd: tmpDir, message: { id: 'bm1', content: [{ type: 'text', text: '誤開答覆一' }] } },
      { type: 'user', uuid: 'b-u2', parentUuid: 'b-a1', timestamp: '2026-12-09T02:07:00Z', sessionId: forked.id, cwd: tmpDir, message: { role: 'user', content: '誤開分支延伸' } },
      { type: 'assistant', uuid: 'b-a2', parentUuid: 'b-u2', timestamp: '2026-12-09T02:08:00Z', sessionId: forked.id, cwd: tmpDir, message: { id: 'bm2', content: [{ type: 'text', text: '誤開答覆二' }] } },
    ];
    fs.appendFileSync(forked.file, wrongBranch.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const s2 = new SessionState(forked.file);
    await s2.updateAsync();
    const asm = assemble([s1, s2]);

    // 先在暫存記憶加入兩筆（一筆屬於主線、一筆屬於被刪分支）
    memories.addEntry('g-prune-demo', { turnId: 'm-u2', text: '保留的主線記憶' });
    memories.addEntry('g-prune-demo', { turnId: 'b-u2', text: '要一起刪除的分支記憶' });

    const res = await prune.pruneClaudeTurnSubtree({ states: [s1, s2], turns: asm.turns, turnId: 'b-u1', trashDir });
    assert.deepEqual(res.deletedTurnIds.sort(), ['b-u1', 'b-u2']);
    assert.deepEqual(res.removedSessions, [forked.id]);
    assert.equal(res.rewrittenSessions.length, 0);
    assert.ok(!fs.existsSync(forked.file), '孤兒分岔 .jsonl 應被清除');
    assert.ok(fs.existsSync(f1), '原主線 .jsonl 應保持完整');

    const cleaned = memories.removeEntriesByTurns('g-prune-demo', res.deletedTurnIds);
    assert.equal(cleaned.removedEntries, 1);
    const remainMem = memories.getGroupState('g-prune-demo').working;
    assert.equal(remainMem.length, 1);
    assert.equal(remainMem[0].turnId, 'm-u2');
  });
});
