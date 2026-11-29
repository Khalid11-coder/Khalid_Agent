import { randomUUID } from 'node:crypto';
import type { Task, TaskAction, TaskDetail, TaskLimits, TaskStatus } from '@khalid-agent/shared';
import type { ToolResult } from '@khalid-agent/tools';
import { builtinTools } from '@khalid-agent/tools';
import type { KhalidAgent } from './agent.js';
import type { Conversation, SendOptions, TurnResult } from './conversation.js';
import type { ResolvedModel } from './provider-service.js';

export const DEFAULT_TASK_LIMITS: TaskLimits = { maxSteps: 50, maxDurationMs: 30 * 60_000, maxCostUsd: null };
export interface TaskStartOptions { criteria?: string[]; limits?: Partial<TaskLimits> }
const liveOwners = new Set<string>();

export function validateTaskLimits(input: Partial<TaskLimits>, base = DEFAULT_TASK_LIMITS): TaskLimits {
  const limits = { ...base, ...input };
  if (!Number.isInteger(limits.maxSteps) || limits.maxSteps < 1 || limits.maxSteps > 10_000) throw new Error('Task step limit must be between 1 and 10000');
  if (!Number.isFinite(limits.maxDurationMs) || limits.maxDurationMs < 1 || limits.maxDurationMs > 86_400_000) throw new Error('Task duration must be positive and at most 24 hours');
  if (limits.maxCostUsd !== null && (!Number.isFinite(limits.maxCostUsd) || limits.maxCostUsd <= 0)) throw new Error('Task cost limit must be positive');
  return limits;
}

function validateCriteria(criteria: string[]): string[] {
  if (!Array.isArray(criteria) || criteria.some((c) => typeof c !== 'string' || c.length > 4000) || criteria.length > 100) throw new Error('Invalid acceptance criteria');
  return criteria.map((c) => c.trim()).filter(Boolean);
}

export class TaskLimitError extends Error {}
export class TaskReviewRequiredError extends Error {}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

