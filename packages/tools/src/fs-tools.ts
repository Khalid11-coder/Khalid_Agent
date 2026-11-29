import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { unifiedDiff } from './diff.js';
import { assertReadable, assertWritable, displayPath, resolvePath } from './paths.js';
import { ToolError, defineTool, type ToolContext } from './types.js';
import { looksBinary } from './walk.js';

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const DEFAULT_LINE_LIMIT = 2000;
const MAX_LINE_CHARS = 2000;
const MAX_OUTPUT_CHARS = 60_000;

async function statOrNull(abs: string) {
  try {
    return await stat(abs);
  } catch {
    return null;
  }
}

/** Existing files must have been read (and not changed since) before the agent may modify them. */
async function assertFreshRead(ctx: ToolContext, abs: string): Promise<void> {
  await assertReadable(ctx, abs);
  const st = await statOrNull(abs);
  if (!st) return;
  const readAt = ctx.state.readFiles.get(abs);
  if (readAt === undefined) throw new ToolError(`Read ${displayPath(ctx, abs)} with read_file before changing it.`);
  if (st.mtimeMs !== readAt) throw new ToolError(`${displayPath(ctx, abs)} changed since you read it. Read it again first.`);
}

async function readText(abs: string): Promise<string> {
  const buf = await readFile(abs);
  if (looksBinary(buf)) throw new ToolError('This is a binary file; it cannot be edited as text.');
  return buf.toString('utf8');
}

async function writeAndTrack(ctx: ToolContext, abs: string, content: string): Promise<void> {
  await ctx.beforeWrite?.(abs);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, content, 'utf8');
  ctx.state.readFiles.set(abs, (await stat(abs)).mtimeMs);
}

export const readFileTool = defineTool<{ path: string; offset?: number; limit?: number }>({
  name: 'read_file',
  description:
    'Read a text file. Returns numbered lines ("<n>\\t<line>"). For large files, pass offset (1-based first line) and limit. ' +
    'You must read a file before editing or overwriting it.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path, absolute or relative to the working directory' },
      offset: { type: 'integer', description: 'First line to read (1-based). Default 1' },
      limit: { type: 'integer', description: `Number of lines to read. Default ${DEFAULT_LINE_LIMIT}` },
    },
    required: ['path'],
  },
  risk: 'read',
  summary: (i) => i.path + (i.offset ? `:${i.offset}` : ''),
  subject: (i) => ({ kind: 'path', path: i.path }),
  async run(input, ctx) {
    const abs = resolvePath(ctx, input.path);
    await assertReadable(ctx, abs);
    const st = await statOrNull(abs);
    if (!st) throw new ToolError(`File not found: ${input.path}`);
    if (st.isDirectory()) throw new ToolError(`${input.path} is a directory. Use list_dir or glob.`);
    if (st.size > MAX_FILE_BYTES) throw new ToolError(`File is too large (${st.size} bytes). Use grep to find the relevant part.`);

    const buf = await readFile(abs);
    if (looksBinary(buf)) return { output: `(binary file, ${st.size} bytes)` };
    ctx.state.readFiles.set(abs, st.mtimeMs);
    const text = buf.toString('utf8');
    if (text.length === 0) return { output: '(empty file)' };

    const lines = text.split(/\r?\n/);
    if (lines.at(-1) === '') lines.pop();
    const start = Math.max(1, input.offset ?? 1);
    const limit = Math.max(1, input.limit ?? DEFAULT_LINE_LIMIT);
    const end = Math.min(lines.length, start + limit - 1);
    if (start > lines.length) throw new ToolError(`offset ${start} is past the end of the file (${lines.length} lines)`);

    let output = '';
    let shownEnd = start - 1;
    for (let n = start; n <= end; n++) {
      let line = lines[n - 1]!;
      if (line.length > MAX_LINE_CHARS) line = `${line.slice(0, MAX_LINE_CHARS)}… [line truncated]`;
      const row = `${String(n).padStart(6)}\t${line}\n`;
      if (output.length + row.length > MAX_OUTPUT_CHARS) break;
      output += row;
      shownEnd = n;
    }
    if (shownEnd < lines.length) output += `\n(showing lines ${start}-${shownEnd} of ${lines.length}; use offset to read more)`;
    return { output: output.trimEnd(), meta: { lines: lines.length } };
  },
});

