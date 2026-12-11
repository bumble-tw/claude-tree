'use strict';
// 格式健康度：Claude Code 改 log 格式時，SessionState 應能分辨「檔案有內容但辨識不出對話」。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SessionState } = require('../lib/parse');

function writeTmp(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-fmt-'));
  const f = path.join(dir, '11111111-1111-1111-1111-111111111111.jsonl');
  fs.writeFileSync(f, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  return f;
}

test('可辨識的對話紀錄會被計入 knownRecs', () => {
  const f = writeTmp([
    { type: 'user', uuid: 'a', parentUuid: null, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'hi' } },
    { type: 'assistant', uuid: 'b', parentUuid: 'a', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } },
  ]);
  const s = new SessionState(f);
  s.update();
  assert.strictEqual(s.lineCount, 2);
  assert.strictEqual(s.knownRecs, 2);
});

test('未知格式：有內容但 knownRecs 為 0', () => {
  const f = writeTmp(Array.from({ length: 6 }, (_, i) => ({ kind: 'turn', id: `x${i}`, payload: { text: 'hi' } })));
  const s = new SessionState(f);
  s.update();
  assert.strictEqual(s.lineCount, 6);
  assert.strictEqual(s.knownRecs, 0);
});
