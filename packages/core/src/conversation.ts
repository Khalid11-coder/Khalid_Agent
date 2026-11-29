import type {
  Attachment,
  AssistantMessage,
  ChatMessage,
  ChatRequest,
  FinishReason,
  Session,
  StoredMessage,
  StreamEvent,
  Todo,
  Task,
  ToolCall,
  ToolDefinition,
  Usage,
} from '@khalid-agent/shared';
import { MessageAccumulator, ProviderError } from '@khalid-agent/providers';
import {
  ToolError,
  canonicalPath,
  isInside,
  readFileTool,
  listDirTool,
  createToolState,
  detectShell,
  validateArgs,
  type Tool,
  type ToolContext,
  type ToolResult,
  type ToolRisk,
  type ToolState,
} from '@khalid-agent/tools';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import type { KhalidAgent } from './agent.js';
import type { Compaction } from '@khalid-agent/storage';
import { buildUserContent, checkAttachments, splitUserContent } from './attachments.js';
import {
  DEFAULT_CONTEXT_WINDOW,
  KEEP_RATIO,
  MAX_EFFECTIVE_CONTEXT_WINDOW,
  chooseCut,
  contextBudget,
  estimateTokens,
  inferContextWindow,
  isContextOverflow,
  isUsableSummary,
  messagesTokens,
  pruneVisibleMessages,
  renderTranscript,
  summaryRequest,
  type ContextBudget,
} from './context.js';
import type { ResolvedHook } from './extensions.js';
import { runHooks, type HookRun } from './hooks.js';
import { memoryPromptSection, memoryTools } from './memory.js';
import { expandSkill, loadSkills, skillsPromptSection, useSkillTool, type Skill } from './skills.js';
import { createAgentTool } from './subagent.js';
import { TaskLimitError, TaskReviewRequiredError, type TaskExecution, type TaskStartOptions } from './tasks.js';
import { PermissionPolicy, suggestRules, type PermissionRules } from './permissions.js';
import { cleanTitle, titlePrompt } from './titles.js';
import type { ResolvedModel } from './provider-service.js';
import { buildSystemPrompt, makeTitle } from './prompt.js';
import { LoopGuard, type StepToolOutcome } from './loop-guard.js';
import { ToolCallTextFilter, extractXmlToolCalls, repairToolHistory, toXmlHistory, xmlToolInstructions } from './xml-tools.js';

export const DEFAULT_MAX_STEPS = 50;

/**
 * ask  — read-only tools run freely; changes and commands need approval
 * auto — everything runs without asking
 * plan — only read-only tools are offered
 */
export type PermissionMode = 'ask' | 'auto' | 'plan';

export interface ApprovalRequest {
  toolName: string;
  risk: ToolRisk;
  call: ToolCall;
  input: Record<string, unknown>;
  summary: string;
  /** Unified diff for file changes. */
  diff?: string;
  /** The ask rule that forced this prompt, if any. */
  rule?: string;
  /** Rules that would allow calls like this one, offered as "always allow". */
  suggestedRules: string[];
  /** Aborts when the user stops the turn; approvers should give up waiting then. */
  signal: AbortSignal;
}

export type ApprovalDecision =
  /** remember: also add the suggested rules for the rest of the session, or permanently for the project. */
  | { allow: true; remember?: 'session' | 'project' }
  | { allow: false; feedback?: string };

export interface Turn {
  /** Seq of the user message that started the turn. */
  seq: number;
  prompt: string;
  createdAt: number;
  /** Files the turn changed (absolute paths). */
  files: string[];
}

export interface RewindResult {
  prompt: string;
  restored: string[];
  deleted: string[];
  removedMessages: number;
}

export type AgentEvent =
  | Exclude<StreamEvent, { type: 'provider_state' }>
  | { type: 'step_start'; step: number }
  /** The model rejected native tools; the turn continues with prompt-based (XML) tool calling. */
  | { type: 'tool_mode_fallback'; reason: string }
  | { type: 'tool_start'; call: ToolCall; toolName: string; summary: string }
  | { type: 'tool_end'; call: ToolCall; toolName: string; summary: string; result: ToolResult; durationMs: number }
  | { type: 'compaction_start'; reason: CompactionReason; messages: number; tokensBefore: number }
  | { type: 'compaction_end'; reason: CompactionReason; uptoSeq: number; tokensBefore: number; tokensAfter: number }
  | { type: 'compaction_failed'; error: string }
  /** Progress of a sub-agent started by the `agent` tool call `callId`. */
  | { type: 'subagent'; callId: string; sessionId: string; event: AgentEvent }
  | { type: 'hook'; run: HookRun }
  | { type: 'mcp_error'; server: string; error: string };

/** auto: the request would not fit · overflow: the provider said it did not fit · manual: the user asked. */
export type CompactionReason = 'auto' | 'overflow' | 'manual';

/** Settings key: context window assumed for models whose size is unknown. */
export const CONTEXT_WINDOW_KEY = 'context_window_default';

export interface StartOptions {
  /** null starts a chat without an attached project. */
  cwd: string | null;
  /** Model ref; falls back to the default model at send time. */
  model?: string | null;
  systemPrompt?: string | null;
}

export interface SendOptions {
  /** Durable tasks are enabled for root conversations. false is used internally for an owned attempt. */
  task?: TaskStartOptions | false;
  /** Shared execution context, including delegated work. */
  execution?: TaskExecution;
  resumingTask?: boolean;
  skipPromptHooks?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
  temperature?: number;
  maxTokens?: number;
  /** Tools the model may call. Omit (or pass []) for plain chat. */
  tools?: Tool[];
  mode?: PermissionMode;
  /** Asked before write/execute tools in `ask` mode. Without it, such calls are denied. */
  approve?: (request: ApprovalRequest) => Promise<ApprovalDecision>;
  maxSteps?: number;
  /** Offer memory_save / memory_forget alongside the tools (default true when tools are given). */
  memory?: boolean;
  /** Generate an LLM title after the first turn (default true; off when the title model is "off"). */
  autoTitle?: boolean;
  /** Summarize old messages when the context window fills up (default true). */
  autoCompact?: boolean;
  /** Offer tools from configured MCP servers (default true when tools are given). */
  mcp?: boolean;
  /** Offer the `agent` tool for sub-agents (default true in chats; never inside a sub-agent). */
  subagents?: boolean;
  /** Offer web_fetch (and web_search once configured) — default true when tools are given. */
  web?: boolean;
  /** Images and text files sent with this message. */
  attachments?: Attachment[];
}

export interface TurnResult {
  /** The last assistant message of the turn. */
  message: AssistantMessage;
  steps: number;
  toolCalls: number;
  /** Summed over all steps. */
  usage: Usage | undefined;
  /** Summed over all steps; null when the model's prices are unknown. */
  cost: number | null;
  finishReason: FinishReason | 'max_steps' | 'loop_detected';
  durationMs: number;
  model: ResolvedModel;
}

