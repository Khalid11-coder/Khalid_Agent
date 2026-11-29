import { APP_VERSION, type AssistantMessage, type ChatMessage, type ChatRequest, type FinishReason, type StreamEvent, type Usage } from '@khalid-agent/shared';
import { MessageAccumulator } from './accumulator.js';
import { ProviderError, RETRYABLE_STATUS, errorFromResponse } from './errors.js';
import { parseSSE, readBody } from './sse.js';
import { normalizeBaseUrl } from './url.js';
import { asRecord, errorMessage, num, sleep, str } from './util.js';

export interface ClientConfig {
  baseUrl: string;
  /** Stable configured-provider identity; separates credentials at the same endpoint. */
  providerId?: string;
  apiKey?: string | null;
  headers?: Record<string, string>;
  /** Time allowed for the server to start responding (headers), per attempt. */
  timeoutMs?: number;
  /** Maximum inactivity while reading a response body. Defaults to timeoutMs. */
  idleTimeoutMs?: number;
  maxRetries?: number;
  /** Send `stream_options.include_usage`. Turn off for servers that reject unknown fields. */
  streamUsage?: boolean;
  fetch?: typeof fetch;
}

export interface RemoteModel {
  id: string;
  ownedBy?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  /** USD per 1M tokens. */
  priceInput?: number;
  priceOutput?: number;
  supportsTools?: boolean;
  supportsVision?: boolean;
  supportsReasoning?: boolean;
}

export interface CompletionResult {
  message: AssistantMessage;
  usage: Usage | undefined;
  finishReason: FinishReason;
}

export type ConnectionTest = { ok: true; latencyMs: number; modelCount: number } | { ok: false; latencyMs: number; error: string };

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RETRIES = 3;

/**
 * A client for any server implementing the OpenAI Chat Completions API.
 * Normalizes vendor quirks (reasoning fields, missing tool-call indexes, non-streaming replies, mid-stream errors).
 */
export class OpenAICompatibleClient {
  readonly baseUrl: string;
  private readonly apiKey: string | null;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly streamUsage: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly providerId: string;

  constructor(config: ClientConfig) {
    this.baseUrl = normalizeBaseUrl(config.baseUrl);
    this.providerId = config.providerId ?? this.baseUrl;
    this.apiKey = config.apiKey ?? null;
    this.headers = config.headers ?? {};
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.idleTimeoutMs = config.idleTimeoutMs ?? this.timeoutMs;
    this.maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.streamUsage = config.streamUsage ?? true;
    this.fetchImpl = config.fetch ?? globalThis.fetch;
  }

  async listModels(signal?: AbortSignal): Promise<RemoteModel[]> {
    const res = await this.request('GET', '/models', undefined, signal);
    const body = asRecord(await this.readJson(res, signal));
    const list: unknown[] = Array.isArray(body.data) ? body.data : Array.isArray(body.models) ? body.models : [];
    return list
      .map(parseRemoteModel)
      .filter((m): m is RemoteModel => m !== null)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async testConnection(signal?: AbortSignal): Promise<ConnectionTest> {
    const started = Date.now();
    try {
      const models = await this.listModels(signal);
      return { ok: true, latencyMs: Date.now() - started, modelCount: models.length };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - started, error: errorMessage(err) };
    }
  }

