import type { Db } from './db.js';

export interface Compaction {
  id: number;
  sessionId: string;
  /** Messages with seq <= uptoSeq are represented by `summary` when talking to the model. */
  uptoSeq: number;
  summary: string;
  tokensBefore: number | null;
  model: string | null;
  createdAt: number;
}

interface CompactionRow {
  id: number;
  session_id: string;
  upto_seq: number;
  summary: string;
  tokens_before: number | null;
  model: string | null;
  created_at: number;
}

const toCompaction = (r: CompactionRow): Compaction => ({
  id: r.id,
  sessionId: r.session_id,
  uptoSeq: r.upto_seq,
  summary: r.summary,
  tokensBefore: r.tokens_before,
  model: r.model,
  createdAt: r.created_at,
});

export class CompactionsRepo {
  constructor(private readonly db: Db) {}

  add(input: { sessionId: string; uptoSeq: number; summary: string; tokensBefore?: number | null; model?: string | null }): Compaction {
    const info = this.db
      .prepare('INSERT INTO compactions (session_id, upto_seq, summary, tokens_before, model, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(input.sessionId, input.uptoSeq, input.summary, input.tokensBefore ?? null, input.model ?? null, Date.now());
    return toCompaction(this.db.prepare('SELECT * FROM compactions WHERE id = ?').get(Number(info.lastInsertRowid)) as CompactionRow);
  }

  /** The compaction covering the most messages. */
  latest(sessionId: string): Compaction | null {
    const row = this.db.prepare('SELECT * FROM compactions WHERE session_id = ? ORDER BY upto_seq DESC, id DESC LIMIT 1').get(sessionId) as
      | CompactionRow
      | undefined;
    return row ? toCompaction(row) : null;
  }

  list(sessionId: string): Compaction[] {
    return (this.db.prepare('SELECT * FROM compactions WHERE session_id = ? ORDER BY upto_seq, id').all(sessionId) as CompactionRow[]).map(toCompaction);
  }

  /** Drops summaries that include messages from `seq` on (used when those messages are rewound). */
  deleteFrom(sessionId: string, seq: number): void {
    this.db.prepare('DELETE FROM compactions WHERE session_id = ? AND upto_seq >= ?').run(sessionId, seq);
  }
}
