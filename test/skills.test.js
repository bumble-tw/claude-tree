'use strict';
// 技能整合：SKILL.md 掃描／frontmatter 解析，以及節點上的技能套用連結（設計見 docs/skills-design.md）
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-skill-data-'));
const tmpSkills = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-skills-'));
process.env.SESSION_MIND_DATA_DIR = tmpData;
process.env.SESSION_MIND_SKILLS_DIR = tmpSkills;
const skills = require('../lib/skills');
const annotations = require('../lib/annotations');

function writeSkill(dir, content, extra = {}) {
  fs.mkdirSync(path.join(tmpSkills, dir), { recursive: true });
  fs.writeFileSync(path.join(tmpSkills, dir, 'SKILL.md'), content);
  for (const [f, c] of Object.entries(extra)) fs.writeFileSync(path.join(tmpSkills, dir, f), c);
}

writeSkill('pr-report', '---\r\nname: pr-report\r\ndescription: >-\r\n  依 PR 產生進度報告，\r\n  只摘要進度。\r\nargument-hint: "[日期範圍]"\r\n---\r\n\r\n# 本文\r\n');
writeSkill('outlook-html', '---\nname: outlook-html\ndescription: Outlook 信件\n---\n見 template.html\n', { 'template.html': '<p></p>' });
writeSkill('deep-review', '---\ndescription: 深度審查\ncontext: fork\ndisable-model-invocation: true\n---\nx\n');
writeSkill('hidden-one', '---\nname: hidden-one\ndescription: x\nuser-invocable: false\n---\nx\n');
writeSkill('no-frontmatter', '# 只有本文\n');
fs.mkdirSync(path.join(tmpSkills, 'not-a-skill'));

after(() => {
  fs.rmSync(tmpData, { recursive: true, force: true });
  fs.rmSync(tmpSkills, { recursive: true, force: true });
});

describe('skills: 掃描與 frontmatter', () => {
  it('列出可用斜線呼叫的技能，排除 user-invocable: false 與沒有 SKILL.md 的目錄', () => {
    const names = skills.list().map(s => s.name);
    assert.deepEqual(names, ['deep-review', 'no-frontmatter', 'outlook-html', 'pr-report']);
  });

  it('解析 >- 折行描述、CRLF、argument-hint 與旗標', () => {
    const pr = skills.get('pr-report');
    assert.equal(pr.description, '依 PR 產生進度報告， 只摘要進度。');
    assert.equal(pr.argumentHint, '[日期範圍]');
    assert.equal(pr.fork, false);
    assert.equal(pr.modelInvocable, true);
    assert.match(pr.body, /# 本文/);
  });

  it('name 預設取目錄名稱；辨識 context: fork、disable-model-invocation 與附件', () => {
    const dr = skills.get('deep-review');
    assert.equal(dr.fork, true);
    assert.equal(dr.modelInvocable, false);
    assert.equal(skills.get('outlook-html').hasFiles, true);
    assert.equal(skills.get('pr-report').hasFiles, false);
  });

  it('清單不含本文（本文只透過 get 取得）', () => {
    assert.ok(skills.list().every(s => !('body' in s)));
  });
});

describe('annotations: 技能套用連結', () => {
  const id = '22222222-2222-4222-8222-222222222222';

  it('依套用順序存放、不重複，且保留其他標註欄位', () => {
    annotations.set(id, { title: '節點標題', note: '', tags: ['a'] });
    annotations.setSkillLink(id, 'deep-review');
    annotations.setSkillLink(id, 'pr-report');
    const again = annotations.setSkillLink(id, 'pr-report');
    assert.equal(again.changed, false);
    const ann = annotations.get(id);
    assert.deepEqual(ann.skills, ['deep-review', 'pr-report']);
    assert.equal(ann.title, '節點標題');
    assert.deepEqual(ann.tags, ['a']);
  });

  it('編輯標題／備註時不會洗掉已套用的技能', () => {
    annotations.set(id, { title: '改過的標題', note: '備註', tags: [] });
    assert.deepEqual(annotations.get(id).skills, ['deep-review', 'pr-report']);
  });

  it('解除後移除；全部清空的節點紀錄會被刪除', () => {
    const other = '33333333-3333-4333-8333-333333333333';
    annotations.setSkillLink(other, 'pr-report');
    assert.ok(annotations.get(other));
    annotations.setSkillLink(other, 'pr-report', { unlink: true });
    assert.equal(annotations.get(other), null);
  });

  it('每個節點最多 6 個技能，並拒絕不合法的名稱', () => {
    const n = '44444444-4444-4444-8444-444444444444';
    for (let i = 0; i < 6; i++) annotations.setSkillLink(n, `s${i}`);
    assert.throws(() => annotations.setSkillLink(n, 's6'), /最多套用 6 個/);
    assert.throws(() => annotations.setSkillLink(n, '../evil'), /技能名稱不正確/);
  });
});
