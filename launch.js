// 一鍵啟動：伺服器沒在跑就在背景啟動，然後用 Edge 的 app 模式開一個獨立視窗。
'use strict';
const http = require('http');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 4317;
const URL = `http://localhost:${PORT}/`;

function ping() {
  return new Promise((resolve) => {
    const req = http.get(URL + 'api/sessions', (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on('error', () => resolve(false));
    req.setTimeout(800, () => { req.destroy(); resolve(false); });
  });
}

function findBrowser() {
  const c = [
    path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft/Edge/Application/msedge.exe'),
    path.join(process.env.ProgramFiles || '', 'Microsoft/Edge/Application/msedge.exe'),
    path.join(process.env.ProgramFiles || '', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
  ];
  return c.find(p => p && fs.existsSync(p));
}

(async () => {
  if (!(await ping())) {
    const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
      detached: true, stdio: 'ignore', windowsHide: true, env: process.env,
    });
    child.unref();
    for (let i = 0; i < 25 && !(await ping()); i++) await new Promise(r => setTimeout(r, 200));
  }
  const browser = findBrowser();
  if (browser) {
    spawn(browser, [`--app=${URL}`, '--window-size=1100,900'], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('cmd', ['/c', 'start', '', URL], { detached: true, stdio: 'ignore' }).unref();
  }
  console.log(`Claude Tree：${URL}`);
})();
