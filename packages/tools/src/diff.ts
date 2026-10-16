import { createPatch } from 'diff';

export interface DiffSummary {
  diff: string;
  added: number;
  removed: number;
}

/** Unified diff (3 lines of context) without the Index/=== header noise. */
export function unifiedDiff(path: string, before: string, after: string): DiffSummary {
  const patch = createPatch(path, before, after, '', '', { context: 3 });
  const lines = patch.split('\n');
  const start = lines.findIndex((l) => l.startsWith('---'));
  // Header lines end with "\t<empty header>"; drop that.
  const body = (start >= 0 ? lines.slice(start) : lines).map((l) => (l.startsWith('---') || l.startsWith('+++') ? l.trimEnd() : l));
  let added = 0;
  let removed = 0;
  for (const line of body) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++;
    else if (line.startsWith('-') && !line.startsWith('---')) removed++;
  }
  return { diff: body.join('\n').trimEnd(), added, removed };
}
