import { describe, expect, it } from 'vitest';
import type { ChatRequest } from '@khalid-agent/shared';
import { OpenAICompatibleClient, ProviderError, eventsFromChunk } from '../src/index.js';

const request: ChatRequest = { model: 'model-a', messages: [{ role: 'user', content: 'work' }] };
const chunk = (delta: unknown, finish: string | null = null) => ({ choices: [{ delta, finish_reason: finish }] });
const sse = (...chunks: unknown[]) => new Response(chunks.map((c) => `data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
const json = (message: unknown) => new Response(JSON.stringify({ choices: [{ message, finish_reason: 'stop' }] }), { headers: { 'content-type': 'application/json' } });

describe('response integrity', () => {
  it('rejects truncated responses without replaying a partially received request', async () => {
    let calls = 0;
    const client = new OpenAICompatibleClient({ baseUrl: 'https://test.invalid/v1', fetch: async () => { calls++; return sse(chunk({ content: 'partial' })); } });
    await expect(client.complete(request)).rejects.toThrow(/Incomplete response/);
    expect(calls).toBe(1);
  });

  it.each(['[DONE]', 'finish_reason'])('accepts the explicit completion marker %s', async (marker) => {
    const client = new OpenAICompatibleClient({ baseUrl: 'https://test.invalid/v1', fetch: async () => marker === '[DONE]' ? sse(chunk({ content: 'ok' }), '[DONE]') : sse(chunk({ content: 'ok' }, 'stop')) });
    expect((await client.complete(request)).finishReason).toBe('stop');
  });

  it('rejects malformed SSE data and incomplete JSON completions', async () => {
    const responses = [sse('{broken'), new Response('{"choices":[{"message":{"content":"partial"}}]}', { headers: { 'content-type': 'application/json' } })];
    const client = new OpenAICompatibleClient({ baseUrl: 'https://test.invalid/v1', fetch: async () => responses.shift()! });
    await expect(client.complete(request)).rejects.toThrow(/Invalid JSON/);
    await expect(client.complete(request)).rejects.toThrow(/missing finish_reason/);
  });

  it.each(['text/event-stream', 'application/json'])('times out and cancels a stalled %s body after headers', async (contentType) => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    const client = new OpenAICompatibleClient({ baseUrl: 'https://test.invalid/v1', idleTimeoutMs: 20, fetch: async () => new Response(body, { headers: { 'content-type': contentType } }) });
    await expect(client.complete(request)).rejects.toThrow(/idle timeout/);
    expect(cancelled).toBe(true);
  });

  it('cancels an idle body immediately when the user stops', async () => {
    const controller = new AbortController();
    const client = new OpenAICompatibleClient({ baseUrl: 'https://test.invalid/v1', fetch: async () => new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } }) });
    const pending = client.complete(request, controller.signal);
    setTimeout(() => controller.abort(), 10);
    expect((await pending).finishReason).toBe('aborted');
  });
});

describe('opaque continuation state', () => {
  it('assembles streamed reasoning and call signatures, survives JSON storage, and isolates providers/models', async () => {
    const sent: any[] = [];
    let first = true;
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      if (!first) return json({ role: 'assistant', content: 'ok' });
      first = false;
      return sse(
        chunk({ reasoning_content: 'think ', reasoning_details: [{ index: 0, type: 'reasoning.encrypted', data: 'opaque-' }], tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"path":' } }] }),
        chunk({ reasoning_content: 'more', reasoning_details: [{ index: 0, data: 'data' }], tool_calls: [{ index: 0, function: { arguments: '"a"}' }, extra_content: { google: { thought_signature: 'exact-signature==' } } }] }, 'tool_calls'),
        '[DONE]',
      );
    };
    const client = new OpenAICompatibleClient({ baseUrl: 'https://test.invalid/v1', providerId: 'p1', fetch });
    const result = await client.complete(request);
    const stored = JSON.parse(JSON.stringify(result.message));
    const next: ChatRequest = { ...request, messages: [...request.messages, stored, { role: 'tool', tool_call_id: 'c1', content: 'done' }] };
    await client.complete(next);
    const wire = sent.at(-1).messages[1];
    expect(wire.reasoning_content).toBe('think more');
    expect(wire.reasoning_details).toEqual([{ index: 0, type: 'reasoning.encrypted', data: 'opaque-data' }]);
    expect(wire.tool_calls[0].extra_content.google.thought_signature).toBe('exact-signature==');
    expect(wire).not.toHaveProperty('providerState');
    expect(wire.tool_calls[0]).not.toHaveProperty('providerState');
    for (const config of [
      { providerId: 'p1', baseUrl: 'https://test.invalid/v1', model: 'model-b' },
      { providerId: 'p2', baseUrl: 'https://test.invalid/v1', model: 'model-a' },
      { providerId: 'p1', baseUrl: 'https://other.invalid/v1', model: 'model-a' },
    ]) {
      await new OpenAICompatibleClient({ ...config, fetch }).complete({ ...next, model: config.model });
      const other = sent.at(-1).messages[1];
      expect(other).not.toHaveProperty('reasoning_details');
      expect(other).not.toHaveProperty('reasoning_content');
      expect(other.tool_calls[0]).not.toHaveProperty('extra_content');
    }
  });
});

describe('non-streaming tool fallback & streamed chunk errors', () => {
  it('infers tool_calls finish_reason for non-streaming JSON tool calls lacking finish_reason', async () => {
    const res = new Response(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] } }],
      }),
      { headers: { 'content-type': 'application/json' } },
    );
    const client = new OpenAICompatibleClient({ baseUrl: 'https://test.invalid/v1', fetch: async () => res });
    const done = await client.complete(request);
    expect(done.finishReason).toBe('tool_calls');
    expect(done.message.tool_calls).toHaveLength(1);
  });

  it('preserves status, code, and retryable on SSE chunk.error payloads', () => {
    const err502 = (() => {
      try { eventsFromChunk({ error: { code: 502, message: 'Bad Gateway' } }); } catch (e) { return e; }
    })();
    expect(err502).toBeInstanceOf(ProviderError);
    expect(err502).toMatchObject({ status: 502, code: '502', retryable: true });

    const err429 = (() => {
      try { eventsFromChunk({ error: { status: 429, code: 'rate_limit_exceeded', message: 'Slow down' } }); } catch (e) { return e; }
    })();
    expect(err429).toMatchObject({ status: 429, code: 'rate_limit_exceeded', retryable: true });

    const errServer = (() => {
      try { eventsFromChunk({ error: { type: 'server_error', message: 'Internal failure' } }); } catch (e) { return e; }
    })();
    expect(errServer).toMatchObject({ code: 'server_error', retryable: true });

    const err400 = (() => {
      try { eventsFromChunk({ error: { status: 400, code: 'bad_request', message: 'Invalid' } }); } catch (e) { return e; }
    })();
    expect(err400).toMatchObject({ status: 400, code: 'bad_request', retryable: false });
  });
});
