# Claude Tree

把 Claude Code 的 session 對話畫成分支樹（概念類似 Nodea Tree），並可直接在介面上從任一節點接續對話。

## 使用

```bash
cd ~/projects/claude-tree
npm install     # 第一次
npm run app     # 背景啟動伺服器，並用 Edge app 模式開獨立視窗
# 或
npm start       # 只啟動伺服器，自己開 http://localhost:4317
```

啟動時會開啟最近更新的對話群組，之後切換對話只看你在左側點的那個。有新回合時樹會自動捲過去；手動拖曳或縮放後就暫停跟隨，按 ⌖ 或送出訊息後恢復。左側清單和右側內容面板都可以拖拉邊緣調整寬度（雙擊恢復預設）。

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

## 直接對話（v0.3）

Claude Tree 本身就是對話介面：送出訊息時在背景執行 `claude -p --resume <session>`，回覆由 Claude Code 照常寫進 session 檔，樹會即時更新。終端機裡的互動式 session 一樣會同步顯示。

| 功能 | 說明 |
|---|---|
| 輸入框 | 預設「接續最新」：接在目前分支最新的回合之後。 |
| 點節點 | 底部輸入框改成「從這裡接續」，並在右側顯示內容。 |
| 節點上的 ⑂ 新分支 | 在樹上該節點下方出現草稿卡，直接輸入問題送出，就從這裡長出新分支。 |
| 節點上的 ✎ 重問 | 在原提問旁開草稿卡並帶入原文字，修改後送出。 |
| 分岔規則 | 接續點剛好是某個 session 的最新位置就直接接續；否則自動把「根 → 該回合」複製成新的 session 檔再接續（原檔不動）。 |
| ＋ 新對話 | 左側清單最上面多一列「新對話」，中間換成空白畫板和起始卡片：填工作目錄（可從最近用過的目錄挑）和第一個問題，Enter 開始、Esc 取消回到原本的對話。模型、effort、權限用下方輸入區的設定。對話建立後自動切換過去。 |
| 停止 | 結束執行中的 claude（連同它啟動的子程序）。 |
| 模型、effort、權限 | 模型與 effort（low～max，對應 `--model`、`--effort`）留空＝沿用 Claude Code 設定。介面上無法逐一核准工具，所以要先選權限模式（預設 `auto`）。被擋下的工具會顯示在狀態列。三者都記在瀏覽器裡。 |
| 貼上長文字、圖片 | 和 Claude Code 一樣：超過 10 行或 800 字的文字會變成 `[Pasted text #1 +42 lines]`，貼上或拖進來的圖片變成 `[Image #2]`，輸入框上方列出附件（可按 ✕ 移除）。送出時文字換回原文，圖片以 `--input-format stream-json` 一起送給 claude。有圖片的提問在節點上顯示 🖼，詳細內容可看到圖片。 |
| 查詢類指令 | `/usage`、`/context`、`/cost`、`/help` 等只看資訊的指令（選單上標「查詢」）不會寫進對話：用 `--resume --fork-session --no-session-persistence` 在不存檔的分身裡執行，結果顯示在輸入框上方的浮動視窗（Esc 或點外面關閉）。舊紀錄裡的這類指令也不會在樹上顯示成節點。 |
| 節點標註 | 點節點後，右側面板最上方可以替節點取標題、加 tags（Enter 或逗號新增）、寫備註，打字後自動儲存。有標題的節點在樹上顯示標題（🏷），原提問移到滑鼠提示；tags 和 📝 顯示在卡片底部。上方的「Tag」選單可以突顯有某個 tag 的節點。資料存在 `~/.claude-tree/annotations.json`，以節點 uuid 為 key，所以分岔出來的 session 共用同一份標註。 |
| 防止誤開分支 | 同一段內容 10 秒內重複送出會被擋下（連按 Enter）；某條分支正在回覆時，從輸入框送出的訊息會排隊（像 Claude Code CLI），回合結束後合併成一則自動送出；排隊中的訊息以藍色虛線卡片畫在執行中節點的下方，按 ✕ 可取消，按「停止」則把它們放回輸入框。要另開分支請用節點上的「⑂ 新分支」。若 session 正在 WezTerm、VS Code 等其他 Claude Code 程序中開著（讀取 `~/.claude/sessions/<pid>.json` 判斷），從 app 送出會自動分岔成新的 session，不會兩邊同時寫入同一個檔案；這類 session 在節點上標「🖥 終端機」。 |

### 「/」指令

在輸入框開頭輸入 `/` 會列出可用的指令：你自己的 skill（標「我的」）、其他 skill，最後是內建指令。方向鍵選擇，Enter 或 Tab 帶入，Esc 關閉。

- 清單以 Claude Code 啟動時回報的為準。每次從介面送出訊息都會更新快取（`~/.claude-tree/commands-cache.json`），所以新安裝的 skill 要送出一次才會出現。
- 說明文字取自 `SKILL.md` 與 `commands/*.md`。
- 只能在終端機用的互動式指令（`/clear`、`/model`、`/rewind`…）不會列出。
- 指令的輸出（例如 `/context`）會顯示在該節點的內容裡。

### Markdown

右側內容用 marked（GFM：表格、清單、程式碼區塊）轉換，並經 DOMPurify 消毒；連結一律開新視窗。函式庫從本機 `node_modules` 提供，第一次使用前要先 `npm install`。

### Session 群組

分岔出來的 session 檔保留原本紀錄的 uuid，所以「第一個使用者訊息 uuid 相同」的 session 會合併成一個群組、畫成同一棵樹。節點上的 `S1`、`S2` 標籤表示哪個 session 停在那裡。

注意：

- 如果同一個 session 還開在終端機裡，又從介面接續它，兩邊的新訊息會在樹上變成兩條分支（不會互相覆蓋）。
- 會執行 claude 的 API 只接受本機介面的請求（檢查 Host、Origin 與自訂標頭），防止其他網頁跨站呼叫。
- 伺服器若是從某個 Claude Code 裡啟動的，啟動子程序時會清掉繼承來的 `CLAUDE_CODE_*` 變數，否則不會存對話紀錄。

## 尚未做（之後版本）

- subagent 支線（`<session>/subagents/*.jsonl`）
- 大綱檢視、搜尋節點
