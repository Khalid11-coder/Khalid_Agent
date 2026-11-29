import { afterEach, describe, expect, it } from 'vitest';
import type { StreamEvent, ToolDefinition } from '@khalid-agent/shared';
// @ts-expect-error — plain JS dev script
import { startMockServer } from '../../../scripts/mock-openai.mjs';
import { MessageAccumulator, OpenAICompatibleClient, ProviderError, eventsFromChunk, normalizeBaseUrl, parseSSE } from '../src/index.js';

type Mock = { url: string; requests: { body: any; headers: Record<string, string> }[]; close(): Promise<void> };

let mock: Mock | undefined;
afterEach(async () => {
  await mock?.close();
  mock = undefined;
});

const collect = async (gen: AsyncGenerator<StreamEvent>) => {
  const events: StreamEvent[] = [];
  for await (const e of gen) events.push(e);
  return events;
};

function streamOf(...parts: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const p of parts) controller.enqueue(enc.encode(p));
      controller.close();
    },
  });
}

describe('parseSSE', () => {
  it('handles events and CRLF line breaks split across chunks', async () => {
    const out = [];
    for await (const m of parseSSE(streamOf('data: {"a"', ':1}\r', '\n\r\n: comment\n', 'event: x\ndata: one\ndata: two\n\n', 'data: tail'))) {
      out.push(m);
    }
    expect(out).toEqual([
      { event: undefined, data: '{"a":1}' },
      { event: 'x', data: 'one\ntwo' },
      { event: undefined, data: 'tail' },
    ]);
  });
});

describe('normalizeBaseUrl', () => {
  it('strips trailing slashes and a pasted /chat/completions', () => {
    expect(normalizeBaseUrl(' https://api.example.com/v1/chat/completions/ ')).toBe('https://api.example.com/v1');
    expect(normalizeBaseUrl('http://localhost:11434/v1///')).toBe('http://localhost:11434/v1');
  });
  it('rejects non-http URLs', () => {
    expect(() => normalizeBaseUrl('ftp://x')).toThrow();
    expect(() => normalizeBaseUrl('not a url')).toThrow();
  });
});

describe('eventsFromChunk', () => {
  it('normalizes OpenRouter-style reasoning and Gemini-style index-less tool calls', () => {
    const events = eventsFromChunk({
      choices: [{ delta: { reasoning: 'hmm', tool_calls: [{ id: 'a', function: { name: 'f', arguments: { x: 1 } } }] }, finish_reason: 'tool_calls' }],
    });
    expect(events).toEqual([
      { type: 'reasoning', delta: 'hmm' },
      { type: 'tool_call_delta', index: 0, id: 'a', name: 'f', argumentsDelta: '{"x":1}' },
      { type: 'finish', reason: 'tool_calls' },
    ]);
  });
  it('throws on mid-stream error payloads', () => {
    expect(() => eventsFromChunk({ error: { message: 'boom' } })).toThrow(ProviderError);
  });
});

describe('OpenAICompatibleClient', () => {
  it('lists models with context window and per-million pricing', async () => {
    mock = await startMockServer();
    const client = new OpenAICompatibleClient({ baseUrl: mock!.url });
    const models = await client.listModels();
    expect(models.map((m) => m.id)).toEqual(['mock-chat', 'mock-reasoner', 'mock-small', 'mock-tools', 'mock-xml']);
    expect(models[0]).toMatchObject({ contextWindow: 32768, priceInput: 1, priceOutput: 2 });
    expect(models[1]).toMatchObject({ supportsTools: true, supportsReasoning: true });
  });

  it('streams text and usage, ending with a single finish event', async () => {
    mock = await startMockServer();
    const client = new OpenAICompatibleClient({ baseUrl: mock!.url, apiKey: 'k' });
    const events = await collect(client.streamChat({ model: 'mock-chat', messages: [{ role: 'user', content: 'مرحبا hello' }] }));
    const text = events.flatMap((e) => (e.type === 'text' ? [e.delta] : [])).join('');
    expect(text).toBe('Echo: مرحبا hello');
    expect(events.filter((e) => e.type === 'usage')).toHaveLength(1);
    expect(events.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
    expect(events.filter((e) => e.type === 'finish')).toHaveLength(1);
    expect(mock!.requests.at(-1)!.headers.authorization).toBe('Bearer k');
    expect(mock!.requests.at(-1)!.body.stream_options).toEqual({ include_usage: true });
  });

  it('keeps display reasoning local and replays native reasoning_content to its original provider', async () => {
    mock = await startMockServer();
    const client = new OpenAICompatibleClient({ baseUrl: mock!.url });
    const first = await client.complete({ model: 'mock-reasoner', messages: [{ role: 'user', content: 'hi' }] });
    expect(first.message.reasoning).toBe('Thinking it through.');
    await client.complete({ model: 'mock-reasoner', messages: [{ role: 'user', content: 'hi' }, first.message, { role: 'user', content: 'again' }] });
    const sent = mock!.requests.at(-1)!.body.messages[1];
    expect(sent).toEqual({ role: 'assistant', content: 'Echo: hi', reasoning_content: 'Thinking it through.' });
    expect(sent).not.toHaveProperty('reasoning');
    expect(sent).not.toHaveProperty('providerState');
  });

  it('assembles streamed tool calls', async () => {
    mock = await startMockServer();
    const client = new OpenAICompatibleClient({ baseUrl: mock!.url });
    const tools: ToolDefinition[] = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }];
    const result = await client.complete({ model: 'mock-tools', messages: [{ role: 'user', content: 'read it' }], tools });
    expect(result.finishReason).toBe('tool_calls');
    expect(result.message.tool_calls).toEqual([
      { id: 'call_mock_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } },
    ]);
  });

  it('retries transient 5xx errors', async () => {
    mock = await startMockServer({ failFirst: 2 });
    const client = new OpenAICompatibleClient({ baseUrl: mock!.url, maxRetries: 3 });
    const result = await client.complete({ model: 'mock-chat', messages: [{ role: 'user', content: 'x' }] });
    expect(result.message.content).toBe('Echo: x');
    expect(mock!.requests.filter((r) => r.body?.model)).toHaveLength(3);
  });

  it('fails fast on auth errors with the provider message', async () => {
    mock = await startMockServer({ apiKey: 'right' });
    const client = new OpenAICompatibleClient({ baseUrl: mock!.url, apiKey: 'wrong' });
    const err = await client.complete({ model: 'mock-chat', messages: [{ role: 'user', content: 'x' }] }).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ status: 401, code: 'invalid_api_key', retryable: false });
    expect(err.message).toContain('Invalid API key');
    expect(mock!.requests).toHaveLength(1);
  });

  it('turns a user abort into a graceful aborted finish', async () => {
    mock = await startMockServer({ delayMs: 40 });
    const client = new OpenAICompatibleClient({ baseUrl: mock!.url });
    const controller = new AbortController();
    const acc = new MessageAccumulator();
    for await (const e of client.streamChat({ model: 'mock-chat', messages: [{ role: 'user', content: 'a b c d e f g h' }] }, controller.signal)) {
      acc.push(e);
      if (e.type === 'text' && acc.text.length > 5) controller.abort();
    }
    expect(acc.finishReason).toBe('aborted');
    expect(acc.text.length).toBeLessThan('Echo: a b c d e f g h'.length);
  });

  it('reports unreachable servers as a failed connection test', async () => {
    const client = new OpenAICompatibleClient({ baseUrl: 'http://127.0.0.1:9/v1', maxRetries: 0, timeoutMs: 2000 });
    const result = await client.testConnection();
    expect(result.ok).toBe(false);
  });
});
