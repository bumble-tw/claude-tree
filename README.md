# Claude Tree

把 Claude Code 的 session 對話「投射」成分支樹，概念類似 Nodea Tree。只讀取、不修改任何紀錄，會即時更新。

## 使用

```bash
cd ~/projects/claude-tree
npm run app     # 背景啟動伺服器，並用 Edge app 模式開獨立視窗
# 或
npm start       # 只啟動伺服器，自己開 http://localhost:4317
```

預設勾選「跟隨最新 session」，會自動投射最近有更新的對話，也就是你正在 WezTerm 裡用的那個。

## 原理

- 資料來源：`~/.claude/projects/<專案>/<session>.jsonl`，每行一筆紀錄，用 `uuid` / `parentUuid` 串成樹。
- 平行工具呼叫會造成假分岔，所以改以「你輸入的提問」為節點重建邏輯樹：
  提問的父節點 = 原始鏈上最近的上一個提問。
- 用 Esc Esc 或 `/rewind` 回到舊訊息重問，就會在同一個父節點下長出新分支。
- 目前分支 = 檔案中最後一筆紀錄往上回溯的路徑（橘色），正在進行的回合有閃爍圓點。
- 自動壓縮點（compact）會以虛線節點表示。

## 環境變數

| 變數 | 預設 |
|---|---|
| `PORT` | `4317` |
| `CLAUDE_PROJECTS_DIR` | `~/.claude/projects` |

## 測試資料

`test/fixture/` 有一份含分支的假 session：

```bash
CLAUDE_PROJECTS_DIR="$PWD/test/fixture" PORT=4399 npm start
```

## 操作終端機（v0.2）

需要 WezTerm（用 `wezterm cli`）。底部「送到 WezTerm 分頁」會依分頁標題自動對應 session，對不到可手動選。

| 功能 | 做法 |
|---|---|
| 輸入框 | `wezterm cli send-text` 把文字打進分頁再按 Enter。多行用括號貼上，不會提早送出。 |
| ↶ 從這裡接續（原分頁） | 自動操作 Esc Esc 回溯選單，回到「下一個提問」之前（只還原對話，不動程式碼），並清空輸入框。 |
| ✎ 重問此提問（原分頁） | 回到這個提問之前，原文字放回終端機輸入框讓你修改。 |
| ⑂ 分岔到新分頁 | 把「根 → 該回合」的紀錄複製成新 session 檔（原檔不動），在 WezTerm 新分頁執行 `claude --resume <新 id>`。任何節點都可以。 |

注意：

- 回溯只能選目前分支上的節點，這是 Claude Code 選單本身的限制；其他分支請用分岔。
- Claude 正在執行時（畫面有 `esc to interrupt`）不會回溯，避免誤中斷。
- 回溯過程約數秒，期間不要操作那個終端機分頁。
- 在家目錄等未信任的資料夾分岔，新分頁會先問是否信任資料夾，請自己確認。
- 會操作終端機的 API 只接受本機介面的請求（檢查 Host、Origin 與自訂標頭），防止其他網頁跨站呼叫。

## 尚未做（之後版本）

- subagent 支線（`<session>/subagents/*.jsonl`）
- 大綱檢視、搜尋節點
