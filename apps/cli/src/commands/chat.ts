import { isAbsolute, relative, resolve, sep } from 'node:path';
import { createInterface, type Interface } from 'node:readline';
import type { Command } from 'commander';
import {
  Conversation,
  loadSkills,
  readAttachment,
  type ApprovalDecision,
  type ApprovalRequest,
  type KhalidAgent,
  type PermissionMode,
  type SendOptions,
  type TurnResult,
} from '@khalid-agent/core';
import { APP_NAME, APP_VERSION, type Attachment } from '@khalid-agent/shared';
import { builtinTools, detectShell, type Tool } from '@khalid-agent/tools';
import { getAgent } from '../context.js';
import { isInteractive, pickModel } from '../input.js';
import { TurnRenderer, colorDiff, formatTodos } from '../render.js';
import { c, fail, formatCost, formatDuration, formatTokens, info, out, shortId, success, truncate, warn, write } from '../ui.js';
import { printHooks, printMcpStatus, printSkills, untrustedShared } from './extensions.js';
import { addMemory, forgetMemory, printMemories } from './memory.js';
import { printPermissions } from './permissions.js';
import { printSessionList, printSessionTree, printTranscript } from './sessions.js';

export interface ChatFlags {
  model?: string;
  resume?: string;
  continue?: boolean;
  print?: string;
  system?: string;
  mode?: string;
  /** false with --no-tools */
  tools: boolean;
  attach: string[];
}

const MODES: PermissionMode[] = ['ask', 'auto', 'plan'];
const MODE_HELP: Record<PermissionMode, string> = {
  ask: 'asks before changing files or running commands',
  auto: 'runs everything without asking',
  plan: 'read-only: investigates and proposes a plan',
};

function parseMode(value: string | undefined, fallback: PermissionMode): PermissionMode {
  if (value === undefined) return fallback;
  const mode = value.toLowerCase() as PermissionMode;
  if (!MODES.includes(mode)) throw new Error(`Unknown mode "${value}". Use one of: ${MODES.join(', ')}`);
  return mode;
}

export function addChatOptions(cmd: Command): Command {
  return cmd
    .option('-m, --model <ref>', 'model to use, e.g. openrouter/deepseek/deepseek-chat')
    .option('-r, --resume <id>', 'resume a saved session (id or prefix)')
    .option('-c, --continue', 'continue the most recent session in this folder')
    .option('-p, --print <prompt>', 'answer one prompt and exit (use "-" to read it from stdin)')
    .option('--mode <mode>', 'ask (default) | auto | plan — in --print mode the default is plan')
    .option('--no-tools', 'plain chat: no file or shell access')
    .option('--system <text>', 'extra instructions for this session')
    .option('-a, --attach <file>', 'attach an image or a text/code file to the first message (repeatable)', (v: string, prev: string[]) => [...prev, v], [] as string[]);
}

function openConversation(agent: KhalidAgent, flags: ChatFlags): { convo: Conversation; resumed: boolean } {
  const cwd = process.cwd();
  let convo: Conversation | null = null;
  if (flags.resume) convo = Conversation.resume(agent, flags.resume);
  else if (flags.continue) convo = Conversation.latest(agent, cwd);
  if (!convo) return { convo: agent.startConversation({ cwd, model: flags.model, systemPrompt: flags.system }), resumed: false };
  if (flags.model) convo.setModel(flags.model);
  if (flags.system) convo.setSystemPrompt(flags.system);
  return { convo, resumed: true };
}

/** Makes sure the conversation has a usable model, asking the user to pick one if needed. */
async function ensureModel(agent: KhalidAgent, convo: Conversation): Promise<boolean> {
  try {
    convo.model();
    return true;
  } catch (err) {
    warn((err as Error).message);
    const entries = agent.providers.models().filter((e) => e.model.enabled);
    if (!isInteractive() || entries.length === 0) return false;
    const ref = await pickModel(entries);
    const resolved = convo.setModel(ref);
    if (!agent.providers.defaultModelRef()) agent.providers.setDefaultModel(resolved.ref);
    return true;
  }
}

