# Session Mind

把 **Claude Code** 與 **Antigravity CLI (`agy`)** 的對話紀錄即時投射成**互動心智圖與分支樹**，並在下方直接內嵌真實終端機（`xterm.js` + `node-pty`）執行原生互動式 CLI。

主角是**心智圖、節點與知識收斂流程**；所有對話輸入、`/` 指令、模型／effort 切換、權限確認、貼圖與排隊全權交給原生 CLI，不需維護自製輸入框，也不需額外安裝外部終端機。

![Session Mind 主畫面：心智圖分支、右側節點詳情與下方內嵌終端機](docs/images/01-hero-mindmap.png)

---

## 核心特色一覽

- **雙引擎原生整合**：同時監看 **Claude Code** 與 **Antigravity CLI (`agy`)**，Windows 上亦自動掃描 WSL 內的對話紀錄。
- **非線性思考視覺化**：同根分岔出的多個 Claude session 自動合併成一張心智圖，支援多分支語意色帶、子樹摺疊、子代理（Subagent）支線與直向樹狀圖切換。
- **跨節點暫存記憶與定案總結**：邊討論邊用 AI 擷取或反白收錄各節點結論，最後一鍵彙整成畫布「定案總結卡」並直接貼入終端機接續實作。
- **自動掛載產出物支線**：自動偵測對話產出的 **Archify 互動架構圖**、**Markdown 文件**與 **HTML 信件草稿**，另可針對單一回合生成結構化 **AI 摘要圖卡**。
- **內嵌真實終端機**：一鍵在任一節點**接續**或**開新分支（Fork）**，並支援自動防衝突保護，避免與外部終端機同時寫入同一檔案。
- **零侵入持久化**：所有節點標註、AI 摘要與暫存記憶皆儲存在 `~/.session-mind/`，絕不汙染原始對話紀錄。

---

## 安裝與啟動

### 環境需求

- **Node.js 18+**（建議 LTS 版本）
- 已安裝 **Claude Code CLI (`claude`)** 或 **Antigravity CLI (`agy`)** 其中之一（亦可單獨以「單純 CLI」模式使用）
- 支援 **Windows**（含 WSL 自動偵測）、**macOS** 與 **Linux**

### 1. 下載並安裝依賴

```bash
git clone https://github.com/bumble-tw/claude-tree.git
cd claude-tree
npm install     # 安裝 node-pty、xterm.js 等相依套件
```

### 2. 註冊全域指令（推薦）

```bash
npm link        # 註冊全域指令 session-mind（短別名 smind，亦相容 claude-tree）
```

註冊完成後，在**任何目錄**直接輸入 `session-mind` 或 `smind` 即可啟動：

```bash
session-mind                        # 背景啟動伺服器（程式更新會自動重啟）並以獨立視窗開啟
session-mind --status               # 查看背景伺服器狀態、PID 與網址
session-mind --restart              # 強制重啟背景伺服器
session-mind --stop                 # 關閉背景伺服器
session-mind --port 4320            # 指定監聽連接埠（預設 4317）
session-mind --no-open              # 只確保背景伺服器在背景啟動，不開視窗
session-mind --install-shortcut     # 建立 Windows 桌面與開始功能表無黑窗捷徑（可釘選工作列）
session-mind --uninstall-shortcut   # 移除已建立的 Windows 捷徑
```

> 不註冊全域指令時，也可在專案目錄直接執行 `npm run app`（開獨立視窗）或 `npm start`（於瀏覽器開啟 `http://localhost:4317`）。

---

## 功能圖文介紹

### 1. 心智圖 × 樹狀圖雙模式（淺色／深色自動切換）

即時監看 `.jsonl` / `transcript.jsonl`，預設以**橫向心智圖**呈現（多分支語意色帶＋點擊圓鈕摺疊子樹），工具列一鍵即可切換**直向樹狀圖**；介面跟隨系統自動切換淺色與深色暖調主題。

- 有新回合寫入時畫布會自動平移跟隨；手動拖曳或縮放後暫停跟隨，點右下角定位鈕（`⌖`）或開啟終端機即恢復。
- 左側清單、右側詳情面板與下方終端機皆可**拖拉邊緣調整大小**（雙擊恢復預設）；右側詳情支援**拉出成為浮動視窗**，終端機也支援**置底全寬展開**。
- 自動辨識 Claude Code 的 **Subagent（子代理）** 呼叫並長出專屬子分支節點，點開即可檢視子代理的完整工具執行過程。

