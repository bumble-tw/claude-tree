'use strict';
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smind-ann-'));
process.env.SESSION_MIND_DATA_DIR = tmpDir;
const annotations = require('../lib/annotations');

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('annotations: group metadata (pin/archive/batch) & node groupKey', () => {
  it('節點標註可附帶 groupKey 並透過 annotatedGroupKeys 查詢', () => {
    const ann = annotations.set('11111111-1111-4111-8111-111111111111', {
      title: '關鍵決策',
      note: '採用 SQLite',
      tags: ['db', '#SQLite'],
      groupKey: 'g-root-abc',
    });
    assert.equal(ann.title, '關鍵決策');
    assert.deepEqual(ann.tags, ['db', 'SQLite']);
    assert.equal(ann.groupKey, 'g-root-abc');
    assert.ok(annotations.annotatedGroupKeys().has('g-root-abc'));

    // 清空後應移除該節點與 groupKey 紀錄
    const cleared = annotations.set('11111111-1111-4111-8111-111111111111', { title: '', note: '', tags: [] });
    assert.equal(cleared, null);
    assert.ok(!annotations.annotatedGroupKeys().has('g-root-abc'));
  });

  it('setGroup 支援釘選與封存互斥，全部取消時自動清除空紀錄', () => {
    const rev0 = annotations.rev();
    const pinned = annotations.setGroup('g-demo-1', { pinned: true });
    assert.equal(pinned.pinned, true);
    assert.equal(pinned.archived, false);
    assert.equal(annotations.rev(), rev0 + 1);

    // 封存時自動取消釘選
    const archived = annotations.setGroup('g-demo-1', { archived: true });
    assert.equal(archived.archived, true);
    assert.equal(archived.pinned, false);

    // 取消封存（非原生封存覆寫）應清除空紀錄
    const cleared = annotations.setGroup('g-demo-1', { archived: false });
    assert.equal(cleared, null);
    assert.equal(annotations.getGroup('g-demo-1'), null);

    // 原生封存覆寫（overrideNative: true）應保留 unarchived 紀錄
    const overridden = annotations.setGroup('agy-conv-1', { archived: false, overrideNative: true });
    assert.equal(overridden.archived, false);
    assert.equal(overridden.unarchived, true);
  });

  it('setGroupsBatch 可一次批次封存、還原並持久化至 annotations.json', () => {
    const res = annotations.setGroupsBatch(['g-a', 'g-b', 'g-a'], { archived: true });
    assert.equal(res.count, 2);
    assert.equal(annotations.getGroup('g-a').archived, true);
    assert.equal(annotations.getGroup('g-b').archived, true);

    const disk = JSON.parse(fs.readFileSync(annotations.FILE, 'utf8'));
    assert.equal(disk.groups['g-a'].archived, true);
    assert.equal(disk.groups['g-b'].archived, true);

    // 批次釘選應解除封存並設為釘選
    annotations.setGroupsBatch(['g-a', 'g-b'], { pinned: true });
    assert.equal(annotations.getGroup('g-a').pinned, true);
    assert.equal(annotations.getGroup('g-a').archived, false);
  });

  it('不合法的群組 key 或空批次應拋出 400 錯誤', () => {
    assert.throws(() => annotations.setGroup('../bad/key', { pinned: true }), (err) => err.code === 400);
    assert.throws(() => annotations.setGroupsBatch([], { archived: true }), (err) => err.code === 400);
  });
});
