import type { Memory } from '@khalid-agent/shared';
import type { Db } from './db.js';

interface MemoryRow {
  id: number;
  project_id: string | null;
  content: string;
  source: 'agent' | 'user';
  session_id: string | null;
  created_at: number;
  updated_at: number;
}

const toMemory = (r: MemoryRow): Memory => ({
  id: r.id,
  projectId: r.project_id,
  content: r.content,
  source: r.source,
  sessionId: r.session_id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export interface NewMemory {
  projectId: string | null;
  content: string;
  source: Memory['source'];
  sessionId?: string | null;
}

export class MemoriesRepo {
  constructor(private readonly db: Db) {}

  /** Memories of a project plus the global ones (oldest first), or only global ones when projectId is null. */
  listFor(projectId: string | null): Memory[] {
    const rows =
      projectId === null
        ? this.db.prepare('SELECT * FROM memories WHERE project_id IS NULL ORDER BY id').all()
        : this.db.prepare('SELECT * FROM memories WHERE project_id = ? OR project_id IS NULL ORDER BY id').all(projectId);
    return (rows as MemoryRow[]).map(toMemory);
  }

  get(id: number): Memory | null {
    const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as MemoryRow | undefined;
    return row ? toMemory(row) : null;
  }

  /** Adds a memory; an identical one in the same scope is returned instead of duplicated. */
  add(input: NewMemory): Memory {
    const content = input.content.trim();
    const existing = (
      input.projectId === null
        ? this.db.prepare('SELECT * FROM memories WHERE project_id IS NULL AND content = ?').get(content)
        : this.db.prepare('SELECT * FROM memories WHERE project_id = ? AND content = ?').get(input.projectId, content)
    ) as MemoryRow | undefined;
    if (existing) return toMemory(existing);
    const now = Date.now();
    const info = this.db
      .prepare('INSERT INTO memories (project_id, content, source, session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(input.projectId, content, input.source, input.sessionId ?? null, now, now);
    return this.get(Number(info.lastInsertRowid))!;
  }

  update(id: number, content: string): Memory {
    this.db.prepare('UPDATE memories SET content = ?, updated_at = ? WHERE id = ?').run(content.trim(), Date.now(), id);
    const memory = this.get(id);
    if (!memory) throw new Error(`Memory m${id} not found`);
    return memory;
  }

  delete(id: number): boolean {
    return this.db.prepare('DELETE FROM memories WHERE id = ?').run(id).changes > 0;
  }
}
