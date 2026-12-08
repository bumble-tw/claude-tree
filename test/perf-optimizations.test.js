'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { SessionState, SubagentState, assemble, turnDetail, clipJson } = require('../lib/parse');
const { AgySessionState, assembleAgy } = require('../lib/parse-agy');
const { forkSession } = require('../lib/fork');
const archify = require('../lib/archify');
const artifacts = require('../lib/artifacts');

describe('perf optimizations: parser & streaming fork', () => {
  it('clipJson 在序列化前即截斷超大字串與陣列，並保留結構與長度上限', () => {
    const huge = 'Z'.repeat(500_000);
    const out = clipJson({ file_path: 'a.js', content: huge, items: Array.from({ length: 200 }, (_, i) => i) }, 2000, 2);
    assert.ok(out.length <= 2100);
    assert.ok(out.includes('a.js'));
    assert.ok(out.includes('已截斷'));
  });

  it('純 progress 雜訊紀錄不會遞增 SessionState.version 也不會灌爆 t.items，但 agent_progress 綁定新 agentId 時會遞增', () => {
    const s = new SessionState('/tmp/noise.jsonl');
    s.ingest(JSON.stringify({
      type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-08T01:00:00Z',
      message: { role: 'user', content: '測試提問' },
    }));
    s.ingest(JSON.stringify({
      type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-08T01:00:01Z',
      message: {
        id: 'm1',
        content: [{ type: 'tool_use', id: 'tu-agent', name: 'Agent', input: { description: '子任務', prompt: '做點事' } }],
      },
    }));
    const vBeforeNoise = s.version;

    // 灌入 20 筆一般 hook/bash progress 紀錄
    for (let i = 0; i < 20; i++) {
      s.ingest(JSON.stringify({
        type: 'progress', uuid: `p-${i}`, parentUuid: i === 0 ? 'a1' : `p-${i - 1}`,
        timestamp: `2026-12-08T01:00:${String(2 + i).padStart(2, '0')}Z`,
        data: { type: 'bash_progress', output: 'working...' },
      }));
    }
    assert.equal(s.version, vBeforeNoise, '純 progress 雜訊不應觸發 version 遞增');

    const a1 = assemble([s]);
    assert.equal(a1.turns.get('u1').items.length, 1, 't.items 只應包含實質內容紀錄（a1）');
    assert.equal(a1.turns.get('u1').lastTs, '2026-12-08T01:00:01Z', 'lastTs 不應被空殼 progress 覆寫');

    // agent_progress 首次回報 agentId 應觸發 version 遞增
    s.ingest(JSON.stringify({
      type: 'progress', uuid: 'p-agent', parentUuid: 'p-19',
      parentToolUseID: 'tu-agent',
      timestamp: '2026-12-08T01:00:30Z',
      data: { type: 'agent_progress', agentId: 'sub999' },
    }));
    assert.equal(s.version, vBeforeNoise + 1, '新 agentId 應遞增 version');
    // 重複相同的 agentId 不應再次觸發 version 遞增
    s.ingest(JSON.stringify({
      type: 'progress', uuid: 'p-agent-2', parentUuid: 'p-agent',
      parentToolUseID: 'tu-agent',
      timestamp: '2026-12-08T01:00:31Z',
      data: { type: 'agent_progress', agentId: 'sub999' },
    }));
    assert.equal(s.version, vBeforeNoise + 1, '相同 agentId 的後續 agent_progress 不應重覆遞增 version');
  });

  it('SessionState.updateAsync 與 AgySessionState.updateAsync 可正確跨多 chunk 讀取超長單行並非同步更新', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-async-'));
    try {
      const claudeFile = path.join(tmp, 'big.jsonl');
      const hugePayload = 'A'.repeat(1_300_000); // > 1MB 單行，會跨 2 個 chunk
      fs.writeFileSync(claudeFile, [
        JSON.stringify({
          type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-08T01:00:00Z', cwd: '/proj',
          message: { role: 'user', content: '超大檔案寫入測試' },
        }),
        JSON.stringify({
          type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-08T01:00:02Z',
          message: {
            id: 'm1',
            content: [
              { type: 'tool_use', id: 'tu1', name: 'Write', input: { file_path: 'big.txt', content: hugePayload } },
              { type: 'text', text: '已寫入完成。' },
            ],
          },
        }),
      ].join('\n') + '\n', 'utf8');

      const s = new SessionState(claudeFile);
      const changed = await s.updateAsync();
      assert.equal(changed, true);
      const a = assemble([s]);
      const d = turnDetail(a.turns, 'u1');
      assert.equal(d.items.length, 2);
      assert.equal(d.items[0].t, 'tool');
      assert.ok(d.items[0].input.length <= 2100);
      assert.equal(d.items[1].text, '已寫入完成。');

      // 再次呼叫無新資料時應回傳 false
      assert.equal(await s.updateAsync(), false);

      // AgySessionState.updateAsync 驗證
      const agyFile = path.join(tmp, 'transcript.jsonl');
      fs.writeFileSync(agyFile, [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-08T01:00:00Z', content: '<USER_REQUEST>agy 測試</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-08T01:00:02Z', content: 'agy 回覆' }),
      ].join('\n') + '\n', 'utf8');
      const agy = new AgySessionState('c1', agyFile);
      assert.equal(await agy.updateAsync(), true);
      const aa = assembleAgy(agy);
      assert.equal(aa.out.length, 2);
      assert.equal(await agy.updateAsync(), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('forkSession 非同步串流分岔能保留父鏈（含中間 progress）並改寫 sessionId，且支援傳入 existingTurns', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-fork-'));
    try {
      const srcFile = path.join(tmp, 'orig.jsonl');
      fs.writeFileSync(srcFile, [
        JSON.stringify({ type: 'user', uuid: 'u1', parentUuid: null, sessionId: 'orig', timestamp: '2026-12-08T01:00:00Z', message: { content: '第一題' } }),
        JSON.stringify({ type: 'progress', uuid: 'p1', parentUuid: 'u1', sessionId: 'orig', timestamp: '2026-12-08T01:00:01Z', data: { type: 'hook' } }),
        JSON.stringify({ type: 'assistant', uuid: 'a1', parentUuid: 'p1', sessionId: 'orig', timestamp: '2026-12-08T01:00:02Z', message: { id: 'm1', content: [{ type: 'text', text: '第一答' }] } }),
        JSON.stringify({ type: 'user', uuid: 'u2', parentUuid: 'a1', sessionId: 'orig', timestamp: '2026-12-08T01:01:00Z', message: { content: '第二題（不應出現在分岔裡）' } }),
      ].join('\n') + '\n', 'utf8');

      const s = new SessionState(srcFile);
      await s.updateAsync();
      const { turns } = assemble([s]);
      const forked = await forkSession(s, 'u1', turns);

      assert.ok(fs.existsSync(forked.file));
      const lines = fs.readFileSync(forked.file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      const uuids = lines.map(r => r.uuid).filter(Boolean);
      assert.deepEqual(uuids, ['u1', 'p1', 'a1']);
      assert.ok(lines.every(r => r.sessionId === forked.id), '所有紀錄的 sessionId 應已改寫為新分岔 id');
      assert.equal(lines[lines.length - 1].type, 'ai-title');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('archify / artifacts 非同步刷新簽章、SVG 縮圖快取與 turnDetail(includeChildren=false) 運作正常', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-async-meta-'));
    try {
      archify.clearArchifyCache();
      artifacts.clearArtifactsCache();
      const diagFile = path.join(tmp, 'arch.html');
      const mdFile = path.join(tmp, 'report.md');
      fs.writeFileSync(diagFile, '<!doctype html><html><head><title>初版架構 - Archify</title></head><body><svg id="archify-svg" viewBox="0 0 200 100"><rect width="200" height="100"/></svg></body></html>', 'utf8');
      fs.writeFileSync(mdFile, '# 初版報告\n\n第一行重點\n', 'utf8');

      const assembled = {
        turns: new Map([
          ['u1', { id: 'u1', parent: 'root', kind: 'prompt', text: '測試', items: [] }],
          ['diag-1', { id: 'diag-1', parent: 'u1', kind: 'diagram', text: '初版架構', filePath: diagFile, diagramType: 'architecture', exists: true, hasSvg: true, mtimeMs: 0, size: 0 }],
          ['art-1', { id: 'art-1', parent: 'u1', kind: 'artifact', text: '初版報告', filePath: mdFile, artifactType: 'md', exists: true, mtimeMs: 0, size: 0, previewText: '' }],
        ]),
        out: [
          { id: 'u1', parent: 'root', kind: 'prompt', text: '測試' },
          { id: 'diag-1', parent: 'u1', kind: 'diagram', text: '初版架構', filePath: diagFile, diagramType: 'architecture', exists: true, hasSvg: true, mtimeMs: 0, size: 0 },
          { id: 'art-1', parent: 'u1', kind: 'artifact', text: '初版報告', filePath: mdFile, artifactType: 'md', exists: true, mtimeMs: 0, size: 0, previewText: '' },
        ],
      };

      const sig1 = await archify.refreshDiagramsSignatureAsync(assembled);
      const artSig1 = await artifacts.refreshArtifactsSignatureAsync(assembled);
      assert.ok(sig1.includes('diag-1:1:1:'));
      assert.ok(artSig1.includes('art-1:1:'));
      assert.equal(assembled.out[1].text, '初版架構');
      assert.equal(assembled.out[2].text, '初版報告');

      const st = await fs.promises.stat(diagFile);
      const svg1 = await archify.getSvgThumbnailCached(diagFile, st, { theme: 'dark' });
      const svg2 = await archify.getSvgThumbnailCached(diagFile, st, { theme: 'dark' });
      assert.equal(svg1, svg2);
      assert.ok(svg1.includes('data-theme="dark"'));

      // turnDetail 支援跳過子支線掃描（供 O(N) 整樹匯出使用）
      const fullDet = turnDetail(assembled.turns, 'u1');
      const fastDet = turnDetail(assembled.turns, 'u1', { includeChildren: false });
      assert.equal(fullDet.diagrams.length, 1);
      assert.equal(fullDet.artifacts.length, 1);
      assert.equal(fastDet.diagrams.length, 0);
      assert.equal(fastDet.artifacts.length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
