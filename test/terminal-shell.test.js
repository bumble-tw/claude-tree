'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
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
});