/** Shared by the main conversation, its sub-agents and hooks. Durable effects are journaled before execution. */
export class TaskExecution {
  limitReason: string | null = null;
  private readonly previousActions: Set<string>;
  private readonly pending = new Map<string, { done: Promise<void>; resolve: () => void }>();
  private waitingApprovals = 0;
  constructor(readonly agent: KhalidAgent, readonly taskId: string, readonly owner: string, readonly signal: AbortSignal,
    resuming = false, private readonly approve?: SendOptions['approve']) {
    this.previousActions = new Set(resuming ? agent.store.tasks.actions(taskId).map((action) => action.id) : []);
  }
  get task(): Task { return this.agent.store.tasks.assertOwner(this.taskId, this.owner); }
  get hasCostLimit(): boolean { return this.task.limits.maxCostUsd !== null; }
  check(): Task {
    this.signal.throwIfAborted();
    const task = this.task;
    if (this.agent.store.tasks.hasUnknown(this.taskId)) throw new TaskReviewRequiredError('Review uncertain actions before continuing');
    if (task.elapsedMs + Date.now() - (task.startedAt ?? Date.now()) >= task.limits.maxDurationMs) this.limit('Task time limit reached');
    if (task.limits.maxCostUsd !== null && !task.costKnown) this.limit('A cost limit requires known model prices and usage');
    if (task.limits.maxCostUsd !== null && task.cost >= task.limits.maxCostUsd) this.limit('Task cost limit reached');
    return task;
  }
  private limit(reason: string): never { this.limitReason = reason; throw new TaskLimitError(reason); }
  beforeModel(model: ResolvedModel, promptTokens: number, maxTokens?: number): number | undefined {
    const task = this.check();
    if (task.modelCalls >= task.limits.maxSteps) this.limit('Task model-call limit reached');
    let output = maxTokens;
    if (task.limits.maxCostUsd !== null) {
      if (!task.costKnown || model.info?.priceInput == null || model.info.priceOutput == null) this.limit('A cost limit requires known model prices and usage');
      const remaining = task.limits.maxCostUsd - task.cost - promptTokens * model.info!.priceInput! / 1e6;
      if (remaining <= 0) this.limit('Task cost limit reached');
      if (model.info!.priceOutput! > 0) {
        const affordable = Math.floor(remaining * 1e6 / model.info!.priceOutput!);
        if (affordable < 1) this.limit('Task cost limit reached');
        output = Math.min(output ?? model.info?.maxOutputTokens ?? 8192, affordable);
      }
    }
    this.agent.store.tasks.modelCall(this.taskId, this.owner);
    return output;
  }
  recordCost(cost: number | null): void { this.agent.store.tasks.addCost(this.taskId, this.owner, cost); }
  begin(input: Pick<TaskAction, 'sessionId' | 'callId' | 'tool' | 'input' | 'risk' | 'kind'>): TaskAction {
    this.check();
    const action = this.agent.store.tasks.beginAction(this.taskId, this.owner, input);
    let resolve!: () => void;
    const done = new Promise<void>((settle) => { resolve = settle; });
    this.pending.set(action.id, { done, resolve });
    return action;
  }
  finish(action: TaskAction, result: ToolResult, uncertain = false): void {
    const status = uncertain && action.risk !== 'read' ? 'unknown' : result.isError ? 'failed' : 'succeeded';
    try { this.agent.store.tasks.finishAction(this.taskId, action.id, this.owner, status, result); }
    finally { this.pending.get(action.id)?.resolve(); this.pending.delete(action.id); }
    if (status === 'unknown' && !this.signal.aborted) throw new TaskReviewRequiredError('An interrupted action needs review before execution can continue');
  }
  async settleEffects(): Promise<void> { await Promise.all([...this.pending.values()].map((action) => action.done)); }
  promptHook(sessionId: string, fingerprint: string, index: number): TaskAction | undefined {
    return this.agent.store.tasks.actions(this.taskId).filter((action) => action.kind === 'hook' && action.sessionId === sessionId &&
      (action.input as { fingerprint?: string; index?: number }).fingerprint === fingerprint && (action.input as { index?: number }).index === index).at(-1);
  }
  repeatedEffect(tool: string, input: unknown): TaskAction | undefined {
    const serialized = stableJson(input);
    return this.agent.store.tasks.actions(this.taskId).find((action) => this.previousActions.has(action.id) && action.kind === 'tool' &&
      action.risk !== 'read' && action.status === 'succeeded' && action.tool === tool && stableJson(action.input) === serialized);
  }
  repeatedHook(fingerprint: string, index: number, payload: Record<string, unknown>): boolean {
    const relevant = { ...payload };
    delete relevant.sessionId;
    return this.agent.store.tasks.actions(this.taskId).some((action) => {
      if (!this.previousActions.has(action.id) || action.kind !== 'hook' || action.status !== 'succeeded') return false;
      const previous = action.input as { fingerprint?: string; index?: number; payload?: Record<string, unknown> };
      if (previous.fingerprint !== fingerprint || previous.index !== index || !previous.payload) return false;
      const old = { ...previous.payload };
      delete old.sessionId;
      return stableJson(old) === stableJson(relevant);
    });
  }
  async approveRepeatedHook(event: string, command: string): Promise<boolean> {
    this.approval(true);
    const name = `hook:${event}`;
    const input = { command };
    const call = { id: randomUUID(), type: 'function' as const, function: { name, arguments: JSON.stringify(input) } };
    const decision = this.approve ? await this.approve({ toolName: name, risk: 'execute', call, input,
      summary: `Previously completed in this task; repeat hook: ${command}`, suggestedRules: [], signal: this.signal }) : { allow: false as const };
    if (this.signal.aborted) return false;
    this.approval(false);
    return decision.allow;
  }
  approval(waiting: boolean): void {
    this.check();
    this.waitingApprovals = Math.max(0, this.waitingApprovals + (waiting ? 1 : -1));
    this.agent.store.tasks.update(this.taskId, { status: this.waitingApprovals > 0 ? 'waiting_approval' : 'running' }, this.owner);
  }
}

/** UI-independent task coordinator. Database ownership prevents concurrent desktop/CLI execution. */
export class TaskService {
  private readonly active = new Map<string, { controller: AbortController; promise: Promise<TurnResult>; owner: string }>();
  private closed = false;
  constructor(private readonly agent: KhalidAgent) { this.recoverInterrupted(); }

