import type { Db } from './db.js';

export interface FileSnapshot {
  sessionId: string;
  /** Seq of the user message whose turn changed the file. */
  turnSeq: number;
  path: string;
  /** false: the turn created the file, so undo deletes it. */
  existed: boolean;
  content: Buffer | null;
  createdAt: number;
}

interface SnapshotRow {
  session_id: string;
  turn_seq: number;
  path: string;
  existed: number;
  content: Buffer | null;
  created_at: number;
}

const toSnapshot = (r: SnapshotRow): FileSnapshot => ({
  sessionId: r.session_id,
  turnSeq: r.turn_seq,
  path: r.path,
  existed: r.existed !== 0,
  content: r.content,
  createdAt: r.created_at,
});

/** Original file contents captured before a turn first changes each file. */
export class SnapshotsRepo {
  constructor(private readonly db: Db) {}

  /** Records the file's state unless this turn already captured it. Returns true when stored. */
  save(sessionId: string, turnSeq: number, path: string, existed: boolean, content: Buffer | null): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO file_snapshots (session_id, turn_seq, path, existed, content, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(sessionId, turnSeq, path, existed ? 1 : 0, content, Date.now());
    return res.changes > 0;
  }

  has(sessionId: string, turnSeq: number, path: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM file_snapshots WHERE session_id = ? AND turn_seq = ? AND path = ?').get(sessionId, turnSeq, path));
  }

  /** Snapshots of turns at or after `fromSeq`, oldest turn first. */
  listFrom(sessionId: string, fromSeq: number): FileSnapshot[] {
    return (
      this.db
        .prepare('SELECT * FROM file_snapshots WHERE session_id = ? AND turn_seq >= ? ORDER BY turn_seq, path')
        .all(sessionId, fromSeq) as SnapshotRow[]
    ).map(toSnapshot);
  }

  /** turnSeq → paths changed in that turn. */
  pathsByTurn(sessionId: string): Map<number, string[]> {
    const rows = this.db.prepare('SELECT turn_seq, path FROM file_snapshots WHERE session_id = ? ORDER BY turn_seq, path').all(sessionId) as {
      turn_seq: number;
      path: string;
    }[];
    const map = new Map<number, string[]>();
    for (const r of rows) map.set(r.turn_seq, [...(map.get(r.turn_seq) ?? []), r.path]);
    return map;
  }

  deleteFrom(sessionId: string, fromSeq: number): void {
    this.db.prepare('DELETE FROM file_snapshots WHERE session_id = ? AND turn_seq >= ?').run(sessionId, fromSeq);
  }
}