/** USD for one model call, when the model's prices are known. */
export function computeCost(usage: Usage | undefined, model: ResolvedModel): number | null {
  const info = model.info;
  if (!usage || info?.priceInput == null || info.priceOutput == null) return null;
  return (usage.promptTokens * info.priceInput + usage.completionTokens * info.priceOutput) / 1e6;
}

/** Models (by ref) found during this process to reject native tools. */
const learnedXmlModels = new Set<string>();

function isToolsUnsupported(err: unknown): boolean {
  return (
    err instanceof ProviderError &&
    err.status !== undefined &&
    [400, 404, 422, 501].includes(err.status) &&
    /(?:does not support|not support(?:ed)?|unsupported|unknown|unrecognized)\s+(?:the\s+)?(?:parameter[:\s]+)?["']?(?:tools?\b|function.?call)|(?:tools?|function.?calling)\s+(?:is |are )?(?:not supported|unsupported)/i.test(err.message)
  );
}

const todoLines = (todos: Todo[]) => todos.map((t) => `- [${t.status}] ${t.content}`).join('\n');

/** The current task list for the system prompt, so it survives compaction. */
function todoPromptSection(todos: Todo[]): string {
  return [
    '# Your task list (todo_write)',
    todoLines(todos),
    'Keep it accurate: mark each step completed as soon as it is done (or "blocked" if an external/environment limitation prevents completing it), and never say the work is finished while actionable steps are still open.',
  ].join('\n');
}

/** Sent when the model ends its reply while its task list still has open steps (once per turn). */
function openTasksReminder(open: Todo[]): string {
  return [
    '(Automatic reminder from Khalid_Agent, not from the user.) You ended your reply, but your task list still has unfinished steps:',
    todoLines(open),
    'If the work is not finished, continue it now. If these steps are done, blocked by an environment limitation, or no longer needed, update the list with todo_write (using "completed" or "blocked"). ' +
      'Then give your final answer. Do not claim that something is done unless a tool call in this conversation actually did it.',
  ].join('\n');
}

/**
 * Joins an assistant message without tool calls to the assistant message after it. That pair occurs when a
 * reply was followed by more work in the same turn (see openTasksReminder); strict APIs reject the pair.
 */
function mergeAssistantRuns(history: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of history) {
    const prev = out.at(-1);
    if (m.role === 'assistant' && prev?.role === 'assistant' && !prev.tool_calls?.length) {
      const content = [prev.content, m.content].filter(Boolean).join('\n\n');
      out[out.length - 1] = { ...m, content: content || null };
    } else out.push(m);
  }
  return out;
}

function parseArguments(raw: string): unknown {
  const text = raw.trim();
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'string' ? JSON.parse(parsed) : parsed; // some models double-encode
  } catch {
    return JSON.parse(text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
  }
}

const toDefinition = (tool: Tool): ToolDefinition => ({
  type: 'function',
  function: { name: tool.name, description: tool.description, parameters: tool.parameters },
});

/**
 * A persisted session and its agent loop: model → tool calls → results → model …, until the model answers
 * without calling tools. Every message, tool result and token is saved as it happens.
 */
export class Conversation {
  readonly toolState: ToolState = createToolState();
  /** Rules the user granted for this session only ("always allow" in an approval prompt). */
  readonly sessionRules: Required<PermissionRules> = { allow: [], ask: [], deny: [] };

  private readonly memTools: Tool[];
  private pendingTitle: Promise<unknown> | null = null;

  private constructor(
    private readonly agent: KhalidAgent,
    private current: Session,
    readonly cwd: string,
    /** 0 for chats, 1 for sub-agents (which cannot start sub-agents themselves). */
    readonly depth = 0,
  ) {
    this.toolState.processes = agent.processes(current.id);
    this.toolState.todos = this.restoreTodos();
    this.memTools = memoryTools({ store: agent.store, projectId: () => this.current.projectId, sessionId: () => this.current.id });
  }

  static start(agent: KhalidAgent, options: StartOptions): Conversation {
    const project = options.cwd === null ? null : agent.project(options.cwd);
    if (project) agent.store.projects.touch(project.id);
    const session = agent.store.sessions.create({
      projectId: project?.id ?? null,
      model: options.model ? agent.providers.resolveModel(options.model).ref : null,
      systemPrompt: options.systemPrompt ?? null,
    });
    return new Conversation(agent, session, project?.path ?? agent.generalWorkspace());
  }

  static resume(agent: KhalidAgent, idOrPrefix: string): Conversation {
    const session = agent.store.sessions.resolve(idOrPrefix);
    const project = session.projectId ? agent.store.projects.get(session.projectId) : null;
    return new Conversation(agent, session, project?.path ?? agent.generalWorkspace());
  }

  /** The most recently active session in this folder's project, if any. */
  static latest(agent: KhalidAgent, cwd: string): Conversation | null {
    const project = agent.project(cwd);
    const session = agent.store.sessions.latest(project.id);
    return session ? new Conversation(agent, session, project.path) : null;
  }

  get session(): Session {
    return this.current;
  }

  get id(): string {
    return this.current.id;
  }

  get todos(): Todo[] {
    return this.toolState.todos;
  }

  /** The model the next turn will use. Throws if none is configured. */
  model(): ResolvedModel {
    return this.agent.providers.resolveModel(this.current.model);
  }

  setModel(ref: string): ResolvedModel {
    const resolved = this.agent.providers.resolveModel(ref);
    this.current = this.agent.store.sessions.update(this.id, { model: resolved.ref });
    return resolved;
  }

  setSystemPrompt(text: string | null): void {
    this.current = this.agent.store.sessions.update(this.id, { systemPrompt: text });
  }

  history(): StoredMessage[] {
    return this.agent.store.messages.list(this.id);
  }

  /** How tools will be offered to `model`: natively, or described in the prompt. */
  toolMode(model: ResolvedModel = this.model()): 'native' | 'xml' {
    const preference = model.provider.options.toolMode ?? 'auto';
    if (preference !== 'auto') return preference;
    return model.info?.supportsTools === false || learnedXmlModels.has(model.ref) ? 'xml' : 'native';
  }