  recoverInterrupted(): void {
    for (const task of this.agent.store.tasks.list()) {
      if (!task.owner || task.ownerPid === null) continue;
      let alive = task.ownerPid === process.pid ? liveOwners.has(task.owner) : true;
      if (task.ownerPid !== process.pid) {
        try { process.kill(task.ownerPid, 0); } catch (err) { alive = (err as NodeJS.ErrnoException).code !== 'ESRCH'; }
      }
      if (!alive) this.agent.store.tasks.recover(task.id, task.owner);
    }
  }
  list(sessionId?: string): Task[] { this.recoverInterrupted(); return this.agent.store.tasks.list(sessionId); }
  detail(id: string): TaskDetail {
    this.recoverInterrupted();
    return { task: this.agent.store.tasks.require(id), actions: this.agent.store.tasks.actions(id), events: this.agent.store.tasks.events(id) };
  }
  update(id: string, input: TaskStartOptions): Task {
    return this.agent.store.db.transaction(() => {
      const task = this.agent.store.tasks.require(id);
      if (task.owner) throw new Error('Pause the task before changing its limits');
      const criteria = validateCriteria(input.criteria ?? task.criteria);
      return this.agent.store.tasks.update(id, { limits: validateTaskLimits(input.limits ?? {}, task.limits), criteria });
    }).immediate();
  }
  resolve(id: string, actionId: string, outcome: 'applied' | 'not_applied', note: string): Task {
    if (!['applied', 'not_applied'].includes(outcome) || !note.trim() || note.length > 4000) throw new Error('Add a review note describing what you checked');
    return this.agent.store.db.transaction(() => {
      const task = this.agent.store.tasks.resolveAction(id, actionId, outcome, note.trim());
      this.reconcile(task);
      this.agent.store.messages.append(task.sessionId, { role: 'user', content: `[Task action review] ${outcome}: ${note.trim()}` }, { meta: { taskReviewId: id, actionId } });
      return task;
    }).immediate();
  }
  cancel(id: string): Task {
    return this.agent.store.db.transaction(() => {
      const task = this.agent.store.tasks.require(id);
      if (task.owner) throw new Error('Pause the running task first');
      if (this.agent.store.tasks.hasUnknown(id)) throw new Error('Review uncertain actions before cancelling');
      return this.agent.store.tasks.update(id, { status: 'cancelled' });
    }).immediate();
  }
  pause(id: string): void { this.agent.store.tasks.requestPause(id); this.active.get(id)?.controller.abort(); }

