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