  /** The exact messages sent to the model for the next call. */
  buildMessages(
    options: {
      tools?: Tool[];
      toolMode?: 'native' | 'xml';
      planMode?: boolean;
      /** A note for the model placed right after the message `afterSeq` (not stored; lasts for the turn). */
      reminder?: { afterSeq: number; text: string };
      task?: Task;
      loopGuardDirective?: string | null;
    } = {},
  ): ChatMessage[] {
    const tools = options.tools ?? [];
    const project = this.current.projectId ? this.agent.store.projects.get(this.current.projectId) : null;
    let system = buildSystemPrompt({
      cwd: this.cwd,
      projectName: project?.name,
      custom: this.current.systemPrompt,
      agentic: tools.length > 0,
      planMode: options.planMode,
      shell: tools.length ? detectShell().label : undefined,
      memory: memoryPromptSection(this.memories(), tools.some((t) => t.name === 'memory_save')),
    });
    if (tools.some((t) => t.name === 'use_skill')) system += `\n\n${skillsPromptSection(loadSkills(this.agent.dataDir, this.cwd))}`;
    if (this.current.projectId === null) system += '\n\nNo project is attached to this conversation. The working directory is a shared general-purpose folder for chats without a project; do not assume it is the user’s project. It does not sandbox shell commands.';
    if (options.task) system += `\n\n# Current durable task\nGoal: ${options.task.goal}\nAcceptance criteria:\n${options.task.criteria.map((c) => `- ${c}`).join('\n') || '(not specified)'}\nUse todo_write to track remaining work. Use verify_command for meaningful executable checks and associate them with the relevant criterion. Report actual output and exit status, and explicitly identify checks that were not performed; a successful command does not prove the criterion by itself. Saved execution status is not proof that the acceptance criteria passed.`;
    if (tools.length && options.toolMode === 'xml') system += `\n\n${xmlToolInstructions(tools)}`;
    // The task list lives in old todo_write calls, which compaction summarizes away: repeat it here.
    if (tools.some((t) => t.name === 'todo_write') && this.todos.some((t) => t.status === 'pending' || t.status === 'in_progress')) {
      system += `\n\n${todoPromptSection(this.todos)}`;
    }
    if (options.loopGuardDirective) {
      system += `\n\n${options.loopGuardDirective}`;
    }

    // After a compaction the model sees the summary instead of the messages it covers.
    const compaction = this.agent.store.compactions.latest(this.id);
    const visible = compaction ? this.history().filter((m) => m.seq > compaction.uptoSeq) : this.history();
    if (compaction) {
      system += `\n\n# Summary of the earlier conversation\nEarlier messages were summarized to fit the context window:\n\n${compaction.summary}`;
    }

    let raw = pruneVisibleMessages(visible);
    const reminder = options.reminder;
    if (reminder) {
      const at = visible.findIndex((m) => m.seq === reminder.afterSeq);
      if (at >= 0) raw = [...raw.slice(0, at + 1), { role: 'user', content: reminder.text }, ...raw.slice(at + 1)];
    }
    let history = repairToolHistory(mergeAssistantRuns(raw));
    // Without native tools in the request, tool traffic must be plain text or strict APIs reject it.
    if (!tools.length || options.toolMode === 'xml') history = toXmlHistory(history);
    // Strict APIs want a user message first; after a mid-turn cut the kept part may start with the assistant.
    if (compaction && history[0]?.role !== 'user') history.unshift({ role: 'user', content: '(Continuing from the summary of the earlier conversation above.)' });
    return [{ role: 'system', content: system }, ...history];
  }

  /** Summaries made by compaction, oldest first (for UIs to mark where they apply). */
  compactions(): Compaction[] {
    return this.agent.store.compactions.list(this.id);
  }

  /**
   * The model's window: what its provider reports; else the same model listed by another provider; else the
   * user's default for unknown models (Settings), else 32k. Guessing too small makes compaction run constantly.
   */
  contextBudget(model: ResolvedModel = this.model()): ContextBudget {
    const fallback =
      inferContextWindow(model.modelId, this.agent.store.models.list()) ??
      this.agent.store.settings.get<number>(CONTEXT_WINDOW_KEY) ??
      DEFAULT_CONTEXT_WINDOW;
    return contextBudget(model.info, fallback);
  }

  /** Estimated prompt tokens of a request (messages plus tool definitions). */
  estimateRequest(messages: ChatMessage[], tools: Tool[] = []): number {
    return messagesTokens(messages) + (tools.length ? estimateTokens(JSON.stringify(tools.map(toDefinition))) : 0);
  }

  /**
   * Summarizes the oldest part of the conversation (everything except roughly the last 30% of the window) so
   * later requests fit. History is kept; returns null when there is nothing old enough to summarize.
   */
  async compact(options: { signal?: AbortSignal; onEvent?: (event: AgentEvent) => void; reason?: CompactionReason; execution?: TaskExecution } = {}): Promise<Compaction | null> {
    const { store, providers } = this.agent;
    const model = this.model();
    const budget = this.contextBudget(model);
    const usable = Math.min(budget.window, MAX_EFFECTIVE_CONTEXT_WINDOW) - budget.reserve;
    const previous = store.compactions.latest(this.id);
    const active = this.history().filter((m) => !previous || m.seq > previous.uptoSeq);
    const reason = options.reason ?? 'manual';
    const activeTokens = messagesTokens(active.map((m) => m.message));
    // After an overflow error the real limit is evidently smaller than assumed: keep much less.
    const keep = reason === 'overflow' ? Math.min(usable * KEEP_RATIO, activeTokens * 0.25) : usable * KEEP_RATIO;
    const cut = chooseCut(active, Math.floor(keep));
    if (cut === null) return null;

    const covered = active.slice(0, cut);
    const tokensBefore = activeTokens + (previous ? estimateTokens(previous.summary) : 0);
    options.onEvent?.({ type: 'compaction_start', reason, messages: covered.length, tokensBefore });

    // ~3 characters per token leaves the summarizer room for its own answer.
    const transcript = renderTranscript(covered, Math.floor(usable * 0.6 * 3));
    const summarize = async (retry: boolean): Promise<string> => {
      const messages = summaryRequest(previous?.summary ?? null, transcript, retry);
      const maxTokens = options.execution ? options.execution.beforeModel(model, messagesTokens(messages), Math.min(4000, budget.reserve)) : Math.min(4000, budget.reserve);
      const result = await providers
        .client(model.provider)
        .complete(
          {
            model: model.modelId,
            messages,
            maxTokens,
            temperature: 0.2,
          },
          options.signal,
        ).catch((err: unknown) => { options.execution?.recordCost(null); throw err; });
      options.execution?.recordCost(computeCost(result.usage, model));
      if (result.usage) store.sessions.addUsage(this.id, result.usage.promptTokens, result.usage.completionTokens, computeCost(result.usage, model));
      if (result.finishReason === 'aborted') throw new Error('Compaction cancelled');
      return (typeof result.message.content === 'string' ? result.message.content : '').trim();
    };
    // One retry for a reply that is not a summary; after that the history is left as it is.
    let summary = await summarize(false);
    if (!isUsableSummary(summary)) summary = await summarize(true);
    if (!isUsableSummary(summary)) throw new Error('Compaction failed: the model did not return a usable summary');

    const compaction = store.compactions.add({ sessionId: this.id, uptoSeq: covered.at(-1)!.seq, summary, tokensBefore, model: model.ref });
    options.onEvent?.({ type: 'compaction_end', reason, uptoSeq: compaction.uptoSeq, tokensBefore, tokensAfter: estimateTokens(summary) });
    return compaction;
  }

  /** Memories visible in this session: its project's and the global ones. */
  memories() {
    return this.agent.store.memories.listFor(this.current.projectId);
  }

