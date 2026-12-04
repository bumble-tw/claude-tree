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

## 尚未做（之後版本）

- subagent 支線（`<session>/subagents/*.jsonl`）
- 大綱檢視、搜尋節點
- 點節點後透過 `wezterm cli send-text` 回到終端機操作
