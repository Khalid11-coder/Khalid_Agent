import type { AgentEvent } from '@khalid-agent/core';
import type { Todo } from '@khalid-agent/shared';
import type { ToolResult } from '@khalid-agent/tools';
import { c, formatTokens, out, truncate, write } from './ui.js';

const MAX_DIFF_LINES = 60;

/** Colors a unified diff for the terminal, truncating long ones. */
export function colorDiff(diff: string, maxLines = MAX_DIFF_LINES): string {
  const lines = diff.split('\n');
  const shown = lines.slice(0, maxLines).map((line) => {
    if (line.startsWith('+++') || line.startsWith('---')) return c.dim(line);
    if (line.startsWith('@@')) return c.cyan(line);
    if (line.startsWith('+')) return c.green(line);
    if (line.startsWith('-')) return c.red(line);
    return c.dim(line);
  });
  if (lines.length > maxLines) shown.push(c.dim(`… ${lines.length - maxLines} more lines`));
  return shown.map((l) => `    ${l}`).join('\n');
}

const TODO_MARK: Record<Todo['status'], string> = { pending: '☐', in_progress: '◐', completed: '☑', blocked: '☒' };

export function formatTodos(todos: Todo[]): string {
  if (todos.length === 0) return c.dim('  (no todos)');
  return todos
    .map((t) => {
      const line = `  ${TODO_MARK[t.status]} ${t.content}`;
      return t.status === 'completed'
        ? c.dim(line)
        : t.status === 'blocked'
          ? c.yellow(line)
          : t.status === 'in_progress'
            ? c.bold(line)
            : line;
    })
    .join('\n');
}

const tailLines = (text: string, n: number) => {
  const lines = text.split('\n');
  return lines.length <= n ? lines : [c.dim(`… ${lines.length - n} earlier lines`), ...lines.slice(-n)];
};

/** One short line (or a small block) describing a finished tool call. */
export function formatToolResult(toolName: string, result: ToolResult, diffAlreadyShown: boolean): string {
  const meta = result.meta ?? {};
  const arrow = c.dim('  ↳');
  if (meta.denied) return `${arrow} ${c.yellow('denied')}`;
  if (meta.hookBlocked || meta.blocked) return `${arrow} ${c.yellow('blocked')} ${c.dim(truncate(result.output.split('\n')[0] ?? '', 200))}`;

  if (toolName === 'run_command') {
    const body = result.output.replace(/\n\n(Exit code: .*|Timed out.*|Stopped by the user.*)$/s, '');
    const status = result.output.match(/(Exit code: .*|Timed out.*|Stopped by the user.*)$/s)?.[1] ?? '';
    const lines = body === '(no output)' ? [] : tailLines(body, 8).map((l) => c.dim(`    ${truncate(l, 200)}`));
    return [...lines, `${arrow} ${result.isError ? c.red(status) : c.dim(status)}`].join('\n');
  }
  if (result.isError) return `${arrow} ${c.red(truncate(result.output.split('\n')[0] ?? '', 300))}`;

  switch (toolName) {
    case 'read_file':
      return `${arrow} ${c.dim(typeof meta.lines === 'number' ? `${meta.lines} line${meta.lines === 1 ? '' : 's'}` : truncate(result.output, 80))}`;
    case 'glob':
      return `${arrow} ${c.dim(typeof meta.count === 'number' ? `${meta.count} files` : result.output)}`;
    case 'grep':
      return `${arrow} ${c.dim(typeof meta.matches === 'number' ? `${meta.matches} matches in ${meta.files} files` : result.output)}`;
    case 'list_dir':
      return `${arrow} ${c.dim(`${Math.max(0, result.output.split('\n').length - 1)} entries`)}`;
    case 'edit_file':
    case 'write_file': {
      const stats = `${c.green(`+${meta.added ?? 0}`)} ${c.red(`−${meta.removed ?? 0}`)}${meta.created ? c.dim(' (new file)') : ''}`;
      return diffAlreadyShown || typeof meta.diff !== 'string' ? `${arrow} ${stats}` : `${colorDiff(meta.diff)}\n${arrow} ${stats}`;
    }
    case 'todo_write':
      return formatTodos((meta.todos as Todo[] | undefined) ?? []);
    case 'agent': {
      const lines = result.output.split('\n');
      const preview = lines.slice(0, 6).map((l) => c.dim(`    ${truncate(l, 160)}`));
      if (lines.length > 6) preview.push(c.dim(`    … ${lines.length - 6} more lines`));
      return [...preview, `${arrow} ${c.dim(`sub-agent: ${meta.steps ?? '?'} steps, ${meta.toolCalls ?? 0} tool calls`)}`].join('\n');
    }
    default:
      return `${arrow} ${c.dim(truncate(result.output.split('\n')[0] ?? '', 120))}`;
  }
}

