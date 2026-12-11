'use strict';
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { SessionState, assemble } = require('../lib/parse');
const { forkSession } = require('../lib/fork');
const guard = require('../lib/cost-guard');
const terminal = require('../lib/terminal');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-cost-test-'));
after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const usage = (input, cw, cr, out) => ({ input_tokens: input, cache_creation_input_tokens: cw, cache_read_input_tokens: cr, output_tokens: out });

// 主幹：u1 → u2（接近門檻）→ 自動壓縮 → 壓縮後繼續回覆
function trunkLines(sid) {
  return [
    { type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-10T05:00:00Z', sessionId: sid, cwd: tmpDir, message: { role: 'user', content: '盤點 PR' } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-10T05:01:00Z', sessionId: sid, cwd: tmpDir, message: { id: 'm1', content: [{ type: 'text', text: '好' }], usage: usage(2, 100000, 20000, 500) } },
    { type: 'user', uuid: 'u2', parentUuid: 'a1', timestamp: '2026-12-10T07:52:27Z', sessionId: sid, cwd: tmpDir, message: { role: 'user', content: '開始跑 /design' } },
    { type: 'assistant', uuid: 'a2', parentUuid: 'u2', timestamp: '2026-12-10T07:52:30Z', sessionId: sid, cwd: tmpDir, message: { id: 'm2', content: [{ type: 'text', text: '執行中' }], usage: usage(2, 5000, 353000, 1600) } },
    { type: 'system', subtype: 'compact_boundary', uuid: 'c1', parentUuid: 'a2', timestamp: '2026-12-10T07:52:42Z', sessionId: sid, cwd: tmpDir, compactMetadata: { trigger: 'auto', preTokens: 379908, postTokens: 56901 } },
    { type: 'user', uuid: 'cs', parentUuid: 'c1', isCompactSummary: true, timestamp: '2026-12-10T07:52:42Z', sessionId: sid, cwd: tmpDir, message: { role: 'user', content: '摘要…' } },
    { type: 'assistant', uuid: 'a3', parentUuid: 'cs', timestamp: '2026-12-10T07:52:48Z', sessionId: sid, cwd: tmpDir, message: { id: 'm3', content: [{ type: 'text', text: '壓縮後繼續' }], usage: usage(2, 203591, 21818, 900) } },
  ];
}

describe('parse: 記錄每個節點的上下文大小與壓縮資訊', () => {
  it('節點 ctx 取最後一次呼叫（輸入＋快取＋輸出），壓縮節點帶 preTokens', async () => {
    const f = path.join(tmpDir, 'trunk-a.jsonl');
    fs.writeFileSync(f, trunkLines('trunk-a').map(x => JSON.stringify(x)).join('\n') + '\n');
    const s = new SessionState(f);
    await s.updateAsync();
    const a = assemble([s]);
    const t2 = a.turns.get('u2');
    assert.equal(t2.ctx, 2 + 5000 + 353000 + 1600);
    assert.equal(t2.lastCallTs, '2026-12-10T07:52:30Z');
    const c1 = a.turns.get('c1');
    assert.equal(c1.kind, 'compact');
    assert.equal(c1.parent, 'u2');
    assert.equal(c1.preTokens, 379908);
    assert.equal(c1.ctx, 2 + 203591 + 21818 + 900);
    assert.equal(s.lastCallTs, '2026-12-10T07:52:48Z');
    assert.equal(s.lastCtx, 2 + 203591 + 21818 + 900);
  });
});

