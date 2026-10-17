# Khalid_Agent

منصة Agent محلية تعمل مع **أي مزوّد متوافق مع OpenAI API**، وتضيف منه ما تشاء من غير حد: OpenAI وOpenRouter وAnthropic وGemini وDeepSeek وGroq وMistral وxAI وTogether وOllama وLM Studio، أو أي رابط مخصص.

A local AI agent platform (desktop + CLI) that works with **any OpenAI-compatible provider**, with no limit on how many you add.

---

## التشغيل السريع · Quick start

```bash
pnpm install
pnpm build

# أضف مزوّدًا (تفاعلي) · add a provider (interactive)
pnpm ka provider add

# ابدأ المحادثة · start chatting
pnpm ka
```

To try it without an API key, use the built-in mock server:

```bash
pnpm mock                                                  # terminal 1
pnpm ka provider add --name mock --url http://localhost:4141/v1 --no-key
pnpm ka models default mock/mock-tools
pnpm ka            # then type:  @tool read_file {"path":"README.md"}
```

To use `ka` from anywhere: `cd apps/cli && pnpm link --global`.

## تطبيق سطح المكتب · Desktop app

```bash
pnpm desktop          # build and run
pnpm desktop:dev      # with live reload while developing the UI
```

The first run downloads two native pieces into `apps/desktop/native` and the Electron package: the Electron binary, and `better-sqlite3` built for Electron (from the project's official prebuilds). Both run through `node apps/desktop/scripts/native.mjs`, which you can also run by hand.

- **Arabic first, fully RTL**, with an English/LTR switch, and dark, light or system theme. Code, diffs and commands always stay left-to-right.
- Projects and chats in the sidebar, with full-text search across all chats.
- Streaming answers with Markdown and highlighted code, a collapsible "thinking" section, and a card for each tool call (diffs for edits, output for commands, the todo list).
- **Inline approvals**: allow, always in this chat, always in this project, or deny with feedback that is sent to the model.
- Per-message **undo / rewind** (files and/or conversation), **branching** from any message, and a branch tree.
- Model picker per chat, ask/auto/plan modes, and a tools on/off switch.
- Settings for providers (presets or any URL; key pasted, from an environment variable, or none), models (default model, title model, manual models), permission rules, and memory.

The desktop app and `ka` share one database (`~/.khalid_agent`), so providers, chats and memory appear in both.

**Also in the desktop app:**
- **New project**: creates the folder (in Documents by default, or any location), optionally runs `git init` and adds an `AGENTS.md` template, then opens it.
- **Attachments**: the 📎 button, drag-and-drop onto the input, or pasting a screenshot (Ctrl+V). Images go to vision models; code and text files are included with their names. In the CLI, use `ka -p "…" -a file` or `/attach <file>`.
- **Managing chats**: hover a chat in the sidebar to rename it (✏️) or delete it (🗑, confirmed in place).
- **Right-click menu**: cut, copy, paste and select all in text fields; copy selected text, images and links; open links in the browser.

### البحث في الإنترنت · Web access

- `web_fetch` reads any web page or text file as Markdown, with no setup. Long pages come in chunks.
- `web_search` uses a search service you choose in **Settings → Extensions** or with `ka web set`: Tavily or Brave Search (both have free API keys) or your own SearXNG instance (`ka web set searxng --url http://localhost:8080`). Search engines' web pages are not scraped.
- Both tools are read-only. To keep the agent away from certain sites: `ka permissions add deny "web_fetch(*.example.com)"`.

### بناء المثبّت · Building the Windows installer

```bash
pnpm build                                   # workspace packages
pnpm --filter @khalid-agent/desktop dist     # → apps/desktop/release/Khalid_Agent-Setup-<version>.exe
pnpm --filter @khalid-agent/desktop dist:dir # → apps/desktop/release/win-unpacked/ (no installer; for testing)
```

- The main process is **bundled into one file**: workspace packages, the MCP SDK, the SQLite library code and the updater. The installed app therefore needs no `node_modules`; only the SQLite native binding (`resources/native/`) and the bundled CLI (`resources/cli/ka.mjs`) sit beside it.
- The installer is per-user (no admin rights), offers Arabic and English, and lets you choose the folder. Uninstalling keeps your chats and keys in `~/.khalid_agent`.
- The app icon comes from `build/icon-source.jpg` (or `.png`): `pnpm --filter @khalid-agent/desktop icon` cuts out the dark background and writes `build/icon.png` and the in-app logo.
- **Code signing:** the build is unsigned, so Windows SmartScreen will warn on first run ("More info → Run anyway"). To sign it, set `CSC_LINK` (a `.pfx` file) and `CSC_KEY_PASSWORD` before `dist`; electron-builder signs automatically.

### التحديث التلقائي · Auto-update

Updates are off unless the build has an update channel. To enable them, upload each release to any HTTPS folder (a web server, S3, GitHub Pages…) and build with its URL:

```bash
KA_UPDATE_URL=https://downloads.example.com/khalid-agent pnpm --filter @khalid-agent/desktop dist
# then upload release/latest.yml and release/Khalid_Agent-Setup-<version>.exe(.blockmap) to that folder
```

The app checks a few seconds after it starts and then every 6 hours. Updates download in the background, and **Settings → General** shows the status, with a **Restart to update** button once a download is ready.

### أمر ka من التطبيق · The `ka` command from the installed app

**Settings → General → Install the ka command** puts a small `ka.cmd` launcher in `%LOCALAPPDATA%\Microsoft\WindowsApps`, which is on your PATH by default on Windows 10 and 11. It runs the bundled CLI with the app's own runtime and SQLite build, so no Node.js install is needed and the terminal shares the app's chats. Open a new terminal and type `ka`.

## الأوامر · Commands

| Command | |
|---|---|
| `ka` / `ka chat [prompt]` | interactive chat in the current folder (= project) |
| `ka -p "question"` | answer once and exit (`-p -` reads stdin) |
| `ka -c` / `ka -r <id>` | continue the latest session / resume a session |
| `ka -m provider/model` | choose the model |
| `ka provider add\|list\|update\|test\|remove\|presets` | manage providers |
| `ka models [provider]` · `sync` · `default` · `add` · `enable\|disable` | manage models |
| `ka sessions` · `show` · `tree` · `export` · `search` · `remove` · `stats` | browse saved sessions |
| `ka memory` · `add` · `edit` · `rm` | what the agent remembers |
| `ka permissions` · `add` · `remove` | allow / ask / deny rules |
| `ka mcp` · `skills` · `hooks` · `trust` | extensions |
| `ka web` · `set` · `test` · `off` | web search for the agent |
| `ka info` | where data lives |

Inside the chat: `/compact`, `/skills`, `/mcp`, `/hooks`, `/<skill>`, `/mode`, `/undo`, `/rewind`, `/permissions`, `/memory`, `/remember`, `/forget`, `/branch`, `/tree`, `/title`, `/model`, `/models`, `/tools`, `/todos`, `/new`, `/sessions`, `/resume`, `/fork`, `/system`, `/cost`, `/history`, `/help`.

## الوكيل والأدوات · Agent & tools

The agent works in the current folder (the project) with these tools:

| Tool | Risk | |
|---|---|---|
| `read_file`, `list_dir`, `glob`, `grep` | read | read and search; `.gitignore` is respected |
| `web_fetch`, `web_search` | read | read web pages; search once a search service is set up |
| `edit_file`, `write_file` | write | exact-match edits with a diff; refused outside the project folder; a file must be read before it is changed |
| `run_command` | execute | PowerShell on Windows, `$SHELL` elsewhere (override with `KA_SHELL`); timeout, Ctrl+C kills the process tree |
| `todo_write` | read | the agent's visible task list (restored when a session is resumed) |

**Modes** (`--mode`, or `/mode` inside the chat):

- `ask` (default): reads run freely. Before an edit or a command you see the diff or the command and answer **y**es, **a**lways (for that tool this session), **n**o, or type feedback, which is sent to the model.
- `auto`: everything runs without asking.
- `plan`: only read-only tools are offered, and the model proposes a plan. This is the default for `ka -p`.

`--no-tools` turns the agent into a plain chat.

## الصلاحيات · Permission rules

Rules decide per call before the mode does. The order is **deny > ask > allow > mode default**. A `deny` or `ask` rule applies in every mode, including `auto`.

```bash
ka permissions add allow "run_command(npm test*)"      # this project
ka permissions add ask   "run_command(git push*)"
ka permissions add deny  "read(**/.env*)" --global     # every project
ka permissions                                         # list everything in force
```

| Rule | Matches |
|---|---|
| `run_command(npm test*)` | commands; `*` matches anything |
| `edit_file(src/**)` | a tool on paths (globs relative to the project root) |
| `write(docs/**)` · `read(...)` · `execute` | groups: write = edit/write_file, execute = run_command |
| `*` | every tool |

A command chain such as `npm test && rm -rf x` is allowed only if **every** part matches an allow rule, and `$(…)` and backticks are never auto-allowed. In an approval prompt, **a** allows similar calls for the session and **p** allows them in this project; the prompt shows the exact rule it will add. Teams can commit shared rules in `.khalid/settings.json`: `{ "permissions": { "allow": [], "ask": [], "deny": [] } }`.

## التراجع · Checkpoints & undo

Before a turn first changes a file, its original content is saved in the database. Created files are recorded too.

- `/undo` undoes the last turn: it restores the files and removes the turn from the conversation. It prints your message so you can send it again.
- `/rewind [n]` goes back to before turn *n*. You choose files only, conversation only, or both.

Changes made by shell commands (`run_command`) are not tracked. Use git for those.

## الذاكرة · Project memory

Short, durable facts are added to the system prompt of every new session: preferences, conventions, build commands, decisions.

- The agent saves them with `memory_save` and deletes them with `memory_forget`. Saving counts as a change, so in `ask` mode you approve each one; injected text can't plant itself into future sessions unseen. Anything that looks like a key, token or password is refused.
- You manage them with `ka memory [add|edit|rm] [--global]`, or in the chat with `/memory`, `/remember [-g] <fact>` and `/forget m3`.
- Project memories apply to one folder. Global ones (`-g`) apply everywhere.

## السياق الطويل · Context compaction

When a conversation gets close to the model's context window, the older part is summarized automatically: goal, decisions, files, current state, next steps. The model then sees *summary + recent messages*. The history itself is kept and still shows in full; the UI marks where the summary starts.

- Automatic: triggers at ~80% of the window, using the model's known context size (or `context_window_default`, 32k). Cuts happen only between turns or steps, never between a tool call and its result.
- On overflow: if a provider rejects a request as too long, the agent compacts more aggressively and retries once.
- Manual: `/compact` in the CLI, or **Compact context** in the desktop menu.

## الإضافات · Extensions

### MCP servers

```bash
ka mcp add files -- npx -y @modelcontextprotocol/server-filesystem .   # stdio, this project
ka mcp add docs --url https://example.com/mcp -H "Authorization: Bearer …" --global
ka mcp            # status and tools
```

Tools appear as `mcp__<server>__<tool>`. Tools a server marks read-only run freely; others ask in `ask` mode. Rules can match them by pattern, e.g. `ka permissions add allow "mcp__docs__*"`. A server that fails to start is reported, and the conversation goes on without it.

### Sub-agents

The model can call the `agent` tool to hand a self-contained task to a sub-agent with a fresh context. Only the sub-agent's final report comes back, which keeps the main context small. Research sub-agents (the default) are read-only, and several run in parallel. General sub-agents use the same tools, and their changes still need your approval. Read-only tool calls in the same step run in parallel too.

### Skills

Saved instructions in Markdown: `~/.khalid_agent/skills/<name>/SKILL.md` (global) or `.khalid/skills/<name>.md` (project).

```markdown
---
name: review
description: Review a change the way this team does
---
Check naming, tests and error handling in $ARGUMENTS.
```

Type `/review src/app.ts` in a chat. The model also sees the list of skills and can load one with `use_skill`. Create one with `ka skills new <name>`.

### Hooks

Your own commands, run on agent events:

| Event | Exit code 2 means |
|---|---|
| `PreToolUse` | block the call (the output is told to the model) |
| `PostToolUse` | send the output back to the model as feedback (e.g. lint errors) |
| `UserPromptSubmit` | block the message (otherwise the output is added as context) |
| `Stop` | (runs when a turn ends) |

```bash
ka hooks add PostToolUse "npx eslint $KA_FILE" --matcher "edit_file|write_file"
```

Hooks receive `KA_EVENT`, `KA_TOOL`, `KA_TOOL_INPUT`, `KA_FILE`, `KA_SESSION_ID` and `KA_PROJECT_DIR`, plus the same data as JSON on stdin.

### Shared project settings and trust

A repository can ship `.khalid/settings.json` with `permissions`, `mcpServers` and `hooks`. Because MCP servers and hooks run commands, entries from this file stay inactive until you trust them with `ka trust` or in the desktop Extensions tab. Trust is tied to the exact config, so if the file changes you are asked again.

## الفروع والعناوين · Branches & titles

- `/branch [n]` starts a new session from just before turn *n*, to try it differently. The original is untouched. `/fork` copies the whole session.
- `/tree` (or `ka sessions tree <id>`) shows a session with all its forks and branches. Forks are marked ⑂ in `ka sessions`.
- After the first turn, a short title is generated in the background, in the language of the conversation. `/title [text]` renames the session or generates a new title. `ka models title <ref|off|default>` picks a cheaper model for titles or turns them off.

**Models without native tool calling** still work. If a model rejects the `tools` field, or is marked with `ka models add … --no-tools` or the provider option `toolMode: "xml"`, tools are described in the system prompt and the model answers with `<tool_call>{…}</tool_call>` blocks. History is always stored in the native form, so you can switch models mid-session.

Model refs look like `<provider>/<model-id>`. Model ids can contain slashes themselves, e.g. `openrouter/deepseek/deepseek-chat`.

## المفاتيح · API keys

- `--key-env VAR` stores only the variable's name; the key is read at run time (recommended).
- A key typed at the prompt is encrypted (AES-256-GCM) before it reaches the database. The encryption key is kept in a separate file in the data folder. The desktop app will move this to the OS keychain.
- Data lives in `~/.khalid_agent` (override with `KHALID_AGENT_HOME`).

## تعليمات المشروع · Project instructions

If the project folder has a `KHALID.md` or `AGENTS.md` file, it is added to the system prompt automatically.

## البنية · Architecture

```
packages/
  shared/     types: OpenAI-compatible messages, stream events, providers, sessions
  providers/  OpenAI-compatible client: SSE streaming, retries, model discovery, vendor quirks
  storage/    SQLite (WAL + FTS5): providers, models, projects, sessions, messages, settings, secrets
  tools/      built-in tools: files, search, shell, todos (+ argument validation)
  core/       KhalidAgent: ProviderService, Conversation (agent loop, approvals, XML tool fallback), system prompt
apps/
  cli/        `ka` terminal app
  desktop/    Electron + React + Tailwind: main (IPC over core) · preload (typed bridge) · renderer (UI)
scripts/
  mock-openai.mjs   offline OpenAI-compatible server for tests and development
```

The core never depends on a UI: the CLI and the desktop app share the same engine.

## التطوير · Development

```bash
pnpm build        # tsc -b (project references)
pnpm dev          # watch mode
pnpm test         # vitest (uses the mock server; no network needed)
```

## خارطة الطريق · Roadmap

- [x] **Phase 0** — monorepo, shared types, SQLite storage
- [x] **Phase 1** — unlimited OpenAI-compatible providers, streaming, model discovery, persisted sessions, CLI
- [x] **Phase 2** — agent loop + tools (read/write/edit files, search, shell, todos), ask/auto/plan modes, XML tool-call fallback
- [x] **Phase 3** — permission rules (allow/ask/deny, per command and path, session/project/shared/global), checkpoints, `/undo` and `/rewind`
- [x] **Phase 4** — project & global memory (agent tools + `ka memory`), `/branch` and `/tree`, LLM-generated titles
- [x] **Phase 5** — desktop app (Electron + React, Arabic RTL, inline approvals, diffs, undo/branch, settings)
- [x] **Additions** — attachments (images + files), web search/fetch, new project, chat management, right-click menu
- [ ] **Next** — embedded terminal panel, file tree, macOS/Linux builds
- [x] **Phase 6** — context compaction, MCP client (stdio + HTTP), sub-agents, skills, hooks, trust for shared project settings
- [x] **Phase 7** — Windows installer (bundled, per-user NSIS, AR/EN), auto-update channel, `ka` command from the app, docs
