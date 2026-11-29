import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { builtinTools } from '@khalid-agent/tools';
import { KhalidAgent } from '../src/index.js';

let agent: KhalidAgent;
let root: string;
let project: string;
let requests: any[];
const options = { tools: builtinTools(), mode: 'auto' as const, autoTitle: false, subagents: false, mcp: false, web: false };
const response = (message: unknown, finish = 'stop') => new Response(JSON.stringify({ choices: [{ message, finish_reason: finish }] }), { headers: { 'content-type': 'application/json' } });
const fakeFetch: typeof fetch = async (_url, init) => {
  const body = JSON.parse(String(init?.body));
  requests.push(body);
  const last = body.messages.at(-1);
  if (last.role === 'tool') return response({ role: 'assistant', content: last.content });
  const match = /^@tool (\S+) (.+)$/.exec(last.content);
  if (!match) return response({ role: 'assistant', content: 'ok' });
  return response({ role: 'assistant', content: null,
    reasoning_details: [{ index: 0, type: 'reasoning.encrypted', data: 'opaque-test-state' }],
    tool_calls: [{ id: `c${requests.length}`, type: 'function', function: { name: match[1], arguments: match[2] }, extra_content: { google: { thought_signature: 'test-signature==' } } }],
  }, 'tool_calls');
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ka-hardening-'));
  project = join(root, 'project');
  mkdirSync(project);
  requests = [];
  agent = KhalidAgent.open({ dataDir: join(root, 'data'), fetch: fakeFetch });
  agent.providers.add({ name: 'test', baseUrl: 'https://test.invalid/v1' });
  agent.providers.addModel('test', 'model');
  agent.providers.setDefaultModel('test/model');
});

afterEach(async () => {
  await agent.dispose();
  rmSync(root, { recursive: true, force: true });
});

