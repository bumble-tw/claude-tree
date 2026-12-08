# Session Mind 效能優化 TODO（低優先度）

以下為已完成高、中優先度效能優化後，保留待後續排程處理的低優先度打磨項目：

- [ ] **CSS 脈動動畫改走 GPU Compositor**
  - 檔案：`public/style.css`（`@keyframes pulse`、`@keyframes nso-pulse`）
  - 說明：目前對 `box-shadow` 做無限動畫，在節點或終端機顯示「執行中」時每秒觸發 60 次 Paint；改為於偽元素動畫 `transform: scale()` + `opacity` 即可完全交由 GPU 合成。
- [x] **左側長清單搜尋 Debounce 與 `content-visibility`**
  - 檔案：`public/app.js`（`#filter` `input` 事件）、`public/style.css`（`#sessList li.sess-item`）
  - 說明：搜尋輸入已加上 120ms debounce，並對 `#sessList li.sess-item` 套用 `content-visibility: auto; contain-intrinsic-size: auto 50px;`（緊湊模式 `34px`），降低長清單的排版與繪製開銷。
- [ ] **靜態資源與 Vendor 檔案快取／非阻塞載入**
  - 檔案：`server.js`（`serveFile`、`serveStatic`）、`public/index.html`（`<script>` 標籤）
  - 說明：靜態檔改用 ETag / 記憶體快取（可搭配 gzip/brotli 壓縮），前端約 680KB 的同步 `<script>`（含 `xterm.js` 489KB）加上 `defer` 或按需延遲載入 `marked.js` / `purify.js`。
- [ ] **Windows 冷啟動略過多餘 `pingGroups()` 連線重試**
  - 檔案：`launch.js`（約 L385–L397）
  - 說明：在 `findListeningPid(PORT)` 已確認 port 無人監聽（`!occupant`）時，直接略過 `pingGroups()`，避免 Windows loopback 對關閉中的 port 等待 TCP SYN 重試 1–2 秒才回 `ECONNREFUSED`。
- [ ] **內嵌終端機評估導入 WebGL Renderer（選配相依）**
  - 檔案：`package.json`、`server.js`、`public/terminal.js`
  - 說明：安裝 `@xterm/addon-webgl` 並在支援 WebGL 的環境自動啟用（失敗時自動 fallback 回 DOM renderer），進一步提升高頻 CLI TUI 重繪流暢度。
