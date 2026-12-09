#!/usr/bin/env node
// 全域啟動器（session-mind / smind）：
// 伺服器沒在跑就在背景啟動；偵測到背景跑的是舊版程式碼會自動重啟；
// 並用 Chrome / Edge app 模式開獨立視窗（跨 Windows / macOS / Linux）。
'use strict';
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { spawn, execFileSync } = require('child_process');
const pkg = require('./package.json');

function parseArgs(argv) {
  const opts = {
    port: Number(process.env.PORT) || 4317,
    restart: false, stop: false, status: false, noOpen: false,
    installShortcut: false, uninstallShortcut: false,
    help: false, version: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '-v' || a === '--version') opts.version = true;
    else if (a === '--restart') opts.restart = true;
    else if (a === '--stop') opts.stop = true;
    else if (a === '--status') opts.status = true;
    else if (a === '--no-open' || a === '--server') opts.noOpen = true;
    else if (a === '--install-shortcut') opts.installShortcut = true;
    else if (a === '--uninstall-shortcut') opts.uninstallShortcut = true;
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
  --install-shortcut        建立 Windows 桌面與開始功能表無黑窗捷徑（附專屬圖示）
  --uninstall-shortcut      移除已建立的 Windows 桌面與開始功能表捷徑
  -v, --version             顯示版本號
  -h, --help                顯示這份說明`);
  process.exit(0);
}

const PORT = OPTS.port;
const URL = `http://localhost:${PORT}/`;
// 內部健康檢查直連 IPv4 127.0.0.1（與 server.js 監聽位址一致），避免 Windows/macOS localhost 優先嘗試 ::1 逾時
const API_URL = `http://127.0.0.1:${PORT}/`;
const LOG_DIR = path.join(os.homedir(), '.session-mind');
const LOG_FILE = path.join(LOG_DIR, 'server.log');
const PID_FILE = path.join(LOG_DIR, `server-${PORT}.pid`);

function codeStamp() {
  let max = 0;
  for (const f of ['server.js', 'lib/parse.js', 'lib/parse-agy.js', 'lib/archify.js', 'lib/artifacts.js', 'lib/summaries.js', 'lib/memories.js', 'lib/knowledge.js', 'lib/terminal.js', 'lib/fork.js', 'lib/prune.js', 'lib/annotations.js', 'lib/export.js', 'lib/wsl.js']) {
    try { max = Math.max(max, Math.floor(fs.statSync(path.join(__dirname, f)).mtimeMs)); } catch { /* ignore */ }
  }
  return max;
}

function openServerLog() {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    try {
      const st = fs.statSync(LOG_FILE);
      if (st.size > 512 * 1024) fs.truncateSync(LOG_FILE, 0);
    } catch { /* 檔案尚未建立 */ }
    return fs.openSync(LOG_FILE, 'a');
  } catch {
    return null;
  }
}

function tailServerLog(maxLines = 15) {
  try {
    const txt = fs.readFileSync(LOG_FILE, 'utf8').trim();
    if (!txt) return '';
    return txt.split(/\r?\n/).slice(-maxLines).join('\n');
  } catch {
    return '';
  }
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function readPidFile() {
  try {
    const j = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
    if (j && Number.isInteger(j.pid) && j.pid > 0 && pidAlive(j.pid)) return j.pid;
  } catch { /* ignore */ }
  return null;
}

function findListeningPid(port) {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
      const re = new RegExp(`\\s(?:127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::1\\]|\\[::\\]):${port}\\s+\\S+\\s+LISTENING\\s+(\\d+)`, 'i');
      for (const line of out.split(/\r?\n/)) {
        const m = line.match(re);
        if (m) {
          const pid = Number(m[1]);
          if (pid > 0) return pid;
        }
      }
      return null;
    }
    const out = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8', timeout: 3000 });
    const pid = Number(out.trim().split(/\s+/)[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function processCmdline(pid) {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('powershell', [
        '-NoProfile', '-NonInteractive', '-Command',
        `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`,
      ], { encoding: 'utf8', timeout: 4000, windowsHide: true });
      return out.trim();
    }
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000 }).trim();
  } catch {
    return '';
  }
}

function isSessionMindPid(pid) {
  if (!pid || !pidAlive(pid)) return false;
  const cmd = processCmdline(pid);
  return /server\.js\b/i.test(cmd);
}