  /**
   * Streams a chat completion as normalized events. Successful responses end with one `finish` event;
   * interrupted or malformed responses throw, so partial tool calls are never executed.
   * If `signal` aborts, the stream ends with `finish: aborted` instead of throwing.
   */
  async *streamChat(req: ChatRequest, signal?: AbortSignal): AsyncGenerator<StreamEvent> {
    const scope = JSON.stringify([this.providerId, this.baseUrl, req.model]);
    const scoped = (event: StreamEvent): StreamEvent => event.type === 'provider_state' ? { ...event, scope } : event;
    let res: Response;
    try {
      res = await this.request('POST', '/chat/completions', buildBody(req, this.streamUsage, scope), signal);
    } catch (err) {
      if (signal?.aborted) {
        yield { type: 'finish', reason: 'aborted' };
        return;
      }
      throw err;
    }

    let finish: FinishReason | undefined;
    const contentType = res.headers.get('content-type') ?? '';

    try {
      // Some servers ignore `stream: true` and answer with a single JSON body.
      if (contentType.includes('application/json')) {
        let sawToolCall = false;
        for (const event of eventsFromChunk(await this.readJson(res, signal))) {
          if (event.type === 'finish') finish = event.reason;
          else {
            if (event.type === 'tool_call_delta') sawToolCall = true;
            yield scoped(event);
          }
        }
        if (!finish && sawToolCall) finish = 'tool_calls';
        if (!finish) throw new ProviderError('Incomplete response: missing finish_reason');
        yield { type: 'finish', reason: finish };
        return;
      }

      if (!res.body) throw new ProviderError('Provider returned an empty response body');
      let done = false;
      for await (const sse of parseSSE(res.body, { signal, idleTimeoutMs: this.idleTimeoutMs })) {
        if (sse.data === '[DONE]') { done = true; break; }
        let chunk: unknown;
        try {
          chunk = JSON.parse(sse.data);
        } catch {
          throw new ProviderError('Invalid JSON in response stream');
        }
        for (const event of eventsFromChunk(chunk)) {
          if (event.type === 'finish') finish = event.reason;
          else yield scoped(event);
        }
      }
      if (!finish && !done) throw new ProviderError('Incomplete response: stream ended without a completion marker');
    } catch (err) {
      if (signal?.aborted) {
        yield { type: 'finish', reason: 'aborted' };
        return;
      }
      throw err instanceof ProviderError ? err : new ProviderError(`Stream interrupted: ${errorMessage(err)}`, { cause: err });
    }
    yield { type: 'finish', reason: finish ?? 'stop' };
  }

  private async readJson(res: Response, signal?: AbortSignal): Promise<unknown> {
    if (!res.body) throw new ProviderError('Provider returned an empty response body');
    const decoder = new TextDecoder();
    let text = '';
    for await (const chunk of readBody(res.body, { signal, idleTimeoutMs: this.idleTimeoutMs })) text += decoder.decode(chunk, { stream: true });
    return JSON.parse(text + decoder.decode());
  }

  /** Non-incremental convenience wrapper around `streamChat`. */
  async complete(req: ChatRequest, signal?: AbortSignal): Promise<CompletionResult> {
    const acc = new MessageAccumulator();
    for await (const event of this.streamChat(req, signal)) acc.push(event);
    return { message: acc.toMessage(), usage: acc.usage, finishReason: acc.finishReason ?? 'stop' };
  }

  private async request(method: 'GET' | 'POST', path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = {
      Accept: method === 'POST' ? 'text/event-stream, application/json' : 'application/json',
      'User-Agent': `Khalid_Agent/${APP_VERSION}`,
      ...this.headers,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    const payload = body === undefined ? undefined : JSON.stringify(body);

    for (let attempt = 0; ; attempt++) {
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(), this.timeoutMs);
      try {
        const res = await this.fetchImpl(this.baseUrl + path, {
          method,
          headers,
          body: payload,
          signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
        });
        if (res.ok) return res;
        throw await errorFromResponse(res);
      } catch (err) {
        if (signal?.aborted) throw signal.reason ?? err;
        const error = toProviderError(err, timeout.signal.aborted, this.timeoutMs);
        if (!error.retryable || attempt >= this.maxRetries) throw error;
        await sleep(backoffMs(attempt, error.retryAfterMs), signal);
      } finally {
        clearTimeout(timer);
      }
    }
  }
}