export const writeFileTool = defineTool<{ path: string; content: string }>({
  name: 'write_file',
  description: 'Create a file, or overwrite one completely. Creates parent folders. Prefer edit_file for changes to existing files.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path, absolute or relative to the working directory' },
      content: { type: 'string', description: 'The full file content' },
    },
    required: ['path', 'content'],
  },
  risk: 'write',
  summary: (i) => i.path,
  subject: (i) => ({ kind: 'path', path: i.path }),
  async preview(input, ctx) {
    const abs = resolvePath(ctx, input.path);
    await assertWritable(ctx, abs);
    await assertFreshRead(ctx, abs);
    const before = (await statOrNull(abs)) ? await readText(abs) : '';
    return { diff: unifiedDiff(displayPath(ctx, abs), before, input.content).diff };
  },
  async run(input, ctx) {
    const abs = resolvePath(ctx, input.path);
    await assertWritable(ctx, abs);
    await assertFreshRead(ctx, abs);
    const existed = (await statOrNull(abs)) !== null;
    const before = existed ? await readText(abs) : '';
    const { diff, added, removed } = unifiedDiff(displayPath(ctx, abs), before, input.content);
    if (!existed || before !== input.content) await writeAndTrack(ctx, abs, input.content);
    const lines = input.content.split('\n').length;
    return {
      output: existed ? `Updated ${displayPath(ctx, abs)} (+${added} −${removed} lines)` : `Created ${displayPath(ctx, abs)} (${lines} line${lines === 1 ? '' : 's'})`,
      meta: { diff, added, removed, created: !existed },
    };
  },
});

