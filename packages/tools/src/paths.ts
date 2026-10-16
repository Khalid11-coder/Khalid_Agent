import { isAbsolute, relative, resolve, sep } from 'node:path';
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

/** Refuses changes outside the project root. */
export function assertWritable(ctx: ToolContext, abs: string): void {
  if (!isInside(ctx.root, abs)) {
    throw new ToolError(`Refusing to change ${abs}: it is outside the project folder (${ctx.root}).`);
  }
}

/** Path as shown to the model and the user: relative to cwd when inside it, forward slashes. */
export function displayPath(ctx: ToolContext, abs: string): string {
  if (!isInside(ctx.cwd, abs)) return abs;
  return relative(ctx.cwd, abs).split(sep).join('/') || '.';
}

export const toPosix = (p: string): string => p.split(sep).join('/');
