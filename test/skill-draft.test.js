'use strict';
// 「存成技能」：起草 prompt、模型輸出解析，以及寫入（不覆寫、失敗不留半成品、frontmatter 可被讀回）
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-draft-data-'));
const tmpSkills = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-draft-skills-'));
const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-draft-work-'));
process.env.SESSION_MIND_DATA_DIR = tmpData;
process.env.SESSION_MIND_SKILLS_DIR = tmpSkills;
const draft = require('../lib/skill-draft');
const skills = require('../lib/skills');
const { tryParseJsonObject } = require('../lib/summaries');

after(() => {
  for (const d of [tmpData, tmpSkills, tmpWork]) fs.rmSync(d, { recursive: true, force: true });
});

const details = [
  { text: '依 12/1-12/11 我負責的 PR 做進度報告', items: [
    { t: 'tool', name: 'Bash', summary: 'gh pr list --author @me --search "created:2026-12-01..2026-12-11"' },
    { t: 'text', text: '以下是 PR 的詳細分析……' },
  ] },
  { text: '不要分析每個 PR 的細節，只要進度', items: [{ t: 'text', text: '本期進度：完成 5 個 PR。' }] },
];

describe('skill-draft: 起草 prompt', () => {
  it('包含使用者糾正、工具指令、使用者說明、樣本引用與既有名稱', () => {
    const p = draft.buildDraftPrompt({
      details,
      hint: '保存只講進度的做法',
      samples: [{ as: 'report.html', type: 'html', preview: '<h2>進度</h2>' }],
      existingNames: ['pr-report'],
    });
    assert.match(p, /不要分析每個 PR 的細節，只要進度/);
    assert.match(p, /gh pr list --author @me/);
    assert.match(p, /保存只講進度的做法/);
    assert.match(p, /examples\/report\.html/);
    assert.match(p, /不可與既有技能重複：pr-report/);
    assert.match(p, /\$ARGUMENTS/);
  });

  it('過長的對話會截斷中間，保留開頭需求與結尾定案', () => {
    const long = [{ text: '最初需求', items: [{ t: 'text', text: 'x'.repeat(30000) }] },
      { text: '中間', items: [{ t: 'text', text: 'y'.repeat(30000) }] },
      { text: '最終定案', items: [{ t: 'text', text: '結論' }] }];
    const t = draft.buildTranscript(long);
    assert.ok(t.length <= draft.LIMITS.transcriptChars + 50);
    assert.match(t, /最初需求/);
    assert.match(t, /最終定案/);
    assert.match(t, /中間省略/);
  });
});

describe('skill-draft: 解析模型輸出', () => {
  const obj = { name: 'PR Progress Report!', description: ' 依 PR\n產生進度報告 ', argument_hint: '[日期]', body: '# 標題\r\n內容' };

  it('支援 --json-schema 的 structured_output', () => {
    const { data } = draft.parseDraftOutput(JSON.stringify({ type: 'result', structured_output: obj }), tryParseJsonObject);
    assert.equal(data.name, 'pr-progress-report');
    assert.equal(data.description, '依 PR 產生進度報告');
    assert.equal(data.argumentHint, '[日期]');
    assert.equal(data.body, '# 標題\n內容');
  });

  it('支援 result 字串內含 JSON（含 ```json 圍欄）', () => {
    const wrapped = JSON.stringify({ type: 'result', result: '```json\n' + JSON.stringify(obj) + '\n```' });
    assert.equal(draft.parseDraftOutput(wrapped, tryParseJsonObject).data.name, 'pr-progress-report');
  });

  it('CLI 回報錯誤或無法解析時丟出錯誤', () => {
    assert.throws(() => draft.parseDraftOutput(JSON.stringify({ is_error: true, result: '額度不足' }), tryParseJsonObject), /額度不足/);
    assert.throws(() => draft.parseDraftOutput('hello', tryParseJsonObject), /無法解析/);
  });
});

describe('skill-draft: 寫入技能', () => {
  const sample = path.join(tmpWork, 'weekly.html');
  fs.writeFileSync(sample, '<h2 style="color:#1f4e79">本週</h2>');

  it('建立 SKILL.md 與 examples/，frontmatter 可被技能清單正確讀回（含引號與冒號）', () => {
    const r = draft.createSkill({
      name: 'outlook-mail',
      description: '產生 Outlook 用 HTML："全部 inline style"：標題深藍',
      argumentHint: '[內容]',
      manualOnly: true,
      body: '# 信件\n見 [examples/weekly.html](examples/weekly.html)',
      samples: [{ filePath: sample, as: 'weekly.html' }],
      replyText: '這是回覆樣本',
      rootDir: tmpSkills,
      source: { groupKey: 'g-x', turnId: 't-1', location: 'personal' },
    });
    assert.deepEqual(r.files, ['SKILL.md', 'examples/weekly.html', 'examples/sample-output.md']);
    const s = skills.get('outlook-mail');
    assert.ok(s, '新技能應出現在清單中（快取已失效）');
    assert.equal(s.description, '產生 Outlook 用 HTML："全部 inline style"：標題深藍');
    assert.equal(s.argumentHint, '[內容]');
    assert.equal(s.modelInvocable, false);
    assert.equal(s.hasFiles, true);
    assert.deepEqual(draft.sourceOf('outlook-mail'), { groupKey: 'g-x', turnId: 't-1', location: 'personal', dir: r.dir, createdAt: draft.sourceOf('outlook-mail').createdAt });
  });

  it('同名技能已存在時拒絕，且不動既有檔案', () => {
    const before = fs.readFileSync(path.join(tmpSkills, 'outlook-mail', 'SKILL.md'), 'utf8');
    assert.throws(() => draft.createSkill({ name: 'outlook-mail', description: 'x', body: 'y', rootDir: tmpSkills }), /不會覆寫/);
    assert.equal(fs.readFileSync(path.join(tmpSkills, 'outlook-mail', 'SKILL.md'), 'utf8'), before);
  });

  it('驗證名稱、描述與本文', () => {
    assert.throws(() => draft.createSkill({ name: 'Bad Name', description: 'x', body: 'y', rootDir: tmpSkills }), /英文小寫/);
    assert.throws(() => draft.createSkill({ name: 'ok-name', description: '  ', body: 'y', rootDir: tmpSkills }), /描述/);
    assert.throws(() => draft.createSkill({ name: 'ok-name', description: 'x', body: '', rootDir: tmpSkills }), /本文/);
    assert.equal(fs.existsSync(path.join(tmpSkills, 'ok-name')), false);
  });

  it('寫到一半失敗時移除資料夾，不留半成品', () => {
    assert.throws(() => draft.createSkill({
      name: 'broken-one', description: 'x', body: 'y', rootDir: tmpSkills,
      samples: [{ filePath: path.join(tmpWork, 'missing.html'), as: 'missing.html' }],
    }));
    assert.equal(fs.existsSync(path.join(tmpSkills, 'broken-one')), false);
  });
});
