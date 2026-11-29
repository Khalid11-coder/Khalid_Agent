import type { SessionSummary } from '@khalid-agent/shared';
import type { Store } from '@khalid-agent/storage';

export interface SessionNode {
  session: SessionSummary;
  /** Turn number (1-based, counted in the parent) after which this session branched off; null for the root. */
  branchedAfterTurn: number | null;
  children: SessionNode[];
}

/** The whole family of `sessionId`: walks up to the root, then down through every fork. */
export function sessionTree(store: Store, sessionId: string): SessionNode {
  let root = store.sessions.get(sessionId);
  if (!root) throw new Error(`Session ${sessionId} not found`);
  const seen = new Set<string>([root.id]);
  while (root.parentSessionId) {
    const parent = store.sessions.get(root.parentSessionId);
    if (!parent || seen.has(parent.id)) break;
    seen.add(parent.id);
    root = parent;
  }

  const summary = (id: string): SessionSummary => {
    const s = store.sessions.get(id)!;
    return { ...s, messageCount: store.messages.count(id), taskCount: store.tasks.list(id).length };
  };
  const turnAt = (parentId: string, seq: number | null): number | null => {
    if (seq === null) return null;
    return store.messages.list(parentId).filter((m) => m.message.role === 'user' && m.seq <= seq).length;
  };
  const build = (session: SessionSummary, visited: Set<string>): SessionNode => ({
    session,
    branchedAfterTurn: session.parentSessionId ? turnAt(session.parentSessionId, session.forkedFromSeq) : null,
    children: store.sessions
      .children(session.id)
      .filter((c) => !visited.has(c.id))
      .map((c) => build(c, new Set([...visited, c.id]))),
  });
  return build(summary(root.id), new Set([root.id]));
}
