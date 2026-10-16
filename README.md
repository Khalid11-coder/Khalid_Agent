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
pnpm ka models default mock/mock-chat
pnpm ka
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

Inside the chat: `/model`, `/models`, `/new`, `/sessions`, `/resume`, `/fork`, `/system`, `/cost`, `/history`, `/help`.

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
  core/       KhalidAgent: ProviderService, Conversation (persisted chat), system prompt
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
- [ ] **Phase 2** — agent loop + tools (read/write/edit files, search, shell), XML tool-call fallback for models without native tools
- [ ] **Phase 3** — permissions (plan / ask / auto), checkpoints & undo
- [ ] **Phase 4** — project memory, session fork/branch UI, LLM-generated titles
- [ ] **Phase 5** — desktop app (Electron + React, Arabic RTL, diff viewer, terminal)
- [ ] **Phase 6** — context compaction, MCP client, sub-agents, skills, hooks
- [ ] **Phase 7** — packaging, auto-update, docs
