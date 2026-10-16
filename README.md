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

## الأوامر · Commands

| Command | |
|---|---|
| `ka` / `ka chat [prompt]` | interactive chat in the current folder (= project) |
| `ka -p "question"` | answer once and exit (`-p -` reads stdin) |
| `ka -c` / `ka -r <id>` | continue the latest session / resume a session |
| `ka -m provider/model` | choose the model |
| `ka provider add\|list\|update\|test\|remove\|presets` | manage providers |
| `ka models [provider]` · `sync` · `default` · `add` · `enable\|disable` | manage models |
| `ka sessions` · `show` · `export` · `search` · `remove` · `stats` | browse saved sessions |
| `ka info` | where data lives |

Inside the chat: `/mode`, `/model`, `/models`, `/tools`, `/todos`, `/new`, `/sessions`, `/resume`, `/fork`, `/system`, `/cost`, `/history`, `/help`.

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
  desktop/    (next) Electron + React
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
- [ ] **Phase 3** — permission rules (allow/deny patterns, per-command), checkpoints & undo
- [ ] **Phase 4** — project memory, session fork/branch UI, LLM-generated titles
- [ ] **Phase 5** — desktop app (Electron + React, Arabic RTL, diff viewer, terminal)
- [ ] **Phase 6** — context compaction, MCP client, sub-agents, skills, hooks
- [ ] **Phase 7** — packaging, auto-update, docs