/** Renders one agent turn: spinner, reasoning (dimmed), text, and tool activity. */
export class TurnRenderer {
  private phase: 'waiting' | 'reasoning' | 'text' = 'waiting';
  private lineOpen = false;
  private spinner: NodeJS.Timeout | undefined;
  /** Calls whose diff was already printed in the approval prompt. */
  readonly diffShown = new Set<string>();

  startSpinner(label = 'thinking…'): void {
    if (!process.stdout.isTTY || this.spinner) return;
    const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
    let i = 0;
    this.spinner = setInterval(() => write(`\r${c.cyan(frames[i++ % frames.length]!)} ${c.dim(label)}`), 80);
  }

  stopSpinner(): void {
    if (!this.spinner) return;
    clearInterval(this.spinner);
    this.spinner = undefined;
    write('\r\x1b[K');
  }

  /** Ends a half-written line so block output starts at column 0. */
  breakLine(): void {
    this.stopSpinner();
    if (this.lineOpen) write('\n');
    this.lineOpen = false;
  }

  onEvent = (event: AgentEvent): void => {
    switch (event.type) {
      case 'step_start':
        this.phase = 'waiting';
        this.startSpinner();
        break;
      case 'reasoning':
        this.stopSpinner();
        if (this.phase !== 'reasoning') {
          this.breakLine();
          write(c.dim(c.italic('thinking: ')));
        }
        this.phase = 'reasoning';
        write(c.dim(event.delta));
        this.lineOpen = true;
        break;
      case 'text':
        this.stopSpinner();
        if (this.phase === 'reasoning') {
          write('\n\n');
          this.lineOpen = false;
        }
        this.phase = 'text';
        write(event.delta);
        this.lineOpen = !event.delta.endsWith('\n');
        break;
      case 'tool_mode_fallback':
        this.breakLine();
        out(c.dim('  (this model has no native tool calling — switching to prompt-based tools)'));
        this.startSpinner();
        break;
      case 'tool_start':
        this.breakLine();
        out(`${c.magenta('⚙')} ${c.bold(event.toolName)} ${c.dim(truncate(event.summary.replace(/\s+/g, ' '), 160))}`);
        break;
      case 'tool_end':
        this.stopSpinner();
        out(formatToolResult(event.toolName, event.result, this.diffShown.has(event.call.id)));
        if (event.toolName === 'agent') this.startSpinner();
        break;
      case 'compaction_start':
        this.breakLine();
        this.startSpinner(`compacting context (${event.messages} messages, ~${formatTokens(event.tokensBefore)} tokens)…`);
        break;
      case 'compaction_end':
        this.stopSpinner();
        out(c.dim(`  ↻ context compacted: older messages summarized (~${formatTokens(event.tokensBefore)} → ~${formatTokens(event.tokensAfter)} tokens)`));
        this.startSpinner();
        break;
      case 'compaction_failed':
        this.stopSpinner();
        out(c.yellow(`  ! compaction failed: ${event.error}`));
        break;
      case 'subagent': {
        // One indented line per tool the sub-agent uses.
        const inner = event.event;
        if (inner.type === 'tool_start') {
          this.breakLine();
          out(`    ${c.dim('│')} ${c.magenta('⚙')} ${c.dim(`${inner.toolName} ${truncate(inner.summary.replace(/\s+/g, ' '), 120)}`)}`);
          this.startSpinner('sub-agent working…');
        }
        break;
      }
      case 'hook':
        if (event.run.blocking || (event.run.exitCode !== 0 && event.run.exitCode !== null)) {
          this.breakLine();
          const label = event.run.blocking ? c.yellow('hook') : c.red('hook failed');
          out(c.dim(`  ${label} ${event.run.event}: ${truncate(event.run.command, 80)}${event.run.output ? ` → ${truncate(event.run.output.replace(/\s+/g, ' '), 160)}` : ''}`));
        }
        break;
      case 'mcp_error':
        this.breakLine();
        out(c.yellow(`  ! MCP server "${event.server}" is unavailable: ${truncate(event.error, 200)}`));
        break;
    }
  };

  finish(): void {
    this.breakLine();
  }
}