function requestGracefulShutdown() {
  return new Promise((resolve) => {
    const req = http.request(API_URL + 'api/shutdown', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Mind': '1', 'Content-Length': 2 },
    }, (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on('error', () => resolve(false));
    req.setTimeout(1200, () => { req.destroy(); resolve(false); });
    req.end('{}');
  });
}

function forceKillTree(pid) {
  if (!pid || !pidAlive(pid)) return;
  if (process.platform === 'win32') {
    try { execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', timeout: 4000, windowsHide: true }); return; } catch { /* fallback */ }
  }
  try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
}

function getHealth() {
  return new Promise((resolve) => {
    const req = http.get(API_URL + 'api/health', (res) => {
      let s = '';
      res.on('data', c => s += c);
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(null);
        try { resolve(JSON.parse(s)); } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.setTimeout(1500, () => { req.destroy(); resolve(null); });
  });
}

function pingGroups() {
  return new Promise((resolve) => {
    const req = http.get(API_URL + 'api/groups', (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on('error', () => resolve(false));
    req.setTimeout(2000, () => { req.destroy(); resolve(false); });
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

async function stopRunning(pid, { graceful = true } = {}) {
  if (!pid) return false;
  if (graceful) {
    await requestGracefulShutdown();
    for (let i = 0; i < 8; i++) {
      if (!pidAlive(pid) && !findListeningPid(PORT)) return true;
      await new Promise(r => setTimeout(r, 150));
    }
  }
  if (pidAlive(pid)) {
    if (process.platform === 'win32') forceKillTree(pid);
    else { try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ } }
  }
  for (let i = 0; i < 20; i++) {
    if (!pidAlive(pid) && !findListeningPid(PORT)) return true;
    await new Promise(r => setTimeout(r, 150));
  }
  if (pidAlive(pid)) {
    forceKillTree(pid);
    for (let i = 0; i < 10; i++) {
      if (!pidAlive(pid) && !findListeningPid(PORT)) return true;
      await new Promise(r => setTimeout(r, 150));
    }
  }
  return !pidAlive(pid) && !findListeningPid(PORT);
}

function installWindowsShortcuts() {
  if (process.platform !== 'win32') {
    console.error('--install-shortcut 目前僅支援 Windows。');
    process.exit(1);
  }
  const vbsPath = path.join(__dirname, 'scripts', 'launch-silent.vbs');
  const launchPath = path.join(__dirname, 'launch.js');
  const iconPath = path.join(__dirname, 'assets', 'session-mind.ico');
  const extra = PORT !== 4317 ? ` --port ${PORT}` : '';
  const args = `//B //Nologo "${vbsPath}" "${process.execPath}" "${launchPath}"${extra}`;
  const psScript = [
    '$wsh = New-Object -ComObject WScript.Shell',
    '$desk = [Environment]::GetFolderPath("Desktop"); if (-not $desk) { $desk = Join-Path $env:USERPROFILE "Desktop" }',
    '$prog = [Environment]::GetFolderPath("Programs"); if (-not $prog) { $prog = Join-Path $env:APPDATA "Microsoft\\Windows\\Start Menu\\Programs" }',
    '$targets = @((Join-Path $desk "Session Mind.lnk"), (Join-Path $prog "Session Mind.lnk"))',
    'foreach ($lnk in $targets) {',
    '  $dir = Split-Path -Parent $lnk',
    '  if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }',
    '  $s = $wsh.CreateShortcut($lnk)',
    '  $s.TargetPath = "$env:SystemRoot\\System32\\wscript.exe"',
    '  $s.Arguments = $env:SMIND_LNK_ARGS',
    '  $s.WorkingDirectory = $env:SMIND_CWD',
    '  if (Test-Path $env:SMIND_ICON) { $s.IconLocation = "$env:SMIND_ICON,0" }',
    '  $s.Description = "Session Mind"',
    '  $s.Save()',
    '  Write-Output $lnk',
    '}',
  ].join('\n');
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    encoding: 'utf8',
    timeout: 8000,
    windowsHide: true,
    env: { ...process.env, SMIND_LNK_ARGS: args, SMIND_CWD: __dirname, SMIND_ICON: iconPath },
  });
  const created = out.trim().split(/\r?\n/).filter(Boolean);
  console.log('已建立無黑窗啟動捷徑：');
  for (const p of created) console.log(`  - ${p}`);
  console.log('提示：可直接雙擊桌面圖示、按 Win 鍵搜尋「Session Mind」，或對捷徑按右鍵「釘選到工作列」。');
}

function uninstallWindowsShortcuts() {
  if (process.platform !== 'win32') {
    console.error('--uninstall-shortcut 目前僅支援 Windows。');
    process.exit(1);
  }
  const psScript = [
    '$desk = [Environment]::GetFolderPath("Desktop"); if (-not $desk) { $desk = Join-Path $env:USERPROFILE "Desktop" }',
    '$prog = [Environment]::GetFolderPath("Programs"); if (-not $prog) { $prog = Join-Path $env:APPDATA "Microsoft\\Windows\\Start Menu\\Programs" }',
    '$targets = @((Join-Path $desk "Session Mind.lnk"), (Join-Path $prog "Session Mind.lnk"))',
    'foreach ($lnk in $targets) {',
    '  if (Test-Path $lnk) { Remove-Item -Force $lnk; Write-Output $lnk }',
    '}',
  ].join('\n');
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    encoding: 'utf8',
    timeout: 8000,
    windowsHide: true,
  });
  const removed = out.trim().split(/\r?\n/).filter(Boolean);
  if (!removed.length) {
    console.log('未找到已建立的 Session Mind 捷徑。');
  } else {
    console.log('已移除捷徑：');
    for (const p of removed) console.log(`  - ${p}`);
  }
}

(async () => {
  if (OPTS.installShortcut) { installWindowsShortcuts(); return; }
  if (OPTS.uninstallShortcut) { uninstallWindowsShortcuts(); return; }

  const wantBuild = codeStamp();
  let h = await getHealth();

  if (OPTS.status) {
    if (h) {
      const outdated = h.build !== wantBuild ? '（偵測到程式碼有更新，建議執行 session-mind --restart）' : '';
      console.log(`執行中：${URL}（PID ${h.pid}）${outdated}`);
      console.log(`紀錄檔：${LOG_FILE}`);
    } else if (await pingGroups()) {
      console.log(`執行中：${URL}（舊版伺服器）`);
    } else {
      const stuckPid = findListeningPid(PORT);
      if (stuckPid && isSessionMindPid(stuckPid)) {
        console.log(`警告：port ${PORT} 存在無回應的 Session Mind 程序（PID ${stuckPid}），請執行 session-mind --restart 或 --stop 清理。`);
      } else if (stuckPid) {
        console.log(`port ${PORT} 正被其他程序（PID ${stuckPid}）占用，請改用 session-mind --port 4320。`);
      } else {
        console.log(`未啟動（預設連接埠 ${PORT}）`);
      }
    }
    return;
  }

  if (OPTS.stop) {
    if (h) {
      const ok = await stopRunning(h.pid, { graceful: true });
      console.log(ok ? `已停止 Session Mind（PID ${h.pid}，port ${PORT}）` : `無法確認 PID ${h.pid} 是否已結束，請手動檢查。`);
      return;
    }
    const stuckPid = findListeningPid(PORT) || readPidFile();
    if (stuckPid && isSessionMindPid(stuckPid)) {
      const ok = await stopRunning(stuckPid, { graceful: false });
      console.log(ok ? `已強制停止無回應的 Session Mind（PID ${stuckPid}，port ${PORT}）` : `無法停止 PID ${stuckPid}，請手動結束該程序。`);
      return;
    }
    if (stuckPid) {
      console.log(`port ${PORT} 正被其他程序（PID ${stuckPid}）占用，未自動中止。`);
      return;
    }
    console.log(await pingGroups()
      ? `port ${PORT} 正在執行舊版伺服器，無法自動取得 PID，請手動結束該程序。`
      : `Session Mind 目前未在 port ${PORT} 執行。`);
    return;
  }

  if (h && (OPTS.restart || h.build !== wantBuild)) {
    await stopRunning(h.pid, { graceful: true });
    h = null;
  }

  if (!h) {
    const occupant = findListeningPid(PORT);
    if (occupant && isSessionMindPid(occupant)) {
      console.log(`偵測到 port ${PORT} 上有無回應的 Session Mind 程序（PID ${occupant}），正在自動清理…`);
      await stopRunning(occupant, { graceful: false });
    } else if (occupant) {
      console.error(`錯誤：port ${PORT} 正被其他程序（PID ${occupant}）占用，無法啟動。`);
      console.error(`請關閉該程序，或改用其他連接埠（例如 session-mind --port 4320）。`);
      process.exit(1);
    }
  }

  if (!h && !(await pingGroups())) {
    const logFd = openServerLog();
    const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
      cwd: __dirname,
      detached: true,
      stdio: logFd !== null ? ['ignore', logFd, logFd] : 'ignore',
      windowsHide: true,
      env: { ...process.env, PORT: String(PORT) },
    });
    child.unref();
    if (logFd !== null) { try { fs.closeSync(logFd); } catch { /* ignore */ } }
    for (let i = 0; i < 40; i++) {
      h = await getHealth();
      if (h) break;
      await new Promise(r => setTimeout(r, 200));
    }
    if (!h) {
      console.error(`錯誤：背景伺服器未能於 port ${PORT} 正常啟動。`);
      const recent = tailServerLog();
      if (recent) console.error(`\n最近紀錄（${LOG_FILE}）：\n${recent}\n`);
      console.error('可改執行 npm start 觀察前景輸出以排查問題。');
      process.exit(1);
    }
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