function footer(turn: TurnResult): string {
  const parts = [turn.model.ref];
  if (turn.toolCalls) parts.push(`${turn.toolCalls} tool call${turn.toolCalls === 1 ? '' : 's'}`);
  if (turn.usage) parts.push(`${formatTokens(turn.usage.promptTokens)} in`, `${formatTokens(turn.usage.completionTokens)} out`);
  if (turn.cost !== null) parts.push(formatCost(turn.cost));
  parts.push(formatDuration(turn.durationMs));
  let text = c.dim(parts.join(' · '));
  if (turn.finishReason === 'aborted') text += c.yellow('  (stopped)');
  if (turn.finishReason === 'length') text += c.yellow('  (cut off: max tokens reached)');
  if (turn.finishReason === 'max_steps') text += c.yellow('  (stopped: step limit reached — say "continue" to go on)');
  if (turn.finishReason === 'loop_detected') text += c.yellow('  (stopped: repetitive loop detected by LoopGuard)');
  return text;
}

/**
 * Line input that never loses lines: lines typed or pasted while a reply is streaming are queued,
 * and a pending read can be cancelled (e.g. when the user stops an approval prompt).
 */
class LineReader {
  private readonly queue: string[] = [];
  private waiter: ((line: string | null) => void) | null = null;
  private ended = false;

  constructor(private readonly rl: Interface) {
    rl.on('line', (line) => {
      const waiter = this.waiter;
      this.waiter = null;
      if (waiter) waiter(line);
      else this.queue.push(line);
    });
    rl.on('close', () => {
      this.ended = true;
      const waiter = this.waiter;
      this.waiter = null;
      waiter?.(null);
    });
  }

  /**
   * `fresh`: in a terminal, ignore lines typed before the prompt appeared, so typed-ahead text can never
   * answer an approval. (Piped input is scripted on purpose, so it is kept.)
   */
  read(prompt: string, signal?: AbortSignal, fresh = false): Promise<string | null> {
    if (fresh && process.stdin.isTTY) this.queue.length = 0;
    if (this.queue.length) return Promise.resolve(this.queue.shift()!);
    if (this.ended || signal?.aborted) return Promise.resolve(null);
    this.rl.setPrompt(prompt);
    this.rl.prompt();
    return new Promise((resolve) => {
      this.waiter = resolve;
      signal?.addEventListener(
        'abort',
        () => {
          if (this.waiter !== resolve) return;
          this.waiter = null;
          write('\n');
          resolve(null);
        },
        { once: true },
      );
    });
  }
}

const HELP = `
${c.bold('Commands')}
  /mode [ask|auto|plan]  show or switch the permission mode
  /model [ref]           show or switch this session's model
  /models [filter]       list available models
  /default [ref]         show or set the default model for new sessions
  /tools                 list the tools the agent can use
  /todos                 show the agent's task list
  /undo                  undo the last turn (file changes and conversation)
  /rewind [n]            go back to before turn n: files, conversation, or both
  /permissions           rules that allow, ask or deny tool calls
  /compact               summarize older messages to free up context
  /skills                saved instructions; run one with /<name> [arguments]
  /mcp                   MCP servers and their tools
  /hooks                 shell commands that run on agent events
  /attach <file>         send an image or text file with your next message
  /new                   start a new session
  /sessions              recent sessions in this project
  /resume <id>           switch to a saved session
  /fork                  copy this whole session into a new one
  /branch [n]            new branch from just before turn n (to try it differently)
  /tree                  this session with its forks and branches
  /title [text]          rename the session (no text: generate a title)
  /memory                what the agent remembers in this project
  /remember [-g] <text>  save a memory (-g: for every project)
  /forget <id>           delete a memory (e.g. m3)
  /system [text]         show or set session instructions ("/system clear" removes them)
  /history               reprint this session
  /cost                  tokens and cost so far
  /clear                 clear the screen
  /exit                  quit (or Ctrl+C on an empty line)

End a line with \\ to continue on the next line. Ctrl+C stops a reply or a running command.
`;

