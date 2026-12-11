# 技能（Skill）整合設計

> 狀態：第一階段實作中 · 最後更新 2026-12-11

## 目的

使用過程中常遇到「這次 AI 做得很好，下次還想要同樣效果」的情境，例如：

- 「幫我寫成 HTML，讓我可以用複製的方式貼在 Outlook 上」：產出的樣式值得保留。
- 「依 GitHub 上 12/1–12/11 我負責的 PR 做進度報告」：它只摘要進度、不深入分析 PR 細節的**做法**值得保留。

Session Mind 不另外做一套知識庫，而是直接使用 **Claude Code 的 Skill 標準格式**（`SKILL.md`），在畫布上提供「拖拉套用」與（之後的）「從節點建立」的介面。

## 原則

1. **不影響 CLI 原本的行為**：Session Mind 只讀取 skill，不修改既有 skill 的 frontmatter；Claude 依 description 自動判斷的機制照常運作。
2. **手動指定優先於自動猜測**：拖拉 skill 到節點時由使用者明確指定，降低 skill 數量增加後的誤觸發問題。
3. **沿用既有操作方式**：與「結論／AI 摘要 → 拉 Path → 節點」完全一致：
   - 結論、摘要 ＝ 帶過去的**脈絡**
   - 技能 ＝ 要套用的**做法**
4. **貼上但不送出**：與摘要載入相同，貼進終端機輸入列後由使用者補充需求再送出。

## 已確認的平台行為

| | Claude Code | Antigravity（agy） |
|---|---|---|
| 格式 | `skills/<name>/SKILL.md`，frontmatter 有 `name`、`description`，可附檔 | 相同 |
| 個人 skill 位置 | `~/.claude/skills/` | `~/.gemini/config/`，可用 `skills.json` 指向其他目錄 |
| 手動呼叫 | `/name`，**僅在訊息開頭有效** | 文件未記載斜線呼叫 |
| 多個 skill | `/a /b 文字`：最多 6 個，後面的文字同時作為兩者的 `$ARGUMENTS` | 未記載 |
| 中斷連續載入 | `context: fork` 的 skill（例如 `/code-review`）會讓後面的斜線指令失效 | — |
| 只允許手動呼叫 | `disable-model-invocation: true` | — |
| 只允許 Claude 呼叫 | `user-invocable: false`（不能用斜線呼叫） | — |

來源：<https://code.claude.com/docs/en/skills>，以及 agy 內建的 `agy-customizations` skill 文件。

## 互動設計

```
頂部抽屜 ［結論｜技能］ ← 頁籤切換，共用同一個輪播
              │  技能頁籤預設只列出個人 skill（~/.claude/skills）
              │  專案 skill 使用者習慣直接打指令，預設不列出（之後可在設定打開）
              ▼
   從技能卡的連結埠拉 Path 到對話節點（可以拖多個，拖曳順序＝套用順序）
              │
              ▼  在該節點按「接續」或「新分支」時，貼進輸入列（不自動送出）
   Claude 節點：「/pr-report /outlook-html 」＋已載入的摘要或結論
   agy 節點：見下方三層處理
```

- 節點上顯示**技能徽章**（與摘要載入的徽章使用不同圖示與顏色），一眼分辨「帶了脈絡」還是「帶了做法」。
- 右側詳情顯示「已套用的技能」清單，可以個別解除。

### Claude：組合規則

- 所有 skill 一律排在最前面，因為只有訊息開頭連續的斜線指令才會生效。
- `context: fork` 的 skill 排到最後；有兩個以上時提醒使用者，因為只有第一個會生效。
- 超過 6 個時拒絕並提示。
- `user-invocable: false` 的 skill 不能用斜線呼叫，所以不列在技能頁籤中。

### agy：三層處理

| 情況 | 貼上的內容 |
|---|---|
| ① 已經透過 `skills.json` 連結 `~/.claude/skills`（第三階段） | 用名稱點名：「請使用 skill：a、b。」 |
| ② 未連結（第一階段的預設） | 嵌入 SKILL.md 本文，每個 skill 用分隔標記包起來，並補上「依序套用，輸出格式以最後一個為準」 |
| ③ skill 有附件（例如 `template.html`） | 第 ② 種讀不到附件，提示使用者先完成連結 |

## 資料

- skill 本身：檔案系統上的 `SKILL.md`，Session Mind 只讀取。
- 套用關係：存在目標節點的標註中（`~/.session-mind/annotations.json`）

  ```json
  { "nodes": { "<uuid>": { "skills": ["pr-report", "outlook-html"] } } }
  ```

  陣列順序就是套用順序，最多 6 個。skill 被刪除或改名時，徽章會顯示為「找不到」，但不會自動清除，以免誤刪。

## 分期

| 階段 | 內容 |
|---|---|
| **一** | 抽屜加上「技能」頁籤、列出個人 skill、拖到節點、節點徽章、詳情面板清單、接續時貼上（Claude 用斜線指令；agy 用第 ② 種嵌入） |
| **二** | 從節點「存成技能」：AI 從整條支線（包含使用者中途的糾正）整理出 SKILL.md 與樣本檔，使用者確認後寫入 |
| **三** | agy 一鍵連結（第 ① 種，需使用者同意修改 `~/.gemini/config/skills.json`）、使用紀錄徽章（從對話紀錄偵測 skill 被呼叫）、從新節點更新 skill |

## 暫不處理

- skill 參數的填寫表單：目前只貼上 `/name `，參數由使用者在終端機輸入。
- 每個 skill 各自帶不同參數：Claude Code 文件中沒有這種用法。
