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
| `ka info` | where data lives |

Inside the chat: `/mode`, `/undo`, `/rewind`, `/permissions`, `/memory`, `/remember`, `/forget`, `/branch`, `/tree`, `/title`, `/model`, `/models`, `/tools`, `/todos`, `/new`, `/sessions`, `/resume`, `/fork`, `/system`, `/cost`, `/history`, `/help`.

## الوكيل والأدوات · Agent & tools

The agent works in the current folder (the project) with these tools:

| Tool | Risk | |
|---|---|---|
| `read_file`, `list_dir`, `glob`, `grep` | read | read and search; `.gitignore` is respected |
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
- [ ] **Phase 5b** — embedded terminal panel, image attachments, file tree
- [ ] **Phase 6** — context compaction, MCP client, sub-agents, skills, hooks
- [ ] **Phase 7** — packaging, auto-update, docs