export async function promptToolApproval(
  req: ApprovalRequest,
  ask: (prompt: string) => Promise<string | null>,
  diffShown?: Set<string>,
): Promise<ApprovalDecision> {
  if (req.diff) {
    out(colorDiff(req.diff));
    diffShown?.add(req.call.id);
  }
  const verb =
    req.toolName === 'memory_save' ? 'remember'
    : req.toolName === 'memory_forget' ? 'forget memory'
    : req.risk === 'execute' ? 'run'
    : req.risk === 'read' ? `use ${req.toolName} on`
    : req.toolName === 'write_file' ? 'write'
    : 'edit';
  const canRemember = req.suggestedRules.length > 0;
  const choices = canRemember ? '[y]es · [a]lways this session · [p]roject: always · [n]o · or type feedback' : '[y]es · [n]o · or type feedback';
  if (req.rule) out(c.dim(`  (asking because of rule ${req.rule})`));
  if (canRemember) out(c.dim(`  "always" adds: ${req.suggestedRules.join(', ')}`));
  for (;;) {
    const answer = await ask(`${c.yellow('?')} Allow ${verb} ${c.bold(req.summary)}? ${c.dim(choices)}\n  ${c.yellow('›')} `);
    if (answer === null) return { allow: false };
    const a = answer.trim();
    const lower = a.toLowerCase();
    if (lower === 'y' || lower === 'yes') return { allow: true };
    if (canRemember && (lower === 'a' || lower === 'always')) return { allow: true, remember: 'session' };
    if (canRemember && (lower === 'p' || lower === 'project')) return { allow: true, remember: 'project' };
    if (lower === 'n' || lower === 'no') return { allow: false };
    if (a) return { allow: false, feedback: a };
  }
}

class ChatRepl {
  private readonly rl: Interface;
  /** Attachments for the next message (/attach, or --attach on the command line). */
  pending: Attachment[] = [];
  private readonly reader: LineReader;
  private streaming: AbortController | null = null;
  private renderer: TurnRenderer | null = null;

