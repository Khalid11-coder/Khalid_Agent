#!/usr/bin/env node
// A tiny OpenAI-compatible server for tests and offline development.
//
//   pnpm mock            → http://localhost:4141/v1  (no API key required)
//   MOCK_API_KEY=x pnpm mock  → requires "Authorization: Bearer x"
//
// Models:
//   mock-chat      echoes the last user message
//   mock-reasoner  streams reasoning first, then echoes
//   mock-tools     native tool calls: each "@tool <name> <json-args>" line in the user message becomes a call;
//                  after tool results arrive it answers "Done: <result>"
//   mock-xml       rejects native tools (HTTP 400); emits <tool_call> blocks in text instead
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const MODELS = [
  { id: 'mock-chat', object: 'model', owned_by: 'khalid-agent', context_length: 32768, pricing: { prompt: '0.000001', completion: '0.000002' } },
  { id: 'mock-reasoner', object: 'model', owned_by: 'khalid-agent', context_length: 65536, supported_parameters: ['reasoning', 'tools'] },
  { id: 'mock-tools', object: 'model', owned_by: 'khalid-agent', supported_parameters: ['tools'] },
  { id: 'mock-xml', object: 'model', owned_by: 'khalid-agent' },
  // Like mock-tools, with a tiny context: requests over ~6000 characters fail like a real overflow.
  { id: 'mock-small', object: 'model', owned_by: 'khalid-agent', context_length: 900, supported_parameters: ['tools'] },
];

const textOf = (m) =>
  !m ? '' : typeof m.content === 'string' ? m.content : (m.content ?? []).filter((p) => p.type === 'text').map((p) => p.text).join(' ');
const lastUserText = (messages = []) => textOf([...messages].reverse().find((m) => m.role === 'user'));

/** "@tool <name> <json>" lines → [{ name, args }] */
const directives = (text) =>
  text
    .split('\n')
    .map((line) => /^@tool\s+(\S+)\s*(.*)$/.exec(line.trim()))
    .filter(Boolean)
    .map(([, name, args]) => ({ name, args: args || '{}' }));

const short = (s) => s.replace(/\s+/g, ' ').trim().slice(0, 80);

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

    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    if (model === 'mock-xml' && hasTools) {
      return json(400, { error: { message: 'This model does not support tools', type: 'invalid_request_error' } });
    }

    const messages = body.messages ?? [];
    const last = messages.at(-1);
    const userText = lastUserText(messages);
    let text = `Echo: ${userText}`;
    /** @type {{ name: string, args: string }[]} */
    let calls = [];

    const isTitleRequest = messages[0]?.role === 'system' && textOf(messages[0]).includes('short title');
    const isSummaryRequest = messages[0]?.role === 'system' && textOf(messages[0]).includes('compress conversations');
    if (model === 'mock-small' && !isSummaryRequest && JSON.stringify(messages).length > 6000) {
      return json(400, { error: { message: "This model's maximum context length is 900 tokens. Please reduce the length of the messages.", type: 'invalid_request_error' } });
    }
    const toolsModel = model === 'mock-tools' || model === 'mock-small';
    if (isSummaryRequest) {
      const merged = userText.includes('Summary of the conversation before this part') ? ' (merged with the previous summary)' : '';
      const retry = userText.includes('Your previous reply was not a summary');
      // "BAD-SUMMARY" in the conversation: echo a transcript line like a weak model would (once, or always).
      if (userText.includes('BAD-SUMMARY-ALWAYS') || (userText.includes('BAD-SUMMARY') && !retry)) {
        text = '→ read_file({"path": "src/WorldBuilder.lua"})';
      } else {
        text = [
          `## Goal\nThe user is testing Khalid_Agent.${merged}`,
          `## Current state\nThe conversation so far (${userText.length} characters) was summarized by the mock server.`,
          '## Next steps\nContinue with the latest request.',
        ].join('\n');
      }
    } else if (isTitleRequest) {
      // Quoted with a trailing period, so callers must clean it up.
      const words = userText.replace(/^User:\s*/, '').split('\n')[0].split(/\s+/).slice(0, 3).join(' ');
      text = `"${words} chat."`;
    } else if (toolsModel && last?.role === 'tool') {
      text = `Done: ${short(textOf(last))}`;
    } else if (toolsModel && hasTools) {
      calls = directives(userText);
      if (calls.length === 0) calls = [{ name: body.tools[0].function.name, args: '{"path":"README.md"}' }];
    } else if (model === 'mock-xml' && last?.role === 'user' && userText.includes('<tool_result')) {
      text = `Done: ${short(/<tool_result[^>]*>([\s\S]*?)<\/tool_result>/.exec(userText)?.[1] ?? '')}`;
    } else if (model === 'mock-xml' && directives(userText).length) {
      text =
        'Let me check.\n' +
        directives(userText)
          .map((d) => `<tool_call>\n{"name": "${d.name}", "arguments": ${d.args}}\n</tool_call>`)
          .join('\n');
    }
    const wantsTool = calls.length > 0;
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
      // Arguments arrive split across chunks, like real providers send them.
      for (const [index, call] of calls.entries()) {
        const half = Math.ceil(call.args.length / 2);
        await send({ tool_calls: [{ index, id: `call_mock_${index + 1}`, type: 'function', function: { name: call.name, arguments: call.args.slice(0, half) } }] });
        await send({ tool_calls: [{ index, function: { arguments: call.args.slice(half) } }] });
      }
      await send({}, 'tool_calls');
    } else {
      // Small chunks so tags like <tool_call> get split across chunks too.
      const parts = model === 'mock-xml' ? text.match(/[\s\S]{1,5}/g) ?? [] : text.split(/(?<= )/);
      for (const p of parts) await send({ content: p });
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
