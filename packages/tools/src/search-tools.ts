import { readFile, stat } from 'node:fs/promises';
import { relative } from 'node:path';
import picomatch from 'picomatch';
import { displayPath, resolvePath, toPosix } from './paths.js';
import { ToolError, defineTool } from './types.js';
import { looksBinary, walkFiles } from './walk.js';

const MAX_GLOB_RESULTS = 200;
const MAX_SCAN_FILES = 50_000;
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const MAX_GREP_OUTPUT_CHARS = 30_000;
const MAX_GREP_LINE_CHARS = 300;

async function isDirectory(abs: string): Promise<boolean | null> {
  try {
    return (await stat(abs)).isDirectory();
  } catch {
    return null;
  }
}

/** Matches `pattern` against paths relative to `base`; patterns without "/" also match bare file names. */
function pathMatcher(pattern: string): (rel: string) => boolean {
  return picomatch(pattern, { dot: true, basename: !pattern.includes('/'), windows: false });
}

export const globTool = defineTool<{ pattern: string; path?: string }>({
  name: 'glob',
  description:
    'Find files by glob pattern, e.g. "**/*.ts" or "src/**/test*.py". Respects .gitignore. ' +
    `Returns up to ${MAX_GLOB_RESULTS} paths, most recently modified first.`,
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Glob pattern' },
      path: { type: 'string', description: 'Directory to search. Default: the working directory' },
    },
    required: ['pattern'],
  },
  risk: 'read',
  summary: (i) => (i.path ? `${i.pattern} in ${i.path}` : i.pattern),
  subject: (i) => ({ kind: 'path', path: i.path ?? '.' }),
  async run(input, ctx) {
    const base = resolvePath(ctx, input.path ?? '.');
    if ((await isDirectory(base)) !== true) throw new ToolError(`Not a directory: ${input.path}`);
    const match = pathMatcher(input.pattern);
    const found: { abs: string; mtime: number }[] = [];
    let scanned = 0;
    for await (const abs of walkFiles(base, { signal: ctx.signal, canReadPath: ctx.canReadPath })) {
      if (++scanned > MAX_SCAN_FILES) break;
      if (match(toPosix(relative(base, abs)))) found.push({ abs, mtime: (await stat(abs)).mtimeMs });
    }
    if (found.length === 0) return { output: 'No files found.' };
    found.sort((a, b) => b.mtime - a.mtime);
    const shown = found.slice(0, MAX_GLOB_RESULTS).map((f) => displayPath(ctx, f.abs));
    const more = found.length > shown.length ? `\n… ${found.length - shown.length} more (narrow the pattern)` : '';
    return { output: shown.join('\n') + more, meta: { count: found.length } };
  },
});

interface GrepInput {
  pattern: string;
  path?: string;
  glob?: string;
  ignore_case?: boolean;
  output_mode?: 'content' | 'files' | 'count';
  context?: number;
}

export const grepTool = defineTool<GrepInput>({
  name: 'grep',
  description:
    'Search file contents with a regular expression (JavaScript syntax). Respects .gitignore and skips binary files. ' +
    'output_mode: "content" (matching lines with line numbers, default), "files" (paths only) or "count".',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regular expression' },
      path: { type: 'string', description: 'File or directory to search. Default: the working directory' },
      glob: { type: 'string', description: 'Only search files matching this glob, e.g. "*.ts"' },
      ignore_case: { type: 'boolean', description: 'Case-insensitive search' },
      output_mode: { type: 'string', enum: ['content', 'files', 'count'] },
      context: { type: 'integer', description: 'Lines of context around each match (content mode)' },
    },
    required: ['pattern'],
  },
  risk: 'read',
  subject: (i) => ({ kind: 'path', path: i.path ?? '.' }),
  summary: (i) => `/${i.pattern}/${i.path ? ` in ${i.path}` : ''}${i.glob ? ` (${i.glob})` : ''}`,
  async run(input, ctx) {
    let regex: RegExp;
    try {
      regex = new RegExp(input.pattern, input.ignore_case ? 'i' : '');
    } catch (err) {
      throw new ToolError(`Invalid regular expression: ${(err as Error).message}`);
    }
    const target = resolvePath(ctx, input.path ?? '.');
    const dir = await isDirectory(target);
    if (dir === null) throw new ToolError(`Path not found: ${input.path}`);
    const mode = input.output_mode ?? 'content';
    const context = Math.min(Math.max(0, input.context ?? 0), 10);
    const fileFilter = input.glob ? pathMatcher(input.glob) : null;

    const files: AsyncIterable<string> = dir ? walkFiles(target, { signal: ctx.signal, canReadPath: ctx.canReadPath }) : (async function* () { yield target; })();
    const out: string[] = [];
    let chars = 0;
    let matchCount = 0;
    let fileCount = 0;
    let truncated = false;
    let scanned = 0;

    for await (const abs of files) {
      if (ctx.canReadPath && !(await ctx.canReadPath(abs, 'file'))) continue;
      if (++scanned > MAX_SCAN_FILES) break;
      if (fileFilter && dir && !fileFilter(toPosix(relative(target, abs)))) continue;
      let buf: Buffer;
      try {
        if ((await stat(abs)).size > MAX_GREP_FILE_BYTES) continue;
        buf = await readFile(abs);
      } catch {
        continue;
      }
      if (looksBinary(buf)) continue;
      const lines = buf.toString('utf8').split(/\r?\n/);
      const hits: number[] = [];
      lines.forEach((line, i) => regex.test(line) && hits.push(i));
      if (hits.length === 0) continue;
      fileCount++;
      matchCount += hits.length;
      const shown = displayPath(ctx, abs);

      let block: string;
      if (mode === 'files') block = shown;
      else if (mode === 'count') block = `${shown}: ${hits.length}`;
      else {
        const hitSet = new Set(hits);
        const wanted = new Set<number>();
        for (const h of hits) for (let i = Math.max(0, h - context); i <= Math.min(lines.length - 1, h + context); i++) wanted.add(i);
        const rows: string[] = [];
        let prev = -2;
        for (const i of [...wanted].sort((a, b) => a - b)) {
          if (context && prev >= 0 && i > prev + 1) rows.push('--');
          const sepChar = hitSet.has(i) ? ':' : '-';
          const text = lines[i]!.length > MAX_GREP_LINE_CHARS ? `${lines[i]!.slice(0, MAX_GREP_LINE_CHARS)}…` : lines[i]!;
          rows.push(`${shown}${sepChar}${i + 1}${sepChar}${text}`);
          prev = i;
        }
        block = rows.join('\n');
      }
      if (chars + block.length > MAX_GREP_OUTPUT_CHARS) {
        truncated = true;
        break;
      }
      out.push(block);
      chars += block.length + 1;
    }

    if (out.length === 0) return { output: 'No matches.' };
    const note = truncated ? '\n\n(output truncated — narrow the search with path, glob or a more specific pattern)' : '';
    return { output: out.join('\n') + note, meta: { matches: matchCount, files: fileCount } };
  },
});
