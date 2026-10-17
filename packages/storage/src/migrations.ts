import type { Db } from './db.js';

/** Append-only. Each entry upgrades the schema by one version (tracked in PRAGMA user_version). */
const MIGRATIONS: readonly string[] = [
  // v1 — providers, models, projects, sessions, messages (+ full-text search), settings
  `
  CREATE TABLE providers (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL UNIQUE,
    base_url     TEXT NOT NULL,
    api_key_ref  TEXT,
    headers_json TEXT NOT NULL DEFAULT '{}',
    options_json TEXT NOT NULL DEFAULT '{}',
    enabled      INTEGER NOT NULL DEFAULT 1,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
  );

  CREATE TABLE models (
    provider_id        TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
    model_id           TEXT NOT NULL,
    display_name       TEXT,
    context_window     INTEGER,
    max_output_tokens  INTEGER,
    supports_tools     INTEGER,
    supports_vision    INTEGER,
    supports_reasoning INTEGER,
    price_input        REAL,
    price_output       REAL,
    source             TEXT NOT NULL DEFAULT 'remote',
    enabled            INTEGER NOT NULL DEFAULT 1,
    updated_at         INTEGER NOT NULL,
    PRIMARY KEY (provider_id, model_id)
  );

  CREATE TABLE projects (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    path          TEXT NOT NULL UNIQUE,
    settings_json TEXT NOT NULL DEFAULT '{}',
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL
  );

  CREATE TABLE sessions (
    id                TEXT PRIMARY KEY,
    project_id        TEXT REFERENCES projects(id) ON DELETE SET NULL,
    title             TEXT,
    model             TEXT,
    system_prompt     TEXT,
    parent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    forked_from_seq   INTEGER,
    prompt_tokens     INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    total_cost        REAL NOT NULL DEFAULT 0,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL
  );
  CREATE INDEX idx_sessions_project ON sessions(project_id, updated_at DESC);
  CREATE INDEX idx_sessions_updated ON sessions(updated_at DESC);

  CREATE TABLE messages (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq               INTEGER NOT NULL,
    role              TEXT NOT NULL,
    content_json      TEXT NOT NULL,
    text              TEXT NOT NULL DEFAULT '',
    model             TEXT,
    prompt_tokens     INTEGER,
    completion_tokens INTEGER,
    cost              REAL,
    finish_reason     TEXT,
    created_at        INTEGER NOT NULL,
    UNIQUE (session_id, seq)
  );

  CREATE VIRTUAL TABLE messages_fts USING fts5(
    text, content='messages', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END;
  CREATE TRIGGER messages_fts_au AFTER UPDATE OF text ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
    INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
  END;

  CREATE TABLE settings (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
  );
  `,
  // v2 — UI metadata on messages (tool name, diffs, exit codes)
  `
  ALTER TABLE messages ADD COLUMN meta_json TEXT;
  `,
  // v3 — checkpoints: the original content of every file a turn changed, so the turn can be undone
  `
  CREATE TABLE file_snapshots (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    turn_seq   INTEGER NOT NULL,
    path       TEXT NOT NULL,
    existed    INTEGER NOT NULL,
    content    BLOB,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, turn_seq, path)
  );
  `,
  // v4 — memory: durable facts per project (or global) injected into new sessions; fork lookups
  `
  CREATE TABLE memories (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    content    TEXT NOT NULL,
    source     TEXT NOT NULL DEFAULT 'agent',
    session_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX idx_memories_project ON memories(project_id);
  CREATE INDEX idx_sessions_parent ON sessions(parent_session_id);
  `,
  // v5 — context compaction summaries (history is kept; the model sees summary + recent messages);
  //      session kind ('chat' | 'subagent') so sub-agent runs stay out of chat lists
  `
  CREATE TABLE compactions (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    upto_seq      INTEGER NOT NULL,
    summary       TEXT NOT NULL,
    tokens_before INTEGER,
    model         TEXT,
    created_at    INTEGER NOT NULL
  );
  CREATE INDEX idx_compactions_session ON compactions(session_id, upto_seq);
  ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'chat';
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

export function migrate(db: Db): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  if (current > SCHEMA_VERSION) {
    throw new Error(`Database schema v${current} is newer than this build (v${SCHEMA_VERSION}). Update Khalid_Agent.`);
  }
  for (let version = current; version < SCHEMA_VERSION; version++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[version]!);
      db.pragma(`user_version = ${version + 1}`);
    })();
  }
}