function toProviderError(err: unknown, timedOut: boolean, timeoutMs: number): ProviderError {
  if (err instanceof ProviderError) return err;
  if (timedOut) return new ProviderError(`No response within ${Math.round(timeoutMs / 1000)}s`, { retryable: true, cause: err });
  // fetch() rejects with TypeError on DNS/connection failures; the real reason is in `cause`.
  const cause = err instanceof Error && err.cause ? `: ${errorMessage(err.cause)}` : '';
  return new ProviderError(`Network error${cause || `: ${errorMessage(err)}`}`, { retryable: true, cause: err });
}

function backoffMs(attempt: number, retryAfterMs?: number): number {
  if (retryAfterMs !== undefined) return Math.min(retryAfterMs, 60_000);
  return Math.min(500 * 2 ** attempt, 8_000) + Math.random() * 250;
}

function toWireMessage(message: ChatMessage, scope: string): unknown {
  // Many OpenAI-compatible servers only accept string content: merge text-only parts into one string.
  if (message.role === 'user' && Array.isArray(message.content) && message.content.every((p) => p.type === 'text')) {
    return { role: 'user', content: message.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n\n') };
  }
  if (message.role !== 'assistant') return message;
  const { reasoning: _reasoning, providerState, tool_calls, ...rest } = message;
  const fields = providerState?.scope === scope ? continuationFields(providerState.fields) : {};
  return { ...rest, ...fields, ...(tool_calls?.length ? { tool_calls: tool_calls.map(({ providerState: state, ...call }) => ({
    ...call, ...(state?.scope === scope && state.fields.extra_content !== undefined ? { extra_content: state.fields.extra_content } : {}),
  })) } : {}) };
}

function buildBody(req: ChatRequest, streamUsage: boolean, scope: string): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: req.model,
    messages: req.messages.map((message) => toWireMessage(message, scope)),
    stream: true,
  };
  if (streamUsage) body.stream_options = { include_usage: true };
  if (req.tools?.length) {
    body.tools = req.tools;
    if (req.toolChoice) body.tool_choice = req.toolChoice;
  }
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
  return { ...body, ...req.extraBody };
}

/** Converts one streamed chunk (or a whole non-streamed completion) into normalized events. */
export function eventsFromChunk(raw: unknown): StreamEvent[] {
  const chunk = asRecord(raw);
  if (chunk.error) {
    if (typeof chunk.error === 'string') throw new ProviderError(`Provider error: ${chunk.error}`);
    const e = asRecord(chunk.error);
    const rawCode = num(e.code);
    const httpCode = rawCode !== undefined && Number.isInteger(rawCode) && rawCode >= 100 && rawCode < 600 ? rawCode : undefined;
    const rawStatus = num(e.status) ?? num(e.status_code) ?? httpCode;
    const status = rawStatus !== undefined && Number.isInteger(rawStatus) ? rawStatus : undefined;
    const type = str(e.type);
    const code = str(e.code) ?? type ?? (typeof e.code === 'number' ? String(e.code) : undefined);
    const retryable = (status !== undefined && (RETRYABLE_STATUS.has(status) || status >= 500)) || type === 'server_error';
    throw new ProviderError(`Provider error: ${str(e.message) ?? JSON.stringify(chunk.error)}`, { status, code, retryable });
  }

  const events: StreamEvent[] = [];
  const choice = asRecord(Array.isArray(chunk.choices) ? chunk.choices[0] : undefined);
  const delta = asRecord(choice.delta ?? choice.message);
  const continuation = continuationFields(delta);
  const toolContinuation = (Array.isArray(delta.tool_calls) ? delta.tool_calls : []).flatMap((raw: unknown, position: number) => {
    const call = asRecord(raw);
    return call.extra_content !== undefined ? [{ index: typeof call.index === 'number' ? call.index : position, fields: { extra_content: call.extra_content } }] : [];
  });
  if (Object.keys(continuation).length || toolContinuation.length) events.push({ type: 'provider_state', message: continuation, toolCalls: toolContinuation });

  // DeepSeek / vLLM use `reasoning_content`; OpenRouter uses `reasoning`.
  const reasoning = str(delta.reasoning_content) ?? str(delta.reasoning);
  if (reasoning) events.push({ type: 'reasoning', delta: reasoning });

  const content = str(delta.content);
  if (content) events.push({ type: 'text', delta: content });

  if (Array.isArray(delta.tool_calls)) {
    delta.tool_calls.forEach((raw: unknown, position: number) => {
      const call = asRecord(raw);
      const fn = asRecord(call.function);
      const args = typeof fn.arguments === 'string' ? fn.arguments : fn.arguments !== undefined ? JSON.stringify(fn.arguments) : undefined;
      events.push({
        type: 'tool_call_delta',
        // Gemini omits `index`; fall back to the call's position in the chunk.
        index: typeof call.index === 'number' ? call.index : position,
        id: str(call.id),
        name: str(fn.name),
        argumentsDelta: args,
      });
    });
  }

  if (chunk.usage) events.push({ type: 'usage', usage: parseUsage(chunk.usage) });

  const finish = str(choice.finish_reason);
  if (finish) events.push({ type: 'finish', reason: finish });
  return events;
}

