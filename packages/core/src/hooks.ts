import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runCommand } from '@khalid-agent/tools';
import type { HookEvent, ResolvedHook } from './extensions.js';
import type { TaskExecution } from './tasks.js';

/**
 * Hooks: user-configured shell commands run on agent events.
 *
 *   PreToolUse        before a tool runs — exit code 2 blocks the call (output is told to the model)
 *   PostToolUse       after a tool ran — exit code 2 sends the output back to the model as feedback
 *   UserPromptSubmit  before a message is sent — exit 2 blocks it; other output is added as context
 *   Stop              when a turn ends
 *
 * Commands get KA_EVENT, KA_TOOL, KA_TOOL_INPUT (JSON), KA_FILE, KA_SESSION_ID and KA_PROJECT_DIR in the
 * environment, and the same data as JSON on stdin. Any other non-zero exit is reported but not acted on.
 */

export interface HookPayload {
  event: HookEvent;
  sessionId: string;
  projectDir: string;
  tool?: string;
  input?: Record<string, unknown>;
  output?: string;
  prompt?: string;
}

export interface HookRun {
  event: HookEvent;
  command: string;
  exitCode: number | null;
  /** Exit code 2: the hook asks to block (Pre/Prompt) or to give feedback (Post). */
  blocking: boolean;
  output: string;
  timedOut: boolean;
}

const DEFAULT_TIMEOUT_S = 60;

function matches(hook: ResolvedHook, tool: string | undefined): boolean {
  const pattern = hook.hook.matcher?.trim();
  if (!pattern || pattern === '*') return true;
  if (!tool) return false;
  try {
    return new RegExp(`^(?:${pattern})$`).test(tool);
  } catch {
    return false;
  }
}

/** Runs every trusted hook for `payload.event` (in order) and returns what each did. */
export async function runHooks(hooks: ResolvedHook[], payload: HookPayload, signal: AbortSignal, execution?: TaskExecution, replayPrompt = false): Promise<HookRun[]> {
  const selected = hooks.filter((h) => h.trusted && h.event === payload.event && matches(h, payload.tool));
  const runs: HookRun[] = [];
  const path = typeof payload.input?.path === 'string' ? resolve(payload.projectDir, payload.input.path) : '';
  const env = {
    KA_EVENT: payload.event,
    KA_TOOL: payload.tool ?? '',
    KA_TOOL_INPUT: payload.input ? JSON.stringify(payload.input).slice(0, 8000) : '',
    KA_FILE: path,
    KA_SESSION_ID: payload.sessionId,
    KA_PROJECT_DIR: payload.projectDir,
  };
  for (const [index, h] of selected.entries()) {
    if (signal.aborted) break;
    if (replayPrompt && payload.event === 'UserPromptSubmit' && execution) {
      const previous = execution.promptHook(payload.sessionId, h.fingerprint, index);
      if (previous && previous.status !== 'not_applied') {
        const meta = previous.result?.meta;
        if (!meta || !('exitCode' in meta)) throw new Error('The interrupted prompt hook result is unavailable. Cancel this task after reviewing the hook and start a new one.');
        runs.push({ event: payload.event, command: h.hook.command, exitCode: meta.exitCode as number | null,
          blocking: meta.exitCode === 2, output: previous.result?.output ?? '', timedOut: Boolean(meta.timedOut) });
        continue;
      }
    }
    if (execution?.repeatedHook(h.fingerprint, index, payload as unknown as Record<string, unknown>) &&
      !(await execution.approveRepeatedHook(payload.event, h.hook.command))) {
      runs.push({ event: payload.event, command: h.hook.command, exitCode: 2, blocking: true,
        output: 'The user did not approve repeating this previously completed hook.', timedOut: false });
      continue;
    }
    const action = execution?.begin({ sessionId: payload.sessionId, callId: randomUUID(), tool: `hook:${payload.event}`,
      input: { command: h.hook.command, payload, fingerprint: h.fingerprint, index }, risk: 'execute', kind: 'hook' });
    try {
    const result = await runCommand(h.hook.command, {
      cwd: payload.projectDir,
      timeoutMs: (h.hook.timeout ?? DEFAULT_TIMEOUT_S) * 1000,
      signal,
      env,
      input: JSON.stringify(payload),
    });
    if (action) execution!.finish(action, { output: result.output.trim().slice(0, 4000), isError: result.exitCode !== 0,
      meta: { exitCode: result.exitCode, timedOut: result.timedOut } }, result.timedOut || result.aborted);
    runs.push({
      event: payload.event,
      command: h.hook.command,
      exitCode: result.exitCode,
      blocking: result.exitCode === 2,
      output: result.output.trim().slice(0, 4000),
      timedOut: result.timedOut,
    });
    } catch (err) {
      if (action) execution!.finish(action, { output: err instanceof Error ? err.message : String(err), isError: true }, signal.aborted);
      throw err;
    }
  }
  return runs;
}