  /** Copies the session (all of it, or messages up to `uptoSeq`) into a new child session. */
  fork(uptoSeq?: number, title?: string | null): Conversation {
    return new Conversation(this.agent, this.agent.store.sessions.fork(this.id, uptoSeq, title), this.cwd);
  }

  /** A new branch with the conversation as it was just before turn `turnSeq`, to try that turn differently. */
  branch(turnSeq: number): Conversation {
    const turn = this.turns().find((t) => t.seq === turnSeq);
    if (!turn) throw new Error(`No user message #${turnSeq} in this session`);
    const title = this.current.title ? `${this.current.title} (branch)` : null;
    return this.fork(turnSeq - 1, title);
  }

  /** Drops the session if it never got a message. Call when leaving it. */
  close(): void {
    this.agent.store.sessions.deleteIfEmpty(this.id);
  }

  /** A hidden child session for the agent tool, on the same model and project. */
  spawnSubagent(label: string, instructions: string): Conversation {
    const session = this.agent.store.sessions.create({
      projectId: this.current.projectId,
      model: this.model().ref,
      systemPrompt: instructions,
      title: label,
      kind: 'subagent',
      parentSessionId: this.id,
    });
    const child = new Conversation(this.agent, session, this.cwd, this.depth + 1);
    for (const action of ['allow', 'ask', 'deny'] as const) child.sessionRules[action].push(...this.sessionRules[action]);
    return child;
  }

  /** Adds usage spent elsewhere on this session's behalf (sub-agents) to its totals. */
  addUsageFrom(usage: Usage | undefined, cost: number | null): void {
    if (!usage) return;
    this.agent.store.sessions.addUsage(this.id, usage.promptTokens, usage.completionTokens, cost);
    this.current = this.agent.store.sessions.get(this.id) ?? this.current;
  }

  /** Everything the model may call this turn: the caller's tools plus memory, skills, MCP and sub-agents. */
  private async assembleTools(options: SendOptions, mode: PermissionMode, skills: Skill[], emit: (event: AgentEvent) => void): Promise<Tool[]> {
    const base = options.tools ?? [];
    if (!base.length) return [];
    const all = [...base];
    if (options.memory !== false) all.push(...this.memTools);
    if (skills.length) all.push(useSkillTool(() => skills));
    if (options.web !== false) all.push(...this.agent.web.tools());
    if (options.mcp !== false) {
      const servers = this.agent.extensions.mcpServers(this.project());
      if (servers.length) {
        const { tools, errors } = await this.agent.mcp.tools(servers);
        all.push(...tools);
        for (const e of errors) emit({ type: 'mcp_error', server: e.server, error: e.error });
      }
    }
    // First definition of a name wins (built-ins cannot be shadowed by an MCP server).
    const unique = all.filter((t, i) => all.findIndex((x) => x.name === t.name) === i);
    if (this.depth === 0 && options.subagents !== false) {
      unique.push(createAgentTool({ parent: this, tools: [...unique], mode, approve: options.approve, emit, execution: options.execution }));
    }
    return unique.filter((t) => mode !== 'plan' || t.risk === 'read');
  }

  /** Several calls in one step run at once when none can change anything or needs a prompt. */
  private canRunConcurrently(call: ToolCall, tools: Tool[]): boolean {
    const tool = tools.find((t) => t.name === call.function.name);
    if (!tool) return true;
    if (tool.risk !== 'read') return false;
    let input: unknown;
    try {
      input = parseArguments(call.function.arguments);
    } catch {
      return true; // fails fast with an error result
    }
    if (tool.name === 'agent' && (input as { mode?: string } | null)?.mode === 'general') return false;
    return this.policy().evaluate(tool, input).action !== 'ask';
  }

