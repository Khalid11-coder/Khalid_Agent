import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface NewProjectOptions {
  /** Run `git init` (skipped with a warning if git is not installed). */
  git?: boolean;
  /** Create an AGENTS.md the agent reads as project instructions. */
  instructions?: boolean;
}

export interface NewProjectResult {
  path: string;
  git: boolean;
  warnings: string[];
}

const INVALID_CHARS = /[<>:"/\\|?*\u0000-\u001f]/;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** Checks a folder name against Windows (the strictest) rules. Returns an error message or null. */
export function projectNameError(name: string): string | null {
  const n = name.trim();
  if (!n) return 'The project name is empty';
  if (n.length > 100) return 'The project name is too long (max 100 characters)';
  if (INVALID_CHARS.test(n)) return 'The project name cannot contain < > : " / \\ | ? *';
  if (RESERVED.test(n)) return `"${n}" is a reserved name on Windows`;
  if (/[. ]$/.test(n)) return 'The project name cannot end with a dot or a space';
  if (n === '.' || n === '..') return 'Invalid project name';
  return null;
}

function agentsTemplate(name: string): string {
  return [
    `# ${name}`,
    '',
    'Instructions for Khalid_Agent in this project. They are added to every conversation here.',
    '',
    '## Project',
    '- What this project is:',
    '- Tech stack:',
    '',
    '## Conventions',
    '- How to build:',
    '- How to run the tests:',
    '- Code style:',
    '',
  ].join('\n');
}

function gitInit(cwd: string): Promise<string | null> {
  return new Promise((done) => {
    execFile('git', ['init'], { cwd, windowsHide: true, timeout: 20_000 }, (err) => {
      if (!err) return done(null);
      const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
      done(missing ? 'git is not installed, so no repository was created' : `git init failed: ${err.message}`);
    });
  });
}

/** Creates `<parent>/<name>` (it must not exist or must be empty) and sets it up as a project folder. */
export async function createProjectFolder(parent: string, name: string, options: NewProjectOptions = {}): Promise<NewProjectResult> {
  const error = projectNameError(name);
  if (error) throw new Error(error);
  const base = resolve(parent);
  if (!existsSync(base) || !statSync(base).isDirectory()) throw new Error(`The location does not exist: ${base}`);
  const path = join(base, name.trim());
  if (existsSync(path)) {
    if (!statSync(path).isDirectory()) throw new Error(`A file named "${name.trim()}" already exists there`);
    if (readdirSync(path).length > 0) throw new Error(`A folder named "${name.trim()}" already exists there and is not empty. Use "Open folder" instead.`);
  }
  mkdirSync(path, { recursive: true });

  const warnings: string[] = [];
  if (options.instructions) writeFileSync(join(path, 'AGENTS.md'), agentsTemplate(name.trim()), 'utf8');
  let git = false;
  if (options.git) {
    const problem = await gitInit(path);
    if (problem) warnings.push(problem);
    else git = true;
  }
  return { path, git, warnings };
}
