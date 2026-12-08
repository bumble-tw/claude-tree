'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const wsl = require('../lib/wsl');
const terminal = require('../lib/terminal');

describe('wsl: 路徑轉換、發行版解析與 WSL 終端機啟動命令', () => {
  it('parseDistroList 應正確解析 UTF-16LE 與 UTF-8 輸出並過濾容器內部 distro', () => {
    const utf16 = Buffer.from('\uFEFFdev-workspace\r\ndocker-desktop\r\ndocker-desktop-data\r\nUbuntu-24.04\r\n', 'utf16le');
    assert.deepEqual(wsl.parseDistroList(utf16), ['dev-workspace', 'Ubuntu-24.04']);

    const utf8 = Buffer.from('dev-workspace\nrancher-desktop\nDebian\n', 'utf8');
    assert.deepEqual(wsl.parseDistroList(utf8), ['dev-workspace', 'Debian']);
  });

  it('winToWslPath 與 wslToWinPath 應正確雙向轉換 Windows 與 /mnt 路徑', () => {
    assert.equal(
      wsl.winToWslPath('C:\\Users\\dev\\projects\\demo-app'),
      '/mnt/c/Users/dev/projects/demo-app'
    );
    assert.equal(wsl.winToWslPath('D:\\'), '/mnt/d');
    assert.equal(wsl.winToWslPath('/home/dev/app'), '/home/dev/app');

    assert.equal(
      wsl.wslToWinPath('/mnt/c/Users/dev/projects/demo-app'),
      'C:\\Users\\dev\\projects\\demo-app'
    );
    assert.equal(wsl.wslToWinPath('/mnt/d'), 'D:\\');
    assert.equal(wsl.wslToWinPath('/home/dev/app'), '');
  });

  it('detectWslDistroFromPath 應辨識 wsl.localhost 與 wsl$ UNC 路徑', () => {
    assert.equal(
      wsl.detectWslDistroFromPath('\\\\wsl.localhost\\dev-workspace\\home\\dev\\.claude\\projects\\-mnt-c\\a.jsonl'),
      'dev-workspace'
    );
    assert.equal(
      wsl.detectWslDistroFromPath('\\\\wsl$\\Ubuntu\\home\\me\\.claude\\projects\\x\\b.jsonl'),
      'Ubuntu'
    );
    assert.equal(wsl.detectWslDistroFromPath('C:\\Users\\me\\.claude\\projects\\x\\c.jsonl'), '');
  });

  it('Windows 上 spawnCommand 帶 wslDistro 應透過 wsl.exe 啟動目標 distro 內的 claude 或 shell', () => {
    if (process.platform !== 'win32') return;
    const cmd = terminal.spawnCommand({
      engine: 'claude',
      resume: true,
      sessionId: 'abc-123',
      wslDistro: 'dev-workspace',
      cwd: '/mnt/c/Users/me/app',
    });
    assert.equal(cmd.file, 'wsl.exe');
    assert.equal(cmd.args[0], '-d');
    assert.equal(cmd.args[1], 'dev-workspace');
    assert.equal(cmd.args[2], '--cd');
    assert.equal(cmd.args[3], '/mnt/c/Users/me/app');
    assert.equal(cmd.args[4], '--exec');
    assert.equal(cmd.args[5], 'bash');
    assert.ok(!cmd.args.includes('--'), '不可使用 --，否則外層 shell 會提前展開 "$@" 導致 --resume 參數遺失');
    assert.ok(cmd.args.includes('--resume'));
    assert.ok(cmd.args.includes('abc-123'));

    const sh = terminal.spawnCommand({
      engine: 'shell',
      wslDistro: 'dev-workspace',
      cwd: '/home/dev',
    });
    assert.equal(sh.file, 'wsl.exe');
    assert.deepEqual(sh.args, ['-d', 'dev-workspace', '--cd', '/home/dev']);
  });
});