  constructor(
    private readonly agent: KhalidAgent,
    private convo: Conversation,
    private mode: PermissionMode,
    private readonly tools: Tool[],
  ) {
    this.rl = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY), historySize: 500 });
    this.reader = new LineReader(this.rl);
    this.rl.on('SIGINT', () => {
      if (this.streaming) return this.streaming.abort();
      if (this.rl.line) return this.rl.write(null, { ctrl: true, name: 'u' });
      this.rl.close();
    });
  }

  /** Reads one message; lines ending in "\" continue onto the next line. */
  private async readMessage(): Promise<string | null> {
    const lines: string[] = [];
    for (;;) {
      const line = await this.reader.read(lines.length ? c.dim('… ') : this.promptLabel());
      if (line === null) return lines.length ? lines.join('\n') : null;
      if (line.endsWith('\\')) {
        lines.push(line.slice(0, -1));
        continue;
      }
      lines.push(line);
      return lines.join('\n');
    }
  }

  private promptLabel(): string {
    const tag = this.tools.length === 0 ? '' : this.mode === 'auto' ? c.yellow('auto ') : this.mode === 'plan' ? c.blue('plan ') : '';
    return `${tag}${c.cyan('› ')}`;
  }

  printHeader(resumed: boolean): void {
    let model: string;
    try {
      model = this.convo.model().ref;
    } catch {
      model = c.yellow('no model');
    }
    const tools = this.tools.length ? `mode ${c.bold(this.mode)} ${c.dim(`(${MODE_HELP[this.mode]})`)}` : c.dim('tools off');
    out(`${c.bold(c.cyan(APP_NAME))} ${c.dim(`v${APP_VERSION}`)}  ${c.dim('·')}  ${model}  ${c.dim('·')}  ${tools}`);
    out(c.dim(`${this.convo.cwd}  ·  session ${shortId(this.convo.id)}${resumed ? ' (resumed)' : ''}`));
    out(c.dim('/help for commands · /undo reverts the last turn · Ctrl+C stops a reply · Ctrl+C on an empty line exits'));
    for (const w of this.convo.permissionWarnings()) warn(`Permission rules: ${w}`);
    const untrusted = untrustedShared(this.convo.cwd);
    if (untrusted) warn(`This project's .khalid/settings.json has ${untrusted} MCP server(s)/hook(s) that will not run until you trust them: ka trust`);
    out();
    if (resumed) printTranscript(this.convo.history(), 6);
  }

  async run(): Promise<void> {
    for (;;) {
      const input = await this.readMessage();
      if (input === null) break;
      const text = input.trim();
      if (!text) continue;
      if (text.startsWith('/')) {
        if ((await this.command(text)) === 'exit') break;
        continue;
      }
      await this.turn(text);
    }
    await this.convo.settle(3000);
    this.convo.close();
    this.rl.close();
  }

  private approve = (req: ApprovalRequest): Promise<ApprovalDecision> =>
    promptToolApproval(req, (prompt) => this.reader.read(prompt, req.signal, true), this.renderer?.diffShown);

  /** Asks a yes/no question on the shared reader (default: no). */
  private async confirm(question: string): Promise<boolean> {
    const answer = await this.reader.read(`${c.yellow('?')} ${question} ${c.dim('[y/N]')} `, undefined, true);
    return ['y', 'yes'].includes(answer?.trim().toLowerCase() ?? '');
  }

  private rel(path: string): string {
    const r = relative(this.convo.cwd, path);
    return r && !r.startsWith('..') && !isAbsolute(r) ? r.split(sep).join('/') : path;
  }

  /** Rewinds to before turn `seq` after showing what will change. */
  private async rewindTo(seq: number, files: boolean, conversation: boolean): Promise<void> {
    const turns = this.convo.turns();
    const index = turns.findIndex((t) => t.seq === seq);
    const undone = turns.slice(index);
    const paths = [...new Set(undone.flatMap((t) => t.files))];
    out(`${c.bold('Rewind to before:')} ${c.cyan('›')} ${truncate(turns[index]!.prompt.replace(/\s+/g, ' '), 100)}`);
    if (conversation) out(c.dim(`  removes ${undone.length} turn${undone.length === 1 ? '' : 's'} from the conversation`));
    if (files && paths.length) {
      out(c.dim(`  restores ${paths.length} file${paths.length === 1 ? '' : 's'} to their earlier state (overwriting current content):`));
      for (const p of paths) out(c.dim(`    ${this.rel(p)}`));
    } else if (files) out(c.dim('  no file changes to restore'));
    out(c.dim('  Note: changes made by shell commands are not tracked.'));
    if (!(await this.confirm('Go ahead?'))) return;

    const result = await this.convo.rewind(seq, { files, conversation });
    success(
      [
        conversation ? `removed ${result.removedMessages} messages` : '',
        result.restored.length ? `restored ${plural(result.restored.length, 'file')}` : '',
        result.deleted.length ? `deleted ${plural(result.deleted.length, 'created file')}` : '',
      ]
        .filter(Boolean)
        .join(', ') || 'Nothing to change',
    );
    if (conversation) out(c.dim(`  Your message was: ${truncate(result.prompt.replace(/\s+/g, ' '), 300)}`));
  }

  private async branchPicker(arg: string): Promise<void> {
    const turns = this.convo.turns();
    if (turns.length === 0) return out('Nothing to branch from yet.');
    let index: number;
    if (arg) index = Number(arg) - 1;
    else {
      turns.forEach((t, i) => out(`  ${c.cyan(String(i + 1).padStart(2))}. ${truncate(t.prompt.replace(/\s+/g, ' '), 80)}`));
      const answer = await this.reader.read(`${c.yellow('?')} Branch from just before which turn? ${c.dim('(number, empty to cancel)')} `, undefined, true);
      if (!answer?.trim()) return;
      index = Number(answer) - 1;
    }
    const turn = turns[index];
    if (!Number.isInteger(index) || !turn) return warn(`Pick a number between 1 and ${turns.length}`);
    const branch = this.convo.branch(turn.seq);
    this.switchTo(branch);
    success(`New branch ${shortId(branch.id)} — the conversation as it was before turn ${index + 1}. The original session is unchanged (/tree).`);
    out(c.dim(`  That turn was: ${truncate(turn.prompt.replace(/\s+/g, ' '), 200)}`));
  }

  private async rewindPicker(arg: string): Promise<void> {
    const turns = this.convo.turns();
    if (turns.length === 0) return out('Nothing to rewind.');
    let index: number;
    if (arg) index = Number(arg) - 1;
    else {
      turns.forEach((t, i) => {
        const files = t.files.length ? c.yellow(` (${t.files.length} file${t.files.length === 1 ? '' : 's'})`) : '';
        out(`  ${c.cyan(String(i + 1).padStart(2))}. ${truncate(t.prompt.replace(/\s+/g, ' '), 80)}${files}`);
      });
      const answer = await this.reader.read(`${c.yellow('?')} Rewind to before which turn? ${c.dim('(number, empty to cancel)')} `, undefined, true);
      if (!answer?.trim()) return;
      index = Number(answer) - 1;
    }
    if (!Number.isInteger(index) || !turns[index]) return warn(`Pick a number between 1 and ${turns.length}`);
    const what = await this.reader.read(
      `${c.yellow('?')} Undo ${c.dim('[b]oth files and conversation · [f]iles only · [c]onversation only')} `,
      undefined,
      true,
    );
    const choice = (what?.trim().toLowerCase() || 'b')[0];
    if (choice !== 'b' && choice !== 'f' && choice !== 'c') return warn('Cancelled');
    await this.rewindTo(turns[index]!.seq, choice !== 'c', choice !== 'f');
  }

  async turn(text: string): Promise<void> {
    const renderer = new TurnRenderer();
    this.renderer = renderer;
    this.streaming = new AbortController();
    const options: SendOptions = {
      signal: this.streaming.signal,
      onEvent: renderer.onEvent,
      tools: this.tools,
      mode: this.mode,
      approve: this.approve,
      attachments: this.pending,
    };
    this.pending = [];
    try {
      const result = await this.convo.send(text, options);
      renderer.finish();
      out(footer(result));
    } catch (err) {
      renderer.finish();
      fail((err as Error).message);
    } finally {
      this.streaming = null;
      this.renderer = null;
      out();
    }
  }

  private switchTo(next: Conversation): void {
    this.convo.close();
    this.convo = next;
  }

  private async command(line: string): Promise<'exit' | void> {
    const [name = '', ...rest] = line.slice(1).split(/\s+/);
    const arg = rest.join(' ').trim();
    try {
      switch (name.toLowerCase()) {
        case 'exit':
        case 'quit':
        case 'q':
          return 'exit';
        case 'help':
        case '?':
          out(HELP);
          break;
        case 'mode':
          if (arg) this.mode = parseMode(arg, this.mode);
          if (this.tools.length === 0) warn('Tools are off for this run (--no-tools), so the mode has no effect.');
          out(`Mode: ${c.bold(this.mode)} ${c.dim(`— ${MODE_HELP[this.mode]}`)}`);
          break;
        case 'tools':
          if (this.tools.length === 0) out('Tools are off (started with --no-tools).');
          for (const t of this.tools) out(`  ${c.bold(t.name.padEnd(12))} ${c.dim(t.risk.padEnd(8))} ${truncate(t.description, 90)}`);
          if (this.tools.length) info(`\n  Shell: ${detectShell().label} · tool calling: ${this.convo.toolMode()}`);
          break;
        case 'undo': {
          const last = this.convo.turns().at(-1);
          if (!last) out('Nothing to undo.');
          else await this.rewindTo(last.seq, true, true);
          break;
        }
        case 'rewind':
          await this.rewindPicker(arg);
          break;
        case 'permissions':
        case 'perms':
          printPermissions(this.convo.cwd, this.convo.sessionRules);
          break;
        case 'attach': {
          if (!arg) {
            out(this.pending.length ? this.pending.map((a) => `  📎 ${a.name}`).join('\n') : 'Usage: /attach <file>   (images and text/code files)');
            break;
          }
          const attachment = readAttachment(resolve(this.convo.cwd, arg.replace(/^["']|["']$/g, '')));
          this.pending.push(attachment);
          success(`📎 ${attachment.name} (${attachment.kind}) — sent with your next message`);
          break;
        }
        case 'compact': {
          const renderer = new TurnRenderer();
          const result = await this.convo.compact({ onEvent: renderer.onEvent, reason: 'manual' });
          renderer.finish();
          if (!result) out('Nothing to compact yet.');
          break;
        }
        case 'skills':
          printSkills(this.convo.cwd);
          break;
        case 'mcp':
          await printMcpStatus(this.convo.cwd);
          break;
        case 'hooks':
          printHooks(this.convo.cwd);
          break;
        case 'todos':
          out(formatTodos(this.convo.todos));
          break;
        case 'model':
          if (arg) success(`Model: ${c.bold(this.convo.setModel(arg).ref)}`);
          else out(`Model: ${c.bold(this.convo.model().ref)}`);
          break;
        case 'models': {
          const entries = this.agent.providers.models().filter((e) => e.model.enabled && `${e.provider.name}/${e.model.modelId}`.includes(arg));
          for (const e of entries.slice(0, 50)) out(`  ${e.provider.name}/${e.model.modelId}`);
          if (entries.length > 50) info(`  … ${entries.length - 50} more — narrow with /models <filter>`);
          if (entries.length === 0) out('No models match.');
          break;
        }
        case 'default':
          if (arg) success(`Default model: ${c.bold(this.agent.providers.setDefaultModel(arg).ref)}`);
          else out(`Default model: ${this.agent.providers.defaultModelRef() ?? '–'}`);
          break;
        case 'new': {
          const model = this.convo.session.model;
          this.switchTo(this.agent.startConversation({ cwd: this.convo.cwd, model }));
          success(`New session ${shortId(this.convo.id)}`);
          break;
        }
        case 'sessions':
          printSessionList(this.convo.cwd);
          break;
        case 'resume':
          if (!arg) {
            out('Usage: /resume <id>   (see /sessions)');
            break;
          }
          this.switchTo(Conversation.resume(this.agent, arg));
          success(`Resumed ${shortId(this.convo.id)} — ${this.convo.session.title ?? '(untitled)'}`);
          printTranscript(this.convo.history(), 6);
          break;
        case 'branch':
          await this.branchPicker(arg);
          break;
        case 'tree':
          printSessionTree(this.convo.id);
          break;
        case 'title':
          if (arg) this.convo.setTitle(arg);
          else {
            info('  generating a title…');
            if (!(await this.convo.generateTitle())) warn('No title generated (no messages yet, or titles are off: ka models title)');
          }
          out(`Title: ${c.bold(this.convo.session.title ?? '(untitled)')}`);
          break;
        case 'memory':
        case 'memories':
          printMemories(this.convo.memories());
          break;
        case 'remember': {
          const global = /^(-g|--global)\s+/.test(arg);
          const text = arg.replace(/^(-g|--global)\s+/, '');
          if (!text) {
            out('Usage: /remember [-g] <fact>');
            break;
          }
          success(`Saved ${addMemory(this.convo.cwd, text, global)}${global ? ' (global)' : ''}`);
          break;
        }
        case 'forget':
          if (!arg) out('Usage: /forget <id>   (see /memory)');
          else forgetMemory(this.convo.cwd, arg);
          break;
        case 'fork': {
          const fork = this.convo.fork();
          this.switchTo(fork);
          success(`Forked into ${shortId(fork.id)}`);
          break;
        }
        case 'system':
          if (arg === 'clear') {
            this.convo.setSystemPrompt(null);
            success('Session instructions cleared');
          } else if (arg) {
            this.convo.setSystemPrompt(arg);
            success('Session instructions set');
          } else out(this.convo.session.systemPrompt ?? c.dim('(no session instructions)'));
          break;
        case 'history':
          printTranscript(this.convo.history());
          break;
        case 'cost': {
          const s = this.convo.session;
          out(`${formatTokens(s.promptTokens)} in · ${formatTokens(s.completionTokens)} out · ${formatCost(s.totalCost)}`);
          break;
        }
        case 'clear':
          write('\x1b[2J\x1b[H');
          break;
        default:
          // /<skill> [arguments] is sent to the agent, which expands it.
          if (loadSkills(this.agent.dataDir, this.convo.cwd).some((s) => s.name === name.toLowerCase())) return void (await this.turn(line));
          warn(`Unknown command /${name} — try /help`);
      }
    } catch (err) {
      fail((err as Error).message);
    }
  }
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** Non-interactive: answer on stdout, tool activity on stderr. */
async function printOnce(convo: Conversation, prompt: string, mode: PermissionMode, tools: Tool[], attachments: Attachment[]): Promise<void> {
  const text = prompt === '-' ? await readStdin() : prompt;
  if (!text.trim()) throw new Error('Empty prompt');
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.on('SIGINT', onSigint);
  let lineOpen = false;
  try {
    const result = await convo.send(text, {
      signal: controller.signal,
      tools,
      mode,
      attachments,
      onEvent: (e) => {
        if (e.type === 'text') {
          write(e.delta);
          lineOpen = !e.delta.endsWith('\n');
        } else if (e.type === 'tool_start' || (e.type === 'subagent' && e.event.type === 'tool_start')) {
          if (lineOpen) write('\n');
          lineOpen = false;
          const t = e.type === 'subagent' ? (e.event.type === 'tool_start' ? e.event : null) : e;
          if (t) process.stderr.write(c.dim(`${e.type === 'subagent' ? '  │ ' : ''}⚙ ${t.toolName} ${t.summary}\n`));
        } else if (e.type === 'compaction_end') {
          process.stderr.write(c.dim('↻ context compacted\n'));
        }
      },
    });
    if (lineOpen || !result.message.content) write('\n');
    if (result.finishReason === 'aborted') process.exitCode = 130;
    else if (result.finishReason === 'loop_detected' || result.finishReason === 'max_steps') {
      process.stderr.write(
        `${c.yellow('!')} ${
          result.finishReason === 'loop_detected'
            ? `Stopped cleanly after detecting a repeated loop (${result.steps} steps).`
            : `Stopped after reaching maxSteps (${result.steps} steps).`
        }\n`,
      );
      process.exitCode = 1;
    }
  } finally {
    process.off('SIGINT', onSigint);
    await convo.settle(5000);
    convo.close();
  }
}

export async function runChat(flags: ChatFlags, initialPrompt?: string): Promise<void> {
  const agent = getAgent();
  if (agent.providers.list().length === 0) {
    out(`Welcome to ${c.bold(APP_NAME)}! Add your first provider to start:`);
    out(`  ${c.cyan('ka provider add')}            ${c.dim('interactive — OpenAI, OpenRouter, DeepSeek, Gemini, Ollama, or any custom URL')}`);
    out(`  ${c.cyan('ka provider presets')}        ${c.dim('known providers')}`);
    return;
  }

  const printMode = flags.print !== undefined;
  const mode = parseMode(flags.mode, printMode ? 'plan' : 'ask');
  if (printMode && mode === 'ask') throw new Error('--mode ask needs an interactive terminal. Use --mode plan or --mode auto with --print.');
  const tools = flags.tools ? builtinTools() : [];

  const { convo, resumed } = openConversation(agent, flags);
  if (!(await ensureModel(agent, convo))) {
    convo.close();
    throw new Error('No model available. Set one with --model or: ka models default <provider/model>');
  }

  const attachments = flags.attach.map((file) => readAttachment(resolve(process.cwd(), file)));
  if (printMode) return printOnce(convo, flags.print!, mode, tools, attachments);

  const repl = new ChatRepl(agent, convo, mode, tools);
  repl.pending = attachments;
  repl.printHeader(resumed);
  if (initialPrompt?.trim()) {
    out(`${c.cyan('›')} ${initialPrompt}`);
    await repl.turn(initialPrompt.trim());
  }
  await repl.run();
}

export function registerChatCommand(program: Command): void {
  addChatOptions(
    program
      .command('chat')
      .description('start an interactive chat (default command)')
      .argument('[prompt...]', 'optional first message'),
  ).action((prompt: string[], flags: ChatFlags) => runChat(flags, prompt.join(' ')));
}
