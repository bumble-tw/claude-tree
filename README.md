# Claude Tree

把 **Claude Code** 與 **Antigravity CLI (`agy`)** 的 session 對話投射成樹狀圖（概念類似 Nodea Tree），並在下方直接內嵌真實終端機（`xterm.js` + `node-pty`）執行原生互動式 `claude` 或 `agy` CLI。

主角是**樹狀圖與節點**；所有對話輸入、`/` 指令、模型／effort 切換、權限確認、貼圖與排隊全部交給原生 CLI，不需要手動維護一套自製輸入框，也不需要使用者額外安裝 WezTerm。

## 使用

```bash
cd claude-tree
npm install     # 第一次（含 node-pty 與 xterm.js）
npm run app     # 背景啟動伺服器，並用 Chrome / Edge app 模式開獨立視窗（Windows / macOS / Linux）
# 或
npm start       # 只啟動伺服器，自己開 http://localhost:4317
```

啟動時會開啟最近更新的對話群組。有新回合時樹會自動捲過去；手動拖曳或縮放後暫停跟隨，按 `⌖` 或開啟終端機後恢復。左側清單、右側內容面板、下方終端機面板都可以拖拉邊緣調整大小（雙擊恢復預設）。

## 主要功能

| 功能 | 說明 |
|---|---|
| 雙來源清單與篩選 | 同時讀取 Claude Code（`~/.claude/projects/`）與 Antigravity CLI（`~/.gemini/antigravity-cli/brain/`），左側可切換篩選 **全部 / Claude / agy**。 |
| 樹狀圖與分支 | 即時監看 `.jsonl` / `transcript.jsonl`，以提問為節點繪製對話樹。Claude 同根分岔出的多個 session 自動合併成一棵樹（標註 `S1`、`S2`）。 |
| 點節點看內容 | 右側面板以 Markdown（marked + DOMPurify）渲染完整回覆、可展開每個工具呼叫的輸入與結果，並支援顯示附加圖片。 |
| 節點標註 | 在右側面板替節點命名（🏷）、加 tags、寫備註，自動儲存在 `~/.claude-tree/annotations.json`；上方 Tag 選單可篩選突顯（Claude 與 agy 皆適用）。 |
| 內嵌終端機（▶ 接續） | 懸停葉節點按 **▶ 接續**（或按終端機列上的 **▶ 接續最新**），直接在下方開分頁執行 `claude --resume <id>` 或 `agy --resume <id>`。若該分頁已開著會直接切過去，不會重複開啟。 |
| ⑂ 新分支（Claude） | 在 Claude 任一歷史或最新節點按 **⑂ 新分支**，後端把「根 → 該節點」複製成新的 `.jsonl`（原檔不動），立即在下方終端機開啟新分頁接續對話。 |
| ＋ 新對話 | 可選擇啟動 **Claude Code** 或 **Antigravity (agy)**，選好工作目錄後直接在下方終端機啟動；送出第一則提問後，樹狀圖會自動切換過去並即時繪製。 |
| 外部終端機防衝突 | 若某個 Claude session 正在外部終端機（WezTerm、VS Code 等）開著，節點上會標 `🖥 外部`，從 Claude Tree 接續時會自動先分岔，避免兩個程序同時寫入同一檔案。 |

## 環境變數

| 變數 | 預設 |
|---|---|
| `PORT` | `4317` |
| `CLAUDE_PROJECTS_DIR` | `~/.claude/projects` |
| `AGY_DATA_DIR` | `~/.gemini/antigravity-cli` |
| `CLAUDE_BIN` | 自動搜尋 PATH 與常見安裝路徑的 `claude` |
| `AGY_BIN` | 自動搜尋 PATH 與常見安裝路徑的 `agy` |

## 測試資料

`test/fixture/` 有一份含分支的假 session：

```bash
CLAUDE_PROJECTS_DIR="$PWD/test/fixture" PORT=4399 npm start
```

## 安全與跨平台說明

- 會啟動終端機或修改標註的 API 與 WebSocket 連線皆嚴格驗證本機 `Host` 與 `Origin`（以及自訂標頭），防止其他網頁跨站呼叫。
- 伺服器若從某個 Claude Code 程序裡啟動，建立 PTY 子程序時會清掉繼承的 `CLAUDE_CODE_*` 標記，確保對話紀錄正常寫入。
- macOS 上 `node-pty` 預編譯 `spawn-helper` 若缺少執行權限，啟動時會自動補上 `+x`。
