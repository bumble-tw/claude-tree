# Session Mind

**English** | [繁體中文](README.zh-TW.md)

**Turn your Claude Code conversations into a branching mind map — and fork from any point.**

Long Claude Code sessions are linear in the terminal but not in your head: you try an idea, back up, try another. Session Mind reads your local Claude Code (and Antigravity CLI `agy`) transcripts and draws them as a live tree. Click any node to resume it or fork a new branch from there, in a real terminal embedded right below the canvas.

![Session Mind: mind-map branches, node details on the right, embedded terminal below](docs/images/01-hero-mindmap.png)

- **See the shape of a conversation.** Every session that forks from the same root merges into one map. Subagent calls grow their own side branches.
- **Fork from any node.** Copies "root → that node" into a new session file (the original is never touched) and opens `claude --resume` on it.
- **Carry conclusions across branches.** Condense a branch into a summary node with a cheap model, then drag a Path to load it into another branch.
- **Native CLI, not a re-implementation.** The terminal is `xterm.js` + `node-pty` running the real `claude` / `agy`, so slash commands, permissions, model switching and pasting images all work as usual.
- **Local and read-only by default.** Runs on `127.0.0.1`. Your own notes live in `~/.session-mind/` and never modify the original transcripts.

---

## Install

**Requirements**

- **Node.js 18+**
- **Claude Code** (`claude`) or **Antigravity CLI** (`agy`). You can also use it as a plain-shell terminal.
- **Windows** (including WSL auto-detection), **macOS** or **Linux**
  - Windows and macOS use node-pty prebuilt binaries, so no compiler is needed. On Linux you need `python3`, `make` and `g++` for node-gyp.

```bash
npm install -g session-mind
session-mind --install-shortcut   # Windows: desktop + Start menu shortcut, then just click the icon
```

Update with `npm update -g session-mind`.

<details>
<summary>Install from source</summary>

```bash
git clone https://github.com/bumble-tw/session-mind.git
cd session-mind
npm install
npm link        # registers the global commands session-mind / smind
```

You can also run `npm run app` (standalone window) or `npm start` (open `http://localhost:4317` in a browser) from the project folder.

</details>

## Usage

```bash
session-mind                        # start the background server (auto-restarts after updates) and open an app window
session-mind --status               # show server status, PID and URL
session-mind --restart              # force-restart the background server
session-mind --stop                 # stop the background server
session-mind --port 4320            # use another port (default 4317)
session-mind --no-open              # make sure the server is running, without opening a window
session-mind --install-shortcut     # create a console-less Windows shortcut (can be pinned to the taskbar)
session-mind --uninstall-shortcut   # remove that shortcut
```

`smind` is a short alias for `session-mind`.

---

## Features

### Mind map and tree views

Session Mind watches `.jsonl` / `transcript.jsonl` files live and draws them as a horizontal mind map by default. You can switch to a vertical tree with one click. The light and dark themes follow your system.

- The canvas follows new turns as they arrive. Following pauses once you pan or zoom, and the locate button (`⌖`) brings it back.
- Click any edge to jump to the node at the other end. Click the same edge again to jump back.
- Bookmarks, a jump-to-node menu and a minimap help you get around large maps.
- Claude Code **subagent** calls get their own branch, which shows the subagent's full tool trace.

![Dark theme and vertical tree mode](docs/images/05-dark-tree-mode.png)

### AI summaries, the conclusion drawer and loading via Path

A discussion often converges over several nodes. **AI Summarize** condenses a branch (from the nearest fork point down to the node) into a summary node, using a lightweight headless model (`claude -p` / `agy -p`, Haiku by default).

- Drag from a summary node's link port onto any conversation node to **load** it. The summary is then pasted into the terminal input when you resume or fork from that node. It is never sent automatically.
- Drop important nodes into the **conclusion drawer** at the top of the canvas. From there, you can drag a Path to load their original reply into another node.
- Single-turn **AI summary cards** turn a long answer into 2–5 icon bullets, steps or comparisons.

![AI summary cards and Markdown / HTML artifact branches](docs/images/03-ai-summary-artifacts.png)

### Artifacts attached to the turn that made them

- Markdown files and HTML email drafts written during a conversation appear as preview cards next to the turn that wrote them. HTML drafts render in a sandbox and can be copied as rich text for Gmail or Outlook.
- Archify diagrams (architecture, flow, sequence…) show up as branches with SVG thumbnails and open in an interactive viewer.

![Archify diagram branch with interactive preview](docs/images/04-archify-diagram.png)

### Session management

