import type {
  AssistantMessage,
  ChatMessage,
  ChatRequest,
  FinishReason,
  Session,
  StoredMessage,
  StreamEvent,
  Todo,
  ToolCall,
  ToolDefinition,
  Usage,
} from '@khalid-agent/shared';
import { MessageAccumulator, ProviderError } from '@khalid-agent/providers';
import {
  ToolError,
  createToolState,
  detectShell,
  validateArgs,
  type Tool,
  type ToolContext,
  type ToolResult,
  type ToolRisk,
  type ToolState,
} from '@khalid-agent/tools';
import type { KhalidAgent } from './agent.js';
import type { ResolvedModel } from './provider-service.js';
import { buildSystemPrompt, makeTitle } from './prompt.js';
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
  /** Aborts when the user stops the turn; approvers should give up waiting then. */
  signal: AbortSignal;
}

export type ApprovalDecision = { allow: true } | { allow: false; feedback?: string };

export type AgentEvent =
  | StreamEvent
  | { type: 'step_start'; step: number }
  /** The model rejected native tools; the turn continues with prompt-based (XML) tool calling. */
  | { type: 'tool_mode_fallback'; reason: string }
  | { type: 'tool_start'; call: ToolCall; toolName: string; summary: string }
  | { type: 'tool_end'; call: ToolCall; toolName: string; summary: string; result: ToolResult; durationMs: number };

export interface StartOptions {
  cwd: string;
  /** Model ref; falls back to the default model at send time. */
  model?: string | null;
  systemPrompt?: string | null;
}

export interface SendOptions {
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
  finishReason: FinishReason | 'max_steps';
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
    /\btools?\b|function.?call/i.test(err.message)
  );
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

interface ToolOutcome {
  toolName: string;
  summary: string;
  result: ToolResult;
}

/**
 * A persisted session and its agent loop: model → tool calls → results → model …, until the model answers
 * without calling tools. Every message, tool result and token is saved as it happens.
 */
export class Conversation {
  readonly toolState: ToolState = createToolState();

  private constructor(
    private readonly agent: KhalidAgent,
    private current: Session,
    readonly cwd: string,
  ) {
    this.toolState.todos = this.restoreTodos();
  }

  static start(agent: KhalidAgent, options: StartOptions): Conversation {
    const project = agent.project(options.cwd);
    agent.store.projects.touch(project.id);
    const session = agent.store.sessions.create({
      projectId: project.id,
      model: options.model ? agent.providers.resolveModel(options.model).ref : null,
      systemPrompt: options.systemPrompt ?? null,
    });
    return new Conversation(agent, session, project.path);
  }