  async send(input: string, options: SendOptions = {}): Promise<TurnResult> {
    if (this.depth === 0 && options.task !== false) return this.agent.tasks.run(this, input, options);
    const { store } = this.agent;
    const model = this.model();
    const client = this.agent.providers.client(model.provider);
    const mode = options.mode ?? 'ask';
    const untitled = this.current.title === null;
    const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
    const signal = options.signal ?? new AbortController().signal;
    const emit = (event: AgentEvent) => options.onEvent?.(event);
    let toolMode = this.toolMode(model);
    const skills = loadSkills(this.agent.dataDir, this.cwd);
    const hooks = this.agent.extensions.hooks(this.project());
    const tools = await this.assembleTools(options, mode, skills, emit);

    // "/skill-name args" becomes the skill's instructions; the original text is kept in meta for UIs.
    const expanded = expandSkill(input, skills);
    let content = expanded?.text ?? input;
    const promptRuns = options.skipPromptHooks ? [] : await runHooks(hooks, { event: 'UserPromptSubmit', sessionId: this.id, projectDir: this.cwd, prompt: content }, signal, options.execution, options.resumingTask);
    for (const run of promptRuns) emit({ type: 'hook', run });
    const blocker = promptRuns.find((r) => r.blocking);
    if (blocker) throw new Error(`Blocked by a UserPromptSubmit hook (${blocker.command}): ${blocker.output || 'no reason given'}`);
    const hookContext = promptRuns.filter((r) => r.exitCode === 0 && r.output).map((r) => r.output);
    if (hookContext.length) content += `\n\n<hook-context>\n${hookContext.join('\n\n')}\n</hook-context>`;

    const attachments = options.attachments ?? [];
    checkAttachments(attachments);
    if (attachments.some((a) => a.kind === 'image') && model.info?.supportsVision === false) {
      throw new Error(`${model.ref} cannot read images. Choose a model with vision, or remove the image.`);
    }
    const meta: Record<string, unknown> = {};
    if (options.execution) meta.taskId = options.execution.taskId;
    if (expanded) Object.assign(meta, { skill: expanded.skill.name, input });
    if (attachments.length) meta.attachments = attachments.map((a) => ({ name: a.name, kind: a.kind, size: a.size }));
    const userMessage = store.db.transaction(() => {
      const message = store.messages.append(this.id, { role: 'user', content: buildUserContent(content, attachments) }, Object.keys(meta).length ? { meta } : {});
      if (options.execution && this.depth === 0) store.tasks.markMessage(options.execution.taskId, options.execution.owner, message.seq);
      return message;
    })();
    const discardUserMessage = () => store.db.transaction(() => {
      store.messages.delete(userMessage.id);
      if (options.execution && this.depth === 0) store.tasks.unmarkMessage(options.execution.taskId, options.execution.owner, userMessage.seq);
    })();
    const started = Date.now();
    const usage: Usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    let sawUsage = false;
    let cost: number | null = 0;
    let final: AssistantMessage = { role: 'assistant', content: '' };
    let finishReason: TurnResult['finishReason'] = 'stop';
    let steps = 0;
    let emittedStep = 0;
    let toolCalls = 0;
    let produced = false;
    let overflowRetried = false;
    let compactionRetryAtStep = 0;
    let remindedOpenTasks = false;
    let reminder: { afterSeq: number; text: string } | undefined;
    const latestCompaction = store.compactions.latest(this.id);
    const initialLoadedSkills = this.history()
      .filter((m) => (!latestCompaction || m.seq > latestCompaction.uptoSeq) && !m.meta?.isError && typeof m.meta?.skill === 'string')
      .map((m) => String(m.meta!.skill));
    const loopGuard = new LoopGuard({ cwd: this.cwd, initialLoadedSkills });

    for (;;) {
      const halting = loopGuard.isTerminated();
      if (steps >= maxSteps) {
        finishReason = halting ? 'loop_detected' : 'max_steps';
        if (halting && this.depth === 0 && options.execution && !options.execution.limitReason) {
          options.execution.limitReason = loopGuard.terminationReason();
        }
        break;
      }
      steps++;
      if (steps > emittedStep) {
        emittedStep = steps;
        emit({ type: 'step_start', step: steps });
      }

      const activeTools = halting ? [] : tools;
      const acc = new MessageAccumulator();
      const xml = activeTools.length > 0 && toolMode === 'xml';
      const filter = xml ? new ToolCallTextFilter() : null;
      let requested = false;
      try {
        const build = () =>
          this.buildMessages({
            tools: activeTools,
            toolMode,
            planMode: mode === 'plan',
            reminder,
            task: options.execution?.task,
            loopGuardDirective: loopGuard.systemPromptDirective(),
          });
        let messages = build();
        if (options.autoCompact !== false && steps >= compactionRetryAtStep && this.estimateRequest(messages, activeTools) > this.contextBudget(model).trigger) {
          try {
            if (await this.compact({ signal, onEvent: emit, reason: 'auto', execution: options.execution })) {
              loopGuard.onCompaction();
              messages = build();
            }
          } catch (err) {
            if (signal.aborted || err instanceof TaskLimitError || err instanceof TaskReviewRequiredError) throw err;
            // Cooldown for 4 steps so we don't pay for a failed summary on every immediate step, without disabling compaction forever.
            compactionRetryAtStep = steps + 4;
            emit({ type: 'compaction_failed', error: err instanceof Error ? err.message : String(err) });
          }
        }
        const request: ChatRequest = {
          model: model.modelId,
          messages,
          temperature: options.temperature,
          maxTokens: options.maxTokens,
        };
        if (activeTools.length && toolMode === 'native') request.tools = activeTools.map(toDefinition);
        if (options.execution) request.maxTokens = options.execution.beforeModel(model, this.estimateRequest(messages, activeTools), request.maxTokens);
        requested = true;
        for await (const event of client.streamChat(request, signal)) {
          acc.push(event);
          if (event.type === 'provider_state') continue;
          if (filter && event.type === 'text') {
            const visible = filter.push(event.delta);
            if (visible) emit({ type: 'text', delta: visible });
          } else emit(event);
        }
        const rest = filter?.flush();
        if (rest) emit({ type: 'text', delta: rest });
      } catch (err) {
        if (requested) options.execution?.recordCost(computeCost(acc.usage, model));
        if (activeTools.length && toolMode === 'native' && acc.isEmpty && isToolsUnsupported(err)) {
          toolMode = 'xml';
          this.rememberNoNativeTools(model);
          emit({ type: 'tool_mode_fallback', reason: (err as Error).message });
          steps--;
          continue;
        }
        // The model's real limit was smaller than we thought: compact once and retry the step.
        if (acc.isEmpty && !overflowRetried && options.autoCompact !== false && isContextOverflow(err)) {
          overflowRetried = true;
          try {
            if (await this.compact({ signal, onEvent: emit, reason: 'overflow', execution: options.execution })) {
              loopGuard.onCompaction();
              steps--;
              continue;
            }
          } catch (compactErr) {
            if (signal.aborted || compactErr instanceof TaskLimitError || compactErr instanceof TaskReviewRequiredError) {
              throw compactErr;
            }
            emit({ type: 'compaction_failed', error: compactErr instanceof Error ? compactErr.message : String(compactErr) });
          }
        }
        // Keep partial output; if the turn produced nothing, forget the user message so a retry starts clean.
        if (!acc.isEmpty) store.messages.append(this.id, acc.toMessage(), { model: model.ref, finishReason: 'error' });
        else if (!produced) discardUserMessage();
        throw err;
      }

      // Consume the one-shot reminder once the model has actually seen and answered it.
      reminder = undefined;

      const reason = acc.finishReason ?? 'stop';
      options.execution?.recordCost(computeCost(acc.usage, model));
      if (acc.isEmpty && reason === 'aborted') {
        if (!produced) discardUserMessage();
        finishReason = 'aborted';
        break;
      }

      const rawMessage = this.withUniqueCallIds(xml ? extractXmlToolCalls(acc.toMessage()) : acc.toMessage());
      const rawContent = rawMessage.content?.trim() ?? '';
      const haltContent = !rawContent
        ? loopGuard.formatTerminationReport()
        : /\bLoopGuard\b/.test(rawContent)
          ? rawMessage.content!
          : `${rawMessage.content!.trimEnd()}\n\n---\n${loopGuard.formatTerminationReport()}`;
      const message: AssistantMessage = halting
        ? {
            ...rawMessage,
            tool_calls: undefined,
            content: haltContent,
          }
        : rawMessage;
      const stepCost = computeCost(acc.usage, model);
      if (acc.usage) {
        sawUsage = true;
        usage.promptTokens += acc.usage.promptTokens;
        usage.completionTokens += acc.usage.completionTokens;
        usage.totalTokens += acc.usage.totalTokens;
      }
      cost = cost === null || stepCost === null ? null : cost + stepCost;

      const storedFinishReason = halting ? 'loop_detected' : reason;
      const stored = store.messages.append(this.id, message, {
        model: model.ref,
        promptTokens: acc.usage?.promptTokens ?? null,
        completionTokens: acc.usage?.completionTokens ?? null,
        cost: stepCost,
        finishReason: storedFinishReason,
      });
      store.sessions.addUsage(this.id, acc.usage?.promptTokens ?? 0, acc.usage?.completionTokens ?? 0, stepCost);
      if (!produced) {
        produced = true;
        this.current = store.sessions.update(this.id, { model: model.ref, title: this.current.title ?? makeTitle(input) });
      }
      final = message;
      finishReason = storedFinishReason;

      if (halting) {
        if (this.depth === 0 && options.execution && !options.execution.limitReason) {
          options.execution.limitReason = loopGuard.terminationReason();
        }
        break;
      }

      const calls = message.tool_calls ?? [];
      if (reason === 'aborted' || tools.length === 0 || (calls.length > 0 && reason !== 'tool_calls' && reason !== 'stop')) break;
      if (calls.length === 0) {
        // Stopped while its own task list still has open steps (after doing some work this turn): remind it once,
        // unless LoopGuard indicates unresolved errors/replan (where the model is stopping to report a blocker).
        const open = this.todos.filter((t) => t.status === 'pending' || t.status === 'in_progress');
        const canRemind =
          !remindedOpenTasks &&
          !loopGuard.hasUnresolvedFailures() &&
          reason === 'stop' &&
          toolCalls > 0 &&
          open.length > 0 &&
          steps < maxSteps;
        if (canRemind && tools.some((t) => t.name === 'todo_write')) {
          remindedOpenTasks = true;
          reminder = { afterSeq: stored.seq, text: openTasksReminder(open) };
          continue;
        }
        break;
      }

      const runOne = (call: ToolCall): Promise<StepToolOutcome> =>
        signal.aborted
          ? Promise.resolve({
              toolName: call.function.name,
              risk: 'read',
              summary: '',
              result: { output: 'Cancelled by the user.', isError: true },
              madeProgress: false,
            })
          : this.runTool(call, tools, mode, options.approve, signal, emit, userMessage.seq, hooks, loopGuard, options.execution);
      const save = (call: ToolCall, outcome: StepToolOutcome) =>
        store.messages.append(
          this.id,
          { role: 'tool', tool_call_id: call.id, content: outcome.result.output },
          { meta: { tool: outcome.toolName, summary: outcome.summary, isError: Boolean(outcome.result.isError), ...outcome.result.meta } },
        );
      toolCalls += calls.length;
      const outcomes: Array<StepToolOutcome | undefined> = new Array(calls.length);
      let batchError: unknown;
      const runIndexed = async (call: ToolCall, i: number) => {
        const outcome = await runOne(call);
        outcomes[i] = outcome;
        return outcome;
      };
      if (!options.execution?.hasCostLimit && calls.length > 1 && calls.every((c) => this.canRunConcurrently(c, tools))) {
        try {
          await Promise.all(calls.map(runIndexed));
        } catch (err) {
          batchError = err;
        }
      } else {
        try {
          for (let i = 0; i < calls.length; i++) {
            await runIndexed(calls[i]!, i);
          }
        } catch (err) {
          batchError = err;
        }
      }
      const completedOutcomes = outcomes.filter((o): o is StepToolOutcome => o !== undefined);
      if (!signal.aborted && batchError === undefined && completedOutcomes.length === calls.length) {
        loopGuard.afterStep(completedOutcomes);
      }
      for (let i = 0; i < calls.length; i++) {
        const outcome = outcomes[i];
        if (outcome) save(calls[i]!, outcome);
      }
      if (batchError !== undefined) throw batchError;
      if (signal.aborted) {
        finishReason = 'aborted';
        break;
      }
    }

    if (!signal.aborted && hooks.some((h) => h.event === 'Stop')) {
      try {
        const runs = await runHooks(hooks, { event: 'Stop', sessionId: this.id, projectDir: this.cwd }, signal, options.execution);
        for (const run of runs) emit({ type: 'hook', run });
      } catch (err) {
        if (!signal.aborted) {
          emit({
            type: 'hook',
            run: {
              event: 'Stop',
              command: '',
              exitCode: null,
              blocking: false,
              output: err instanceof Error ? err.message : String(err),
              timedOut: false,
            },
          });
        }
      }
    }

    this.current = store.sessions.get(this.id) ?? this.current;
    if (untitled && produced && options.autoTitle !== false && this.current.title &&
      (!options.execution || options.execution.task.modelCalls < options.execution.task.limits.maxSteps)) {
      const heuristic = this.current.title;
      // In the background: the turn is already answered; the title arrives a moment later.
      this.pendingTitle = this.generateTitle(heuristic, options.execution).catch(() => null);
      if (options.execution) await this.pendingTitle;
    }
    return {
      message: final,
      steps,
      toolCalls,
      usage: sawUsage ? usage : undefined,
      cost: sawUsage ? cost : null,
      finishReason,
      durationMs: Date.now() - started,
      model,
    };
  }