- Filter by source (All / Claude / agy), search titles and folders, group by time or project, and filter by status (running, pinned, multi-branch, annotated, WSL).
- Rename sessions natively (the new title is written back to the session), and pin or archive sessions one at a time or in batches.
- Add titles, `#tags` and Markdown notes to any node.
- **Export JSON** dumps the whole tree untruncated, including notes and summaries, so you can feed it to Obsidian or other knowledge tools.

![Sidebar grouped by project with batch organize mode](docs/images/06-sidebar-organize.png)

### Embedded terminal

- **Resume** a leaf to run `claude --resume <id>` (or `agy --resume <id>`). If that session already has a terminal tab open, Session Mind switches to it.
- **Fork** any historical node (Claude) into a new branch without touching the original.
- **Conflict guard.** If a session is already open in an external terminal (WezTerm, VS Code…), resuming from Session Mind forks first, so two processes never write the same file.
- **Idle protection.** Claude tabs idle for 40 minutes get a badge and a one-click cleanup. At 45 minutes they hibernate: the PTY stops, the tab and its output stay, and any key resumes the session. This prevents several idle tabs from all hitting background auto-compact at the 55-minute mark.
- **New conversation.** Start Claude Code, Antigravity, or a plain shell in any folder. The canvas switches to it as soon as you send the first prompt.

![New conversation dialog: Claude Code, Antigravity or plain CLI](docs/images/07-new-dialog-dark.png)

---

## Does branching actually save tokens?

We analysed one real, large multi-topic review session (16 branch files, 70 turns, 224 deduplicated API calls, < 1% reconciliation error). The full report (in Chinese) is in [docs/token-analysis-case-study.md](docs/token-analysis-case-study.md).

| What | Measured | Why it matters |
|---|---|---|
| Cache hit rate of multiple forks within 1 hour | **99.85%** | Five exploration branches from one parent all reused the existing prompt cache |
| Exploration → final summary compression | **142 : 1** | `+144.3k` tokens of exploration context condensed into a `~1.0k` conclusion card; the delivery phase read **10.92M** fewer cache-read tokens |
| Overhead of Haiku summarization | **< 0.1%** | About `~9k` main-model-equivalent tokens, versus a `523k` cache rewrite for summarizing a cold branch by hand |
| Overall vs. one linear session | **raw −24.0% / billed −19.4%** | Peak context dropped from `501k` to `296k–346k` |

---

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `4317` | Local server port |
| `CLAUDE_PROJECTS_DIR` | `~/.claude/projects` | Claude Code transcripts root |
| `AGY_DATA_DIR` | `~/.gemini/antigravity-cli` | Antigravity CLI data folder |
| `SESSION_MIND_DATA_DIR` | `~/.session-mind` | Where notes and AI summaries are stored |
| `SESSION_MIND_SUMMARY_MODEL` | `haiku` | Model used by AI Summarize |
| `SESSION_MIND_IDLE_WARN_MS` | `2400000` (40 min) | Idle badge / cleanup threshold for Claude tabs |
| `SESSION_MIND_AUTO_HIBERNATE_MS` | `2700000` (45 min) | Auto-hibernate threshold; `0` disables it by default |
| `CLAUDE_BIN` / `AGY_BIN` | auto-detected | Path to the `claude` / `agy` executable |
| `SHELL_BIN` | system shell | Shell for plain-CLI mode |
| `CLAUDE_WSL` | on (Windows) | Scan transcripts inside WSL distros; set `0` to disable |

## Development

Try it against the bundled sample sessions without reading your real history:

```bash
CLAUDE_PROJECTS_DIR="$PWD/test/fixture" PORT=4399 npm start
```

```bash
npm run test:unit   # Node unit tests
npm test            # unit tests + Playwright UI and WCAG AA accessibility tests
```

On Windows you can run Playwright against the system Edge with `PW_CHANNEL=msedge`.

## Security and platform notes

- Session Mind listens only on `127.0.0.1`. Every API or WebSocket call that can start a terminal, change notes or run a summary checks the local `Host`, the `Origin` and a custom header, which blocks cross-site requests.
- When the server is started from inside a Claude Code or `agy` process, inherited session environment variables are cleared for child PTYs.
- On macOS, Session Mind adds the missing `+x` permission to node-pty's `spawn-helper` at startup if needed.
- Session Mind reads Claude Code's local transcript format, which is not a public API. If an update to Claude Code changes it, Session Mind shows a notice instead of an empty canvas. Please [open an issue](https://github.com/bumble-tw/session-mind/issues).

## License

[MIT](LICENSE). Not affiliated with or endorsed by Anthropic or Google.