interface EditInput {
  path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

function formatEditSnippet(content: string, newString: string, contextLines = 4, maxSnippetLines = 25): string {
  if (!content) return '';
  let normalizedNew = newString;
  if (normalizedNew && !content.includes(normalizedNew) && content.includes('\r\n') && !newString.includes('\r\n')) {
    normalizedNew = newString.replace(/\r?\n/g, '\r\n');
  }
  const idx = normalizedNew ? content.indexOf(normalizedNew) : 0;
  if (idx < 0) return '';
  const startLine = content.slice(0, idx).split(/\r?\n/).length;
  const newLinesCount = Math.max(1, normalizedNew.split(/\r?\n/).length);
  const lines = content.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const from = Math.max(1, startLine - contextLines);
  const to = Math.min(lines.length, startLine + newLinesCount - 1 + contextLines, from + maxSnippetLines - 1);
  const rows: string[] = [];
  for (let n = from; n <= to; n++) {
    let line = lines[n - 1] ?? '';
    if (line.length > 300) line = `${line.slice(0, 300)}…`;
    rows.push(`${String(n).padStart(6)}\t${line}`);
  }
  return rows.length ? `\n\nUpdated lines (${from}-${to}):\n${rows.join('\n')}` : '';
}

/** Applies an exact-match replacement, adapting to the file's line endings. */
function applyEdit(content: string, input: EditInput, path: string): { next: string; count: number } {
  if (input.old_string === input.new_string) throw new ToolError('old_string and new_string are identical — nothing to change.');
  if (input.old_string === '') throw new ToolError('old_string is empty. To create a file use write_file.');
  let oldStr = input.old_string;
  let newStr = input.new_string;
  let count = content.split(oldStr).length - 1;
  if (count === 0 && content.includes('\r\n') && !oldStr.includes('\r\n')) {
    const crlfOld = oldStr.replace(/\n/g, '\r\n');
    const crlfCount = content.split(crlfOld).length - 1;
    if (crlfCount > 0) {
      oldStr = crlfOld;
      newStr = newStr.replace(/\r?\n/g, '\r\n');
      count = crlfCount;
    }
  }
  if (count === 0) {
    throw new ToolError(`old_string was not found in ${path}. It must match exactly, including whitespace and indentation. Read the file again if unsure.`);
  }
  if (count > 1 && !input.replace_all) {
    throw new ToolError(`old_string appears ${count} times in ${path}. Include more surrounding lines to make it unique, or set replace_all.`);
  }
  return { next: input.replace_all ? content.split(oldStr).join(newStr) : content.replace(oldStr, () => newStr), count };
}

export const editFileTool = defineTool<EditInput>({
  name: 'edit_file',
  description:
    'Replace an exact string in a file. old_string must match the file exactly (whitespace included) and be unique, ' +
    'unless replace_all is true. Read the file first. Keep old_string small but unique.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path, absolute or relative to the working directory' },
      old_string: { type: 'string', description: 'Exact text to replace' },
      new_string: { type: 'string', description: 'Replacement text' },
      replace_all: { type: 'boolean', description: 'Replace every occurrence. Default false' },
    },
    required: ['path', 'old_string', 'new_string'],
  },
  risk: 'write',
  summary: (i) => i.path,
  subject: (i) => ({ kind: 'path', path: i.path }),
  async preview(input, ctx) {
    const abs = resolvePath(ctx, input.path);
    await assertWritable(ctx, abs);
    if (!(await statOrNull(abs))) throw new ToolError(`File not found: ${input.path}`);
    await assertFreshRead(ctx, abs);
    const before = await readText(abs);
    return { diff: unifiedDiff(displayPath(ctx, abs), before, applyEdit(before, input, input.path).next).diff };
  },
  async run(input, ctx) {
    const abs = resolvePath(ctx, input.path);
    await assertWritable(ctx, abs);
    if (!(await statOrNull(abs))) throw new ToolError(`File not found: ${input.path}`);
    await assertFreshRead(ctx, abs);
    const before = await readText(abs);
    const { next, count } = applyEdit(before, input, input.path);
    const { diff, added, removed } = unifiedDiff(displayPath(ctx, abs), before, next);
    await writeAndTrack(ctx, abs, next);
    const snippet = formatEditSnippet(next, input.new_string);
    return {
      output: `Edited ${displayPath(ctx, abs)}: ${count} replacement${count === 1 ? '' : 's'} (+${added} −${removed} lines)${snippet}`,
      meta: { diff, added, removed },
    };
  },
});

const MAX_DIR_ENTRIES = 500;

export const listDirTool = defineTool<{ path?: string }>({
  name: 'list_dir',
  description: 'List the entries of a directory (one level). Folders end with "/".',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string', description: 'Directory path. Default: the working directory' } },
  },
  risk: 'read',
  summary: (i) => i.path ?? '.',
  subject: (i) => ({ kind: 'path', path: i.path ?? '.' }),
  async run(input, ctx) {
    const abs = resolvePath(ctx, input.path ?? '.');
    await assertReadable(ctx, abs, 'directory');
    let entries;
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch {
      throw new ToolError(`Not a readable directory: ${input.path ?? '.'}`);
    }
    if (ctx.canReadPath) {
      const visible = await Promise.all(entries.map((e) => ctx.canReadPath!(join(abs, e.name), e.isDirectory() ? 'directory' : 'file')));
      entries = entries.filter((_, i) => visible[i]);
    }
    const names = entries
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort((a, b) => Number(b.endsWith('/')) - Number(a.endsWith('/')) || a.localeCompare(b));
    if (names.length === 0) return { output: '(empty directory)' };
    const shown = names.slice(0, MAX_DIR_ENTRIES);
    const more = names.length > shown.length ? `\n… and ${names.length - shown.length} more` : '';
    return { output: `${displayPath(ctx, join(abs))}:\n${shown.join('\n')}${more}` };
  },
});
