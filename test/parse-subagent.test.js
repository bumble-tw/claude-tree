'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { SessionState, SubagentState, assemble, turnDetail } = require('../lib/parse');

describe('parse: Claude subagent sessions', () => {
  it('能將 Agent 工具呼叫、agent_progress 與 subagents/agent-*.jsonl 掛成子代理分支節點並讀取完整詳情', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-sub-'));
    try {
      const mainFile = path.join(tmp, 'sess-main.jsonl');
      const subDir = path.join(tmp, 'sess-main', 'subagents');
      fs.mkdirSync(subDir, { recursive: true });
      const subFile = path.join(subDir, 'agent-a1b2c3.jsonl');
      const subMeta = path.join(subDir, 'agent-a1b2c3.meta.json');

      fs.writeFileSync(subMeta, JSON.stringify({ agentType: 'Explore', description: '搜尋專案架構' }), 'utf8');
      fs.writeFileSync(subFile, [
        JSON.stringify({
          isSidechain: true, sessionId: 'sess-main', agentId: 'a1b2c3',
          type: 'user', uuid: 'sub-u1', parentUuid: null, timestamp: '2026-12-05T10:00:02Z',
          message: { role: 'user', content: '請掃描所有 API 路由與設定檔' },
        }),
        JSON.stringify({
          isSidechain: true, sessionId: 'sess-main', agentId: 'a1b2c3',
          type: 'assistant', uuid: 'sub-a1', parentUuid: 'sub-u1', timestamp: '2026-12-05T10:00:03Z',
          message: {
            id: 'sub-msg-1',
            content: [{ type: 'tool_use', id: 'sub-t1', name: 'Glob', input: { pattern: '**/*.js' } }],
          },
        }),
        JSON.stringify({
          isSidechain: true, sessionId: 'sess-main', agentId: 'a1b2c3',
          type: 'user', uuid: 'sub-u2', parentUuid: 'sub-a1', timestamp: '2026-12-05T10:00:04Z',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'sub-t1', content: 'server.js\nlib/parse.js' }] },
        }),
        JSON.stringify({
          isSidechain: true, sessionId: 'sess-main', agentId: 'a1b2c3',
          type: 'assistant', uuid: 'sub-a2', parentUuid: 'sub-u2', timestamp: '2026-12-05T10:00:06Z',
          message: { id: 'sub-msg-2', content: [{ type: 'text', text: '找到 2 個核心檔案。' }] },
        }),
      ].join('\n') + '\n', 'utf8');

      fs.writeFileSync(mainFile, [
        JSON.stringify({
          type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-05T10:00:00Z',
          sessionId: 'sess-main', cwd: '/proj',
          message: { role: 'user', content: '幫我盤點專案結構' },
        }),
        JSON.stringify({
          type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-05T10:00:01Z',
          sessionId: 'sess-main',
          message: {
            id: 'm1',
            content: [{
              type: 'tool_use', id: 'toolu-agent-1', name: 'Agent',
              input: { description: '盤點專案結構', subagent_type: 'Explore', prompt: '請掃描所有 API 路由與設定檔' },
            }],
          },
        }),
        JSON.stringify({
          type: 'progress', uuid: 'p1', parentUuid: 'a1', parentToolUseID: 'toolu-agent-1',
          timestamp: '2026-12-05T10:00:03Z',
          data: { type: 'agent_progress', agentId: 'a1b2c3' },
        }),
      ].join('\n') + '\n', 'utf8');

      const s = new SessionState(mainFile);
      s.update();
      const sub = new SubagentState(subFile, { sessionId: 'sess-main' });
      sub.update();

      // 執行中：主檔尚無 tool_result 且父 session 活著
      const aRunning = assemble([s], {
        subagents: [sub],
        sessionLive: { 'sess-main': true },
        now: sub.mtimeMs + 20_000,
      });
      const subNodeRunning = aRunning.out.find(t => t.kind === 'subagent');
      assert.ok(subNodeRunning, '應產出子代理節點');
      assert.equal(subNodeRunning.id, 'sub-a1b2c3');
      assert.equal(subNodeRunning.parent, 'u1');
      assert.equal(subNodeRunning.subagentType, 'Explore');
      assert.equal(subNodeRunning.text, '盤點專案結構');
      assert.equal(subNodeRunning.tools, 1);
      assert.equal(subNodeRunning.running, true);
      assert.equal(subNodeRunning.active, true);
      assert.equal(subNodeRunning.current, false);

      // 驗證詳情內容包含子代理的提問、工具呼叫與文字回覆
      const detail = turnDetail(aRunning.turns, subNodeRunning.id);
      assert.equal(detail.kind, 'subagent');
      assert.equal(detail.subagentType, 'Explore');
      assert.equal(detail.text, '請掃描所有 API 路由與設定檔');
      assert.equal(detail.items.length, 2);
      assert.equal(detail.items[0].t, 'tool');
      assert.equal(detail.items[0].name, 'Glob');
      assert.equal(detail.items[0].result.text, 'server.js\nlib/parse.js');
      assert.equal(detail.items[1].t, 'text');
      assert.equal(detail.items[1].text, '找到 2 個核心檔案。');

      // 寫入主檔 tool_result 後（且檔案最後修改超過 8 秒），狀態應轉為 done
      fs.appendFileSync(mainFile, JSON.stringify({
        type: 'user', uuid: 'u-tr1', parentUuid: 'a1', timestamp: '2026-12-05T10:00:08Z',
        sessionId: 'sess-main',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu-agent-1', content: '完成盤點' }] },
        toolUseResult: { agentId: 'a1b2c3', status: 'completed', totalToolUseCount: 1 },
      }) + '\n', 'utf8');
      s.update();

      const aDone = assemble([s], {
        subagents: [sub],
        sessionLive: { 'sess-main': true },
        now: sub.mtimeMs + 20_000,
      });
      const subNodeDone = aDone.out.find(t => t.kind === 'subagent');
      assert.equal(subNodeDone.running, false);
      assert.equal(subNodeDone.subagentStatus, 'done');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