  static resume(agent: KhalidAgent, idOrPrefix: string): Conversation {
    const session = agent.store.sessions.resolve(idOrPrefix);
    const project = session.projectId ? agent.store.projects.get(session.projectId) : null;
    return new Conversation(agent, session, project?.path ?? process.cwd());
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
  buildMessages(options: { tools?: Tool[]; toolMode?: 'native' | 'xml'; planMode?: boolean } = {}): ChatMessage[] {
    const tools = options.tools ?? [];
    const project = this.current.projectId ? this.agent.store.projects.get(this.current.projectId) : null;
    let system = buildSystemPrompt({
      cwd: this.cwd,
      projectName: project?.name,
      custom: this.current.systemPrompt,
      agentic: tools.length > 0,
      planMode: options.planMode,
      shell: tools.length ? detectShell().label : undefined,
    });
    if (tools.length && options.toolMode === 'xml') system += `\n\n${xmlToolInstructions(tools)}`;

    let history = repairToolHistory(this.history().map((m) => m.message));
    // Without native tools in the request, tool traffic must be plain text or strict APIs reject it.
    if (!tools.length || options.toolMode === 'xml') history = toXmlHistory(history);
    return [{ role: 'system', content: system }, ...history];
  }

  fork(uptoSeq?: number): Conversation {
    return new Conversation(this.agent, this.agent.store.sessions.fork(this.id, uptoSeq), this.cwd);
  }

  /** Drops the session if it never got a message. Call when leaving it. */
  close(): void {
    this.agent.store.sessions.deleteIfEmpty(this.id);
  }

  async send(input: string, options: SendOptions = {}): Promise<TurnResult> {
    const { store } = this.agent;
    const model = this.model();
    const client = this.agent.providers.client(model.provider);
    const mode = options.mode ?? 'ask';
    const tools = (options.tools ?? []).filter((t) => mode !== 'plan' || t.risk === 'read');
    const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
    const signal = options.signal ?? new AbortController().signal;
    const emit = (event: AgentEvent) => options.onEvent?.(event);
    let toolMode = this.toolMode(model);

    const userMessage = store.messages.append(this.id, { role: 'user', content: input });
    const started = Date.now();
    const usage: Usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    let sawUsage = false;
    let cost: number | null = 0;
    let final: AssistantMessage = { role: 'assistant', content: '' };
    let finishReason: TurnResult['finishReason'] = 'stop';
    let steps = 0;
    let toolCalls = 0;
    let produced = false;

    for (;;) {
      if (steps >= maxSteps) {
        finishReason = 'max_steps';
        break;
      }
      steps++;
      emit({ type: 'step_start', step: steps });

      const acc = new MessageAccumulator();
      const xml = tools.length > 0 && toolMode === 'xml';
      const filter = xml ? new ToolCallTextFilter() : null;
      try {
        const request: ChatRequest = {
          model: model.modelId,
          messages: this.buildMessages({ tools, toolMode, planMode: mode === 'plan' }),
          temperature: options.temperature,
          maxTokens: options.maxTokens,
        };
        if (tools.length && toolMode === 'native') request.tools = tools.map(toDefinition);
        for await (const event of client.streamChat(request, signal)) {
          acc.push(event);
          if (filter && event.type === 'text') {
            const visible = filter.push(event.delta);
            if (visible) emit({ type: 'text', delta: visible });
          } else emit(event);
        }
        const rest = filter?.flush();
        if (rest) emit({ type: 'text', delta: rest });
      } catch (err) {
        if (tools.length && toolMode === 'native' && acc.isEmpty && isToolsUnsupported(err)) {
          toolMode = 'xml';
          this.rememberNoNativeTools(model);
          emit({ type: 'tool_mode_fallback', reason: (err as Error).message });
          steps--;
          continue;
        }
        // Keep partial output; if the turn produced nothing, forget the user message so a retry starts clean.
        if (!acc.isEmpty) store.messages.append(this.id, acc.toMessage(), { model: model.ref, finishReason: 'error' });
        else if (!produced) store.messages.delete(userMessage.id);
        throw err;
      }

      const reason = acc.finishReason ?? 'stop';
      if (acc.isEmpty && reason === 'aborted') {
        if (!produced) store.messages.delete(userMessage.id);
        finishReason = 'aborted';
        break;
      }

      const message = xml ? extractXmlToolCalls(acc.toMessage()) : acc.toMessage();
      const stepCost = computeCost(acc.usage, model);
      if (acc.usage) {
        sawUsage = true;
        usage.promptTokens += acc.usage.promptTokens;
        usage.completionTokens += acc.usage.completionTokens;
        usage.totalTokens += acc.usage.totalTokens;
      }
      cost = cost === null || stepCost === null ? null : cost + stepCost;

      store.messages.append(this.id, message, {
        model: model.ref,
        promptTokens: acc.usage?.promptTokens ?? null,
        completionTokens: acc.usage?.completionTokens ?? null,
        cost: stepCost,
        finishReason: reason,
      });
      store.sessions.addUsage(this.id, acc.usage?.promptTokens ?? 0, acc.usage?.completionTokens ?? 0, stepCost);
      if (!produced) {
        produced = true;
        this.current = store.sessions.update(this.id, { model: model.ref, title: this.current.title ?? makeTitle(input) });
      }
      final = message;
      finishReason = reason;

      const calls = message.tool_calls ?? [];
      if (reason === 'aborted' || calls.length === 0 || tools.length === 0) break;

      for (const call of calls) {
        toolCalls++;
        const outcome: ToolOutcome = signal.aborted
          ? { toolName: call.function.name, summary: '', result: { output: 'Cancelled by the user.', isError: true } }
          : await this.runTool(call, tools, mode, options.approve, signal, emit);
        store.messages.append(
          this.id,
          { role: 'tool', tool_call_id: call.id, content: outcome.result.output },
          { meta: { tool: outcome.toolName, summary: outcome.summary, isError: Boolean(outcome.result.isError), ...outcome.result.meta } },
        );
      }
      if (signal.aborted) {
        finishReason = 'aborted';
        break;
      }
    }

    this.current = store.sessions.get(this.id) ?? this.current;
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
  ): Promise<ToolOutcome> {
    const toolName = call.function.name;
    const started = Date.now();
    let summary = '';
    let announced = false;
    const announce = () => {
      if (!announced) emit({ type: 'tool_start', call, toolName, summary });
      announced = true;
    };
    const finish = (result: ToolResult): ToolOutcome => {
      announce();
      emit({ type: 'tool_end', call, toolName, summary, result, durationMs: Date.now() - started });
      return { toolName, summary, result };
    };

    const tool = tools.find((t) => t.name === toolName);
    if (!tool) {
      return finish({ output: `Unknown tool "${toolName}". Available tools: ${tools.map((t) => t.name).join(', ')}.`, isError: true });
    }
    let raw: unknown;
    try {
      raw = parseArguments(call.function.arguments);
    } catch (err) {
      return finish({ output: `The arguments are not valid JSON (${(err as Error).message}). Send a single JSON object.`, isError: true });
    }
    const checked = validateArgs(tool.parameters, raw);
    if (!checked.ok) return finish({ output: `Invalid arguments: ${checked.error}`, isError: true });
    const input = checked.value;
    try {
      summary = tool.summary(input);
    } catch {
      summary = '';
    }
    announce();

    const ctx: ToolContext = { root: this.cwd, cwd: this.cwd, signal, state: this.toolState };
    try {
      if (tool.risk !== 'read' && mode === 'ask') {
        const preview = tool.preview ? await tool.preview(input, ctx) : {};
        const decision: ApprovalDecision = approve
          ? await approve({ toolName, risk: tool.risk, call, input, summary, diff: preview.diff, signal })
          : { allow: false, feedback: 'No one is available to approve this action.' };
        if (signal.aborted) return finish({ output: 'Cancelled by the user.', isError: true });
        if (!decision.allow) {
          const what = tool.risk === 'execute' ? 'command' : 'change';
          const feedback = decision.feedback ? ` Their feedback: ${decision.feedback}` : ' Ask how to proceed, or take another approach.';
          return finish({ output: `The user denied this ${what}.${feedback}`, isError: true, meta: { denied: true } });
        }
      }
      return finish(await tool.run(input, ctx));
    } catch (err) {
      const message = err instanceof ToolError ? err.message : `Tool failed: ${err instanceof Error ? err.message : String(err)}`;
      return finish({ output: message, isError: true });
    }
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
