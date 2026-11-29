import { randomUUID } from 'node:crypto';
import { messageText, type ChatMessage, type Project, type Session, type SessionSummary, type StoredMessage } from '@khalid-agent/shared';
import type { Db } from './db.js';
import { parseJson } from './json.js';

interface ProjectRow {
  id: string;
  name: string;
  path: string;
  settings_json: string;
  created_at: number;
  updated_at: number;
}

interface SessionRow {
  id: string;
  project_id: string | null;
  title: string | null;
  model: string | null;
  system_prompt: string | null;
  parent_session_id: string | null;
  forked_from_seq: number | null;
  kind: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_cost: number;
  created_at: number;
  updated_at: number;
}

interface MessageRow {
  id: number;
  session_id: string;
  seq: number;
  role: string;
  content_json: string;
  model: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  cost: number | null;
  finish_reason: string | null;
  meta_json: string | null;
  created_at: number;
}

const toProject = (r: ProjectRow): Project => ({
  id: r.id,
  name: r.name,
  path: r.path,
  settings: parseJson(r.settings_json, {}),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toSession = (r: SessionRow): Session => ({
  id: r.id,
  projectId: r.project_id,
  title: r.title,
  model: r.model,
  systemPrompt: r.system_prompt,
  parentSessionId: r.parent_session_id,
  forkedFromSeq: r.forked_from_seq,
  kind: r.kind === 'subagent' ? 'subagent' : 'chat',
  promptTokens: r.prompt_tokens,
  completionTokens: r.completion_tokens,
  totalCost: r.total_cost,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toMessage = (r: MessageRow): StoredMessage => ({
  id: r.id,
  sessionId: r.session_id,
  seq: r.seq,
  message: JSON.parse(r.content_json) as ChatMessage,
  model: r.model,
  promptTokens: r.prompt_tokens,
  completionTokens: r.completion_tokens,
  cost: r.cost,
  finishReason: r.finish_reason,
  meta: parseJson<Record<string, unknown> | null>(r.meta_json, null),
  createdAt: r.created_at,
});

export class ProjectsRepo {
  constructor(private readonly db: Db) {}

  list(): Project[] {
    return (this.db.prepare('SELECT * FROM projects ORDER BY updated_at DESC').all() as ProjectRow[]).map(toProject);
  }

  get(id: string): Project | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
    return row ? toProject(row) : null;
  }

  getByPath(path: string): Project | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE path = ?').get(path) as ProjectRow | undefined;
    return row ? toProject(row) : null;
  }

  /** Returns the project registered for `path`, creating it on first use. */
  ensure(path: string, name: string): Project {
    const existing = this.getByPath(path);
    if (existing) return existing;
    const now = Date.now();
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO projects (id, name, path, settings_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, name, path, '{}', now, now);
    return this.get(id)!;
  }

  update(id: string, patch: Partial<Pick<Project, 'name' | 'settings'>>): Project {
    const current = this.get(id);
    if (!current) throw new Error(`Project ${id} not found`);
    const next = { ...current, ...patch };
    this.db
      .prepare('UPDATE projects SET name = ?, settings_json = ?, updated_at = ? WHERE id = ?')
      .run(next.name, JSON.stringify(next.settings), Date.now(), id);
    return this.get(id)!;
  }

  touch(id: string): void {
    this.db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(Date.now(), id);
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  }
}

export interface NewSession {
  projectId: string | null;
  model?: string | null;
  systemPrompt?: string | null;
  title?: string | null;
  kind?: Session['kind'];
  parentSessionId?: string | null;
}

export type SessionPatch = Partial<Pick<Session, 'title' | 'model' | 'systemPrompt'>>;

export class SessionsRepo {
  constructor(private readonly db: Db) {}

  create(input: NewSession): Session {
    const now = Date.now();
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO sessions (id, project_id, title, model, system_prompt, kind, parent_session_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.projectId, input.title ?? null, input.model ?? null, input.systemPrompt ?? null, input.kind ?? 'chat', input.parentSessionId ?? null, now, now);
    return this.get(id)!;
  }

  get(id: string): Session | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined;
    return row ? toSession(row) : null;
  }

  /** Resolves a full id or a unique id prefix (as shown in listings). */
  resolve(idOrPrefix: string): Session {
    const exact = this.get(idOrPrefix);
    if (exact) return exact;
    const rows = this.db.prepare('SELECT * FROM sessions WHERE id LIKE ? LIMIT 2').all(`${idOrPrefix}%`) as SessionRow[];
    if (rows.length === 0) throw new Error(`No session matches "${idOrPrefix}"`);
    if (rows.length > 1) throw new Error(`"${idOrPrefix}" matches more than one session — use more characters`);
    return toSession(rows[0]!);
  }

  list(options: { projectId?: string | null; limit?: number } = {}): SessionSummary[] {
    const where =
      options.projectId === undefined
        ? "WHERE s.kind = 'chat'"
        : options.projectId === null
          ? "WHERE s.kind = 'chat' AND s.project_id IS NULL"
          : "WHERE s.kind = 'chat' AND s.project_id = @projectId";
    const rows = this.db
      .prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count,
                    (SELECT COUNT(*) FROM tasks t WHERE t.session_id = s.id) AS task_count
         FROM sessions s ${where}
         ORDER BY s.updated_at DESC
         LIMIT @limit`,
      )
      .all({ projectId: options.projectId ?? null, limit: options.limit ?? 50 }) as (SessionRow & { message_count: number; task_count: number })[];
    return rows.map((r) => ({ ...toSession(r), messageCount: r.message_count, taskCount: r.task_count }));
  }

  /** Sessions forked from `parentId`, oldest first. */
  children(parentId: string): SessionSummary[] {
    const rows = this.db
      .prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count,
                    (SELECT COUNT(*) FROM tasks t WHERE t.session_id = s.id) AS task_count
         FROM sessions s WHERE s.parent_session_id = ? AND s.kind = 'chat' ORDER BY s.created_at`,
      )
      .all(parentId) as (SessionRow & { message_count: number; task_count: number })[];
    return rows.map((r) => ({ ...toSession(r), messageCount: r.message_count, taskCount: r.task_count }));
  }

  latest(projectId: string | null): Session | null {
    const sql =
      projectId === null
        ? "SELECT * FROM sessions WHERE kind = 'chat' AND project_id IS NULL ORDER BY updated_at DESC LIMIT 1"
        : "SELECT * FROM sessions WHERE kind = 'chat' AND project_id = ? ORDER BY updated_at DESC LIMIT 1";
    const row = (projectId === null ? this.db.prepare(sql).get() : this.db.prepare(sql).get(projectId)) as SessionRow | undefined;
    return row ? toSession(row) : null;
  }

  update(id: string, patch: SessionPatch): Session {
    const current = this.get(id);
    if (!current) throw new Error(`Session ${id} not found`);
    const next = { ...current, ...patch };
    this.db
      .prepare('UPDATE sessions SET title = ?, model = ?, system_prompt = ?, updated_at = ? WHERE id = ?')
      .run(next.title, next.model, next.systemPrompt, Date.now(), id);
    return this.get(id)!;
  }

  addUsage(id: string, promptTokens: number, completionTokens: number, cost: number | null): void {
    this.db
      .prepare(
        `UPDATE sessions SET prompt_tokens = prompt_tokens + ?, completion_tokens = completion_tokens + ?,
                             total_cost = total_cost + ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(promptTokens, completionTokens, cost ?? 0, Date.now(), id);
  }

  /** Copies the session (messages up to and including `uptoSeq`, or all) into a new child session. */
  fork(id: string, uptoSeq?: number, title?: string | null): Session {
    const parent = this.get(id);
    if (!parent) throw new Error(`Session ${id} not found`);
    return this.db.transaction(() => {
      const child = this.create({
        projectId: parent.projectId,
        model: parent.model,
        systemPrompt: parent.systemPrompt,
        title: title !== undefined ? title : parent.title ? `${parent.title} (fork)` : null,
      });
      const lastSeq =
        uptoSeq ??
        (this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM messages WHERE session_id = ?').get(id) as { n: number }).n;
      this.db
        .prepare(
          `INSERT INTO messages (session_id, seq, role, content_json, text, model, prompt_tokens, completion_tokens, cost, finish_reason, meta_json, created_at)
           SELECT ?, seq, role, content_json, text, model, prompt_tokens, completion_tokens, cost, finish_reason, meta_json, created_at
           FROM messages WHERE session_id = ? AND seq <= ? ORDER BY seq`,
        )
        .run(child.id, id, lastSeq);
      this.db.prepare('UPDATE sessions SET parent_session_id = ?, forked_from_seq = ? WHERE id = ?').run(id, lastSeq, child.id);
      // Summaries of the copied part still apply to the fork.
      this.db
        .prepare(
          `INSERT INTO compactions (session_id, upto_seq, summary, tokens_before, model, created_at)
           SELECT ?, upto_seq, summary, tokens_before, model, created_at FROM compactions WHERE session_id = ? AND upto_seq <= ?`,
        )
        .run(child.id, id, lastSeq);
      return this.get(child.id)!;
    })();
  }

  totals(): { sessions: number; promptTokens: number; completionTokens: number; cost: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(prompt_tokens), 0) AS p, COALESCE(SUM(completion_tokens), 0) AS o,
                COALESCE(SUM(total_cost), 0) AS cost
         FROM sessions`,
      )
      .get() as { n: number; p: number; o: number; cost: number };
    return { sessions: row.n, promptTokens: row.p, completionTokens: row.o, cost: row.cost };
  }

  delete(id: string): void {
    const pending = this.db.prepare("SELECT 1 FROM tasks WHERE session_id=? AND (owner IS NOT NULL OR status='needs_review') LIMIT 1").get(id);
    if (pending) throw new Error('Pause the task and review uncertain actions before deleting this chat');
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  /** Removes the session if nothing was ever said in it. Returns true when deleted. */
  deleteIfEmpty(id: string): boolean {
    const res = this.db.prepare('DELETE FROM sessions WHERE id = ? AND NOT EXISTS (SELECT 1 FROM messages WHERE session_id = ?) AND NOT EXISTS (SELECT 1 FROM tasks WHERE session_id = ?)').run(id, id, id);
    return res.changes > 0;
  }
}

export interface MessageMeta {
  model?: string | null;
  promptTokens?: number | null;
  completionTokens?: number | null;
  cost?: number | null;
  finishReason?: string | null;
  meta?: Record<string, unknown> | null;
}

export interface SearchHit {
  messageId: number;
  sessionId: string;
  sessionTitle: string | null;
  seq: number;
  role: string;
  snippet: string;
  createdAt: number;
}

export class MessagesRepo {
  constructor(private readonly db: Db) {}

  append(sessionId: string, message: ChatMessage, meta: MessageMeta = {}): StoredMessage {
    return this.db.transaction(() => {
      const { n } = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM messages WHERE session_id = ?').get(sessionId) as { n: number };
      const info = this.db
        .prepare(
          `INSERT INTO messages (session_id, seq, role, content_json, text, model, prompt_tokens, completion_tokens, cost, finish_reason, meta_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          sessionId,
          n + 1,
          message.role,
          JSON.stringify(message),
          messageText(message),
          meta.model ?? null,
          meta.promptTokens ?? null,
          meta.completionTokens ?? null,
          meta.cost ?? null,
          meta.finishReason ?? null,
          meta.meta ? JSON.stringify(meta.meta) : null,
          Date.now(),
        );
      this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(Date.now(), sessionId);
      return this.get(Number(info.lastInsertRowid))!;
    })();
  }

  get(id: number): StoredMessage | null {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as MessageRow | undefined;
    return row ? toMessage(row) : null;
  }

  list(sessionId: string): StoredMessage[] {
    return (this.db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY seq').all(sessionId) as MessageRow[]).map(toMessage);
  }

  count(sessionId: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(sessionId) as { n: number }).n;
  }

  delete(id: number): void {
    this.db.prepare('DELETE FROM messages WHERE id = ?').run(id);
  }

  /** Deletes the message with this seq and everything after it. Returns how many were removed. */
  deleteFrom(sessionId: string, seq: number): number {
    return this.db.prepare('DELETE FROM messages WHERE session_id = ? AND seq >= ?').run(sessionId, seq).changes;
  }

  /** Full-text search across every session. Each whitespace-separated term must match. */
  search(query: string, limit = 20): SearchHit[] {
    const match = query
      .split(/\s+/)
      .filter(Boolean)
      .map((term) => `"${term.replaceAll('"', '""')}"`)
      .join(' ');
    if (!match) return [];
    const rows = this.db
      .prepare(
        `SELECT m.id, m.session_id, m.seq, m.role, m.created_at, s.title,
                snippet(messages_fts, 0, '[', ']', '…', 12) AS snippet
         FROM messages_fts
         JOIN messages m ON m.id = messages_fts.rowid
         JOIN sessions s ON s.id = m.session_id
         WHERE messages_fts MATCH ?
         ORDER BY rank
         LIMIT ?`,
      )
      .all(match, limit) as {
      id: number;
      session_id: string;
      seq: number;
      role: string;
      created_at: number;
      title: string | null;
      snippet: string;
    }[];
    return rows.map((r) => ({
      messageId: r.id,
      sessionId: r.session_id,
      sessionTitle: r.title,
      seq: r.seq,
      role: r.role,
      snippet: r.snippet,
      createdAt: r.created_at,
    }));
  }
}

export class SettingsRepo {
  constructor(private readonly db: Db) {}

  get<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key) as { value_json: string } | undefined;
    return row ? (JSON.parse(row.value_json) as T) : undefined;
  }

  set(key: string, value: unknown): void {
    this.db
      .prepare('INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json')
      .run(key, JSON.stringify(value));
  }

  delete(key: string): void {
    this.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
  }
}
