'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const archify = require('../lib/archify');
const { SessionState, assemble, turnDetail } = require('../lib/parse');
const { AgySessionState, assembleAgy } = require('../lib/parse-agy');
const { buildExportJson } = require('../lib/export');

function sampleArchifyHtml({ title = '系統架構圖', type = 'architecture', extraScript = '' } = {}) {
  return `<!doctype html>
<html lang="zh-Hant" data-theme="light">
<head>
  <meta charset="utf-8">
  <meta name="archify:type" content="${type}">
  <title>${title} — Archify</title>
  <style>
    :root { --bg: #faf9f6; --ink: #1f1e1b; --node-fill: #ffffff; }
    html[data-theme="dark"] { --bg: #161513; --ink: #f0eee8; --node-fill: #262521; }
    .box { fill: var(--node-fill); stroke: var(--ink); }
  </style>
</head>
<body>
  <header class="archify-toolbar">
    <button><svg width="16" height="16" viewBox="0 0 24 24"><path d="M12 2v20"/></svg></button>
  </header>
  <main>
    <svg id="archify-svg" class="diagram-svg" viewBox="0 0 640 360" onload="alert(1)">
      <rect class="box" x="40" y="60" width="180" height="80" rx="10" onclick="evil()"/>
      <text x="130" y="105" text-anchor="middle">${title}</text>
      <a href="javascript:alert(2)"><rect x="380" y="60" width="180" height="80" rx="10"/></a>
      <script>window.__xss = true;</script>
    </svg>
  </main>
  <script>
    const saved = localStorage.getItem('archify-theme') || 'light';
    document.documentElement.setAttribute('data-theme', saved);
    ${extraScript}
  </script>
</body>
</html>`;
}

describe('archify: 指令解析、SVG 縮圖淨化與沙盒墊片', () => {
  it('能從各種 Archify CLI 指令正確擷取輸出 .html 路徑與圖表類型', () => {
    const c1 = archify.extractFromArchifyCommand(
      'node ~/.claude/skills/archify/bin/archify.mjs finalize architecture /tmp/spec.json docs/system-arch.html --quality showcase --json'
    );
    assert.equal(c1.isArchify, true);
    assert.equal(c1.typeHint, 'architecture');
    assert.deepEqual(c1.paths, ['docs/system-arch.html']);

    const c2 = archify.extractFromArchifyCommand(
      'node bin/archify.mjs deliver workflow spec.json --out "docs/auth flow.html"'
    );
    assert.equal(c2.isArchify, true);
    assert.equal(c2.typeHint, 'workflow');
    assert.deepEqual(c2.paths, ['docs/auth flow.html']);

    const c3 = archify.extractFromArchifyCommand(
      'archify compare architecture base.json head.json delta-view.html --json'
    );
    assert.equal(c3.isArchify, true);
    assert.equal(c3.typeHint, 'architecture');
    assert.deepEqual(c3.paths, ['delta-view.html']);
  });

  it('extractSvgThumbnail 應挑選主圖表 SVG、剝除 XSS 並保留樣式與主題屬性', () => {
    const html = sampleArchifyHtml({ title: 'API 請求流程', type: 'sequence' });
    const thumbDark = archify.extractSvgThumbnail(html, { theme: 'dark' });
    assert.ok(thumbDark.includes('id="archify-svg"'), '應挑選主圖表 SVG 而非 16x16 工具列圖示');
    assert.ok(thumbDark.includes('xmlns="http://www.w3.org/2000/svg"'));
    assert.ok(thumbDark.includes('data-theme="dark"'));
    assert.ok(thumbDark.includes('svg[data-theme="dark"]'), '應將 html[data-theme] 轉寫為 svg[data-theme]');
    assert.ok(!thumbDark.includes('<script'), '必須移除所有 script 標籤');
    assert.ok(!/on(?:load|click)\s*=/i.test(thumbDark), '必須移除所有內聯事件處理屬性');
    assert.ok(!/javascript:/i.test(thumbDark), '必須淨化 javascript: 連結');
  });

  it('prepareEmbedHtml 應於 <head> 後注入安全的 localStorage 記憶體墊片', () => {
    const html = sampleArchifyHtml({ title: '快取設計' });
    const embedded = archify.prepareEmbedHtml(html);
    assert.ok(embedded.includes("Object.defineProperty(window,'localStorage'"));
    assert.ok(embedded.indexOf("Object.defineProperty(window,'localStorage'") < embedded.indexOf("localStorage.getItem('archify-theme')"));
  });
});