  private async runTool(
    call: ToolCall,
    tools: Tool[],
    mode: PermissionMode,
    approve: SendOptions['approve'],
    signal: AbortSignal,
    emit: (event: AgentEvent) => void,
    turnSeq: number,
    hooks: ResolvedHook[],
    loopGuard: LoopGuard,
    execution?: TaskExecution,
  ): Promise<StepToolOutcome> {
    const toolName = call.function.name;
    const started = Date.now();
    let summary = '';
    let announced = false;
    const announce = () => {
      if (!announced) emit({ type: 'tool_start', call, toolName, summary });
      announced = true;
    };
    const finishOutcome = (outcome: StepToolOutcome): StepToolOutcome => {
      announce();
      emit({ type: 'tool_end', call, toolName, summary, result: outcome.result, durationMs: Date.now() - started });
      return outcome;
    };
    const finishEarlyFailure = (result: ToolResult, risk: ToolRisk = 'read'): StepToolOutcome =>
      finishOutcome(loopGuard.recordEarlyFailure(toolName, summary, result, risk));

    const tool = tools.find((t) => t.name === toolName);
    if (!tool) {
      return finishEarlyFailure({ output: `Unknown tool "${toolName}". Available tools: ${tools.map((t) => t.name).join(', ')}.`, isError: true });
    }
    let raw: unknown;
    try {
      raw = parseArguments(call.function.arguments);
    } catch (err) {
      return finishEarlyFailure({ output: `The arguments are not valid JSON (${(err as Error).message}). Send a single JSON object.`, isError: true }, tool.risk);
    }
    const checked = validateArgs(tool.parameters, raw);
    if (!checked.ok) return finishEarlyFailure({ output: `Invalid arguments: ${checked.error}`, isError: true }, tool.risk);
    const input = checked.value;
    try {
      summary = tool.summary(input);
    } catch {
      summary = '';
    }
    announce();

    const policy = this.policy();
    const subject = tool.subject?.(input) ?? null;
    let evaluation = policy.evaluate(tool, input);
    let physicalRoot: string;
    const permissionPath = (physical: string) => isInside(physicalRoot, physical) ? resolve(this.cwd, relative(physicalRoot, physical)) : physical;
    try {
      physicalRoot = await canonicalPath(this.cwd);
      if (subject?.kind === 'path') {
        const resolved = policy.evaluateSubject(tool, { kind: 'path', path: permissionPath(await canonicalPath(resolve(this.cwd, subject.path))) });
        if (resolved.action === 'deny' || (evaluation.action !== 'deny' && resolved.action === 'ask')) evaluation = resolved;
      }
    } catch (err) {
      return finishEarlyFailure({ output: `Cannot resolve tool path: ${(err as Error).message}`, isError: true }, tool.risk);
    }
    let pathApproved = false;
    const ctx: ToolContext = {
      root: this.cwd,
      cwd: this.cwd,
      signal,
      state: this.toolState,
      beforeWrite: (abs) => this.snapshot(turnSeq, abs),
      callId: call.id,
      canReadPath: async (abs, kind) => {
        const physical = permissionPath(await canonicalPath(abs));
        const readTool = kind === 'directory' ? listDirTool : readFileTool;
        for (const path of new Set([abs, physical])) {
          // Search/list calls must also respect restrictions on direct file reads.
          for (const checkedTool of new Set([tool.risk === 'read' ? tool : readTool, readTool])) {
            const result = policy.evaluateSubject(checkedTool, { kind: 'path', path });
            if (result.action === 'deny') return false;
            if (result.action === 'ask' && !(pathApproved && subject?.kind === 'path' &&
              resolve(this.cwd, subject.path) === abs && result.rule === evaluation.rule)) return false;
          }
        }
        return true;
      },
    };
    const hookBase = { sessionId: this.id, projectDir: this.cwd, tool: toolName, input };
    if (evaluation.action === 'deny') {
      return finishEarlyFailure(
        {
          output: `Blocked by the permission rule "${evaluation.rule}" (${evaluation.scope}). Do not retry this; tell the user if you need it.`,
          isError: true,
          meta: { blocked: evaluation.rule },
        },
        tool.risk,
      );
    }

    const preCheck = await loopGuard.beforeToolCall(tool, input, this.toolState);
    if (preCheck.blocked) {
      return finishOutcome(loopGuard.recordBlockedCall(tool, input, summary, preCheck));
    }

    let inFlightAcquired = true;
    const repeated = tool.risk === 'read' && toolName !== 'agent' ? undefined : execution?.repeatedEffect(toolName, input);
    if (repeated) summary = `Previously completed in this task; repeat: ${summary}`;
    const needsApproval = Boolean(repeated) || evaluation.action === 'ask' || (evaluation.action === 'default' && tool.risk !== 'read' && mode === 'ask');
    let action: ReturnType<TaskExecution['begin']> | undefined;
    let trackedAbsPath: string | null = null;
    try {
      if (needsApproval) {
        const preview = tool.preview ? await tool.preview(input, ctx) : {};
        const suggestedRules = repeated ? [] : suggestRules(tool, input, this.cwd);
        execution?.approval(true);
        const decision: ApprovalDecision = approve
          ? await approve({ toolName, risk: tool.risk, call, input, summary, diff: preview.diff, rule: evaluation.rule, suggestedRules, signal })
          : { allow: false, feedback: 'No one is available to approve this action.' };
        if (signal.aborted) {
          return finishOutcome({
            toolName,
            risk: tool.risk,
            summary,
            result: { output: 'Cancelled by the user.', isError: true },
            madeProgress: false,
          });
        }
        execution?.approval(false);
        if (!decision.allow) {
          const what = tool.risk === 'execute' ? 'command' : 'change';
          const feedback = decision.feedback ? ` Their feedback: ${decision.feedback}` : ' Ask how to proceed, or take another approach.';
          return finishEarlyFailure({ output: `The user denied this ${what}.${feedback}`, isError: true, meta: { denied: true } }, tool.risk);
        }
        if (decision.remember && suggestedRules.length) this.rememberRules(suggestedRules, decision.remember);
        pathApproved = true;
      }
      const pre = await runHooks(hooks, { ...hookBase, event: 'PreToolUse' }, signal, execution);
      for (const run of pre) emit({ type: 'hook', run });
      const veto = pre.find((r) => r.blocking);
      if (veto) {
        return finishEarlyFailure(
          { output: `Blocked by a PreToolUse hook (${veto.command}): ${veto.output || 'no reason given'}`, isError: true, meta: { hookBlocked: true } },
          tool.risk,
        );
      }
      if (toolName === 'write_file' || toolName === 'edit_file') {
        trackedAbsPath = await loopGuard.captureFileBeforeWrite(input.path);
      }
      action = execution?.begin({ sessionId: this.id, callId: call.id, tool: toolName, input,
        risk: toolName === 'agent' && input.mode === 'general' ? 'execute' : tool.risk, kind: 'tool' });
      let result = await tool.run(input, ctx);
      if (action) execution!.finish(action, result, signal.aborted || result.meta?.timedOut === true);
      const post = await runHooks(hooks, { ...hookBase, event: 'PostToolUse', output: result.output.slice(0, 8000) }, signal, execution);
      for (const run of post) emit({ type: 'hook', run });
      // Exit code 2 from a PostToolUse hook is feedback for the model (e.g. lint errors after an edit).
      const feedback = post.filter((r) => r.blocking && r.output).map((r) => r.output);
      if (feedback.length) result = { ...result, output: `${result.output}\n\nHook feedback:\n${feedback.join('\n\n')}` };
      const outcome = await loopGuard.afterToolCall(tool, input, summary, result, trackedAbsPath);
      inFlightAcquired = false;
      return finishOutcome(outcome);
    } catch (err) {
      const message = err instanceof ToolError ? err.message : `Tool failed: ${err instanceof Error ? err.message : String(err)}`;
      if (action) execution!.finish(action, { output: message, isError: true }, !(err instanceof ToolError));
      if (err instanceof TaskReviewRequiredError || err instanceof TaskLimitError || signal.aborted) throw err;
      const outcome = await loopGuard.afterToolCall(tool, input, summary, { output: message, isError: true }, trackedAbsPath);
      inFlightAcquired = false;
      return finishOutcome(outcome);
    } finally {
      if (inFlightAcquired) loopGuard.releaseInFlight(toolName, input);
    }
  }

