import type { AssistantMessage, ChatMessage, FinishReason, Session, StoredMessage, StreamEvent, Usage } from '@khalid-agent/shared';
import { MessageAccumulator } from '@khalid-agent/providers';
import type { KhalidAgent } from './agent.js';
import type { ResolvedModel } from './provider-service.js';
import { buildSystemPrompt, makeTitle } from './prompt.js';

export interface StartOptions {
  cwd: string;
  /** Model ref; falls back to the default model at send time. */
  model?: string | null;
  systemPrompt?: string | null;
}

export interface SendOptions {
  signal?: AbortSignal;
  onEvent?: (event: StreamEvent) => void;
  temperature?: number;
  maxTokens?: number;
}

export interface TurnResult {
  message: AssistantMessage;
  /** null when nothing was produced (e.g. aborted before the first token). */
  stored: StoredMessage | null;
  usage: Usage | undefined;
  cost: number | null;
  finishReason: FinishReason;
  durationMs: number;
  model: ResolvedModel;
}

/** USD for one turn, when the model's prices are known. */
export function computeCost(usage: Usage | undefined, model: ResolvedModel): number | null {
  const info = model.info;
  if (!usage || info?.priceInput == null || info.priceOutput == null) return null;
  return (usage.promptTokens * info.priceInput + usage.completionTokens * info.priceOutput) / 1e6;
}

/** A persisted chat session: every message and its usage is saved as it happens. */
export class Conversation {
  private constructor(
    private readonly agent: KhalidAgent,
    private current: Session,
    readonly cwd: string,
  ) {}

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

  /** The exact messages sent to the model for the next turn. */
  buildMessages(): ChatMessage[] {
    const project = this.current.projectId ? this.agent.store.projects.get(this.current.projectId) : null;
    const system = buildSystemPrompt({ cwd: this.cwd, projectName: project?.name, custom: this.current.systemPrompt });
    return [{ role: 'system', content: system }, ...this.history().map((m) => m.message)];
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

    const userMessage = store.messages.append(this.id, { role: 'user', content: input });
    const acc = new MessageAccumulator();
    const started = Date.now();

    try {
      const stream = client.streamChat(
        { model: model.modelId, messages: this.buildMessages(), temperature: options.temperature, maxTokens: options.maxTokens },
        options.signal,
      );
      for await (const event of stream) {
        acc.push(event);
        options.onEvent?.(event);
      }
    } catch (err) {
      // Keep partial output; if there is none, forget the user message so a retry starts clean.
      if (acc.isEmpty) store.messages.delete(userMessage.id);
      else store.messages.append(this.id, acc.toMessage(), { model: model.ref, finishReason: 'error' });
      throw err;
    }

    const finishReason = acc.finishReason ?? 'stop';
    const message = acc.toMessage();
    const cost = computeCost(acc.usage, model);
    let stored: StoredMessage | null = null;

    if (acc.isEmpty && finishReason === 'aborted') {
      store.messages.delete(userMessage.id);
    } else {
      stored = store.messages.append(this.id, message, {
        model: model.ref,
        promptTokens: acc.usage?.promptTokens ?? null,
        completionTokens: acc.usage?.completionTokens ?? null,
        cost,
        finishReason,
      });
      store.sessions.addUsage(this.id, acc.usage?.promptTokens ?? 0, acc.usage?.completionTokens ?? 0, cost);
      this.current = store.sessions.update(this.id, {
        model: model.ref,
        title: this.current.title ?? makeTitle(input),
      });
    }

    return { message, stored, usage: acc.usage, cost, finishReason, durationMs: Date.now() - started, model };
  }
}
