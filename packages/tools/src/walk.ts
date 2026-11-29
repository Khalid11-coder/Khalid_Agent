import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import ignore, { type Ignore } from 'ignore';
import { toPosix } from './paths.js';

/** Directories never worth searching, even without a .gitignore. */
const ALWAYS_SKIP = new Set(['.git', 'node_modules', '.hg', '.svn', '.next', '.turbo', '.cache', '__pycache__', '.venv', 'venv']);

interface Matcher {
  base: string;
  ig: Ignore;
}

async function loadGitignore(dir: string): Promise<Matcher | null> {
  try {
    const text = await readFile(join(dir, '.gitignore'), 'utf8');
    return { base: dir, ig: ignore().add(text) };
  } catch {
    return null;
  }
}

function ignored(matchers: Matcher[], abs: string, isDir: boolean): boolean {
  for (const { base, ig } of matchers) {
    const rel = toPosix(relative(base, abs));
    if (rel && !rel.startsWith('..') && ig.ignores(isDir ? `${rel}/` : rel)) return true;
  }
  return false;
}

export interface WalkOptions {
  signal?: AbortSignal;
  canReadPath?: (absPath: string, kind: 'file' | 'directory') => Promise<boolean>;
  /** Respect .gitignore files (default true). */
  gitignore?: boolean;
}

/**
 * Yields every file under `root` (absolute paths), skipping VCS/dependency folders, symlinks and
 * anything matched by .gitignore files along the way.
 */
export async function* walkFiles(root: string, options: WalkOptions = {}): AsyncGenerator<string> {
  const useGitignore = options.gitignore ?? true;
  const stack: { dir: string; matchers: Matcher[] }[] = [{ dir: root, matchers: [] }];

  while (stack.length) {
    options.signal?.throwIfAborted();
    const { dir, matchers: inherited } = stack.pop()!;
    if (options.canReadPath && !(await options.canReadPath(dir, 'directory'))) continue;
    const own = useGitignore && (!options.canReadPath || await options.canReadPath(join(dir, '.gitignore'), 'file')) ? await loadGitignore(dir) : null;
    const matchers = own ? [...inherited, own] : inherited;

    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue; // unreadable directory
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const subdirs: string[] = [];
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!ALWAYS_SKIP.has(entry.name) && !ignored(matchers, abs, true)) subdirs.push(abs);
      } else if (entry.isFile() && !ignored(matchers, abs, false)) {
        if (options.canReadPath && !(await options.canReadPath(abs, 'file'))) continue;
        yield abs;
      }
    }
    for (const sub of subdirs.reverse()) stack.push({ dir: sub, matchers });
  }
}

/** Heuristic: a NUL byte in the first 8 KB means binary. */
export function looksBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8192).includes(0);
}