  /**
   * Asks the title model for a short title and stores it. With `replacing`, the title is only replaced if
   * it still equals that value (so a title the user set meanwhile is kept). Returns the new title, or null.
   */
  async generateTitle(replacing?: string, execution?: TaskExecution): Promise<string | null> {
    const { store, providers } = this.agent;
    const titleRef = providers.titleModelRef();
    if (titleRef === 'off') return null;
    const history = this.history();
    const firstUser = history.find((m) => m.message.role === 'user');
    if (!firstUser) return null;
    const firstAnswer = history.find((m) => m.message.role === 'assistant' && typeof m.message.content === 'string' && m.message.content);

    let model: ResolvedModel;
    try {
      model = providers.resolveModel(titleRef ?? this.current.model);
    } catch {
      model = this.model();
    }
    const messages = titlePrompt(firstUser.message, firstAnswer?.message);
    const maxTokens = execution ? execution.beforeModel(model, messagesTokens(messages), 200) : 200;
    const result = await providers.client(model.provider).complete(
      {
        model: model.modelId,
        messages,
        maxTokens,
        temperature: 0.2,
      },
      execution ? AbortSignal.any([AbortSignal.timeout(30_000), execution.signal]) : AbortSignal.timeout(30_000),
    ).catch((err: unknown) => { execution?.recordCost(null); throw err; });
    execution?.recordCost(computeCost(result.usage, model));
    if (result.usage) store.sessions.addUsage(this.id, result.usage.promptTokens, result.usage.completionTokens, computeCost(result.usage, model));
    const title = cleanTitle(typeof result.message.content === 'string' ? result.message.content : '');
    const now = store.sessions.get(this.id);
    if (!title || !now || (replacing !== undefined && now.title !== replacing)) return null;
    this.current = store.sessions.update(this.id, { title });
    return title;
  }

