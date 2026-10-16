import { createInterface, type Interface } from 'node:readline';
import type { Command } from 'commander';
import { Conversation, type KhalidAgent, type TurnResult } from '@khalid-agent/core';
import { APP_NAME, APP_VERSION, type StreamEvent } from '@khalid-agent/shared';
import { getAgent } from '../context.js';
import { isInteractive, pickModel } from '../input.js';
import { c, fail, formatCost, formatDuration, formatTokens, info, out, shortId, success, warn, write } from '../ui.js';
import { printSessionList, printTranscript } from './sessions.js';

export interface ChatFlags {
  model?: string;
  resume?: string;
  continue?: boolean;
  print?: string;
  system?: string;
}

export function addChatOptions(cmd: Command): Command {
  return cmd
    .option('-m, --model <ref>', 'model to use, e.g. openrouter/deepseek/deepseek-chat')
    .option('-r, --resume <id>', 'resume a saved session (id or prefix)')
    .option('-c, --continue', 'continue the most recent session in this folder')
    .option('-p, --print <prompt>', 'answer one prompt and exit (use "-" to read it from stdin)')
    .option('--system <text>', 'extra instructions for this session');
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
  if (turn.usage) parts.push(`${formatTokens(turn.usage.promptTokens)} in`, `${formatTokens(turn.usage.completionTokens)} out`);
  if (turn.cost !== null) parts.push(formatCost(turn.cost));
  parts.push(formatDuration(turn.durationMs));
  let text = c.dim(parts.join(' · '));
  if (turn.finishReason === 'aborted') text += c.yellow('  (stopped)');
  if (turn.finishReason === 'length') text += c.yellow('  (cut off: max tokens reached)');
  return text;
}

/** Writes streamed events to the terminal: reasoning dimmed, text as-is, a spinner until the first token. */
class StreamRenderer {
  private phase: 'waiting' | 'reasoning' | 'text' = 'waiting';
  private spinner: NodeJS.Timeout | undefined;
  private toolCalls = new Set<number>();

  start(): void {
    if (!process.stdout.isTTY) return;
    const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
    let i = 0;
    this.spinner = setInterval(() => write(`\r${c.cyan(frames[i++ % frames.length]!)} ${c.dim('thinking…')}`), 80);
  }

  stopSpinner(): void {
    if (!this.spinner) return;
    clearInterval(this.spinner);
    this.spinner = undefined;
    write('\r\x1b[K');
  }

  onEvent = (event: StreamEvent): void => {
    if (event.type === 'reasoning') {
      this.stopSpinner();
      if (this.phase !== 'reasoning') write(c.dim(c.italic('thinking: ')));
      this.phase = 'reasoning';
      write(c.dim(event.delta));
    } else if (event.type === 'text') {
      this.stopSpinner();
      if (this.phase === 'reasoning') write('\n\n');
      this.phase = 'text';
      write(event.delta);
    } else if (event.type === 'tool_call_delta' && event.name && !this.toolCalls.has(event.index)) {
      this.stopSpinner();
      this.toolCalls.add(event.index);
      write(`\n${c.magenta('⚙')} ${c.dim(`tool call: ${event.name}`)}`);
    }
  };

  finish(): void {
    this.stopSpinner();
    if (this.phase !== 'waiting' || this.toolCalls.size) write('\n');
  }
}

const HELP = `
${c.bold('Commands')}
  /model [ref]       show or switch this session's model
  /models [filter]   list available models
  /default [ref]     show or set the default model for new sessions
  /new               start a new session
  /sessions          recent sessions in this project
  /resume <id>       switch to a saved session
  /fork              branch this session into a new one
  /system [text]     show or set session instructions ("/system clear" removes them)
  /history           reprint this session
  /cost              tokens and cost so far
  /clear             clear the screen
  /exit              quit (or Ctrl+C on an empty line)

End a line with \\ to continue on the next line. Ctrl+C stops a reply in progress.
`;

class ChatRepl {
  private readonly rl: Interface;
  /** Buffers lines typed or pasted while a reply is still streaming, so none are lost. */
  private readonly lines: AsyncIterator<string>;
  private streaming: AbortController | null = null;
  private closed = false;

  constructor(
    private readonly agent: KhalidAgent,
    private convo: Conversation,
  ) {
    this.rl = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY), historySize: 500 });
    this.lines = this.rl[Symbol.asyncIterator]();
    this.rl.on('SIGINT', () => {
      if (this.streaming) return this.streaming.abort();
      if (this.rl.line) return this.rl.write(null, { ctrl: true, name: 'u' });
      this.rl.close();
    });
    this.rl.on('close', () => (this.closed = true));
  }

  private async question(prompt: string): Promise<string | null> {
    // Once input has ended, keep draining lines that were already buffered — just without a prompt.
    if (!this.closed) {
      this.rl.setPrompt(prompt);
      this.rl.prompt();
    }
    const next = await this.lines.next();
    return next.done ? null : next.value;
  }

  /** Reads one message; lines ending in "\" continue onto the next line. */
  private async readMessage(): Promise<string | null> {
    const lines: string[] = [];
    for (;;) {
      const line = await this.question(lines.length ? c.dim('… ') : c.cyan('› '));
      if (line === null) return lines.length ? lines.join('\n') : null;
      if (line.endsWith('\\')) {
        lines.push(line.slice(0, -1));
        continue;
      }
      lines.push(line);
      return lines.join('\n');
    }
  }

  printHeader(resumed: boolean): void {
    let model: string;
    try {
      model = this.convo.model().ref;
    } catch {
      model = c.yellow('no model');
    }
    out(`${c.bold(c.cyan(APP_NAME))} ${c.dim(`v${APP_VERSION}`)}  ${c.dim('·')}  ${model}`);
    out(c.dim(`${this.convo.cwd}  ·  session ${shortId(this.convo.id)}${resumed ? ' (resumed)' : ''}`));
    out(c.dim('/help for commands · Ctrl+C stops a reply · Ctrl+C on an empty line exits'));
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
    this.convo.close();
    this.rl.close();
  }

  async turn(text: string): Promise<void> {
    const renderer = new StreamRenderer();
    this.streaming = new AbortController();
    renderer.start();
    try {
      const result = await this.convo.send(text, { signal: this.streaming.signal, onEvent: renderer.onEvent });
      renderer.finish();
      out(footer(result));
    } catch (err) {
      renderer.finish();
      fail((err as Error).message);
    } finally {
      this.streaming = null;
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
          warn(`Unknown command /${name} — try /help`);
      }
    } catch (err) {
      fail((err as Error).message);
    }
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function printOnce(convo: Conversation, prompt: string): Promise<void> {
  const text = prompt === '-' ? await readStdin() : prompt;
  if (!text.trim()) throw new Error('Empty prompt');
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.on('SIGINT', onSigint);
  try {
    const result = await convo.send(text, {
      signal: controller.signal,
      onEvent: (e) => e.type === 'text' && write(e.delta),
    });
    write('\n');
    if (result.finishReason === 'aborted') process.exitCode = 130;
  } finally {
    process.off('SIGINT', onSigint);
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

  const { convo, resumed } = openConversation(agent, flags);
  if (!(await ensureModel(agent, convo))) {
    convo.close();
    throw new Error('No model available. Set one with --model or: ka models default <provider/model>');
  }

  if (flags.print !== undefined) return printOnce(convo, flags.print);

  const repl = new ChatRepl(agent, convo);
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
