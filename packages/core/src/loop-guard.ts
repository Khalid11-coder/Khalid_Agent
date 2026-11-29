import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Tool, ToolResult, ToolRisk, ToolState } from '@khalid-agent/tools';

export type ErrorCategory = 'invalid_action' | 'timeout' | 'execution_failure';

export interface LoopGuardOptions {
  cwd: string;
  /** Skills already present in the active (post-compaction) conversation context. */
  initialLoadedSkills?: Iterable<string>;
  /** Consecutive steps without real progress before injecting a Forced Replan directive (default: 3). */
  replanNoProgressThreshold?: number;
  /** Consecutive tool errors before injecting a Forced Replan directive (default: 3). */
  replanConsecutiveErrorsThreshold?: number;
  /** Occurrences of the exact same normalized error before injecting a Forced Replan directive (default: 2). */
  replanSameErrorThreshold?: number;
  /** Unresolved command/test failures before injecting a Forced Replan directive (default: 3). */
  replanCommandFailuresThreshold?: number;
  /** Consecutive steps without real progress before halting execution (default: 5). */
  terminateNoProgressThreshold?: number;
  /** Consecutive tool errors before halting execution (default: 6). */
  terminateConsecutiveErrorsThreshold?: number;
  /** Occurrences of the exact same normalized error before halting execution (default: 4). */
  terminateSameErrorThreshold?: number;
  /** Unresolved command/test failures before halting execution (default: 5). */
  terminateCommandFailuresThreshold?: number;
  /** Total blocked tool calls in a single turn before halting execution (default: 5). */
  terminateBlockedCallsThreshold?: number;
  /** File content oscillation (ping-pong) count before halting execution (default: 3). */
  terminateOscillationThreshold?: number;
}

export interface LoopGuardBlockDecision {
  blocked: true;
  reason: string;
  category: ErrorCategory;
}

export interface LoopGuardAllowDecision {
  blocked: false;
}

export type LoopGuardPreCheck = LoopGuardBlockDecision | LoopGuardAllowDecision;

export interface StepToolOutcome {
  toolName: string;
  risk: ToolRisk;
  summary: string;
  result: ToolResult;
  blockedByLoopGuard?: boolean;
  isNoOpWrite?: boolean;
  isFileOscillation?: boolean;
  madeProgress?: boolean;
}

interface ActionHistoryEntry {
  toolName: string;
  summary: string;
  stateSignature: string;
  lastIsError: boolean;
  lastErrorCategory?: ErrorCategory;
  lastOutputSnippet: string;
  callsAtSameState: number;
  totalCalls: number;
}

const TEST_OR_BUILD_COMMAND_RE =
  /\b(test|vitest|jest|mocha|pytest|ava|tap|cargo\s+test|go\s+test|dotnet\s+test|build|tsc|typecheck|lint|eslint|check)\b/i;

const TRIVIAL_SHELL_COMMANDS = new Set([
  'echo',
  'printf',
  'true',
  ':',
  'pwd',
  'gl',
  'get-location',
  'whoami',
  'id',
  'hostname',
  'uname',
  'date',
  'get-date',
  'write-output',
  'write-host',
  'out-null',
]);

const DIAGNOSTIC_SHELL_COMMANDS = new Set([
  'ls',
  'dir',
  'tree',
  'cat',
  'gc',
  'get-content',
  'head',
  'tail',
  'less',
  'more',
  'wc',
  'file',
  'stat',
  'readlink',
  'realpath',
  'which',
  'where',
  'where.exe',
  'gcm',
  'get-command',
  'get-item',
  'gi',
  'gci',
  'get-childitem',
  'test-path',
  'resolve-path',
  'rg',
  'grep',
  'ag',
  'fd',
  'findstr',
  'select-string',
  'sls',
  'env',
  'printenv',
  'get-alias',
]);

const NAV_SHELL_COMMANDS = new Set(['cd', 'chdir', 'set-location', 'sl', 'pushd', 'popd']);

const VERSION_CHECK_BINARIES = new Set([
  'node',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'git',
  'python',
  'python3',
  'pip',
  'cargo',
  'rustc',
  'go',
  'tsc',
  'vitest',
  'jest',
  'dotnet',
]);

const GIT_READONLY_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'ls-files',
  'describe',
  'shortlog',
  'blame',
]);

const GIT_BRANCH_MUTATING_FLAGS = new Set([
  '-d',
  '-D',
  '-m',
  '-M',
  '-c',
  '-C',
  '-f',
  '-u',
  '--delete',
  '--move',
  '--copy',
  '--force',
  '--edit-description',
  '--set-upstream-to',
  '--unset-upstream',
]);

