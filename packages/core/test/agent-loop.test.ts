import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { builtinTools } from '@khalid-agent/tools';
// @ts-expect-error — plain JS dev script
import { startMockServer } from '../../../scripts/mock-openai.mjs';
import {
  Conversation,
  INTERRUPTED_RESULT,
  KhalidAgent,
  ToolCallTextFilter,
  parseXmlToolCalls,
  repairToolHistory,
  toXmlHistory,
  type AgentEvent,
  type ApprovalRequest,
} from '../src/index.js';

type Mock = { url: string; requests: { body: any }[]; close(): Promise<void> };

let mock: Mock;
let agent: KhalidAgent;
let dataDir: string;
let projectDir: string;
const tools = builtinTools();

beforeEach(async () => {
  mock = await startMockServer();
  dataDir = mkdtempSync(join(tmpdir(), 'ka-data-'));
  projectDir = mkdtempSync(join(tmpdir(), 'ka-proj-'));
  writeFileSync(join(projectDir, 'README.md'), '# Khalid demo\nHello from the readme.\n');
  agent = KhalidAgent.open({ dataDir });
  agent.providers.add({ name: 'mock', baseUrl: mock.url });
  await agent.providers.syncModels('mock');
  agent.providers.setDefaultModel('mock/mock-tools');
});

afterEach(async () => {
  agent.close();
  await mock.close();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

const chatBodies = () => mock.requests.filter((r) => r.body?.messages).map((r) => r.body);

describe('agent loop (native tools)', () => {
  it('runs tool calls and feeds results back until the model answers', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    const events: AgentEvent[] = [];
    const turn = await convo.send('@tool read_file {"path":"README.md"}', { tools, onEvent: (e) => events.push(e) });

    expect(turn).toMatchObject({ steps: 2, toolCalls: 1, finishReason: 'stop' });
    expect(turn.message.content).toContain('Done:');
    expect(turn.message.content).toContain('Hello from the readme.');
    expect(events.filter((e) => e.type === 'tool_start')).toMatchObject([{ toolName: 'read_file', summary: 'README.md' }]);

    const history = convo.history();
    expect(history.map((m) => m.message.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(history[2]!.meta).toMatchObject({ tool: 'read_file', isError: false });
    expect(chatBodies()[0]!.tools.map((t: any) => t.function.name)).toContain('edit_file');
    expect(chatBodies()[0]!.messages[0].content).toContain('# Working with tools');
  });

  it('asks before changes in ask mode, passing a diff, and honors denials with feedback', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    const requests: ApprovalRequest[] = [];
    const turn = await convo.send('@tool write_file {"path":"notes.txt","content":"hi"}', {
      tools,
      approve: async (req) => {
        requests.push(req);
        return { allow: false, feedback: 'use docs/ instead' };
      },
    });
    expect(requests).toMatchObject([{ toolName: 'write_file', risk: 'write', summary: 'notes.txt' }]);
    expect(requests[0]!.diff).toContain('+hi');
    expect(existsSync(join(projectDir, 'notes.txt'))).toBe(false);
    expect(turn.message.content).toContain('The user denied this change. Their feedback: use docs/ instead');

    await convo.send('@tool write_file {"path":"notes.txt","content":"hi"}', { tools, approve: async () => ({ allow: true }) });
    expect(readFileSync(join(projectDir, 'notes.txt'), 'utf8')).toBe('hi');
  });

  it('never asks for read-only tools, and denies changes when nobody can approve', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    let asked = 0;
    await convo.send('@tool grep {"pattern":"readme"}', { tools, approve: async () => (asked++, { allow: true }) });
    expect(asked).toBe(0);
    const turn = await convo.send('@tool run_command {"command":"echo hi"}', { tools });
    expect(turn.message.content).toContain('denied this command');
  });

  it('runs everything in auto mode', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    const turn = await convo.send('@tool run_command {"command":"echo khalid-auto"}', { tools, mode: 'auto' });
    expect(turn.message.content).toContain('khalid-auto');
  }, 30_000);

  it('offers only read-only tools in plan mode', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    const turn = await convo.send('@tool write_file {"path":"x.txt","content":"x"}', { tools, mode: 'plan' });
    const offered = chatBodies()[0]!.tools.map((t: any) => t.function.name);
    expect(offered).not.toContain('write_file');
    expect(offered).toContain('read_file');
    expect(chatBodies()[0]!.messages[0].content).toContain('# Plan mode');
    expect(turn.message.content).toContain('Unknown tool');
    expect(existsSync(join(projectDir, 'x.txt'))).toBe(false);
  });

  it('runs several calls from one step in order', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    const turn = await convo.send('@tool list_dir {}\n@tool glob {"pattern":"*.md"}', { tools });
    expect(turn.toolCalls).toBe(2);
    const toolMsgs = convo.history().filter((m) => m.message.role === 'tool');
    expect(toolMsgs.map((m) => m.meta?.tool)).toEqual(['list_dir', 'glob']);
  });

  it('reports bad arguments to the model instead of crashing', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    await convo.send('@tool read_file {"path": ', { tools });
    await convo.send('@tool read_file {"offset": 2}', { tools });
    const results = convo.history().filter((m) => m.message.role === 'tool').map((m) => m.message.content);
    expect(results[0]).toMatch(/not valid JSON/);
    expect(results[1]).toMatch(/arguments.path is required/);
  });

  it('stops a running tool on abort and keeps the history valid', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    const controller = new AbortController();
    const sleep = process.platform === 'win32' ? 'Start-Sleep -Seconds 30' : 'sleep 30';
    const turn = await convo.send(`@tool run_command {"command":"${sleep}"}`, {
      tools,
      mode: 'auto',
      signal: controller.signal,
      onEvent: (e) => e.type === 'tool_start' && setTimeout(() => controller.abort(), 500),
    });
    expect(turn.finishReason).toBe('aborted');
    expect(convo.history().at(-1)!.message).toMatchObject({ role: 'tool', content: expect.stringContaining('Stopped by the user') });

    const task = agent.tasks.list(convo.id)[0]!;
    expect(task.status).toBe('needs_review');
    const interrupted = agent.tasks.detail(task.id).actions.find((a) => a.status === 'unknown')!;
    agent.tasks.resolve(task.id, interrupted.id, 'not_applied', 'The interrupted sleep command had no side effects.');
    const next = await convo.send('@tool list_dir {}', { tools });
    expect(next.finishReason).toBe('stop');
  }, 30_000);

  it('gives every tool call a session-unique id even when the server reuses ids', async () => {
    // The mock answers with "call_mock_1" every time, like servers that number calls per response.
    const convo = agent.startConversation({ cwd: projectDir });
    await convo.send('@tool list_dir {}', { tools });
    await convo.send('@tool glob {"pattern":"*.md"}', { tools });
    const ids = convo.history().flatMap((m) => (m.message.role === 'assistant' ? (m.message.tool_calls ?? []).map((c) => c.id) : []));
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(ids[0]).toBe('call_mock_1'); // unique ids from the provider are kept
    expect(ids[1]).toMatch(/^[A-Za-z0-9]{9}$/);
    const results = convo.history().filter((m) => m.message.role === 'tool').map((m) => (m.message as { tool_call_id: string }).tool_call_id);
    expect(results).toEqual(ids);
  });

  it('restores the todo list when a session is resumed', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    await convo.send('@tool todo_write {"todos":[{"content":"Write tests","status":"in_progress"}]}', { tools });
    expect(convo.todos).toEqual([{ content: 'Write tests', status: 'in_progress' }]);
    expect(Conversation.resume(agent, convo.id).todos).toEqual([{ content: 'Write tests', status: 'in_progress' }]);
  });
});

