// 一鍵啟動：伺服器沒在跑就在背景啟動；若偵測到背景跑的是舊版程式碼則自動重啟，
// 然後用瀏覽器 app 模式開一個獨立視窗（跨 Windows / macOS / Linux）。
'use strict';
const http = require('http');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 4317;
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

(async () => {
  const wantBuild = codeStamp();
  const forceRestart = process.argv.includes('--restart');
  let h = await getHealth();

  if (h && (forceRestart || h.build !== wantBuild)) {
    try { process.kill(h.pid, 'SIGTERM'); } catch { /* ignore */ }
    for (let i = 0; i < 20 && (await pingGroups()); i++) await new Promise(r => setTimeout(r, 150));
    h = null;
  }

  if (!h && !(await pingGroups())) {
    const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
      detached: true, stdio: 'ignore', windowsHide: true, env: process.env,
    });
    child.unref();
    for (let i = 0; i < 25 && !(await getHealth()); i++) await new Promise(r => setTimeout(r, 200));
  } else if (!h) {
    console.log('提醒：port ' + PORT + ' 正在執行舊版伺服器，請先關閉原本的 node server.js 再重新啟動。');
  }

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
  console.log(`Claude Tree：${URL}`);
})();