describe('cost-guard: 分岔改道與門檻判斷', () => {
  it('節點後緊接著壓縮時，postCompactTurnOf 回傳壓縮節點；門檻取觀察到的最大 auto preTokens', async () => {
    const f = path.join(tmpDir, 'trunk-b.jsonl');
    fs.writeFileSync(f, trunkLines('trunk-b').map(x => JSON.stringify(x)).join('\n') + '\n');
    const s = new SessionState(f);
    await s.updateAsync();
    const a = assemble([s]);
    assert.equal(guard.postCompactTurnOf(a.turns, 'u2').id, 'c1');
    assert.equal(guard.postCompactTurnOf(a.turns, 'u1'), null);
    assert.equal(guard.compactThresholdOf(a.turns), 379908);
  });

  it('從壓縮節點分岔時，新 session 包含壓縮邊界、摘要與壓縮後的回覆', async () => {
    const f = path.join(tmpDir, 'trunk-c.jsonl');
    fs.writeFileSync(f, trunkLines('trunk-c').map(x => JSON.stringify(x)).join('\n') + '\n');
    const s = new SessionState(f);
    await s.updateAsync();
    const forked = await forkSession(s, 'c1');
    const uuids = fs.readFileSync(forked.file, 'utf8').trim().split('\n').map(l => JSON.parse(l).uuid).filter(Boolean);
    assert.deepEqual(uuids, ['u1', 'a1', 'u2', 'a2', 'c1', 'cs', 'a3']);
  });

  it('postCompactMessage：接近門檻時建議從已壓縮節點分岔；離門檻遠時兩個選項並列', () => {
    const near = guard.postCompactMessage(359604, 379908, { id: 'c1', ctx: 226000 });
    assert.equal(near.type, 'postcompact');
    assert.equal(near.compactId, 'c1');
    assert.equal(near.preferAlt, true);
    assert.match(near.body, /再壓縮一次/);
    assert.equal(near.okLabel, '仍從這裡分岔');
    const far = guard.postCompactMessage(150000, 379908, { id: 'c2', ctx: 60000 });
    assert.equal(far.preferAlt, false);
    assert.match(far.body, /保留完整原文/);
    assert.doesNotMatch(far.body, /再壓縮一次/);
  });

  it('沒有壓縮紀錄時使用預設門檻', () => {
    assert.equal(guard.compactThresholdOf(new Map()), guard.DEFAULT_COMPACT_AT);
  });

  it('coldCheck：超過 1 小時且上下文夠大才提示，並估算重寫成本', () => {
    const now = Date.parse('2026-12-10T10:04:00Z');
    const c = guard.coldCheck(251000, '2026-12-10T07:53:47Z', now);
    assert.equal(c.type, 'cold');
    assert.equal(c.coldEq, 502000);
    assert.equal(c.warmEq, 25100);
    assert.equal(guard.coldCheck(251000, '2026-12-10T09:30:00Z', now), null);
    assert.equal(guard.coldCheck(5000, '2026-12-10T07:00:00Z', now), null);
    assert.equal(guard.coldCheck(251000, null, now), null);
    const msg = guard.coldMessage(c, '分岔');
    assert.match(msg.title, /2 小時 10 分/);
    assert.match(msg.body, /251k/);
  });

  it('precompactMessage 建議先 /compact 再分岔，不引導摘要卡', () => {
    const m = guard.precompactMessage(359604, 379908);
    assert.equal(m.type, 'precompact');
    assert.match(m.tip, /\/compact/);
    assert.doesNotMatch(m.tip + m.body, /摘要卡/);
  });
});

describe('terminal: 自動休眠以輸入與 session 寫入判斷閒置', () => {
  const now = Date.parse('2026-12-10T09:00:00Z');
  const min = 60 * 1000;
  it('已知 session 寫入時間時，終端機重繪輸出不會讓閒置歸零', () => {
    const t = { id: 'x', alive: true, engine: 'claude', startedAt: now - 120 * min, lastInputAt: now - 50 * min, lastOutputAt: now - 1000, sessionWriteAt: now - 50 * min };
    assert.equal(terminal.lastActivityOf(t), now - 50 * min);
    assert.equal(terminal.isBusy(t, now), false);
    assert.deepEqual(terminal.getIdleCandidates([t], { now, minIdleMs: 45 * min }), ['x']);
  });
  it('session 最近仍在寫入（正在產生回覆）時視為忙碌，不休眠', () => {
    const t = { id: 'y', alive: true, engine: 'claude', startedAt: now - 120 * min, lastInputAt: now - 50 * min, lastOutputAt: now - 1000, sessionWriteAt: now - 2 * min };
    assert.equal(terminal.isBusy(t, now), true);
    assert.deepEqual(terminal.getIdleCandidates([t], { now, minIdleMs: 45 * min }), []);
  });
  it('沒有 session 寫入資訊時沿用舊行為（輸出也算活動）', () => {
    const t = { id: 'z', alive: true, engine: 'claude', startedAt: now - 120 * min, lastInputAt: now - 50 * min, lastOutputAt: now - 10 * min };
    assert.equal(terminal.lastActivityOf(t), now - 10 * min);
  });
});
