# Session Mind

把 **Claude Code** 與 **Antigravity CLI (`agy`)** 的 session 對話投射成**心智圖與分支樹**，並在下方直接內嵌真實終端機（`xterm.js` + `node-pty`）執行原生互動式 `claude` 或 `agy` CLI。

主角是**心智圖與節點**；所有對話輸入、`/` 指令、模型／effort 切換、權限確認、貼圖與排隊全部交給原生 CLI，不需要手動維護一套自製輸入框，也不需要使用者額外安裝 WezTerm。

## 使用

```bash
npm install     # 第一次（含 node-pty 與 xterm.js）
npm link        # 註冊全域指令 session-mind（短別名 smind，亦相容 claude-tree）
```

註冊後可在**任何目錄**直接執行：

```bash
session-mind               # 背景啟動伺服器（程式更新會自動重啟）並開獨立視窗（亦可用 smind）
session-mind --status      # 查看執行狀態與 PID
session-mind --restart     # 強制重啟背景伺服器
session-mind --stop        # 關閉背景伺服器
session-mind --port 4320   # 指定連接埠
session-mind --no-open          # 只確保背景伺服器啟動，不開視窗
session-mind --install-shortcut # 建立 Windows 桌面與開始功能表無黑窗捷徑（可釘選工作列）
session-mind --uninstall-shortcut # 移除已建立的 Windows 捷徑
```

不註冊全域指令時，也可在專案目錄執行 `npm run app` 或 `npm start`（開 http://localhost:4317 ）。

啟動時會開啟最近更新的對話群組。有新回合時畫布會自動跟隨；手動拖曳或縮放後暫停跟隨，按定位鈕或開啟終端機後恢復。左側清單、右側內容面板、下方終端機面板都可以拖拉邊緣調整大小（雙擊恢復預設），窄螢幕下會自動收合為側邊抽屜。

## 主要功能

| 功能 | 說明 |
|---|---|
| 雙來源清單與原生改名 | 同時讀取 Claude Code（`~/.claude/projects/`）與 Antigravity CLI（`~/.gemini/antigravity-cli/brain/`），左側極簡顯示標題、支援篩選 **全部 / Claude / agy**，並可雙擊或點編輯鈕原生修改 session 標題。 |
| 心智圖與樹狀雙模式 | 即時監看 `.jsonl` / `transcript.jsonl`，預設以橫向心智圖（多分支語意色帶＋子樹摺疊）呈現，並可一鍵切換直向樹狀圖。Claude 同根分岔出的多個 session 自動合併成一張圖。 |
| Archify 說明圖支線 | 自動偵測 Claude Code 與 `agy` 對話中以 Archify 產出或更新的獨立 `.html` 說明圖，在對應回合旁長出含 SVG 縮圖與類型標籤的心智圖支線節點；點擊可於右側面板或全螢幕彈窗直接操作完整互動圖表，亦支援標註與新分頁開啟。 |
| 點節點看內容 | 右側面板以 Markdown（marked + DOMPurify）渲染完整回覆、可展開每個工具呼叫的輸入與結果，並支援顯示附加圖片。 |
| 節點標註 | 在右側面板替節點命名、加 tags、寫備註，自動儲存在 `~/.session-mind/annotations.json`（相容舊 `~/.claude-tree/annotations.json`）；上方 Tag 選單可篩選突顯（Claude 與 agy 皆適用）。 |
| 內嵌終端機（接續） | 懸停葉節點按 **接續**，直接在下方開分頁執行 `claude --resume <id>` 或 `agy --resume <id>`。若該分頁已開著會直接切過去，不會重複開啟。 |
| 新分支（Claude） | 在 Claude 任一歷史或最新節點按 **新分支**，後端把「根 → 該節點」複製成新的 `.jsonl`（原檔不動），立即在下方終端機開啟新分頁接續對話。 |
| 新對話 | 可選擇啟動 **Claude Code**、**Antigravity (agy)** 或 **單純 CLI**（一般系統終端機），選好工作目錄後直接在下方終端機啟動；無論直接啟動或於 CLI 內手動執行 `claude` / `agy`，送出第一則提問後心智圖都會自動切換並即時繪製。 |
| 外部終端機防衝突 | 若某個 Claude session 正在外部終端機（WezTerm、VS Code 等）開著，從 Session Mind 接續時會自動先分岔，避免兩個程序同時寫入同一檔案。 |

## 環境變數

| 變數 | 預設 |
|---|---|
| `PORT` | `4317` |
| `CLAUDE_PROJECTS_DIR` | `~/.claude/projects` |
| `AGY_DATA_DIR` | `~/.gemini/antigravity-cli` |
| `CLAUDE_BIN` | 自動搜尋 PATH 與常見安裝路徑的 `claude` |
| `AGY_BIN` | 自動搜尋 PATH 與常見安裝路徑的 `agy` |
| `SHELL_BIN` | 單純 CLI 使用的系統 Shell（Windows 預設 PowerShell / `COMSPEC`，macOS/Linux 預設 `$SHELL`） |
| `CLAUDE_WSL` | Windows 預設自動掃描 WSL 發行版內的 Claude / agy 對話紀錄；設為 `0` 可關閉 |

## 測試資料

`test/fixture/` 有一份含分支的假 session：

```bash
CLAUDE_PROJECTS_DIR="$PWD/test/fixture" PORT=4399 npm start
```

## 安全與跨平台說明

- 會啟動終端機或修改標註的 API 與 WebSocket 連線皆嚴格驗證本機 `Host` 與 `Origin`（以及自訂標頭），防止其他網頁跨站呼叫。
- 伺服器若從某個 Claude Code 程序裡啟動，建立 PTY 子程序時會清掉繼承的 `CLAUDE_CODE_*` 標記，確保對話紀錄正常寫入。
- macOS 上 `node-pty` 預編譯 `spawn-helper` 若缺少執行權限，啟動時會自動補上 `+x`。
