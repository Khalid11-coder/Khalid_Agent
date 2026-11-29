import { randomUUID } from 'node:crypto';
import { Conversation, type AgentEvent, type ApprovalDecision, type ApprovalRequest, type KhalidAgent, type TurnResult, type SendOptions, type TaskStartOptions } from '@khalid-agent/core';
import type { Attachment } from '@khalid-agent/shared';
import { builtinTools } from '@khalid-agent/tools';
import type { ApprovalAnswer, ApprovalPrompt, ChatEventPayload, MainEvents, PermissionMode, TurnSummary } from '../shared/api.js';

type Emit = <E extends keyof MainEvents>(event: E, payload: MainEvents[E]) => void;

interface PendingApproval {
  sessionId: string;
  resolve: (decision: ApprovalDecision) => void;
}

function toPayload(event: AgentEvent): ChatEventPayload {
  // Drop streamed argument fragments: the UI only needs to know a call is forming.
  if (event.type === 'tool_call_delta') return { type: 'tool_call_delta', index: event.index, name: event.name };
  if (event.type === 'subagent') return { ...event, event: toPayload(event.event) };
  return event;
}

function summarize(result: TurnResult): TurnSummary {
  return {
    finishReason: result.finishReason,
    steps: result.steps,
    toolCalls: result.toolCalls,
    usage: result.usage,
    cost: result.cost,
    durationMs: result.durationMs,
    modelRef: result.model.ref,
  };
}

/**
 * Keeps one Conversation object per open session (they hold per-session state: read-file tracking,
 * "always allow" rules) and runs turns in the background, streaming events to the window.
 */
export class ChatManager {
  private readonly conversations = new Map<string, Conversation>();
  private readonly running = new Map<string, AbortController>();
  private readonly approvals = new Map<string, PendingApproval>();

  constructor(
    private readonly agent: KhalidAgent,
    private readonly emit: Emit,
  ) {}

  get(sessionId: string): Conversation {
    let convo = this.conversations.get(sessionId);
    if (!convo) {
      convo = Conversation.resume(this.agent, sessionId);
      this.conversations.set(convo.id, convo);
    }
    return convo;
  }

  cached(sessionId: string): Conversation | undefined {
    return this.conversations.get(sessionId);
  }

  adopt(convo: Conversation): Conversation {
    this.conversations.set(convo.id, convo);
    return convo;
  }

  forget(sessionId: string): void {
    this.stop(sessionId);
    this.conversations.delete(sessionId);
  }

  isRunning(sessionId: string): boolean {
    return this.running.has(sessionId);
  }

  /** Starts a turn and returns at once; progress arrives as chat:event, the end as chat:done. */
  send(sessionId: string, text: string, options: { mode: PermissionMode; tools: boolean; task?: TaskStartOptions }, attachments: Attachment[] = []): void {
    this.launch(sessionId, (convo, callbacks) => convo.send(text, { ...callbacks, tools: options.tools ? builtinTools() : [], mode: options.mode, attachments, task: options.task }));
  }

  resumeTask(taskId: string): void {
    const task = this.agent.store.tasks.require(taskId);
    this.launch(task.sessionId, (convo, callbacks) => this.agent.tasks.resume(taskId, callbacks, convo));
  }

  private launch(sessionId: string, run: (convo: Conversation, callbacks: Pick<SendOptions, 'signal' | 'onEvent' | 'approve'>) => Promise<TurnResult>): void {
    if (this.running.has(sessionId)) throw new Error('This session is already working. Stop it first.');
    const convo = this.get(sessionId);
    convo.model(); // fail fast (no model configured) before going async
    const controller = new AbortController();
    this.running.set(sessionId, controller);

    void Promise.resolve().then(() => run(convo, {
        signal: controller.signal,
        onEvent: (event) => this.emit('chat:event', { sessionId, event: toPayload(event) }),
        approve: (request) => this.ask(sessionId, request),
      }))
      .then(
        (result) => this.emit('chat:done', { sessionId, result: summarize(result) }),
        (err: unknown) => this.emit('chat:done', { sessionId, error: err instanceof Error ? err.message : String(err) }),
      )
      .finally(() => {
        this.running.delete(sessionId);
        // The LLM title (if any) lands a moment after the turn.
        void convo.settle(15_000).then(() => this.emit('session:updated', { sessionId }));
      });
  }

  stop(sessionId: string): void {
    this.running.get(sessionId)?.abort();
  }

  respond(approvalId: string, answer: ApprovalAnswer): void {
    const pending = this.approvals.get(approvalId);
    if (!pending) return; // already answered or cancelled
    pending.resolve(answer.allow ? { allow: true, remember: answer.remember } : { allow: false, feedback: answer.feedback?.trim() || undefined });
  }

  private ask(sessionId: string, request: ApprovalRequest): Promise<ApprovalDecision> {
    const id = randomUUID();
    const prompt: ApprovalPrompt = {
      id,
      sessionId,
      callId: request.call.id,
      toolName: request.toolName,
      risk: request.risk,
      summary: request.summary,
      diff: request.diff,
      rule: request.rule,
      suggestedRules: request.suggestedRules,
    };
    return new Promise((resolve) => {
      const settle = (decision: ApprovalDecision) => {
        this.approvals.delete(id);
        resolve(decision);
      };
      this.approvals.set(id, { sessionId, resolve: settle });
      request.signal.addEventListener(
        'abort',
        () => {
          if (!this.approvals.has(id)) return;
          settle({ allow: false });
          this.emit('chat:approval-cancelled', { id });
        },
        { once: true },
      );
      this.emit('chat:approval', prompt);
    });
  }

  /** On quit: stop everything and drop sessions that never got a message. */
  shutdown(): void {
    for (const controller of this.running.values()) controller.abort();
    for (const convo of this.conversations.values()) convo.close();
  }
}
