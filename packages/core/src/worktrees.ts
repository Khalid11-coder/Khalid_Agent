import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export interface WorktreePlan { root: string; commit: string; hasChanges: boolean }
export interface WorktreeResult extends WorktreePlan { path: string }

async function git(cwd: string, args: string[]): Promise<string> {
  // An unrelated inherited GIT_DIR / GIT_WORK_TREE must never redirect the operation.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  const { stdout } = await exec('git', ['--no-pager', ...args], { cwd, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, windowsHide: true, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
  return stdout;
}

export async function inspectWorktree(projectPath: string): Promise<WorktreePlan> {
  const root = realpathSync((await git(resolve(projectPath), ['rev-parse', '--show-toplevel'])).trim());
  const commit = (await git(root, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  if (!/^[a-f0-9]{40,64}$/i.test(commit)) throw new Error('Git did not return a valid commit');
  const status = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=normal']);
  return { root, commit, hasChanges: status.length > 0 };
}

/** A separate checkout of the chosen committed HEAD. No files from the dirty working tree are copied. */
export async function createWorktree(projectPath: string, parentPath: string, expectedCommit: string): Promise<WorktreeResult> {
  const plan = await inspectWorktree(projectPath);
  if (plan.commit !== expectedCommit) throw new Error('The project commit changed. Review the worktree plan again.');
  const parent = realpathSync(resolve(parentPath));
  if (!statSync(parent).isDirectory()) throw new Error('The destination must be a directory');
  const fromRoot = relative(plan.root, parent);
  if (!fromRoot || (fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot))) throw new Error('Choose a destination outside the source project');
  const name = basename(plan.root).replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 40) || 'project';
  const path = join(parent, `${name}-ka-${randomUUID().slice(0, 8)}`);
  if (existsSync(path)) throw new Error('The generated destination already exists; try again');
  // Disable checkout hooks. Git filters configured by the repository may still run during checkout.
  const disabledHooks = `${path}-no-hooks`;
  try { await git(plan.root, ['-c', `core.hooksPath=${disabledHooks}`, 'worktree', 'add', '--detach', '--', path, plan.commit]); }
  catch (error) { throw new Error(`Could not create worktree at ${path}. Git may have left a partial worktree; inspect it before retrying. ${error instanceof Error ? error.message : String(error)}`); }
  return { ...plan, path };
}