function continuationFields(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(['reasoning_details', 'reasoning_content', 'extra_content'].filter((key) => value[key] !== undefined && value[key] !== null).map((key) => [key, value[key]]));
}

function parseUsage(raw: unknown): Usage {
  const u = asRecord(raw);
  const promptTokens = num(u.prompt_tokens) ?? num(u.input_tokens) ?? 0;
  const completionTokens = num(u.completion_tokens) ?? num(u.output_tokens) ?? 0;
  const usage: Usage = { promptTokens, completionTokens, totalTokens: num(u.total_tokens) ?? promptTokens + completionTokens };
  const cached = num(asRecord(u.prompt_tokens_details).cached_tokens);
  const reasoning = num(asRecord(u.completion_tokens_details).reasoning_tokens);
  if (cached !== undefined) usage.cachedTokens = cached;
  if (reasoning !== undefined) usage.reasoningTokens = reasoning;
  return usage;
}

/** OpenRouter-style per-token price string → USD per 1M tokens. Negative values mean "variable". */
function perMillion(v: unknown): number | undefined {
  const n = num(v);
  return n === undefined || n < 0 ? undefined : Math.round(n * 1e6 * 1e6) / 1e6;
}

function parseRemoteModel(raw: unknown): RemoteModel | null {
  const m = asRecord(raw);
  const id = str(m.id) ?? str(m.name);
  if (!id) return null;
  const top = asRecord(m.top_provider);
  const pricing = asRecord(m.pricing);
  const params = Array.isArray(m.supported_parameters) ? m.supported_parameters : undefined;
  const modalities = asRecord(m.architecture).input_modalities;

  const model: RemoteModel = { id };
  const ownedBy = str(m.owned_by);
  const contextWindow = num(m.context_length) ?? num(m.context_window) ?? num(m.max_context_length) ?? num(top.context_length);
  const maxOutputTokens = num(top.max_completion_tokens) ?? num(m.max_output_tokens);
  const priceInput = perMillion(pricing.prompt);
  const priceOutput = perMillion(pricing.completion);
  if (ownedBy) model.ownedBy = ownedBy;
  if (contextWindow) model.contextWindow = contextWindow;
  if (maxOutputTokens) model.maxOutputTokens = maxOutputTokens;
  if (priceInput !== undefined) model.priceInput = priceInput;
  if (priceOutput !== undefined) model.priceOutput = priceOutput;
  if (params) {
    model.supportsTools = params.includes('tools');
    model.supportsReasoning = params.includes('reasoning') || params.includes('include_reasoning');
  }
  if (Array.isArray(modalities)) model.supportsVision = modalities.includes('image');
  return model;
}