function splitUnquotedShellSegments(command: string): string[] | null {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (quote === "'") {
      current += ch;
      if (ch === "'") {
        if (next === "'") {
          current += next;
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }

    // Outside single quotes, abort conservative classification on command substitution/backticks.
    if (ch === '`' && quote === null) return null;
    if (ch === '`' && quote === '"') {
      // PowerShell escape inside double quotes: `` `" `$
      current += ch;
      if (next !== undefined) {
        current += next;
        i++;
      }
      continue;
    }
    if (ch === '\\' && quote === '"') {
      current += ch;
      if (next !== undefined) {
        current += next;
        i++;
      }
      continue;
    }
    if (ch === '$' && next === '(') return null;

    if (quote === '"') {
      current += ch;
      if (ch === '"') quote = null;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }

    if (ch === '\\' && next !== undefined) {
      current += ch + next;
      i++;
      continue;
    }

    // Subshells/blocks/input redirection might perform side effects or hide commands.
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}' || ch === '<') return null;

    // Allow harmless stream-to-stream merges like 2>&1 or >&2, but reject file redirection (> / >>).
    if (ch === '>') {
      const rest = command.slice(i);
      const mergeMatch = /^>&\d+/.exec(rest);
      if (mergeMatch && (current.length === 0 || /\s\d*$/.test(current))) {
        current += mergeMatch[0];
        i += mergeMatch[0].length - 1;
        continue;
      }
      return null;
    }

    if (ch === ';') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    if (ch === '&' && next === '&') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      i++;
      continue;
    }
    if (ch === '&') return null; // backgrounding / PS call operator
    if (ch === '|' && next === '|') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      i++;
      continue;
    }
    if (ch === '|') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }

    current += ch;
  }

  if (quote !== null) return null;
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    const next = segment[i + 1];
    if (quote === "'") {
      if (ch === "'" && next === "'") {
        current += "'";
        i++;
      } else if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if ((ch === '\\' || ch === '`') && next !== undefined) {
        current += next;
        i++;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens.filter((t) => !/^\d*>&\d+$/.test(t));
}

function isReadOnlyGitCommand(args: string[]): boolean {
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (a === '-C' || a === '-c' || a === '--git-dir' || a === '--work-tree' || a === '--namespace') {
      i += 2;
      continue;
    }
    if (a.startsWith('-')) {
      i++;
      continue;
    }
    break;
  }
  const sub = args[i]?.toLowerCase();
  if (!sub) return false;
  const rest = args.slice(i + 1);
  if (GIT_READONLY_SUBCOMMANDS.has(sub)) return true;
  if (sub === 'remote') return rest.length === 0 || (rest.length === 1 && rest[0] === '-v');
  if (sub === 'branch') {
    return rest.every((arg) => arg.startsWith('-') && !GIT_BRANCH_MUTATING_FLAGS.has(arg));
  }
  if (sub === 'tag') {
    return rest.length === 0 || rest.every((arg) => arg === '-l' || arg === '--list' || arg === '-v' || arg === '--verify');
  }
  return false;
}

/**
 * Classifies a shell command conservatively into `'trivial'` (no-op/print/location),
 * `'diagnostic'` (read-only workspace/git inspection), or `'substantive'` (build/test/mutation).
 */
