import { spawn } from 'node:child_process';
import { basename } from 'node:path';
import { ToolError, defineTool } from './types.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const HEAD_CHARS = 15_000;
const TAIL_CHARS = 15_000;

export type ShellKind = 'powershell' | 'cmd' | 'posix';

export interface ShellInfo {
  file: string;
  kind: ShellKind;
  label: string;
}

/** The shell commands run in: `KA_SHELL` if set, else PowerShell on Windows and $SHELL (or bash) elsewhere. */
export function detectShell(): ShellInfo {
  const file = process.env.KA_SHELL || (process.platform === 'win32' ? 'powershell.exe' : process.env.SHELL || '/bin/bash');
  const name = basename(file).toLowerCase();
  if (name.startsWith('powershell')) return { file, kind: 'powershell', label: 'Windows PowerShell 5.1' };
  if (name.startsWith('pwsh')) return { file, kind: 'powershell', label: 'PowerShell 7' };
  if (name.startsWith('cmd')) return { file, kind: 'cmd', label: 'cmd.exe' };
  return { file, kind: 'posix', label: name.replace(/\.exe$/, '') };
}

function shellArgs(shell: ShellInfo, command: string): string[] {
  switch (shell.kind) {
    case 'powershell':
      // Force UTF-8 so non-ASCII output (e.g. Arabic) survives the pipe.
      return [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        // -Command collapses a native program's exit code to 0/1; hand the real one back explicitly.
        // (A newline, not ";", so a trailing "# comment" in the command cannot swallow it.)
        `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; ${command}\n` +
          '$__kaOk = $?; if ($LASTEXITCODE) { exit $LASTEXITCODE }; if (-not $__kaOk) { exit 1 }',
      ];
    case 'cmd':
      return ['/d', '/s', '/c', command];
    case 'posix':
      return ['-c', command];
  }
}

/** Keeps the start and end of very long output. */
class OutputBuffer {
  private head = '';
  private tail = '';
  private dropped = 0;

  push(chunk: string): void {
    if (this.head.length < HEAD_CHARS) {
      const take = HEAD_CHARS - this.head.length;
      this.head += chunk.slice(0, take);
      chunk = chunk.slice(take);
    }
    if (!chunk) return;
    this.tail += chunk;
    if (this.tail.length > TAIL_CHARS) {
      this.dropped += this.tail.length - TAIL_CHARS;
      this.tail = this.tail.slice(-TAIL_CHARS);
    }
  }

  toString(): string {
    if (!this.dropped) return this.head + this.tail;
    return `${this.head}\n\n… [${this.dropped} characters omitted] …\n\n${this.tail}`;
  }
}

function killTree(pid: number): void {
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else process.kill(-pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

export interface CommandResult {
  output: string;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}

export interface RunCommandOptions {
  cwd: string;
  timeoutMs: number;
  signal: AbortSignal;
  shell?: ShellInfo;
  /** Extra environment variables. */
  env?: Record<string, string>;
  /** Written to the command's stdin (otherwise stdin is closed). */
  input?: string;
}

export function runCommand(command: string, options: RunCommandOptions): Promise<CommandResult> {
  const shell = options.shell ?? detectShell();
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(shell.file, shellArgs(shell, command), {
      cwd: options.cwd,
      env: { ...process.env, PAGER: 'cat', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1', FORCE_COLOR: '0', ...options.env },
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    if (options.input !== undefined && child.stdin) {
      child.stdin.on('error', () => {}); // the command may exit without reading
      child.stdin.end(options.input);
    }
    const buffer = new OutputBuffer();
    let timedOut = false;
    let aborted = false;
    child.stdout!.setEncoding('utf8').on('data', (d: string) => buffer.push(d));
    child.stderr!.setEncoding('utf8').on('data', (d: string) => buffer.push(d));

    const stop = () => child.pid !== undefined && killTree(child.pid);
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs);
    const onAbort = () => {
      aborted = true;
      stop();
    };
    options.signal.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => {
      clearTimeout(timer);
      options.signal.removeEventListener('abort', onAbort);
      reject(new ToolError(`Could not start ${shell.file}: ${err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      options.signal.removeEventListener('abort', onAbort);
      resolve({ output: buffer.toString().trimEnd(), exitCode: code, timedOut, aborted, durationMs: Date.now() - started });
    });
  });
}

const SHELL = detectShell();

export const runCommandTool = defineTool<{ command: string; timeout_ms?: number }>({
  name: 'run_command',
  description:
    `Run a shell command in the project folder and return its combined stdout/stderr and exit code. ` +
    `Shell: ${SHELL.label} on ${process.platform}. Commands are non-interactive (no stdin): never start editors, ` +
    `pagers, REPLs or servers that do not exit. Default timeout ${DEFAULT_TIMEOUT_MS / 1000}s, max ${MAX_TIMEOUT_MS / 1000}s.` +
    (SHELL.label === 'Windows PowerShell 5.1' ? ' PowerShell syntax only: chain with `;` (no `&&`), no `cd /d` or `dir /b`.' : ''),
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The command to run' },
      timeout_ms: { type: 'integer', description: `Timeout in milliseconds (max ${MAX_TIMEOUT_MS})` },
    },
    required: ['command'],
  },
  risk: 'execute',
  summary: (i) => i.command,
  subject: (i) => ({ kind: 'command', command: i.command }),
  async run(input, ctx) {
    if (!input.command.trim()) throw new ToolError('command is empty');
    const timeoutMs = Math.min(Math.max(1000, input.timeout_ms ?? DEFAULT_TIMEOUT_MS), MAX_TIMEOUT_MS);
    const r = await runCommand(input.command, { cwd: ctx.cwd, timeoutMs, signal: ctx.signal, shell: SHELL });
    let status = `Exit code: ${r.exitCode ?? 'none'}`;
    if (r.timedOut) status = `Timed out after ${timeoutMs / 1000}s (process killed)`;
    if (r.aborted) status = 'Stopped by the user (process killed)';
    return {
      output: `${r.output || '(no output)'}\n\n${status}`,
      isError: r.timedOut || r.aborted || r.exitCode !== 0,
      meta: { exitCode: r.exitCode, timedOut: r.timedOut, durationMs: r.durationMs },
    };
  },
});
