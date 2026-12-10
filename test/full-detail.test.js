'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { SessionState, assemble, turnDetail } = require('../lib/parse');

const CLIP_RE = /…（已截斷，共 \d+ 字）|…（共 \d+ 項）/;
const LONG_TEXT = '回覆'.repeat(3000);        // 6000 字 > 4000
const LONG_RESULT = 'x'.repeat(5000);          // > 1500
const LONG_INPUT = { content: 'y'.repeat(5000) }; // > 1600

function records() {
  return [
    { type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-10T00:00:00Z', message: { role: 'user', content: '寫一個大檔案' } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-10T00:00:01Z', message: { id: 'm1', content: [
      { type: 'text', text: LONG_TEXT },
      { type: 'tool_use', id: 't1', name: 'Write', input: LONG_INPUT },
    ] } },
    { type: 'user', uuid: 'u2', parentUuid: 'a1', timestamp: '2026-12-10T00:00:02Z', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 't1', content: LONG_RESULT },
    ] } },
  ];
}

function detailOf(opts) {
  const s = new SessionState('/tmp/sess-full.jsonl', opts);
  for (const r of records()) s.ingest(JSON.stringify(r));
  return turnDetail(assemble([s]).turns, 'u1');
}

describe('右滑窗載入全文：fullTools 解析模式', () => {
  it('常駐（預設）模式會截斷回覆、工具輸入與工具結果', () => {
    const d = detailOf({});
    const text = d.items.find(it => it.t === 'text');
    const tool = d.items.find(it => it.t === 'tool');
    assert.match(text.text, CLIP_RE);
    assert.match(tool.input, CLIP_RE);
    assert.match(tool.result.text, CLIP_RE);
  });

  it('full 但未開 fullTools（匯出用）時，工具結果仍維持截斷', () => {
    const d = detailOf({ full: true });
    const tool = d.items.find(it => it.t === 'tool');
    assert.equal(d.items.find(it => it.t === 'text').text, LONG_TEXT);
    assert.match(tool.result.text, CLIP_RE);
  });

  it('full + fullTools 時所有內容皆為原文、不含截斷標記', () => {
    const d = detailOf({ full: true, fullTools: true });
    const tool = d.items.find(it => it.t === 'tool');
    assert.equal(d.items.find(it => it.t === 'text').text, LONG_TEXT);
    assert.deepEqual(JSON.parse(tool.input), LONG_INPUT);
    assert.equal(tool.result.text, LONG_RESULT);
    // 工具摺疊列的單行 summary 本就固定 160 字上限（全文在 input），其餘欄位不應再有截斷標記
    const { summary: _s, ...toolRest } = tool;
    assert.doesNotMatch(JSON.stringify({ ...d, items: d.items.map(it => (it === tool ? toolRest : it)) }), CLIP_RE);
  });

  it('fullTools 必須搭配 full 才生效', () => {
    const s = new SessionState('/tmp/sess-full.jsonl', { fullTools: true });
    assert.equal(s.fullTools, false);
  });
});