  setTitle(title: string): void {
    this.current = this.agent.store.sessions.update(this.id, { title: title.trim() || null });
  }

  /** Waits (up to `timeoutMs`) for background work such as title generation. Call before exiting. */
  async settle(timeoutMs = 5000): Promise<void> {
    if (!this.pendingTitle) return;
    await Promise.race([this.pendingTitle, new Promise((r) => setTimeout(r, timeoutMs).unref())]);
    this.current = this.agent.store.sessions.get(this.id) ?? this.current;
  }

  private project() {
    return this.current.projectId ? this.agent.store.projects.get(this.current.projectId) : null;
  }

  /** The rules in force right now: session, project, `.khalid/settings.json` and global. */
  policy(): PermissionPolicy {
    const { sets } = this.agent.permissions.sets(this.project(), this.sessionRules);
    return new PermissionPolicy(sets, this.cwd);
  }

  /** Problems with the rules (unreadable settings file, malformed rules), for the UI to show. */
  permissionWarnings(): string[] {
    const { sets, errors } = this.agent.permissions.sets(this.project(), this.sessionRules);
    const invalid = new PermissionPolicy(sets, this.cwd).invalid.map((i) => `${i.scope}: ${i.error}`);
    return [...errors, ...invalid];
  }

  rememberRules(rules: string[], scope: 'session' | 'project'): void {
    const project = this.project();
    for (const rule of rules) {
      if (scope === 'project' && project) this.agent.permissions.add('project', 'allow', rule, project.id);
      else if (!this.sessionRules.allow.includes(rule)) this.sessionRules.allow.push(rule);
    }
  }

  /** Saves a file's current state the first time a turn is about to change it. */
  private async snapshot(turnSeq: number, abs: string): Promise<void> {
    const { snapshots } = this.agent.store;
    if (snapshots.has(this.id, turnSeq, abs)) return;
    let content: Buffer | null = null;
    try {
      if ((await stat(abs)).isFile()) content = await readFile(abs);
    } catch {
      // does not exist yet: the turn creates it
    }
    snapshots.save(this.id, turnSeq, abs, content !== null, content);
  }

  /** The user turns of this session, oldest first, with the files each one changed. */
  turns(): Turn[] {
    const files = this.agent.store.snapshots.pathsByTurn(this.id);
    return this.history()
      .filter((m) => m.message.role === 'user')
      .map((m) => ({
        seq: m.seq,
        // What the user typed: not the expanded skill text, nor attached file contents.
        prompt: typeof m.meta?.input === 'string' ? m.meta.input : splitUserContent(m.message).text,
        createdAt: m.createdAt,
        files: files.get(m.seq) ?? [],
      }));
  }

  /**
   * Undoes everything from turn `seq` on: restores the files those turns changed to their state before
   * the turn (deleting files they created), and/or removes the turns from the conversation.
   * Changes made by shell commands are not tracked.
   */
  async rewind(seq: number, options: { files?: boolean; conversation?: boolean } = {}): Promise<RewindResult> {
    const { files = true, conversation = true } = options;
    const turn = this.turns().find((t) => t.seq === seq);
    if (!turn) throw new Error(`No user message #${seq} in this session`);
    const history = this.history();
    const affectedCallIds = new Set(history.filter((m) => m.seq >= seq).flatMap((m) => m.message.role === 'assistant' ? (m.message.tool_calls ?? []).map((call) => call.id) : []));
    const invalidated: string[] = [];
    for (const task of this.agent.tasks.list(this.id)) {
      if (task.owner) throw new Error('Pause the running task before rewinding this chat');
      const affectsMessage = history.some((m) => m.seq >= seq && m.meta?.taskId === task.id);
      const affectsAction = this.agent.store.tasks.actions(task.id).some((a) => a.sessionId === this.id && affectedCallIds.has(a.callId));
      if (!(affectsMessage || affectsAction)) continue;
      if (['paused', 'failed', 'limit_reached', 'needs_review', 'queued'].includes(task.status)) throw new Error('Cancel or finish the interrupted task before rewinding its history');
      if (task.status === 'completed') invalidated.push(task.id);
    }
    if (files || conversation) for (const id of invalidated) this.agent.store.tasks.update(id, { status: 'invalidated', error: 'The task was invalidated because its files or conversation were rewound.' });
    const { snapshots, messages } = this.agent.store;
    const restored: string[] = [];
    const deleted: string[] = [];

    if (files) {
      // The oldest snapshot of each path is its state before the first of the undone turns.
      const original = new Map<string, { existed: boolean; content: Buffer | null }>();
      for (const s of snapshots.listFrom(this.id, seq)) if (!original.has(s.path)) original.set(s.path, s);
      for (const [path, s] of original) {
        if (s.existed && s.content) {
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, s.content);
          restored.push(path);
        } else {
          await rm(path, { force: true });
          deleted.push(path);
        }
        this.toolState.readFiles.delete(path); // the agent must re-read before editing again
      }
    }
    let removedMessages = 0;
    if (conversation) {
      removedMessages = messages.deleteFrom(this.id, seq);
      this.agent.store.compactions.deleteFrom(this.id, seq); // summaries that include removed messages
      this.toolState.todos = this.restoreTodos();
      this.current = this.agent.store.sessions.get(this.id) ?? this.current;
    }
    // Snapshots of undone turns are spent either way: their files were restored, or their turns are gone.
    snapshots.deleteFrom(this.id, seq);
    return { prompt: turn.prompt, restored, deleted, removedMessages };
  }

  /**
   * Some servers omit tool-call ids or reuse them across responses ("call_0" every time). Results are matched
   * by id, so every call gets an id unique within the session. Generated ids are 9 alphanumeric characters —
   * the strictest format in use (Mistral) — and ids that are already unique are kept as the provider sent them.
   */
  private withUniqueCallIds(message: AssistantMessage): AssistantMessage {
    if (!message.tool_calls?.length) return message;
    const used = new Set<string>();
    for (const m of this.history()) {
      if (m.message.role === 'assistant') for (const c of m.message.tool_calls ?? []) used.add(c.id);
    }
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    const fresh = () => {
      let id: string;
      do id = Array.from({ length: 9 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
      while (used.has(id));
      return id;
    };
    const tool_calls = message.tool_calls.map((call) => {
      const id = !call.id || used.has(call.id) ? fresh() : call.id;
      used.add(id);
      return id === call.id ? call : { ...call, id };
    });
    return { ...message, tool_calls };
  }

  private rememberNoNativeTools(model: ResolvedModel): void {
    learnedXmlModels.add(model.ref);
    if (model.info) this.agent.store.models.upsert({ ...model.info, supportsTools: false });
  }

  private restoreTodos(): Todo[] {
    const messages = this.agent.store.messages.list(this.id);
    for (let i = messages.length - 1; i >= 0; i--) {
      const meta = messages[i]!.meta;
      if (meta?.tool === 'todo_write' && Array.isArray(meta.todos)) return meta.todos as Todo[];
    }
    return [];
  }
}