describe('agent loop (XML fallback)', () => {
  it('falls back to prompt-based tools when the model rejects native tools, and remembers it', async () => {
    const convo = agent.startConversation({ cwd: projectDir, model: 'mock/mock-xml' });
    const events: AgentEvent[] = [];
    const turn = await convo.send('@tool read_file {"path":"README.md"}', { tools, onEvent: (e) => events.push(e) });

    expect(events.some((e) => e.type === 'tool_mode_fallback')).toBe(true);
    const text = events.flatMap((e) => (e.type === 'text' ? [e.delta] : [])).join('');
    expect(text).toContain('Let me check.');
    expect(text).not.toContain('<tool_call>');
    expect(turn.message.content).toContain('Hello from the readme.');

    const [rejected, xmlCall, followUp] = chatBodies();
    expect(rejected!.tools).toBeDefined();
    expect(xmlCall!.tools).toBeUndefined();
    expect(xmlCall!.messages[0].content).toContain('# Tool calling');
    expect(followUp!.messages.at(-1).content).toContain('<tool_result name="read_file"');

    // Stored canonically: a native model can pick the session up later.
    expect(convo.history()[1]!.message).toMatchObject({ role: 'assistant', content: 'Let me check.', tool_calls: [{ function: { name: 'read_file' } }] });
    expect(agent.store.models.get(agent.providers.get('mock').id, 'mock-xml')?.supportsTools).toBe(false);
    expect(convo.toolMode()).toBe('xml');
  });
});

describe('xml helpers', () => {
  it('parses tool_call blocks, including fenced JSON and an unclosed final block', () => {
    const { text, calls } = parseXmlToolCalls(
      'Plan:\n<tool_call>\n```json\n{"name":"glob","arguments":{"pattern":"*.ts"}}\n```\n</tool_call>\n<tool_call>{"name":"read_file","arguments":{"path":"a"}}',
    );
    expect(text).toBe('Plan:');
    expect(calls.map((c) => [c.function.name, c.function.arguments])).toEqual([
      ['glob', '{"pattern":"*.ts"}'],
      ['read_file', '{"path":"a"}'],
    ]);
  });

  it('hides tool_call blocks from streamed text even when tags are split', () => {
    const filter = new ToolCallTextFilter();
    const chunks = ['Hi <to', 'ol_call>{"name":', '"x"}</tool', '_call> bye <', 'b>'];
    const visible = chunks.map((c) => filter.push(c)).join('') + filter.flush();
    expect(visible).toBe('Hi  bye <b>');
  });

  it('repairs interrupted tool calls and drops orphan results', () => {
    const repaired = repairToolHistory([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'x', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'zzz', content: 'orphan' },
      { role: 'user', content: 'again' },
    ]);
    expect(repaired.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(repaired[2]).toMatchObject({ tool_call_id: 'a', content: INTERRUPTED_RESULT });
  });

  it('renders canonical history as text for XML models', () => {
    const out = toXmlHistory([
      { role: 'assistant', content: 'ok', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'glob', arguments: '{"pattern":"*"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'a.ts' },
    ]);
    expect(out).toEqual([
      { role: 'assistant', content: 'ok\n\n<tool_call>\n{"name":"glob","arguments":{"pattern":"*"}}\n</tool_call>' },
      { role: 'user', content: '<tool_result name="glob" id="c1">\na.ts\n</tool_result>' },
    ]);
  });
});