  run(convo: Conversation, goal: string, options: SendOptions): Promise<TurnResult> {
    this.recoverInterrupted();
    const other = this.list(convo.id);
    if (other.some((t) => t.owner)) throw new Error('This session already has a running task');
    if (other.some((t) => t.status === 'needs_review')) throw new Error('Review the interrupted task before starting another task in this chat');
    const config = options.task || {};
    const limits = validateTaskLimits({ ...config.limits, ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }) });
    const task = this.agent.store.tasks.create({ sessionId: convo.id, goal, criteria: validateCriteria(config.criteria ?? []), limits,
      request: { mode: options.mode ?? 'ask', tools: Boolean(options.tools?.length), model: convo.model().ref, attachments: options.attachments ?? [],
        memory: options.memory, mcp: options.mcp, web: options.web, subagents: options.subagents, sessionRules: structuredClone(convo.sessionRules) },
    });
    return this.execute(task, convo, goal, options, false);
  }

  resume(id: string, options: Pick<SendOptions, 'signal' | 'onEvent' | 'approve'> = {}, convo?: Conversation): Promise<TurnResult> {
    this.recoverInterrupted();
    const task = this.agent.store.tasks.require(id);
    if (this.list(task.sessionId).some((t) => t.status === 'needs_review')) throw new Error('Review uncertain actions before resuming');
    if (task.owner) throw new Error('This task is already running');
    if (task.modelCalls >= task.limits.maxSteps) throw new TaskLimitError('Task model-call limit reached; raise maxSteps before resuming.');
    const conversation = convo ?? this.agent.resumeConversation(task.sessionId);
    if (conversation.id !== task.sessionId) throw new Error('Task belongs to another chat');
    const originalSaved = conversation.history().some((m) => m.meta?.taskId === id && m.message.role === 'user');
    if (task.firstMessageSeq !== null && !originalSaved) throw new Error('The original task history was rewound. Cancel this task and start a new one.');
    const callIds = new Set(conversation.history().flatMap((m) => m.message.role === 'assistant' ? (m.message.tool_calls ?? []).map((call) => call.id) : []));
    if (this.agent.store.tasks.actions(id).some((action) => action.kind === 'tool' && action.sessionId === task.sessionId && !callIds.has(action.callId))) {
      throw new Error('Task action history was rewound. Cancel this task and start a new one.');
    }
    const input = originalSaved ? [
      '(Resuming a saved task after an interruption.)', `Goal: ${task.goal}`,
      `Acceptance criteria: ${task.criteria.join('; ') || 'Not specified'}`,
      `Saved steps: ${JSON.stringify(task.steps)}`,
      'Inspect the recorded tool results and current project state. Do not repeat completed effects. Continue the remaining work.',
    ].join('\n') : task.goal;
    return this.execute(task, conversation, input, { ...options, ...task.request, tools: task.request.tools ? builtinTools() : [],
      attachments: originalSaved ? [] : task.request.attachments, autoTitle: false, skipPromptHooks: originalSaved }, true);
  }

  /** Persisted results may have landed just before a crash, before the chat received them. */
  private reconcile(task: Task): void {
    this.agent.store.db.transaction(() => {
      for (const action of this.agent.store.tasks.actions(task.id)) {
        if (action.sessionId === task.sessionId && action.tool === 'todo_write' && action.status === 'succeeded' && Array.isArray(action.result?.meta?.todos)) {
          this.agent.store.tasks.update(task.id, { steps: action.result.meta.todos as Task['steps'] });
        }
        if (action.kind !== 'tool' || !action.result) continue;
        const history = this.agent.store.messages.list(action.sessionId);
        const exists = history.some((m) => m.message.role === 'tool' && m.message.tool_call_id === action.callId);
        const called = history.some((m) => m.message.role === 'assistant' && m.message.tool_calls?.some((c) => c.id === action.callId));
        if (!exists && called) this.agent.store.messages.append(action.sessionId, { role: 'tool', tool_call_id: action.callId, content: action.result.output },
          { meta: { tool: action.tool, recovered: true, isError: Boolean(action.result.isError), taskId: task.id } });
      }
    })();
  }

  private execute(task: Task, convo: Conversation, input: string, options: SendOptions, resuming: boolean): Promise<TurnResult> {
    if (this.closed) throw new Error('Task service is closed');
    const owner = randomUUID();
    liveOwners.add(owner);
    try { task = this.agent.store.tasks.claim(task.id, owner, process.pid); }
    catch (err) { liveOwners.delete(owner); throw err; }
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const execution = new TaskExecution(this.agent, task.id, owner, signal, resuming, options.approve);
    const remainingTime = Math.max(1, task.limits.maxDurationMs - task.elapsedMs);
    const timer = setTimeout(() => { execution.limitReason = 'Task time limit reached'; controller.abort(); }, remainingTime);
    const heartbeat = setInterval(() => {
      try {
        if (this.agent.store.tasks.require(task.id).pauseRequested) controller.abort();
        this.agent.store.tasks.heartbeat(task.id, owner);
      } catch { controller.abort(); }
    }, 1000);
    heartbeat.unref();
    const promise = (async () => {
      try {
        if (resuming) {
          if (!convo.session.model) convo.setModel(task.request.model);
          for (const action of ['allow', 'ask', 'deny'] as const) {
            for (const rule of task.request.sessionRules?.[action] ?? []) if (!convo.sessionRules[action].includes(rule)) convo.sessionRules[action].push(rule);
          }
          this.reconcile(task);
          task = this.agent.store.tasks.require(task.id);
          convo.toolState.todos = task.steps;
        }
        const result = await convo.send(input, { ...options, task: false, execution, resumingTask: resuming, signal,
          maxSteps: Math.max(1, task.limits.maxSteps - task.modelCalls),
          // Avoid an ancillary title request when a monetary cap is in force.
          autoTitle: task.limits.maxCostUsd === null ? options.autoTitle : false,
          onEvent: (event) => {
            if (event.type === 'tool_end' && event.toolName === 'todo_write') this.agent.store.tasks.update(task.id, { steps: convo.todos }, owner);
            options.onEvent?.(event);
          },
        });
        if (this.closed) return result;
        const unknown = this.agent.store.tasks.actions(task.id).some((a) => a.status === 'unknown');
        const steps = this.agent.store.tasks.require(task.id).steps;
        const status: TaskStatus = unknown ? 'needs_review' : execution.limitReason || result.finishReason === 'max_steps' || result.finishReason === 'loop_detected' ? 'limit_reached'
          : signal.aborted || steps.some((t) => t.status === 'pending' || t.status === 'in_progress') ? 'paused' : result.finishReason === 'stop' ? 'completed' : 'paused';
        this.agent.store.tasks.finish(task.id, owner, status, result.message.content, execution.limitReason);
        return result;
      } catch (err) {
        if (!this.closed) {
          const wasAborted = signal.aborted;
          controller.abort();
          await execution.settleEffects();
          // Unfinished side effects are never assumed to have failed safely.
          this.agent.store.tasks.recover(task.id, owner, Date.now());
          const recovered = this.agent.store.tasks.require(task.id);
          if (recovered.status !== 'needs_review') this.agent.store.tasks.update(task.id, { status: execution.limitReason ? 'limit_reached' : wasAborted ? 'paused' : 'failed', error: err instanceof Error ? err.message : String(err) });
        }
        throw err;
      } finally {
        clearTimeout(timer); clearInterval(heartbeat);
        liveOwners.delete(owner); this.active.delete(task.id);
      }
    })();
    this.active.set(task.id, { controller, promise, owner });
    return promise;
  }

  shutdown(): void {
    this.closed = true;
    for (const [id, run] of this.active) {
      run.controller.abort();
      this.agent.store.tasks.recover(id, run.owner, Date.now());
      liveOwners.delete(run.owner);
    }
  }
  async dispose(): Promise<void> {
    for (const run of this.active.values()) run.controller.abort();
    await Promise.allSettled([...this.active.values()].map((run) => run.promise));
    this.closed = true;
  }
}
