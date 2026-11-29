import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { collapseRepeatedLines, detectShell, killTree, resolveCommandCwd, runCommand, shellArgs } from './shell.js';
import { defineTool, ToolError, type ToolContext } from './types.js';

interface ManagedProcess {
  id: string; command: string; child: ChildProcess; output: string; dropped: number;
  startedAt: number; endedAt: number | null; exitCode: number | null; signal: string | null;
  stopRequested: boolean; closed: Promise<void>;
}
const OUTPUT_LIMIT = 50_000;
const PROCESS_LIMIT = 10;

/** Processes belong to one chat and this application instance. No PID is reused for control. */
export class ProcessManager {
  private entries = new Map<string, ManagedProcess>();
  private shuttingDown = false;

  async start(command: string, cwd: string, signal: AbortSignal): Promise<ReturnType<ProcessManager['describe']>> {
    if (this.shuttingDown) throw new ToolError('Process manager is closed');
    if (!command.trim()) throw new ToolError('command is empty');
    signal.throwIfAborted();
    if ([...this.entries.values()].filter((entry) => entry.endedAt === null).length >= PROCESS_LIMIT) throw new ToolError('Too many running processes in this chat');
    // Keep a bounded history as well as bounded output.
    while (this.entries.size >= 50) {
      const oldest = [...this.entries.values()].find((entry) => entry.endedAt !== null);
      if (!oldest) break;
      this.entries.delete(oldest.id);
    }
    const shell = detectShell();
    const child = spawn(shell.file, shellArgs(shell, command), {
      cwd, env: { ...process.env, PAGER: 'cat', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1', FORCE_COLOR: '0' },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32',
    });
    let finish!: () => void;
    const entry: ManagedProcess = { id: randomUUID(), command, child, output: '', dropped: 0, startedAt: Date.now(), endedAt: null,
      exitCode: null, signal: null, stopRequested: false, closed: new Promise((resolve) => { finish = resolve; }) };
    this.entries.set(entry.id, entry);
    const append = (chunk: string) => {
      entry.output += chunk;
      if (entry.output.length > OUTPUT_LIMIT) { entry.dropped += entry.output.length - OUTPUT_LIMIT; entry.output = entry.output.slice(-OUTPUT_LIMIT); }
    };
    child.stdout!.setEncoding('utf8').on('data', append);
    child.stderr!.setEncoding('utf8').on('data', append);
    child.once('close', (code, endedSignal) => { entry.endedAt = Date.now(); entry.exitCode = code; entry.signal = endedSignal; finish(); });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
    } catch (error) {
      this.entries.delete(entry.id);
      throw new ToolError(`Could not start ${shell.file}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (signal.aborted || this.shuttingDown) { this.stopEntry(entry); await entry.closed; throw new ToolError('Process start interrupted'); }
    return this.describe(entry);
  }
  private describe(entry: ManagedProcess) {
    return { id: entry.id, command: entry.command, pid: entry.child.pid ?? null, running: entry.endedAt === null,
      startedAt: entry.startedAt, endedAt: entry.endedAt, exitCode: entry.exitCode, signal: entry.signal,
      stopRequested: entry.stopRequested, droppedCharacters: entry.dropped, output: collapseRepeatedLines(entry.output) };
  }
  inspect(id?: string) {
    if (!id) return [...this.entries.values()].map((entry) => this.describe(entry));
    return this.describe(this.require(id));
  }
  private require(id: string): ManagedProcess {
    const entry = this.entries.get(id);
    if (!entry) throw new ToolError('Process not found in this chat and application instance');
    return entry;
  }
  private stopEntry(entry: ManagedProcess): void {
    if (entry.endedAt !== null || entry.stopRequested) return;
    entry.stopRequested = true;
    // Never signal a PID after its child has exited: the OS may have reused it.
    if (entry.child.pid !== undefined && entry.child.exitCode === null && entry.child.signalCode === null) killTree(entry.child.pid);
  }
  async stop(id: string) {
    const entry = this.require(id);
    this.stopEntry(entry);
    await this.waitForExit(entry);
    return this.describe(entry);
  }
  private async waitForExit(entry: ManagedProcess): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([entry.closed, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ToolError(`Could not confirm process ${entry.id} stopped; inspect it manually`)), 10_000);
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }
  shutdown(): void { this.shuttingDown = true; for (const entry of this.entries.values()) this.stopEntry(entry); }
  async dispose(): Promise<void> { this.shutdown(); await Promise.all([...this.entries.values()].map((entry) => this.waitForExit(entry))); }
}

function manager(ctx: ToolContext): ProcessManager {
  if (!ctx.state.processes) ctx.state.processes = new ProcessManager();
  return ctx.state.processes;
}

export const startProcessTool = defineTool<{ command: string; cwd?: string }>({
  name: 'start_process', risk: 'execute',
  description: 'Start a long-running non-interactive project command, such as a development server. Inspect its output with inspect_process and stop it with stop_process. It runs with the application user privileges, not in a security sandbox. Handles exist only in this chat and application instance; an abrupt application crash may leave a process running.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string' },
      cwd: { type: 'string', description: 'Optional working directory inside the project' },
    },
    required: ['command'],
  },
  summary: (input) => (input.cwd ? `[${input.cwd}] ${input.command}` : input.command),
  subject: (input) => ({ kind: 'command', command: input.command }),
  async run(input, ctx) {
    const cwd = await resolveCommandCwd(ctx, input.cwd);
    const info = await manager(ctx).start(input.command, cwd, ctx.signal);
    return { output: JSON.stringify(info), meta: { process: info } };
  },
});
export const inspectProcessTool = defineTool<{ id?: string }>({
  name: 'inspect_process', risk: 'read', description: 'List this chat’s managed processes or inspect the latest bounded output and exit status of one process.',
  parameters: { type: 'object', properties: { id: { type: 'string' } } },
  summary: (input) => input.id ? `Inspect process ${input.id}` : 'List managed processes',
  async run(input, ctx) { return { output: JSON.stringify(manager(ctx).inspect(input.id)) }; },
});
export const stopProcessTool = defineTool<{ id: string }>({
  name: 'stop_process', risk: 'execute', description: 'Stop a process started in this chat and wait for it to exit.',
  parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  summary: (input) => `Stop process ${input.id}`,
  async run(input, ctx) { const info = await manager(ctx).stop(input.id); return { output: JSON.stringify(info), meta: { process: info } }; },
});
export const verifyCommandTool = defineTool<{ criterion: string; command: string; cwd?: string; timeout_ms?: number }>({
  name: 'verify_command', risk: 'execute',
  description: 'Run a non-interactive verification command for one stated criterion. Records the actual exit code, output and timeout; exit zero alone does not prove the criterion. Commands have normal host privileges.',
  parameters: {
    type: 'object',
    properties: {
      criterion: { type: 'string' },
      command: { type: 'string' },
      cwd: { type: 'string', description: 'Optional working directory inside the project' },
      timeout_ms: { type: 'integer' },
    },
    required: ['criterion', 'command'],
  },
  summary: (input) => `Verify ${input.criterion}: ${input.cwd ? `[${input.cwd}] ` : ''}${input.command}`,
  subject: (input) => ({ kind: 'command', command: input.command }),
  async run(input, ctx) {
    if (!input.criterion.trim() || !input.command.trim()) throw new ToolError('criterion and command are required');
    const cwd = await resolveCommandCwd(ctx, input.cwd);
    const timeoutMs = Math.min(Math.max(1000, input.timeout_ms ?? 120_000), 600_000);
    const result = await runCommand(input.command, { cwd, signal: ctx.signal, timeoutMs });
    const passed = !result.timedOut && !result.aborted && result.exitCode === 0;
    return { output: `Criterion: ${input.criterion}\nCommand: ${input.command}\n${result.output || '(no output)'}\nExit code: ${result.exitCode ?? 'none'}; timed out: ${result.timedOut}; stopped: ${result.aborted}\nA passing exit code does not independently prove the criterion.`,
      isError: !passed, meta: { verification: { criterion: input.criterion, command: input.command, ...result, passed } } };
  },
});