describe('archify: Claude Code 與 Antigravity (agy) 會話支線掛載', () => {
  it('Claude 會話：同回合重複修正去重、跨回合修改各自掛支線，且不誤判一般 index.html', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-archify-claude-'));
    try {
      const projDir = path.join(tmp, 'my-proj');
      const docsDir = path.join(projDir, 'docs');
      fs.mkdirSync(docsDir, { recursive: true });

      const archFile = path.join(docsDir, 'system-arch.html');
      const seqFile = path.join(docsDir, 'auth-seq.html');
      const normalHtml = path.join(projDir, 'index.html');

      fs.writeFileSync(archFile, sampleArchifyHtml({ title: '整體系統架構', type: 'architecture' }), 'utf8');
      fs.writeFileSync(seqFile, sampleArchifyHtml({ title: '登入驗證時序', type: 'sequence' }), 'utf8');
      fs.writeFileSync(normalHtml, '<!doctype html><html><head><title>App</title></head><body><h1>Hello</h1></body></html>', 'utf8');

      const sessFile = path.join(tmp, 'sess-1.jsonl');
      fs.writeFileSync(sessFile, [
        // Turn 1：透過 Archify 產出 system-arch.html（同回合重試兩次應去重），並順便寫入一般 index.html（不應掛圖表支線）
        JSON.stringify({
          type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-08T10:00:00Z',
          sessionId: 'sess-1', cwd: projDir,
          message: { role: 'user', content: '用 Archify 畫一張系統架構說明圖' },
        }),
        JSON.stringify({
          type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-08T10:00:02Z',
          sessionId: 'sess-1', cwd: projDir,
          message: {
            id: 'm1',
            content: [
              {
                type: 'tool_use', id: 'tu-1', name: 'Bash',
                input: { command: 'node ~/.claude/skills/archify/bin/archify.mjs finalize architecture /tmp/a.json docs/system-arch.html --json' },
              },
              {
                type: 'tool_use', id: 'tu-2', name: 'Bash',
                input: { command: 'node ~/.claude/skills/archify/bin/archify.mjs finalize architecture /tmp/a2.json docs/system-arch.html --json' },
              },
              {
                type: 'tool_use', id: 'tu-3', name: 'Write',
                input: { file_path: normalHtml, content: '<html><body>Hello</body></html>' },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user', uuid: 'u1-res', parentUuid: 'a1', timestamp: '2026-12-08T10:00:05Z',
          sessionId: 'sess-1', cwd: projDir,
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'tu-1', is_error: true, content: 'repair receipt: overlap' },
              { type: 'tool_result', tool_use_id: 'tu-2', content: JSON.stringify({ ok: true, outputPath: 'docs/system-arch.html' }) },
              { type: 'tool_result', tool_use_id: 'tu-3', content: 'ok' },
            ],
          },
        }),
        // Turn 2：修改同一張 system-arch.html，並新增第二張 auth-seq.html
        JSON.stringify({
          type: 'user', uuid: 'u2', parentUuid: 'u1-res', timestamp: '2026-12-08T10:05:00Z',
          sessionId: 'sess-1', cwd: projDir,
          message: { role: 'user', content: '把 Redis 補到架構圖，再多畫一張登入時序圖' },
        }),
        JSON.stringify({
          type: 'assistant', uuid: 'a2', parentUuid: 'u2', timestamp: '2026-12-08T10:05:03Z',
          sessionId: 'sess-1', cwd: projDir,
          message: {
            id: 'm2',
            content: [
              {
                type: 'tool_use', id: 'tu-4', name: 'Bash',
                input: { command: 'node bin/archify.mjs finalize architecture /tmp/a3.json docs/system-arch.html' },
              },
              {
                type: 'tool_use', id: 'tu-5', name: 'Bash',
                input: { command: 'node bin/archify.mjs finalize sequence /tmp/s1.json docs/auth-seq.html' },
              },
              { type: 'text', text: '已更新 `docs/system-arch.html` 並新增 `docs/auth-seq.html`。' },
            ],
          },
        }),
        JSON.stringify({
          type: 'user', uuid: 'u2-res', parentUuid: 'a2', timestamp: '2026-12-08T10:05:06Z',
          sessionId: 'sess-1', cwd: projDir,
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'tu-4', content: 'Delivered docs/system-arch.html' },
              { type: 'tool_result', tool_use_id: 'tu-5', content: 'Delivered docs/auth-seq.html' },
            ],
          },
        }),
      ].join('\n') + '\n', 'utf8');

      archify.clearArchifyCache();
      const s = new SessionState(sessFile);
      s.update();
      const a = assemble([s]);

      const diagNodes = a.out.filter(n => n.kind === 'diagram');
      assert.equal(diagNodes.length, 3, 'Turn 1 應去重為 1 個、Turn 2 應各掛 2 個，共 3 個圖表支線節點');

      const t1Diags = diagNodes.filter(n => n.parent === 'u1');
      assert.equal(t1Diags.length, 1);
      assert.equal(t1Diags[0].text, '整體系統架構');
      assert.equal(t1Diags[0].diagramType, 'architecture');
      assert.equal(t1Diags[0].diagramTypeLabel, '架構圖');
      assert.equal(t1Diags[0].exists, true);
      assert.equal(t1Diags[0].hasSvg, true);
      assert.equal(t1Diags[0].active, true);
      assert.equal(t1Diags[0].current, false);

      const t2Diags = diagNodes.filter(n => n.parent === 'u2');
      assert.equal(t2Diags.length, 2);
      assert.deepEqual(t2Diags.map(d => d.diagramTypeLabel), ['架構圖', '時序圖']);

      // 圖表節點不可用於分岔
      assert.equal(s.pathRecords(t1Diags[0].id, a.turns), null);

      // turnDetail 應同時支援圖表節點自身與父回合的 diagrams 清單
      const diagDetail = turnDetail(a.turns, t1Diags[0].id);
      assert.equal(diagDetail.kind, 'diagram');
      assert.equal(diagDetail.filePath, archFile);
      assert.equal(diagDetail.diagramTypeLabel, '架構圖');

      const parentDetail = turnDetail(a.turns, 'u2');
      assert.equal(parentDetail.diagrams.length, 2);

      // 匯出 JSON 應包含 diagram 詮釋資料
      const exported = buildExportJson({
        key: 'g-u1', source: 'claude', title: a.title, cwd: projDir,
        sessions: [{ id: 'sess-1', leafId: 'u2' }], turns: a.turns,
      });
      const exportedDiags = exported.nodes.filter(n => n.kind === 'diagram');
      assert.equal(exportedDiags.length, 3);
      assert.equal(exportedDiags[0].diagram.typeLabel, '架構圖');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Antigravity (agy) 會話：run_command 與回覆中的 Archify HTML 皆可自動掛載支線', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-archify-agy-'));
    try {
      const projDir = path.join(tmp, 'agy-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const diagFile = path.join(projDir, 'deploy-workflow.html');
      fs.writeFileSync(diagFile, sampleArchifyHtml({ title: 'CI/CD 部署流程', type: 'workflow' }), 'utf8');

      const transcript = path.join(tmp, 'transcript.jsonl');
      fs.writeFileSync(transcript, [
        JSON.stringify({
          type: 'USER_INPUT', step_index: 1, created_at: '2026-12-08T11:00:00Z',
          content: '<USER_REQUEST>請用 Archify 畫部署工作流</USER_REQUEST>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE', step_index: 2, created_at: '2026-12-08T11:00:03Z',
          tool_calls: [{
            name: 'run_command',
            args: {
              CommandLine: JSON.stringify('node archify.mjs finalize workflow spec.json deploy-workflow.html'),
              Cwd: JSON.stringify(projDir),
            },
          }],
          content: `已完成圖表，輸出在 \`${diagFile}\``,
        }),
        JSON.stringify({
          type: 'GENERIC', source: 'MODEL', step_index: 3, created_at: '2026-12-08T11:00:05Z',
          status: 'DONE', content: `Delivered ${diagFile}`,
        }),
      ].join('\n') + '\n', 'utf8');

      archify.clearArchifyCache();
      const st = new AgySessionState('conv-archify', transcript);
      st.update();
      const a = assembleAgy(st);

      const diagNodes = a.out.filter(n => n.kind === 'diagram');
      assert.equal(diagNodes.length, 1);
      assert.equal(diagNodes[0].parent, 'agy-conv-archify-1');
      assert.equal(diagNodes[0].text, 'CI/CD 部署流程');
      assert.equal(diagNodes[0].diagramTypeLabel, '工作流');
      assert.equal(diagNodes[0].exists, true);
      assert.equal(diagNodes[0].hasSvg, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
