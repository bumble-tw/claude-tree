'use strict';
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-know-test-'));
const tmpDataDir = path.join(tmpRoot, 'data');
const vaultDir = path.join(tmpRoot, 'MyObsidianVault');
fs.mkdirSync(tmpDataDir, { recursive: true });
fs.mkdirSync(path.join(vaultDir, '.obsidian'), { recursive: true });
const subKnowledgeDir = path.join(vaultDir, 'Projects', 'Alpha');
fs.mkdirSync(path.join(subKnowledgeDir, 'notes'), { recursive: true });

fs.writeFileSync(path.join(subKnowledgeDir, 'CLAUDE.md'), [
  '# Alpha 知識庫指南',
  '',
  '回答問題前請先閱讀 `INDEX.md` 找出相關筆記，不要掃描整個 Vault。',
].join('\n'), 'utf8');

fs.writeFileSync(path.join(subKnowledgeDir, 'INDEX.md'), [
  '# Alpha 索引目錄',
  '',
  '- [[notes/arch|系統架構設計]]',
].join('\n'), 'utf8');

fs.writeFileSync(path.join(subKnowledgeDir, 'notes', 'arch.md'), [
  '---',
  'tags: [architecture]',
  '---',
  '# 系統架構設計',
  '',
  '核心採用事件驅動管線與本地持久化。',
].join('\n'), 'utf8');

const standaloneMd = path.join(tmpRoot, 'spec.md');
fs.writeFileSync(standaloneMd, '# 產品規格書\n\n這是一份本地 Markdown 參考文件。', 'utf8');

