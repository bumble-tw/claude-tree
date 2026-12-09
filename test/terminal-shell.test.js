'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const terminal = require('../lib/terminal');

describe('terminal: 支援 claude / agy / 單純 CLI (shell)', () => {
  it('normalizeEngine 應正確標準化引擎名稱（含 cli 別名）', () => {
    assert.equal(terminal.normalizeEngine('claude'), 'claude');
    assert.equal(terminal.normalizeEngine('agy'), 'agy');
    assert.equal(terminal.normalizeEngine('shell'), 'shell');
    assert.equal(terminal.normalizeEngine('cli'), 'shell');
    assert.equal(terminal.normalizeEngine('unknown'), 'claude');
    assert.equal(terminal.normalizeEngine(undefined), 'claude');
  });

  it('spawnCommand 在 shell 模式應啟動系統 Shell 且不帶 claude/agy session 參數', () => {
    const cmd = terminal.spawnCommand({ engine: 'shell', sessionId: 'ignored-id', resume: true });
    assert.equal(cmd.file, terminal.SHELL_BIN);
    assert.equal(cmd.bin, terminal.SHELL_BIN);
    assert.ok(Array.isArray(cmd.args));
    assert.ok(!cmd.args.includes('--resume'));
    assert.ok(!cmd.args.includes('--session-id'));
  });

  it('spawnCommand 在 claude 與 agy 模式維持既有參數行為', () => {
    const cNew = terminal.spawnCommand({ engine: 'claude', sessionId: 'sid-1', resume: false });
    assert.ok(cNew.args.includes('--session-id'));
    assert.ok(cNew.args.includes('sid-1'));

    const cResume = terminal.spawnCommand({ engine: 'claude', sessionId: 'sid-1', resume: true });
    assert.ok(cResume.args.includes('--resume'));
    assert.ok(cResume.args.includes('sid-1'));

    const aNew = terminal.spawnCommand({ engine: 'agy', sessionId: null, resume: false });
    assert.ok(!aNew.args.includes('--resume'));

    const aResume = terminal.spawnCommand({ engine: 'agy', sessionId: 'conv-1', resume: true });
    assert.ok(aResume.args.includes('--resume'));
    assert.ok(aResume.args.includes('conv-1'));
  });

  it('create(engine: "shell") 可啟動真實系統 Shell PTY 並正常關閉', () => {
    const term = terminal.create({
      engine: 'shell',
      cwd: os.tmpdir(),
      label: '測試 CLI',
      cols: 80,
      rows: 20,
    });
    try {
      assert.equal(term.engine, 'shell');
      assert.equal(term.sessionId, null);
      assert.equal(term.alive, true);
      assert.ok(term.pid > 0);
      assert.equal(term.label, '測試 CLI');
    } finally {
      assert.equal(terminal.close(term.id), true);
      assert.equal(terminal.get(term.id), null);
    }
  });

  it('Windows 下應修補 node-pty 避免關閉 PTY 時 fork conpty_console_list_agent 彈出視窗', () => {
    if (process.platform !== 'win32') return;
    const { WindowsPtyAgent } = require('node-pty/lib/windowsPtyAgent');
    assert.equal(WindowsPtyAgent.prototype._smindPatched, true);
    const fakeAgent = { _innerPid: 0, _smindTreeKilled: false };
    return WindowsPtyAgent.prototype._getConsoleProcessList.call(fakeAgent).then((list) => {
      assert.deepEqual(list, []);
    });
  });

  it('getIdleCandidates 應精準篩選閒置 Claude 分頁並排除忙碌、已結束與其他引擎', () => {
    const now = 1_000_000_000;
    const minIdleMs = 40 * 60 * 1000;
    const mockTerms = [
      // 閒置 45 分鐘的 claude 分頁 → 應命中
      { id: 'c-idle', engine: 'claude', alive: true, startedAt: now - 50 * 60000, lastInputAt: now - 45 * 60000, lastOutputAt: 0 },
      // 閒置 45 分鐘但為目前使用中 keepActiveId → 排除
      { id: 'c-active', engine: 'claude', alive: true, startedAt: now - 50 * 60000, lastInputAt: now - 45 * 60000, lastOutputAt: 0 },
      // 剛輸出過（busy）→ 排除
      { id: 'c-busy', engine: 'claude', alive: true, startedAt: now - 50 * 60000, lastInputAt: now - 45 * 60000, lastOutputAt: now - 1000 },
      // 僅閒置 10 分鐘 → 排除（除非 includeOthers: true）
      { id: 'c-fresh', engine: 'claude', alive: true, startedAt: now - 20 * 60000, lastInputAt: now - 10 * 60000, lastOutputAt: 0 },
      // 已結束 → 排除
      { id: 'c-dead', engine: 'claude', alive: false, startedAt: now - 90 * 60000, lastInputAt: now - 90 * 60000, lastOutputAt: 0 },
      // 非 claude 引擎 → 排除
      { id: 's-idle', engine: 'shell', alive: true, startedAt: now - 90 * 60000, lastInputAt: now - 90 * 60000, lastOutputAt: 0 },
    ];
    assert.deepEqual(
      terminal.getIdleCandidates(mockTerms, { now, minIdleMs, keepActiveId: 'c-active', engines: ['claude'] }),
      ['c-idle']
    );
    assert.deepEqual(
      terminal.getIdleCandidates(mockTerms, { now, minIdleMs, keepActiveId: 'c-active', engines: ['claude'], includeOthers: true }),
      ['c-idle', 'c-fresh']
    );
  });

  it('closeIdle 應實際關閉符合條件的閒置分頁並保留指定分頁', async () => {
    const t1 = terminal.create({ engine: 'shell', cwd: os.tmpdir(), label: '閒置測試1', cols: 80, rows: 20 });
    const t2 = terminal.create({ engine: 'shell', cwd: os.tmpdir(), label: '閒置測試2', cols: 80, rows: 20 });
    try {
      await new Promise(r => setTimeout(r, 150));
      // 將兩個內部紀錄的活動時間設成 50 分鐘前，模擬閒置狀態
      const rec1 = terminal.get(t1.id);
      const rec2 = terminal.get(t2.id);
      const oldTs = Date.now() - 50 * 60 * 1000;
      rec1.startedAt = oldTs; rec1.lastInputAt = oldTs; rec1.lastOutputAt = oldTs;
      rec2.startedAt = oldTs; rec2.lastInputAt = oldTs; rec2.lastOutputAt = oldTs;

      const res = terminal.closeIdle({ minIdleMs: 40 * 60 * 1000, keepActiveId: t2.id, engines: ['shell'] });
      assert.equal(res.count, 1);
      assert.deepEqual(res.closedIds, [t1.id]);
      assert.equal(terminal.get(t1.id), null);
      assert.ok(terminal.get(t2.id));
    } finally {
      terminal.close(t1.id);
      terminal.close(t2.id);
      await new Promise(r => setTimeout(r, 150));
    }
  });

  it('hibernate 應結束 PTY 但保留分頁與 scrollback，且 restart 可從休眠無縫喚醒', async () => {
    const t = terminal.create({ engine: 'shell', cwd: os.tmpdir(), label: '休眠喚醒測試', cols: 80, rows: 20 });
    try {
      await new Promise(r => setTimeout(r, 120));
      assert.equal(terminal.hibernate(t.id), true);
      const rec = terminal.get(t.id);
      assert.ok(rec, '休眠後分頁應仍保留在 terms 中');
      assert.equal(rec.alive, false);
      assert.equal(rec.hibernated, true);
      assert.ok(rec.scrollback.join('').includes('已自動休眠'));

      const woke = terminal.restart(t.id, { resume: true });
      assert.equal(woke.alive, true);
      assert.equal(woke.hibernated, false);
      assert.ok(terminal.get(t.id).scrollback.join('').includes('已從休眠喚醒'));
    } finally {
      terminal.close(t.id);
      await new Promise(r => setTimeout(r, 120));
    }
  });

  it('setAutoHibernate 與 runAutoHibernateSweep 應依設定控制自動休眠掃描', () => {
    const prev = terminal.getAutoHibernateConfig();
    try {
      const off = terminal.setAutoHibernate({ enabled: false });
      assert.equal(off.enabled, false);
      assert.deepEqual(terminal.runAutoHibernateSweep(Date.now() + 999_999_999), []);

      const on = terminal.setAutoHibernate({ enabled: true, ms: 45 * 60 * 1000 });
      assert.equal(on.enabled, true);
      assert.equal(on.ms, 45 * 60 * 1000);
    } finally {
      terminal.setAutoHibernate(prev);
    }
  });

  it('launch.js 與 server.js 的 codeStamp 檔案清單應完全一致，避免每次開啟誤判重啟', () => {
    const extract = (file) => {
      const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
      const m = src.match(/function codeStamp\(\)[\s\S]*?for \(const f of (\[[^\]]+\])\)/);
      assert.ok(m, `${file} 應定義 codeStamp 檔案清單`);
      return m[1];
    };
    assert.equal(extract('launch.js'), extract('server.js'));
  });
});
