import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { realpath } from 'node:fs/promises';
import { ToolError, type ToolContext } from './types.js';

const isWindows = process.platform === 'win32';

export function resolvePath(ctx: ToolContext, path: string): string {
  if (!path?.trim()) throw new ToolError('path is empty');
  return resolve(ctx.cwd, path.trim());
}

export function isInside(root: string, path: string): boolean {
  const rel = relative(isWindows ? root.toLowerCase() : root, isWindows ? path.toLowerCase() : path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Resolve existing ancestors too, so a new file cannot escape through a directory junction. */
export async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    const parent = dirname(path);
    if (parent === path) throw err;
    return join(await canonicalPath(parent), basename(path));
  }
}

/** Refuses lexical paths and resolved targets outside the project root. */
export async function assertWritable(ctx: ToolContext, abs: string): Promise<void> {
  if (!isInside(ctx.root, abs) || !isInside(await canonicalPath(ctx.root), await canonicalPath(abs))) {
    throw new ToolError(`Refusing to change ${abs}: it is outside the project folder (${ctx.root}).`);
  }
}

export async function assertReadable(ctx: ToolContext, abs: string, kind: 'file' | 'directory' = 'file'): Promise<void> {
  if (ctx.canReadPath && !(await ctx.canReadPath(abs, kind))) throw new ToolError('This path is restricted by a read permission rule.');
}

/** Path as shown to the model and the user: relative to cwd when inside it, forward slashes. */
export function displayPath(ctx: ToolContext, abs: string): string {
  if (!isInside(ctx.cwd, abs)) return abs;
  return relative(ctx.cwd, abs).split(sep).join('/') || '.';
}

export const toPosix = (p: string): string => p.split(sep).join('/');