process.env.SESSION_MIND_DATA_DIR = tmpDataDir;
const knowledge = require('../lib/knowledge');

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('knowledge: 知識卡全域庫、畫布釘選與 Obsidian CLAUDE.md 自動偵測', () => {
  it('自動辨識 URL、本地 MD（含引號路徑）、Obsidian 資料夾（含 CLAUDE.md / INDEX.md / Vault）與純文字', () => {
    knowledge.resetForTest();

    // 1. URL
    const rUrl = knowledge.addCard({ input: 'https://docs.anthropic.com/en/docs/claude-code', groupKey: 'g-a' });
    assert.equal(rUrl.existed, false);
    assert.equal(rUrl.item.kind, 'url');
    assert.equal(rUrl.item.meta.host, 'docs.anthropic.com');

    // 2. Quoted local .md path
    const rMd = knowledge.addCard({ input: `"${standaloneMd}"`, groupKey: 'g-a' });
    assert.equal(rMd.item.kind, 'markdown');
    assert.equal(rMd.item.title, '產品規格書');
    assert.equal(rMd.item.meta.exists, true);
    assert.match(rMd.item.meta.previewText, /本地 Markdown/);

    // 3. Obsidian subfolder with CLAUDE.md
    const rObs = knowledge.addCard({ input: subKnowledgeDir, groupKey: 'g-a' });
    assert.equal(rObs.item.kind, 'obsidian');
    assert.equal(rObs.item.meta.exists, true);
    assert.equal(rObs.item.meta.hasClaudeMd, true);
    assert.equal(rObs.item.meta.claudeMdName, 'CLAUDE.md');
    assert.equal(rObs.item.meta.vaultName, 'MyObsidianVault');
    assert.equal(rObs.item.meta.mdCount, 3);
    assert.ok(rObs.item.meta.indexFiles.some(f => f.relPath === 'INDEX.md'));
    assert.match(rObs.item.meta.obsidianUri, /^obsidian:\/\/open\?vault=MyObsidianVault&file=/);

    // 4. Plain text
    const rTxt = knowledge.addCard({ input: '部署規範\n一律走藍綠部署，不直接覆蓋 prod。', groupKey: 'g-a' });
    assert.equal(rTxt.item.kind, 'text');
    assert.equal(rTxt.item.title, '部署規範');
    assert.match(rTxt.item.content, /藍綠部署/);

    const stA = knowledge.getGroupState('g-a');
    assert.equal(stA.items.length, 4);
    assert.equal(stA.pinnedIds.length, 4);
  });

  it('支援全域共用 + 各畫布獨立釘選／移出，重複貼入同路徑會自動重用並釘選', () => {
    const stBefore = knowledge.getGlobalState();
    const obsItem = stBefore.items.find(x => x.kind === 'obsidian');
    assert.ok(obsItem);

    // 在另一個對話 g-b 貼入相同 Obsidian 路徑 → 重用全域卡片並釘選至 g-b
    const dup = knowledge.addCard({ input: subKnowledgeDir, groupKey: 'g-b' });
    assert.equal(dup.existed, true);
    assert.equal(dup.item.id, obsItem.id);
    assert.equal(knowledge.getGlobalState().items.length, stBefore.items.length);
    assert.deepEqual(knowledge.getGroupState('g-b').pinnedIds, [obsItem.id]);

    // 從 g-b 移出但不刪除全域資料
    knowledge.unpinCard('g-b', obsItem.id);
    assert.deepEqual(knowledge.getGroupState('g-b').pinnedIds, []);
    assert.ok(knowledge.getCard(obsItem.id));

    // 手動再釘選回 g-b
    knowledge.pinCard('g-b', obsItem.id);
    assert.deepEqual(knowledge.getGroupState('g-b').pinnedIds, [obsItem.id]);
  });

  it('readDetail 可安全讀取 CLAUDE.md 與子筆記並阻擋路徑穿越攻擊', () => {
    const obsItem = knowledge.getGlobalState().items.find(x => x.kind === 'obsidian');
    const detail = knowledge.readDetail(obsItem.id, { relFile: 'notes/arch.md' });
    assert.match(detail.claudeMdContent, /Alpha 知識庫指南/);
    assert.equal(detail.selectedFile, 'notes/arch.md');
    assert.match(detail.selectedFileContent, /事件驅動管線/);

    // 路徑穿越應被拒絕
    assert.throws(() => {
      knowledge.readDetail(obsItem.id, { relFile: '../../spec.md' });
    }, /不允許讀取/);
  });

  it('refreshCard 可即時偵測後來新增的 CLAUDE.md，並產出精簡索引導覽 Prompt', () => {
    const noClaudeDir = path.join(vaultDir, 'Projects', 'Beta');
    fs.mkdirSync(noClaudeDir, { recursive: true });
    fs.writeFileSync(path.join(noClaudeDir, 'note1.md'), '# Beta Note', 'utf8');

    const added = knowledge.addCard({ input: noClaudeDir, groupKey: 'g-beta' });
    assert.equal(added.item.meta.hasClaudeMd, false);

    // 後來使用者在該資料夾補上 Claude.md（測試不分大小寫）
    fs.writeFileSync(path.join(noClaudeDir, 'Claude.md'), '# Beta 規則\n先讀 note1.md。', 'utf8');
    const refreshed = knowledge.refreshCard(added.item.id);
    assert.equal(refreshed.meta.hasClaudeMd, true);
    assert.equal(refreshed.meta.claudeMdName, 'Claude.md');

    const prompt = knowledge.formatTerminalPrompt(refreshed);
    assert.match(prompt, /Claude\.md/);
    assert.match(prompt, /不要一次掃描整個資料夾/);

    // 刪除應同步清理 pinnedByGroup
    assert.equal(knowledge.deleteCard(added.item.id), true);
    assert.deepEqual(knowledge.getGroupState('g-beta').pinnedIds, []);
  });

  it('支援單張知識卡在同對話連結多個節點、新增時直接連結、取消連結與刪除節點同步清理', () => {
    const added = knowledge.addCard({
      input: 'https://example.com/shared-doc',
      groupKey: 'g-links',
      linkTurnId: 'turn-1',
    });
    const cid = added.item.id;
    assert.deepEqual(knowledge.getGroupState('g-links').pinnedIds, [cid]);
    assert.deepEqual(knowledge.getGroupState('g-links').links[cid], ['turn-1']);

    // 第二個節點引用同一張知識卡
    knowledge.linkCard('g-links', cid, 'turn-2');
    knowledge.linkCard('g-links', cid, 'turn-3');
    assert.deepEqual(knowledge.getGroupState('g-links').links[cid], ['turn-1', 'turn-2', 'turn-3']);

    // 取消其中一個節點連結
    knowledge.unlinkCard('g-links', cid, 'turn-2');
    assert.deepEqual(knowledge.getGroupState('g-links').links[cid], ['turn-1', 'turn-3']);

    // 刪除節點時同步清理殘餘連結
    const cleaned = knowledge.removeLinksByTurns('g-links', ['turn-3']);
    assert.equal(cleaned.removedLinks, 1);
    assert.deepEqual(knowledge.getGroupState('g-links').links[cid], ['turn-1']);

    // 刪除知識卡同步清理 linksByGroup
    knowledge.deleteCard(cid);
    assert.deepEqual(knowledge.getGroupState('g-links').links, {});
  });
});