describe('read permissions through discovery tools', () => {
  it('inherits session restrictions when delegating to a sub-agent', async () => {
    writeFileSync(join(project, 'private.txt'), 'private-marker');
    const convo = agent.startConversation({ cwd: project });
    convo.sessionRules.deny.push('read(private.txt)');
    const result = await convo.send('@tool agent '+JSON.stringify({ task: '@tool read_file {"path":"private.txt"}' }), { ...options, subagents: true });
    expect(result.message.content).toContain('Blocked by the permission rule');
    expect(result.message.content).not.toContain('private-marker');
  });

  it('keeps relative rules effective when the project root itself is a junction', async () => {
    mkdirSync(join(project, 'secrets'));
    writeFileSync(join(project, 'secrets', 'private.txt'), 'private-marker');
    symlinkSync(join(project, 'secrets'), join(project, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
    const linkedRoot = join(root, 'linked-project');
    symlinkSync(project, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir');
    agent.permissions.add('global', 'deny', 'read(secrets/**)');
    const convo = agent.startConversation({ cwd: linkedRoot });
    const result = await convo.send('@tool read_file {"path":"alias/private.txt"}', options);
    expect(result.message.content).toContain('Blocked by the permission rule');
    expect(result.message.content).not.toContain('private-marker');
  });
  it.each(['read(secrets/**)', 'read_file(secrets/**)'])('does not disclose files protected by %s', async (rule) => {
    mkdirSync(join(project, 'secrets'));
    writeFileSync(join(project, 'secrets', 'example.txt'), 'private-marker');
    writeFileSync(join(project, 'public.txt'), 'public-marker');
    agent.permissions.add('global', 'deny', rule);
    const convo = agent.startConversation({ cwd: project });
    for (const command of ['@tool grep {"pattern":"marker"}', '@tool glob {"pattern":"**/*.txt"}', '@tool list_dir {"path":"secrets"}']) {
      await convo.send(command, options);
      const tool = convo.history().filter((m) => m.message.role === 'tool').at(-1)!;
      expect(tool.message.content).not.toContain('private-marker');
      expect(tool.message.content).not.toContain('example.txt');
    }
    expect(convo.history().some((m) => m.message.role === 'tool' && String(m.message.content).includes('public-marker'))).toBe(true);
  });

  it('skips ask-protected files in recursive searches but permits an explicitly approved direct read', async () => {
    writeFileSync(join(project, 'private.txt'), 'private-marker');
    agent.permissions.add('global', 'ask', 'read(private.txt)');
    const convo = agent.startConversation({ cwd: project });
    const search = await convo.send('@tool grep {"pattern":"marker"}', options);
    expect(search.message.content).not.toContain('private-marker');
    let approvals = 0;
    const read = await convo.send('@tool read_file {"path":"private.txt"}', { ...options, approve: async () => { approvals++; return { allow: true }; } });
    expect(read.message.content).toContain('private-marker');
    expect(approvals).toBe(1);
  });

  it('applies read rules to junction targets and refuses writes through an escaping junction', async () => {
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'private.txt'), 'unchanged-marker');
    symlinkSync(outside, join(project, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    agent.permissions.add('global', 'deny', `read(${outside.replaceAll('\\', '/')}/**)`);
    const convo = agent.startConversation({ cwd: project });
    const read = await convo.send('@tool read_file {"path":"linked/private.txt"}', options);
    expect(read.message.content).toContain('Blocked by the permission rule');
    expect(read.message.content).not.toContain('unchanged-marker');
    const write = await convo.send('@tool write_file {"path":"linked/new.txt","content":"should-not-write"}', options);
    expect(write.message.content).toContain('outside the project');
    expect(readFileSync(join(outside, 'private.txt'), 'utf8')).toBe('unchanged-marker');
  });
});

describe('provider continuity in persisted conversations', () => {
  it('retains continuation metadata through tool execution and reopening storage', async () => {
    writeFileSync(join(project, 'readme.txt'), 'hello');
    const convo = agent.startConversation({ cwd: project });
    await convo.send('@tool read_file {"path":"readme.txt"}', options);
    const id = convo.id;
    const check = () => {
      const assistant = requests.at(-1).messages.find((m: any) => m.tool_calls?.length);
      expect(assistant.reasoning_details[0].data).toBe('opaque-test-state');
      expect(assistant.tool_calls[0].extra_content.google.thought_signature).toBe('test-signature==');
    };
    check();
    await agent.dispose();
    agent = KhalidAgent.open({ dataDir: join(root, 'data'), fetch: fakeFetch });
    await agent.resumeConversation(id).send('continue', options);
    check();
  });

  it('never executes tool calls from a truncated response', async () => {
    await agent.dispose();
    agent = KhalidAgent.open({ dataDir: join(root, 'data'), fetch: async () => new Response('data: '+JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'incomplete', function: { name: 'write_file', arguments: '{"path":"bad.txt","content":"bad"}' } }] } }] })+'\n\n', { headers: { 'content-type': 'text/event-stream' } }) });
    const convo = agent.startConversation({ cwd: project });
    let calls = 0;
    await expect(convo.send('work', { ...options, onEvent: (e) => { if (e.type === 'tool_start') calls++; } })).rejects.toThrow(/Incomplete response/);
    expect(calls).toBe(0);
  });

  it('does not misclassify missing continuation signatures as unsupported tools', async () => {
    await agent.dispose();
    let calls = 0;
    agent = KhalidAgent.open({ dataDir: join(root, 'data'), fetch: async () => { calls++; return new Response(JSON.stringify({ error: { message: 'Function call is missing a thought_signature' } }), { status: 400, headers: { 'content-type': 'application/json' } }); } });
    const convo = agent.startConversation({ cwd: project });
    await expect(convo.send('work', options)).rejects.toThrow(/thought_signature/);
    expect(calls).toBe(1);
    expect(convo.toolMode()).toBe('native');
  });
});
