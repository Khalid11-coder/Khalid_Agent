import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorktree, inspectWorktree } from '../src/index.js';

let base: string;
let project: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: project, windowsHide: true, stdio: 'pipe' });
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'ka-worktree-')); project = join(base, 'source'); mkdirSync(project);
  git('init'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test');
  writeFileSync(join(project, 'file.txt'), 'committed'); git('add', 'file.txt'); git('commit', '-m', 'initial');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('separate Git worktrees', () => {
  it('uses the selected commit and leaves uncommitted and untracked files in the source', async () => {
    writeFileSync(join(project, 'file.txt'), 'dirty'); writeFileSync(join(project, 'new.txt'), 'untracked');
    const plan = await inspectWorktree(project);
    expect(plan.hasChanges).toBe(true);
    const result = await createWorktree(project, base, plan.commit);
    expect(readFileSync(join(result.path, 'file.txt'), 'utf8')).toBe('committed');
    expect(readFileSync(join(project, 'file.txt'), 'utf8')).toBe('dirty');
    expect(() => readFileSync(join(result.path, 'new.txt'))).toThrow();
    expect(git('worktree', 'list', '--porcelain').toString()).toContain(result.path.replaceAll('\\', '/'));
  }, 30_000);
  it('rejects a changed commit and a destination inside the project', async () => {
    const plan = await inspectWorktree(project);
    await expect(createWorktree(project, base, '0'.repeat(40))).rejects.toThrow(/commit changed/i);
    await expect(createWorktree(project, project, plan.commit)).rejects.toThrow(/outside/i);
  }, 30_000);
});