![深色主題與直向樹狀圖模式](docs/images/05-dark-tree-mode.png)

---

### 2. 跨節點「暫存記憶區」與「最終定案總結卡」

討論複雜需求時，常常跨了三四個節點（甚至不同分支）才逐步修正出最終共識。**暫存記憶區（Working Memory）** 讓你邊聊邊累加、持續檢視進度，最後一次收網定案：

- **三種零阻力收錄方式**：
  1. **AI 一鍵擷取**：懸停畫布節點點 **`AI 暫存`**（或右側詳情頂部點 **`AI 擷取暫存`**），背景自動呼叫輕量無頭模型讀取本回合並參考既有條目，抽出新確立或修正的重點。
  2. **反白精準收錄**：在右側詳情面板反白任意文字，游標上方自動浮出 **`＋ 收入暫存`** 氣泡，免等待、零額外 token 直接收入。
  3. **順手快記**：在浮動記憶卡底部輸入框直接輸入一句結論按 Enter 新增。
- **畫布即時可視化**：已收錄節點自動亮出 **`M1`、`M2`、`M3`** 序號徽章；浮動卡支援拖曳位置、切換條目狀態（`暫定` → `定案` → `作廢`）、點擊文字就地編輯，開啟 **`脈絡線`** 更會在畫布繪製演進虛線串起來源節點。
- **AI 彙整總結 ＋ 一鍵貼入終端機**：累積完成後按 **`AI 彙整總結`**，AI 會依時間序以後面修正覆蓋前面草稿，在畫布長出翠綠色的 **定案總結卡**（滑過即顯示來源溯源線）；點擊 **`貼入終端機`** 會以 Bracketed Paste 安全注入下方終端機輸入列（**不自動按 Enter**），方便開新分支或新對話帶著精煉定案直接實作、省下大量重複探索 Token。

![跨節點暫存記憶區、脈絡線與最終定案總結卡](docs/images/02-working-memory-synthesis.png)

---

### 3. 單點 AI 摘要圖卡 × Markdown / HTML 文件支線

對話中產出的長篇回覆或交付檔案，不必在終端機捲軸裡反覆翻找：

- **AI 摘要圖卡**：懸停任一節點點 **`摘要`**，背景呼叫 `claude -p` / `agy -p` 濃縮該回合為 2～5 項帶圖示的精簡圖卡（自動判斷重點清單／步驟流程／方案對比版型），並支援在右側微調文字或指定自訂方向重新生成。
- **MD / HTML 產出自動掛載**：自動偵測對話中寫入的 `.md` 文件與 `.html` 信件草稿，在該回合旁長出預覽支線卡片；HTML 信件於右側沙盒即時渲染，提供一鍵 **`複製寄信用`**（複製富文本可直接貼進 Gmail / Outlook 寄出）。
- **一鍵收合保持清爽**：每張支線卡片右上角與頂部工具列 **`縮小卡片`** 皆支援單張或全域縮小為精簡單行膠囊，狀態會自動記憶。

![單點 AI 摘要圖卡與 Markdown / HTML 文件支線預覽](docs/images/03-ai-summary-artifacts.png)

---

### 4. Archify 互動說明圖支線

自動偵測 Claude Code 與 `agy` 對話中透過 Archify 產出或更新的獨立 `.html` 說明圖（架構圖、流程圖、時序圖等）：

- 在對應對話回合旁自動長出含 **SVG 縮圖** 與類型標籤的紫色支線節點。
- 點擊即可在右側面板直接互動檢視，或按 **`全螢幕`** 開啟大型互動彈窗，支援重新載入最新檔案、複製路徑與瀏覽器新分頁開啟。

![Archify 說明圖支線與右側互動架構圖預覽](docs/images/04-archify-diagram.png)

---

### 5. 雙來源對話管理、節點標註與 JSON 匯出

左側清單整合所有歷史與進行中的對話，方便長期累積與快速回溯：

