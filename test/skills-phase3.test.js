'use strict';
// 技能整合第三階段：偵測技能實際使用、更新既有技能（備份＋保留 frontmatter）、agy 連結設定
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-p3-'));
const skillsRoot = path.join(tmp, 'skills');
const agyConfig = path.join(tmp, 'gemini', 'config');
fs.mkdirSync(skillsRoot, { recursive: true });
process.env.SESSION_MIND_DATA_DIR = path.join(tmp, 'data');
process.env.SESSION_MIND_SKILLS_DIR = skillsRoot;
process.env.AGY_CONFIG_DIR = agyConfig;
const { SessionState, assemble } = require('../lib/parse');
const draft = require('../lib/skill-draft');
const skills = require('../lib/skills');
const agySkills = require('../lib/agy-skills');

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('偵測技能實際使用', () => {
  it('從技能載入紀錄（Base directory）與 Skill 工具呼叫，彙整到所屬回合', () => {
    const f = path.join(tmp, 'aaaaaaaa-0000-4000-8000-000000000001.jsonl');
    const skillPath = path.join('C:', 'Users', 'me', '.claude', 'skills', 'pr-report');
    const lines = [
      { type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: '<command-name>/pr-report</command-name><command-args>12/1</command-args>' } },
      { type: 'user', uuid: 'u2', parentUuid: 'u1', isMeta: true, timestamp: '2026-01-01T00:00:01Z', message: { role: 'user', content: [{ type: 'text', text: `Base directory for this skill: ${skillPath}\n\n# 本文` }] } },
      { type: 'assistant', uuid: 'a1', parentUuid: 'u2', timestamp: '2026-01-01T00:00:02Z', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'outlook-html' } }, { type: 'text', text: 'ok' }] } },
      { type: 'user', uuid: 'u3', parentUuid: 'a1', timestamp: '2026-01-01T00:01:00Z', message: { role: 'user', content: '下一題，沒有用技能' } },
      { type: 'assistant', uuid: 'a2', parentUuid: 'u3', timestamp: '2026-01-01T00:01:02Z', message: { id: 'm2', content: [{ type: 'text', text: '好' }] } },
    ];
    fs.writeFileSync(f, lines.map(x => JSON.stringify(x)).join('\n') + '\n');
    const s = new SessionState(f);
    s.update();
    const out = assemble([s]).out;
    assert.deepEqual(out.find(t => t.id === 'u1').skillsUsed.sort(), ['outlook-html', 'pr-report']);
    assert.deepEqual(out.find(t => t.id === 'u3').skillsUsed, []);
  });
});

describe('更新既有技能', () => {
  const dir = path.join(skillsRoot, 'mail-skill');
  fs.mkdirSync(path.join(dir, 'examples'), { recursive: true });
  const original = '---\nname: mail-skill\ndescription: >-\n  舊的描述\n  第二行\nallowed-tools: Read Write\ncontext: fork\n---\n\n# 舊本文\n';
  fs.writeFileSync(path.join(dir, 'SKILL.md'), original);
  fs.writeFileSync(path.join(dir, 'examples', 'mail.html'), '<p>舊樣本</p>');
  const newSample = path.join(tmp, 'mail.html');
  fs.writeFileSync(newSample, '<p>新樣本</p>');

  it('mergeFrontmatter 只改寫管理的欄位，保留 allowed-tools、context 等其他欄位', () => {
    const fm = draft.mergeFrontmatter(original, { description: '新描述: 含冒號', argumentHint: '[期間]', manualOnly: true });
    assert.match(fm, /^name: mail-skill$/m);
    assert.match(fm, /^allowed-tools: Read Write$/m);
    assert.match(fm, /^context: fork$/m);
    assert.match(fm, /^description: "新描述: 含冒號"$/m);
    assert.match(fm, /^argument-hint: "\[期間\]"$/m);
    assert.match(fm, /^disable-model-invocation: true$/m);
    assert.doesNotMatch(fm, /舊的描述|第二行/);
  });

  it('先備份原檔，新樣本不覆蓋既有檔案，frontmatter 可被讀回', () => {
    const r = draft.updateSkill({
      name: 'mail-skill', description: '新描述', argumentHint: '', manualOnly: false,
      body: '# 新本文\n- 新規則', samples: [{ filePath: newSample, as: 'mail.html' }], replyText: '回覆樣本',
      personalRoot: skillsRoot, source: { groupKey: 'g-1', turnId: 't-1', location: 'personal' },
    });
    assert.equal(fs.readFileSync(r.backup, 'utf8'), original);
    assert.deepEqual(r.files, ['SKILL.md', 'examples/mail-2.html', 'examples/sample-output.md']);
    assert.equal(fs.readFileSync(path.join(dir, 'examples', 'mail.html'), 'utf8'), '<p>舊樣本</p>');
    const s = skills.get('mail-skill');
    assert.equal(s.description, '新描述');
    assert.equal(s.fork, true, 'context: fork 應保留');
    assert.match(s.body, /新規則/);
    assert.ok(!fs.readdirSync(dir).some(f => /bak|\.tmp$/.test(f)), '備份與暫存檔不應留在技能資料夾');
  });

  it('不在個人技能資料夾的技能拒絕更新', () => {
    assert.throws(() => draft.updateSkill({ name: 'mail-skill', description: 'x', body: 'y', personalRoot: path.join(tmp, 'elsewhere') }), /只能更新個人技能/);
    assert.throws(() => draft.updateSkill({ name: 'no-such', description: 'x', body: 'y', personalRoot: skillsRoot }), /找不到技能/);
  });
});

describe('agy 連結設定', () => {
  const file = path.join(agyConfig, 'skills.json');

  it('沒有安裝 agy（無 ~/.gemini）時不提供連結', () => {
    assert.equal(agySkills.status().available, false);
    assert.throws(() => agySkills.setLinked(true), /找不到 Antigravity/);
  });

  it('新增指向個人技能的設定、保留其他欄位並備份；解除時只移除這一筆', () => {
    fs.mkdirSync(agyConfig, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ inherits: [{ path: '/shared/skills.json' }], entries: [{ path: '~/other' }] }));
    const r = agySkills.setLinked(true);
    assert.equal(r.changed, true);
    assert.equal(r.linked, true);
    assert.ok(fs.existsSync(r.backup));
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(cfg.inherits, [{ path: '/shared/skills.json' }]);
    assert.equal(cfg.entries.length, 2);
    assert.equal(agySkills.setLinked(true).changed, false, '重複連結不應再寫入');
    const r2 = agySkills.setLinked(false);
    assert.equal(r2.linked, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).entries, [{ path: '~/other' }]);
  });

  it('原檔不是合法 JSON 時拒絕修改，且不動原檔', () => {
    fs.writeFileSync(file, '{ broken');
    assert.throws(() => agySkills.setLinked(true), /不是合法的 JSON/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{ broken');
  });
});
