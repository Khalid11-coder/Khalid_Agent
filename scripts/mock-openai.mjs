#!/usr/bin/env node
// A tiny OpenAI-compatible server for tests and offline development.
//
//   pnpm mock            → http://localhost:4141/v1  (no API key required)
//   MOCK_API_KEY=x pnpm mock  → requires "Authorization: Bearer x"
//
// Models: mock-chat (echoes), mock-reasoner (streams reasoning first), mock-tools (calls a tool when tools are sent).
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const MODELS = [
  { id: 'mock-chat', object: 'model', owned_by: 'khalid-agent', context_length: 32768, pricing: { prompt: '0.000001', completion: '0.000002' } },
  { id: 'mock-reasoner', object: 'model', owned_by: 'khalid-agent', context_length: 65536, supported_parameters: ['reasoning', 'tools'] },
  { id: 'mock-tools', object: 'model', owned_by: 'khalid-agent', supported_parameters: ['tools'] },
];

const lastUserText = (messages = []) => {
  const last = [...messages].reverse().find((m) => m.role === 'user');
  if (!last) return '';
  return typeof last.content === 'string' ? last.content : last.content.filter((p) => p.type === 'text').map((p) => p.text).join(' ');
};

/**
 * @param {{ port?: number, apiKey?: string, failFirst?: number, delayMs?: number }} [options]
 * failFirst: answer the first N chat requests with HTTP 503 (to exercise retries).
 */
export function startMockServer(options = {}) {
  const { port = 0, apiKey, delayMs = 0 } = options;
  let failuresLeft = options.failFirst ?? 0;
  const requests = [];

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });

    const json = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    if (apiKey && req.headers.authorization !== `Bearer ${apiKey}`) {
      return json(401, { error: { message: 'Invalid API key', type: 'invalid_request_error', code: 'invalid_api_key' } });
    }
    if (req.method === 'GET' && req.url === '/v1/models') return json(200, { object: 'list', data: MODELS });
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return json(404, { error: { message: 'Not found' } });

    if (failuresLeft > 0) {
      failuresLeft--;
      return json(503, { error: { message: 'Temporarily overloaded' } });
    }

    const model = body.model;
    if (!MODELS.some((m) => m.id === model)) return json(404, { error: { message: `Model ${model} not found` } });

    const text = `Echo: ${lastUserText(body.messages)}`;
    const wantsTool = model === 'mock-tools' && Array.isArray(body.tools) && body.tools.length > 0;
    const toolName = wantsTool ? body.tools[0].function.name : undefined;
    const promptTokens = JSON.stringify(body.messages).length >> 2;
    const completionTokens = text.split(' ').length;
    const usage = { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens };
    const id = `chatcmpl-mock-${requests.length}`;

    if (body.stream === false) {
      return json(200, {
        id,
        object: 'chat.completion',
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage,
      });
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    let closed = false;
    res.on('close', () => (closed = true));
    const send = async (delta, finish_reason = null) => {
      if (closed) return;
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    };

    res.write(': keep-alive comment\n\n');
    await send({ role: 'assistant', content: '' });
    if (model === 'mock-reasoner') {
      for (const part of ['Thinking ', 'it ', 'through.']) await send({ reasoning_content: part });
    }
    if (wantsTool) {
      await send({ tool_calls: [{ index: 0, id: 'call_mock_1', type: 'function', function: { name: toolName, arguments: '{"path":' } }] });
      await send({ tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }] });
      await send({}, 'tool_calls');
    } else {
      const words = text.split(/(?<= )/);
      for (const w of words) await send({ content: w });
      await send({}, 'stop');
    }
    if (body.stream_options?.include_usage && !closed) {
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model, choices: [], usage })}\n\n`);
    }
    if (!closed) res.end('data: [DONE]\n\n');
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const { port: actual } = server.address();
      resolve({
        url: `http://127.0.0.1:${actual}/v1`,
        requests,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = Number(process.env.MOCK_PORT ?? process.argv[2] ?? 4141);
  const delayMs = Number(process.env.MOCK_DELAY_MS ?? 30);
  const { url } = await startMockServer({ port, apiKey: process.env.MOCK_API_KEY, delayMs });
  console.log(`Mock OpenAI-compatible server listening on ${url}`);
  console.log(`Add it with:  pnpm ka provider add --name mock --url ${url} --no-key`);
}