export function classifyShellCommandKind(command: unknown): 'trivial' | 'diagnostic' | 'substantive' {
  if (typeof command !== 'string') return 'substantive';
  const segments = splitUnquotedShellSegments(command);
  if (!segments) return 'substantive';
  if (segments.length === 0) return 'trivial';

  let sawDiagnostic = false;
  for (const seg of segments) {
    const tokens = tokenizeSegment(seg);
    if (tokens.length === 0) continue;
    const rawCmd = tokens[0]!.toLowerCase();
    const cmd = rawCmd.includes('/') || rawCmd.includes('\\') ? rawCmd.split(/[\\/]/).at(-1)! : rawCmd;
    const args = tokens.slice(1);

    if (NAV_SHELL_COMMANDS.has(cmd) || TRIVIAL_SHELL_COMMANDS.has(cmd)) {
      continue;
    }
    if (DIAGNOSTIC_SHELL_COMMANDS.has(cmd)) {
      sawDiagnostic = true;
      continue;
    }
    if (cmd === 'find') {
      if (args.some((a) => /^-(delete|exec|execdir|ok|okdir|fprint|fprintf|fls)$/i.test(a))) {
        return 'substantive';
      }
      sawDiagnostic = true;
      continue;
    }
    if (VERSION_CHECK_BINARIES.has(cmd)) {
      if (args.length === 1 && (args[0] === '-v' || args[0] === '--version' || args[0] === '-V' || (cmd === 'go' && args[0] === 'version'))) {
        sawDiagnostic = true;
        continue;
      }
    }
    if (cmd === 'git' && isReadOnlyGitCommand(args)) {
      sawDiagnostic = true;
      continue;
    }
    return 'substantive';
  }

  return sawDiagnostic ? 'diagnostic' : 'trivial';
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function normalizePathArg(path: unknown): unknown {
  if (typeof path !== 'string') return path;
  return path.trim().replaceAll('\\', '/').replace(/^\.\//, '') || '.';
}

function normalizeToolInput(toolName: string, input: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...input };
  if ('path' in copy) copy.path = normalizePathArg(copy.path);
  if (toolName === 'run_command' || toolName === 'verify_command' || toolName === 'start_process') {
    if (typeof copy.command === 'string') copy.command = copy.command.trim().replace(/\s+/g, ' ');
    copy.cwd = normalizePathArg(copy.cwd ?? '.');
  }
  if (toolName === 'read_file') {
    copy.offset = copy.offset ?? 1;
    copy.limit = copy.limit ?? 2000;
  }
  if (toolName === 'list_dir') {
    copy.path = normalizePathArg(copy.path ?? '.');
  }
  return copy;
}

export function actionFingerprint(toolName: string, input: Record<string, unknown>): string {
  return `${toolName}:${stableJson(normalizeToolInput(toolName, input))}`;
}

export function classifyToolError(output: string, meta?: Record<string, unknown>): ErrorCategory {
  if (meta?.timedOut === true || /Timed out after \d+ms/i.test(output)) {
    return 'timeout';
  }
  if (
    meta?.loopGuardBlocked === true ||
    meta?.blocked !== undefined ||
    meta?.hookBlocked === true ||
    meta?.denied === true ||
    /old_string and new_string are identical/i.test(output) ||
    /old_string is empty/i.test(output) ||
    /old_string was not found/i.test(output) ||
    /old_string appears \d+ times/i.test(output) ||
    /Read .+ with read_file before changing it/i.test(output) ||
    /changed since you read it\. Read it again first/i.test(output) ||
    /The arguments are not valid JSON/i.test(output) ||
    /^Invalid arguments:/i.test(output) ||
    /^Unknown tool /i.test(output) ||
    /outside the project/i.test(output) ||
    /Blocked by the permission rule/i.test(output) ||
    /Blocked by a PreToolUse hook/i.test(output) ||
    /The user denied this/i.test(output)
  ) {
    return 'invalid_action';
  }
  return 'execution_failure';
}

export function normalizeErrorText(output: string): string {
  return output
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<TIME>')
    .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '<TIME>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds|m|min)\b/gi, '<DUR>')
    .replace(/\b(?:127\.0\.0\.1|localhost):\d+\b/gi, '<LOCALHOST>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<UUID>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<HEX>')
    .replace(/([\\/](?:Temp|tmp)[\\/][a-zA-Z0-9_-]+-)[a-zA-Z0-9]{5,}/g, '$1<TMP>')
    .replace(/\s+/g, ' ')
    .trim();
}

export function errorFingerprint(toolName: string, output: string): string {
  const normalized = normalizeErrorText(output).slice(0, 1000);
  return createHash('sha256').update(`${toolName}:${normalized}`).digest('hex').slice(0, 16);
}

export function contentHash(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

function shortSnippet(text: string, maxChars = 160): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= maxChars ? oneLine : `${oneLine.slice(0, maxChars)}…`;
}

/**
 * Per-turn execution monitor that detects repetitive tool calls, repeated errors, no-op file edits,
 * file edit ping-pong oscillation, and lack of forward progress. Injects a Forced Replan directive
 * when the model gets stuck, and triggers graceful termination if the loop continues.
 */
export class LoopGuard {
  private readonly cwd: string;
  private readonly replanNoProgressThreshold: number;
  private readonly replanConsecutiveErrorsThreshold: number;
  private readonly replanSameErrorThreshold: number;
  private readonly replanCommandFailuresThreshold: number;
  private readonly terminateNoProgressThreshold: number;
  private readonly terminateConsecutiveErrorsThreshold: number;
  private readonly terminateSameErrorThreshold: number;
  private readonly terminateCommandFailuresThreshold: number;
  private readonly terminateBlockedCallsThreshold: number;
  private readonly terminateOscillationThreshold: number;

  private fileChangeCount = 0;
  private substantiveCommandCount = 0;
  private compactionCount = 0;
  private readonly successfulCommandRuns = new Map<string, number>();
  private readonly actions = new Map<string, ActionHistoryEntry>();
  private readonly inFlight = new Set<string>();
  private readonly fileHashHistory = new Map<string, string[]>();
  private readonly errorCounts = new Map<string, { count: number; toolName: string; sample: string }>();
  private readonly failingCommands = new Map<string, { count: number; errorCounts: Map<string, number> }>();
  private readonly loadedSkills = new Set<string>();
  private lastTodoStateSignature: string | null = null;
  private lastResolvedTodoCount = 0;

  consecutiveNoProgressSteps = 0;
  consecutiveToolErrors = 0;
  unresolvedCommandFailures = 0;
  totalBlockedCalls = 0;
  oscillationCount = 0;

  private replanActive = false;
  private replanReasonText: string | null = null;
  private terminated = false;
  private terminationReasonText: string | null = null;
  private readonly recentProblems: string[] = [];

  constructor(options: LoopGuardOptions) {
    this.cwd = options.cwd;
    this.replanNoProgressThreshold = options.replanNoProgressThreshold ?? 3;
    this.replanConsecutiveErrorsThreshold = options.replanConsecutiveErrorsThreshold ?? 3;
    this.replanSameErrorThreshold = options.replanSameErrorThreshold ?? 2;
    this.replanCommandFailuresThreshold = options.replanCommandFailuresThreshold ?? 3;
    this.terminateNoProgressThreshold = options.terminateNoProgressThreshold ?? 5;
    this.terminateConsecutiveErrorsThreshold = options.terminateConsecutiveErrorsThreshold ?? 6;
    this.terminateSameErrorThreshold = options.terminateSameErrorThreshold ?? 4;
    this.terminateCommandFailuresThreshold = options.terminateCommandFailuresThreshold ?? 5;
    this.terminateBlockedCallsThreshold = options.terminateBlockedCallsThreshold ?? 5;
    this.terminateOscillationThreshold = options.terminateOscillationThreshold ?? 3;
    if (options.initialLoadedSkills) {
      for (const s of options.initialLoadedSkills) this.loadedSkills.add(s.trim().toLowerCase());
    }
  }

  isReplanActive(): boolean {
    return this.replanActive;
  }

  isTerminated(): boolean {
    return this.terminated;
  }

  terminationReason(): string | null {
    return this.terminationReasonText;
  }

  hasUnresolvedFailures(): boolean {
    return (
      this.terminated ||
      this.replanActive ||
      this.unresolvedCommandFailures > 0 ||
      this.consecutiveToolErrors > 0 ||
      this.consecutiveNoProgressSteps >= 2
    );
  }

  onCompaction(): void {
    this.compactionCount++;
    this.loadedSkills.clear();
  }

  private stateSignatureFor(fp: string, risk: ToolRisk): string {
    if (risk === 'read') {
      return `r:${this.fileChangeCount}:${this.substantiveCommandCount}:${this.compactionCount}`;
    }
    const ownSuccesses = this.successfulCommandRuns.get(fp) ?? 0;
    const otherSuccessfulCommands = Math.max(0, this.substantiveCommandCount - ownSuccesses);
    return `m:${this.fileChangeCount}:${otherSuccessfulCommands}`;
  }

  private commandKey(fp: string, input: Record<string, unknown>): string {
    if (typeof input.command === 'string') {
      const cwd = String(normalizePathArg(input.cwd ?? '.'));
      const cmd = input.command.trim().replace(/\s+/g, ' ');
      return `${cwd}::${cmd}`;
    }
    return fp;
  }

  private recomputeUnresolvedCommandFailures(): void {
    let total = 0;
    for (const entry of this.failingCommands.values()) {
      total += entry.count;
    }
    this.unresolvedCommandFailures = total;
  }

  private refreshReplanState(): void {
    const maxSameError = this.maxSameErrorEntry();
    const stillBlocked =
      this.unresolvedCommandFailures >= this.replanCommandFailuresThreshold ||
      (maxSameError !== null && maxSameError.count >= this.replanSameErrorThreshold) ||
      this.consecutiveToolErrors >= this.replanConsecutiveErrorsThreshold ||
      this.consecutiveNoProgressSteps >= this.replanNoProgressThreshold;
    if (!stillBlocked) {
      this.replanActive = false;
      this.replanReasonText = null;
    }
  }

  /** Releases an `inFlight` marker if a pre-approved call exits or throws before `afterToolCall`. */
  releaseInFlight(toolName: string, input: Record<string, unknown>): void {
    this.inFlight.delete(actionFingerprint(toolName, input));
  }

  /** Captures a file's initial hash before `write_file` or `edit_file` runs on it. */
  async captureFileBeforeWrite(rawPath: unknown): Promise<string | null> {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
    const abs = resolve(this.cwd, rawPath);
    try {
      const st = await stat(abs);
      if (!st.isFile()) return null;
      const hash = contentHash(await readFile(abs));
      if (!this.fileHashHistory.has(abs)) {
        this.fileHashHistory.set(abs, [hash]);
      }
      return abs;
    } catch {
      if (!this.fileHashHistory.has(abs)) {
        this.fileHashHistory.set(abs, ['__nonexistent__']);
      }
      return abs;
    }
  }

  /**
   * Checks whether a tool call should be blocked before execution because it is an identical repeat
   * at the exact same workspace state or an immediately invalid edit.
   */
  async beforeToolCall(
    tool: Tool,
    input: Record<string, unknown>,
    toolState: ToolState,
  ): Promise<LoopGuardPreCheck> {
    const toolName = tool.name;
    if (toolName === 'use_skill' && typeof input.name === 'string') {
      const skillName = input.name.trim().toLowerCase();
      if (skillName && this.loadedSkills.has(skillName)) {
        return {
          blocked: true,
          category: 'invalid_action',
          reason: `[LoopGuard] Skipped redundant use_skill("${skillName}"): this skill is already loaded in the active conversation context above. Follow its instructions directly.`,
        };
      }
    }
    if (toolName === 'edit_file' && typeof input.old_string === 'string' && input.old_string === input.new_string) {
      return {
        blocked: true,
        category: 'invalid_action',
        reason:
          '[LoopGuard] Blocked invalid edit_file: old_string and new_string are identical. Provide the actual new code in new_string, or skip editing if the file already has the desired code.',
      };
    }

    const fp = actionFingerprint(toolName, input);
    const sig = this.stateSignatureFor(fp, tool.risk);
    const prior = this.actions.get(fp);

    if (this.inFlight.has(fp)) {
      return {
        blocked: true,
        category: 'invalid_action',
        reason: `[LoopGuard] Blocked duplicate concurrent call to ${toolName} with identical arguments.`,
      };
    }

    if (prior && prior.stateSignature === sig) {
      if (tool.risk === 'execute' || toolName === 'run_command' || toolName === 'verify_command') {
        if (prior.lastIsError) {
          return {
            blocked: true,
            category: 'invalid_action',
            reason: `[LoopGuard] Blocked repeated command: "${prior.summary}" already failed at the current workspace state (${prior.lastOutputSnippet}), and no files or environment state have changed since then. Modify the code or run a different diagnostic command instead of repeating the same failing command.`,
          };
        }
        return {
          blocked: true,
          category: 'invalid_action',
          reason: `[LoopGuard] Blocked redundant command: "${prior.summary}" already succeeded at the current workspace state and nothing has changed since then.`,
        };
      }

      if (toolName === 'edit_file' || toolName === 'write_file') {
        if (prior.lastIsError) {
          return {
            blocked: true,
            category: 'invalid_action',
            reason: `[LoopGuard] Blocked repeated ${toolName} on "${prior.summary}": this exact edit already failed (${prior.lastOutputSnippet}) and the file has not changed since then. Read the relevant lines of the file and construct a different change.`,
          };
        }
        return {
          blocked: true,
          category: 'invalid_action',
          reason: `[LoopGuard] Blocked redundant ${toolName} on "${prior.summary}": this exact change was already applied at the current workspace state.`,
        };
      }

      if (tool.risk === 'read' && (toolName === 'read_file' || toolName === 'list_dir' || toolName === 'glob' || toolName === 'grep')) {
        if (!prior.lastIsError) {
          // For read_file, allow if the file on disk has changed mtime or is not tracked in readFiles.
          let needsFreshRead = false;
          if (toolName === 'read_file' && typeof input.path === 'string') {
            const abs = resolve(this.cwd, input.path);
            const recordedMtime = toolState.readFiles.get(abs);
            try {
              const st = await stat(abs);
              if (recordedMtime === undefined || st.mtimeMs !== recordedMtime) needsFreshRead = true;
            } catch {
              needsFreshRead = false;
            }
          }
          if (!needsFreshRead) {
            return {
              blocked: true,
              category: 'invalid_action',
              reason: `[LoopGuard] Skipped redundant ${toolName}("${prior.summary}"): you already ran this exact query in this turn and no files have changed since then. Use the output already present earlier in this conversation.`,
            };
          }
        } else {
          return {
            blocked: true,
            category: 'invalid_action',
            reason: `[LoopGuard] Blocked repeated failing ${toolName}("${prior.summary}"): this exact call already failed (${prior.lastOutputSnippet}) and no files have changed since then.`,
          };
        }
      }
    }

    if (this.inFlight.has(fp)) {
      return {
        blocked: true,
        category: 'invalid_action',
        reason: `[LoopGuard] Blocked duplicate concurrent call to ${toolName} with identical arguments.`,
      };
    }

    this.inFlight.add(fp);
    return { blocked: false };
  }

  /** Records a tool call that was blocked pre-execution by `beforeToolCall`. */
  recordBlockedCall(
    tool: Tool,
    input: Record<string, unknown>,
    summary: string,
    decision: LoopGuardBlockDecision,
  ): StepToolOutcome {
    const fp = actionFingerprint(tool.name, input);
    const isConcurrentDuplicate = this.inFlight.has(fp);
    this.totalBlockedCalls++;
    if (!isConcurrentDuplicate) {
      const sig = this.stateSignatureFor(fp, tool.risk);
      const existing = this.actions.get(fp);
      this.actions.set(fp, {
        toolName: tool.name,
        summary: summary || tool.name,
        stateSignature: sig,
        lastIsError: true,
        lastErrorCategory: decision.category,
        lastOutputSnippet: shortSnippet(decision.reason),
        callsAtSameState: existing && existing.stateSignature === sig ? existing.callsAtSameState + 1 : 1,
        totalCalls: (existing?.totalCalls ?? 0) + 1,
      });
    }
    this.pushProblem(`Blocked repeated/invalid ${tool.name}(${summary || ''}): ${shortSnippet(decision.reason, 120)}`);
    return {
      toolName: tool.name,
      risk: tool.risk,
      summary,
      result: {
        output: decision.reason,
        isError: true,
        meta: { loopGuardBlocked: true, errorCategory: decision.category },
      },
      blockedByLoopGuard: true,
      madeProgress: false,
    };
  }

  /** Records a tool call that failed before execution (e.g. invalid JSON, bad args, unknown tool, permission/hook block). */
  recordEarlyFailure(
    toolName: string,
    summary: string,
    result: ToolResult,
    risk: ToolRisk = 'read',
  ): StepToolOutcome {
    const category = classifyToolError(result.output, result.meta);
    const errFp = errorFingerprint(toolName, result.output);
    const prevErr = this.errorCounts.get(errFp);
    const nextCount = (prevErr?.count ?? 0) + 1;
    this.errorCounts.set(errFp, {
      count: nextCount,
      toolName,
      sample: shortSnippet(result.output, 160),
    });
    this.pushProblem(`${toolName}(${summary || ''}) failed [${category}]: ${shortSnippet(result.output, 140)}`);
    return {
      toolName,
      risk,
      summary,
      result: {
        ...result,
        meta: { ...result.meta, errorCategory: category, errorRepeatCount: nextCount },
      },
      blockedByLoopGuard: false,
      madeProgress: false,
    };
  }

  /**
   * Records the result of an executed tool call, updates workspace revision and error counters,
   * and checks for no-op writes and file content oscillation.
   */
  async afterToolCall(
    tool: Tool,
    input: Record<string, unknown>,
    summary: string,
    result: ToolResult,
    trackedAbsPath: string | null = null,
  ): Promise<StepToolOutcome> {
    const toolName = tool.name;
    const fp = actionFingerprint(toolName, input);
    this.inFlight.delete(fp);

    const isError = Boolean(result.isError);
    let isNoOpWrite = false;
    let isFileOscillation = false;
    let madeProgress = false;
    let updatedResult = result;

    const preCallSig = this.stateSignatureFor(fp, tool.risk);
    const prior = this.actions.get(fp);

    if (isError) {
      const category = classifyToolError(result.output, result.meta);
      const errFp = errorFingerprint(toolName, result.output);
      const prevErr = this.errorCounts.get(errFp);
      const nextCount = (prevErr?.count ?? 0) + 1;
      this.errorCounts.set(errFp, {
        count: nextCount,
        toolName,
        sample: shortSnippet(result.output, 160),
      });

      if (tool.risk === 'execute' || toolName === 'run_command' || toolName === 'verify_command') {
        const cmdKey = this.commandKey(fp, input);
        const failing = this.failingCommands.get(cmdKey) ?? { count: 0, errorCounts: new Map<string, number>() };
        failing.count += 1;
        failing.errorCounts.set(errFp, (failing.errorCounts.get(errFp) ?? 0) + 1);
        this.failingCommands.set(cmdKey, failing);
        this.recomputeUnresolvedCommandFailures();
      }

      this.pushProblem(`${toolName}(${summary}) failed [${category}]: ${shortSnippet(result.output, 140)}`);
      updatedResult = {
        ...result,
        meta: { ...result.meta, errorCategory: category, errorRepeatCount: nextCount },
      };
    } else {

      if (toolName === 'write_file' || toolName === 'edit_file') {
        const added = typeof result.meta?.added === 'number' ? result.meta.added : null;
        const removed = typeof result.meta?.removed === 'number' ? result.meta.removed : null;
        const created = Boolean(result.meta?.created);
        if (!created && added === 0 && removed === 0) {
          isNoOpWrite = true;
          this.pushProblem(`${toolName}(${summary}) made 0 changes (+0 -0 lines).`);
          updatedResult = {
            ...result,
            output: `${result.output}\n\n[LoopGuard Notice] This ${toolName} call made 0 changes (+0 −0 lines); the file already had this exact content. Do not repeat it.`,
            meta: { ...result.meta, noOpWrite: true },
          };
        } else {
          this.fileChangeCount++;
          madeProgress = true;
          if (trackedAbsPath) {
            try {
              const newHash = contentHash(await readFile(trackedAbsPath));
              const history = this.fileHashHistory.get(trackedAbsPath) ?? [];
              if (history.includes(newHash)) {
                isFileOscillation = true;
                madeProgress = false;
                this.oscillationCount++;
                this.pushProblem(`File oscillation on ${summary}: file content reverted to a state already seen earlier in this turn.`);
                updatedResult = {
                  ...result,
                  output: `${result.output}\n\n[LoopGuard Warning: File Oscillation Detected] "${summary}" now has the exact same content as an earlier state in this turn. Stop oscillating between the same edits and re-evaluate the root cause.`,
                  meta: { ...result.meta, fileOscillation: true },
                };
              }
              history.push(newHash);
              this.fileHashHistory.set(trackedAbsPath, history);
            } catch {
              // Ignore stat/read errors after write
            }
          }
        }
      } else if (tool.risk === 'execute' || toolName === 'run_command' || toolName === 'verify_command') {
        const isShellTool = toolName === 'run_command' || toolName === 'verify_command';
        const cmdKind = isShellTool ? classifyShellCommandKind(input.command) : 'substantive';
        if (cmdKind === 'substantive') {
          this.substantiveCommandCount++;
          this.successfulCommandRuns.set(fp, (this.successfulCommandRuns.get(fp) ?? 0) + 1);
          const cmdKey = this.commandKey(fp, input);
          const resolved = this.failingCommands.get(cmdKey);
          if (resolved) {
            this.failingCommands.delete(cmdKey);
            this.recomputeUnresolvedCommandFailures();
            for (const [resolvedErrFp, decrement] of resolved.errorCounts) {
              const current = this.errorCounts.get(resolvedErrFp);
              if (!current) continue;
              if (current.count <= decrement) {
                this.errorCounts.delete(resolvedErrFp);
              } else {
                current.count -= decrement;
              }
            }
            this.refreshReplanState();
          } else if (
            this.failingCommands.size === 0 &&
            (toolName === 'verify_command' || TEST_OR_BUILD_COMMAND_RE.test(cmdKey))
          ) {
            this.refreshReplanState();
          }
          madeProgress = true;
        } else if (cmdKind === 'diagnostic') {
          if (!prior || prior.stateSignature !== preCallSig) {
            madeProgress = true;
          }
        }
      } else if (toolName === 'todo_write') {
        const todos = Array.isArray(input.todos) ? (input.todos as Array<{ status?: string }>) : [];
        const resolvedCount = todos.filter((t) => t?.status === 'completed' || t?.status === 'blocked').length;
        const currentSig = `${this.fileChangeCount}:${this.substantiveCommandCount}:${resolvedCount}`;
        if (
          resolvedCount > this.lastResolvedTodoCount ||
          (this.lastTodoStateSignature !== currentSig && (!prior || prior.stateSignature !== preCallSig))
        ) {
          this.lastResolvedTodoCount = Math.max(this.lastResolvedTodoCount, resolvedCount);
          this.lastTodoStateSignature = currentSig;
          madeProgress = true;
        }
      } else {
        if (toolName === 'use_skill' && typeof input.name === 'string') {
          this.loadedSkills.add(input.name.trim().toLowerCase());
        }
        // Read-only or discovery tool (read_file, list_dir, glob, grep, use_skill, etc.)
        if (!prior || prior.stateSignature !== preCallSig) {
          madeProgress = true;
        }
      }
    }

    const postCallSig = this.stateSignatureFor(fp, tool.risk);
    this.actions.set(fp, {
      toolName,
      summary: summary || toolName,
      stateSignature: postCallSig,
      lastIsError: isError,
      lastErrorCategory: isError ? classifyToolError(result.output, result.meta) : undefined,
      lastOutputSnippet: shortSnippet(result.output),
      callsAtSameState: prior && prior.stateSignature === preCallSig ? prior.callsAtSameState + 1 : 1,
      totalCalls: (prior?.totalCalls ?? 0) + 1,
    });

    return {
      toolName,
      risk: tool.risk,
      summary,
      result: updatedResult,
      blockedByLoopGuard: false,
      isNoOpWrite,
      isFileOscillation,
      madeProgress,
    };
  }

  /**
   * Evaluates all tool outcomes from a single model step, updates `consecutiveNoProgressSteps`,
   * and attaches a Forced Replan or Graceful Termination directive to the final tool output of the step if needed.
   */
  afterStep(outcomes: StepToolOutcome[]): void {
    this.inFlight.clear();
    if (outcomes.length === 0) return;
    for (const outcome of outcomes) {
      if (outcome.result.isError) {
        this.consecutiveToolErrors++;
      } else {
        this.consecutiveToolErrors = 0;
      }
    }
    const stepMadeProgress = outcomes.some((o) => o.madeProgress);
    if (stepMadeProgress) {
      this.consecutiveNoProgressSteps = 0;
    } else {
      this.consecutiveNoProgressSteps++;
    }

    const maxSameError = this.maxSameErrorEntry();

    // Check termination thresholds first.
    const termReason =
      this.consecutiveNoProgressSteps >= this.terminateNoProgressThreshold
        ? `No forward progress for ${this.consecutiveNoProgressSteps} consecutive steps.`
        : this.consecutiveToolErrors >= this.terminateConsecutiveErrorsThreshold
          ? `${this.consecutiveToolErrors} consecutive tool calls failed without recovery.`
          : maxSameError && maxSameError.count >= this.terminateSameErrorThreshold
            ? `The same error in ${maxSameError.toolName} occurred ${maxSameError.count} times without resolution (${maxSameError.sample}).`
            : this.unresolvedCommandFailures >= this.terminateCommandFailuresThreshold
              ? `${this.unresolvedCommandFailures} command/test executions failed without a passing check.`
              : this.totalBlockedCalls >= this.terminateBlockedCallsThreshold
                ? `${this.totalBlockedCalls} repetitive or invalid tool calls were blocked by LoopGuard in this turn.`
                : this.oscillationCount >= this.terminateOscillationThreshold
                  ? `File content oscillated back and forth ${this.oscillationCount} times without resolving the issue.`
                  : null;

    if (termReason) {
      this.terminated = true;
      this.terminationReasonText = termReason;
      const last = outcomes.at(-1)!;
      last.result = {
        ...last.result,
        output: `${last.result.output}\n\n${this.formatTerminationDirective(termReason)}`,
        meta: { ...last.result.meta, loopGuardTerminated: true, loopGuardReason: termReason },
      };
      return;
    }

    // Check replan thresholds.
    const replanReason =
      this.consecutiveNoProgressSteps >= this.replanNoProgressThreshold
        ? `${this.consecutiveNoProgressSteps} consecutive steps produced no forward progress.`
        : this.consecutiveToolErrors >= this.replanConsecutiveErrorsThreshold
          ? `${this.consecutiveToolErrors} consecutive tool calls failed.`
          : maxSameError && maxSameError.count >= this.replanSameErrorThreshold
            ? `The exact same error from ${maxSameError.toolName} has occurred ${maxSameError.count} times (${maxSameError.sample}).`
            : this.unresolvedCommandFailures >= this.replanCommandFailuresThreshold
              ? `${this.unresolvedCommandFailures} command/test runs have failed without passing.`
              : outcomes.some((o) => o.isFileOscillation)
                ? 'A file was edited back to a previously tested state (edit oscillation).'
                : null;

    if (replanReason) {
      this.replanActive = true;
      this.replanReasonText = replanReason;
      const last = outcomes.at(-1)!;
      last.result = {
        ...last.result,
        output: `${last.result.output}\n\n${this.formatReplanDirective(replanReason)}`,
        meta: { ...last.result.meta, loopGuardReplan: true, loopGuardReason: replanReason },
      };
    }
  }

  systemPromptDirective(): string | null {
    if (this.terminated && this.terminationReasonText) {
      return [
        '# LoopGuard: Execution Halted',
        `Reason: ${this.terminationReasonText}`,
        'Tool execution has been stopped for this turn to prevent an infinite loop.',
        'Do NOT attempt any more tool calls. Provide a clear, concise final response to the user summarizing:',
        '1. What was completed and which files were created or updated.',
        '2. The exact error or blocker that prevented completion.',
        '3. Concrete next steps or options for the user.',
      ].join('\n');
    }
    if (this.replanActive && this.replanReasonText) {
      const ledger = this.recentProblems.slice(-6).map((p) => `- ${p}`).join('\n');
      return [
        '# LoopGuard: Replan Required',
        `Trigger: ${this.replanReasonText}`,
        ...(ledger ? ['Failure Ledger (recent issues in this turn):', ledger] : []),
        'Your recent actions have not resolved the issue. Do NOT repeat the same failing command or edit.',
        '- Identify why the previous hypothesis failed before making another change.',
        '- If a full test suite is failing or timing out, run a smaller targeted check or inspect the code directly.',
        '- If the failure is caused by an environment limitation (e.g. headless GUI display or missing system dependency) or requires user input, mark the step as "blocked" with todo_write and stop calling tools to explain the situation to the user.',
      ].join('\n');
    }
    if ((this.unresolvedCommandFailures > 0 || this.consecutiveToolErrors > 0) && this.recentProblems.length > 0) {
      const ledger = this.recentProblems.slice(-5).map((p) => `- ${p}`).join('\n');
      return [
        '# LoopGuard: Failure Ledger',
        'Unresolved issues recorded in this turn (do not repeat identical failing actions):',
        ledger,
      ].join('\n');
    }
    return null;
  }

  formatReplanDirective(reason: string): string {
    const recent = this.recentProblems.slice(-4).map((p) => `- ${p}`).join('\n');
    return [
      '[LoopGuard: REPLAN REQUIRED]',
      `Reason: ${reason}`,
      ...(recent ? ['Recent issues in this turn:', recent] : []),
      'Directive: STOP repeating the same failing command or edit. Diagnose why your previous attempt did not change the outcome, verify the actual file contents, and take a different approach—or if blocked, stop and report the issue to the user.',
    ].join('\n');
  }

  formatTerminationDirective(reason: string): string {
    const recent = this.recentProblems.slice(-5).map((p) => `- ${p}`).join('\n');
    return [
      '[LoopGuard: EXECUTION HALTED]',
      `Reason: ${reason}`,
      ...(recent ? ['Recent issues in this turn:', recent] : []),
      'Directive: Tool execution has been halted to prevent an infinite loop. Do NOT call any more tools. Summarize what has been completed, explain the blocker clearly to the user, and stop.',
    ].join('\n');
  }

  formatTerminationReport(): string {
    const reason = this.terminationReasonText ?? 'Repeated failures without forward progress.';
    const recent = this.recentProblems.slice(-5).map((p) => `- ${p}`).join('\n');
    return [
      `Stopped execution because LoopGuard detected a non-progressing loop: ${reason}`,
      ...(recent ? ['', 'Recent issues:', recent] : []),
    ].join('\n');
  }

  private maxSameErrorEntry(): { count: number; toolName: string; sample: string } | null {
    let best: { count: number; toolName: string; sample: string } | null = null;
    for (const entry of this.errorCounts.values()) {
      if (!best || entry.count > best.count) best = entry;
    }
    return best;
  }

  private pushProblem(problem: string): void {
    this.recentProblems.push(problem);
    if (this.recentProblems.length > 10) this.recentProblems.shift();
  }
}