- **雙來源篩選與分組**：支援切換 **全部 / Claude / agy**、即時搜尋標題與目錄、切換 **時間分組** 或 **專案分組**，以及依狀態（進行中、已釘選、多分支、有標註、WSL）篩選。
- **整理與原生改名**：支援雙擊或點編輯鈕**原生改名**（同步寫回 session 紀錄）、單筆或**批次整理模式**一鍵釘選／封存舊對話。
- **節點標註與 Tag 篩選**：在右側為任意節點命名、加上 `#tags` 與撰寫 Markdown 備註（存於 `~/.session-mind/annotations.json`），上方 Tag 選單可一鍵篩選突顯目標節點。
- **完整樹狀 JSON 匯出**：工具列 **`匯出 JSON`** 可將整張分支樹無截斷匯出（各節點獨立保存、不重複前導對話，含標註、摘要與定案總結），方便串接 Obsidian 或其他知識庫工具。

![左側專案分組、批次整理與對話管理](docs/images/06-sidebar-organize.png)

---

### 6. 內嵌真實終端機：接續、開新分支與開啟新對話

所有互動直接透過下方 `xterm.js` + `node-pty` 真實終端機進行（支援 `Ctrl+Enter` / `Shift+Enter` 換行）：

- **接續對話**：懸停葉節點按 **`接續`**，直接開分頁執行 `claude --resume <id>` 或 `agy --resume <id>`；若該分頁已開著會自動切過去不重複開啟。
- **任意節點開新分支（Claude）**：在任一歷史節點按 **`新分支`**，後端將「根 → 該節點」非破壞性複製為新的 `.jsonl`（原對話完全不動），立刻在終端機接續探索另一條思路。
- **外部終端機防衝突**：偵測到該 Claude session 正在外部終端機（WezTerm、VS Code 等）開啟時，從 Session Mind 接續會自動先分岔，防止兩個程序同時寫入衝突。
- **開啟新對話**：按右上角 **`＋ 新對話`** 可選擇啟動 **Claude Code**、**Antigravity (agy)** 或 **單純 CLI**（系統 Shell），選定工作目錄送出第一則提問後畫布即自動切換並即時繪製。

![開啟新對話彈窗：支援 Claude Code、Antigravity (agy) 與單純 CLI](docs/images/07-new-dialog-dark.png)

---

## 環境變數

| 變數 | 預設 | 說明 |
|---|---|---|
| `PORT` | `4317` | 本機伺服器監聽連接埠 |
| `CLAUDE_PROJECTS_DIR` | `~/.claude/projects` | Claude Code 對話紀錄根目錄 |
| `AGY_DATA_DIR` | `~/.gemini/antigravity-cli` | Antigravity CLI (`agy`) 資料目錄 |
| `SESSION_MIND_DATA_DIR` | `~/.session-mind` | 標註、AI 摘要與暫存記憶 JSON 儲存目錄 |
| `SESSION_MIND_SUMMARY_MODEL` | `haiku` | Claude 無頭模式生成摘要與暫存擷取使用的模型 |
| `CLAUDE_BIN` | 自動偵測 | 指定 `claude` CLI 執行檔路徑 |
| `AGY_BIN` | 自動偵測 | 指定 `agy` CLI 執行檔路徑 |
| `SHELL_BIN` | 系統預設 Shell | 「單純 CLI」模式使用的 Shell（Windows 預設 PowerShell / `COMSPEC`，macOS/Linux 預設 `$SHELL`） |
| `CLAUDE_WSL` | 自動啟用（Windows） | Windows 預設自動掃描 WSL 發行版內的 Claude / agy 紀錄；設為 `0` 可關閉 |

---

## 測試資料與自動化測試

專案內附 `test/fixture/` 含分支的示範 session，可直接體驗而不讀取本機真實對話：

```bash
CLAUDE_PROJECTS_DIR="$PWD/test/fixture" PORT=4399 npm start
```

執行單元測試與 Playwright 端對端／無障礙測試：

```bash
npm run test:unit   # 執行全部 Node 單元測試
npm test            # 執行單元測試 + Playwright UI 與 WCAG AA 無障礙測試
```

*(Windows 若使用系統 Edge 執行 Playwright，可設定 `PW_CHANNEL=msedge`。)*

---

## 安全與跨平台說明

- 僅監聽本機回環介面（`127.0.0.1`），所有會啟動終端機、修改標註或觸發 AI 摘要的 API 與 WebSocket 連線皆嚴格驗證本機 `Host`、`Origin` 與自訂標頭，防止跨站呼叫。
- 伺服器若從某個 Claude Code 或 `agy` 程序內啟動，建立 PTY 子程序時會清除繼承的 session 環境變數，確保對話紀錄正常寫入。
- macOS 上 `node-pty` 預編譯 `spawn-helper` 若缺少執行權限，啟動時會自動補上 `+x`。
