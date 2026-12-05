#!/usr/bin/env node
// 全域啟動器（session-mind / smind）：
// 伺服器沒在跑就在背景啟動；偵測到背景跑的是舊版程式碼會自動重啟；
// 並用 Chrome / Edge app 模式開獨立視窗（跨 Windows / macOS / Linux）。
'use strict';
const http = require('http');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const pkg = require('./package.json');

function parseArgs(argv) {
  const opts = { port: Number(process.env.PORT) || 4317, restart: false, stop: false, status: false, noOpen: false, help: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '-v' || a === '--version') opts.version = true;
    else if (a === '--restart') opts.restart = true;
    else if (a === '--stop') opts.stop = true;
    else if (a === '--status') opts.status = true;
    else if (a === '--no-open' || a === '--server') opts.noOpen = true;
    else if (a === '-p' || a === '--port') {
      const next = Number(argv[++i]);
      if (!Number.isInteger(next) || next < 1 || next > 65535) {
        console.error('錯誤：--port 需要 1–65535 的整數');
        process.exit(1);
      }
      opts.port = next;
    } else if (a.startsWith('--port=')) {
      const next = Number(a.slice(7));
      if (!Number.isInteger(next) || next < 1 || next > 65535) {
        console.error('錯誤：--port 需要 1–65535 的整數');
        process.exit(1);
      }
      opts.port = next;
    } else {
      console.error(`未知參數：${a}（輸入 session-mind --help 查看說明）`);
      process.exit(1);
    }
  }
  return opts;
}

const OPTS = parseArgs(process.argv.slice(2));

if (OPTS.version) {
  console.log(`session-mind v${pkg.version}`);
  process.exit(0);
}

if (OPTS.help) {
  console.log(`Session Mind v${pkg.version}

用法：
  session-mind [選項]       （短別名：smind）

選項：
  --restart                 強制重啟背景伺服器並開啟視窗
  --stop                    關閉正在執行的背景伺服器
  --status                  查看背景伺服器執行狀態與網址
  -p, --port <port>         指定監聽連接埠（預設 4317，或讀 PORT 環境變數）
  --no-open, --server       只確保背景伺服器啟動，不開啟瀏覽器視窗
  -v, --version             顯示版本號
  -h, --help                顯示這份說明`);
  process.exit(0);
}

const PORT = OPTS.port;
const URL = `http://localhost:${PORT}/`;

function codeStamp() {
  let max = 0;
  for (const f of ['server.js', 'lib/parse.js', 'lib/parse-agy.js', 'lib/terminal.js', 'lib/fork.js', 'lib/annotations.js']) {
    try { max = Math.max(max, Math.floor(fs.statSync(path.join(__dirname, f)).mtimeMs)); } catch { /* ignore */ }
  }
  return max;
}

function getHealth() {
  return new Promise((resolve) => {
    const req = http.get(URL + 'api/health', (res) => {
      let s = '';
      res.on('data', c => s += c);
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(null);
        try { resolve(JSON.parse(s)); } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.setTimeout(800, () => { req.destroy(); resolve(null); });
  });
}

function pingGroups() {
  return new Promise((resolve) => {
    const req = http.get(URL + 'api/groups', (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on('error', () => resolve(false));
    req.setTimeout(800, () => { req.destroy(); resolve(false); });
  });
}

function findBrowser() {
  if (process.platform === 'win32') {
    const c = [
      path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft/Edge/Application/msedge.exe'),
      path.join(process.env.ProgramFiles || '', 'Microsoft/Edge/Application/msedge.exe'),
      path.join(process.env.ProgramFiles || '', 'Google/Chrome/Application/chrome.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
    ];
    return c.find(p => p && fs.existsSync(p));
  }
  if (process.platform === 'darwin') {
    const c = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ];
    return c.find(p => fs.existsSync(p));
  }
  const c = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
  return c.find(p => fs.existsSync(p));
}

async function stopRunning(h) {
  if (!h || !h.pid) return false;
  try { process.kill(h.pid, 'SIGTERM'); } catch { /* ignore */ }
  for (let i = 0; i < 25 && (await pingGroups()); i++) await new Promise(r => setTimeout(r, 150));
  return !(await pingGroups());
}

(async () => {
  const wantBuild = codeStamp();
  let h = await getHealth();

  if (OPTS.status) {
    if (h) {
      const outdated = h.build !== wantBuild ? '（偵測到程式碼有更新，建議執行 session-mind --restart）' : '';
      console.log(`執行中：${URL}（PID ${h.pid}）${outdated}`);
    } else if (await pingGroups()) {
      console.log(`執行中：${URL}（舊版伺服器）`);
    } else {
      console.log(`未啟動（預設連接埠 ${PORT}）`);
    }
    return;
  }

  if (OPTS.stop) {
    if (!h) {
      console.log(await pingGroups()
        ? `port ${PORT} 正在執行舊版伺服器，無法自動取得 PID，請手動結束該程序。`
        : `Session Mind 目前未在 port ${PORT} 執行。`);
      return;
    }
    const ok = await stopRunning(h);
    console.log(ok ? `已停止 Session Mind（PID ${h.pid}，port ${PORT}）` : `無法確認 PID ${h.pid} 是否已結束，請手動檢查。`);
    return;
  }

  if (h && (OPTS.restart || h.build !== wantBuild)) {
    await stopRunning(h);
    h = null;
  }

  if (!h && !(await pingGroups())) {
    const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, PORT: String(PORT) },
    });
    child.unref();
    for (let i = 0; i < 25 && !(await getHealth()); i++) await new Promise(r => setTimeout(r, 200));
  } else if (!h) {
    console.log(`提醒：port ${PORT} 正在執行舊版伺服器，請先關閉原本的 node server.js 再重新啟動。`);
  }

  if (!OPTS.noOpen) {
    const browser = findBrowser();
    if (browser) {
      spawn(browser, [`--app=${URL}`, '--window-size=1280,920'], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', URL], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [URL], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [URL], { detached: true, stdio: 'ignore' }).unref();
    }
  }
  console.log(`Session Mind：${URL}`);
})();
