import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Tool } from '@khalid-agent/tools';
import { builtinTools } from '@khalid-agent/tools';
import { KhalidAgent, TaskLimitError } from '../src/index.js';

let root: string;
let project: string;
let agent: KhalidAgent;
let extra: KhalidAgent | undefined;
let child: ChildProcess | undefined;
let replies: Response[];
let requests: any[];
const response = (message: unknown, reason = 'stop', usage: unknown = { prompt_tokens: 10, completion_tokens: 5 }) =>
  new Response(JSON.stringify({ choices: [{ message, finish_reason: reason }], usage }), { headers: { 'content-type': 'application/json' } });
const answer = (text = 'done') => response({ role: 'assistant', content: text });
const call = (name: string, args: unknown, id = 'call-1') => response({ role: 'assistant', content: null,
  tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls');
const fetchMock: typeof fetch = async (_url, init) => {
  requests.push(JSON.parse(String(init?.body)));
  return replies.shift() ?? answer();
};
const start = (dataDir = join(root, 'data'), fetch: typeof globalThis.fetch = fetchMock) => {
  const a = KhalidAgent.open({ dataDir, fetch });
  if (!a.providers.list().length) {
    a.providers.add({ name: 'mock', baseUrl: 'https://mock.invalid/v1' });
    a.providers.addModel('mock', 'model', { priceInput: 1, priceOutput: 2 });
    a.providers.setDefaultModel('mock/model');
    a.providers.setTitleModel('off');
  }
  return a;
};
const options = { tools: builtinTools(), mode: 'auto' as const, autoTitle: false, mcp: false, web: false, subagents: false };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ka-tasks-'));
  project = join(root, 'project'); mkdirSync(project);
  replies = []; requests = [];
  agent = start();
});
afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit'); }
  child = undefined;
  await extra?.dispose(); extra = undefined;
  await agent.dispose();
  rmSync(root, { recursive: true, force: true });
});

describe('durable task execution', () => {
  it('runs and resumes a general chat without creating a project or using the process working directory', async () => {
    const conversation = agent.startConversation({ cwd: null });
    expect(conversation.session.projectId).toBeNull();
    expect(conversation.cwd).toBe(join(root, 'data', 'general-workspace'));
    expect(agent.store.projects.list()).toHaveLength(0);
    replies.push(answer('general task complete'));
    await conversation.send('general task', options);
    const task = agent.tasks.list(conversation.id)[0]!;
    expect(task.status).toBe('completed');
    const child = conversation.fork();
    expect(child.session.projectId).toBeNull();
    expect(agent.resumeConversation(child.id).cwd).toBe(conversation.cwd);
    const sessionId = conversation.id;
    await agent.dispose(); agent = start();
    expect(agent.resumeConversation(sessionId).cwd).toBe(conversation.cwd);
    expect(agent.tasks.detail(task.id).task.goal).toBe('general task');
    expect(agent.store.sessions.list({ projectId: null }).map((s) => s.id)).toContain(sessionId);
  });

  it('does not silently save project memory as global in a general chat', async () => {
    const conversation = agent.startConversation({ cwd: null });
    replies.push(call('memory_save', { content: 'only for this project' }), answer('not saved'));
    await conversation.send('remember', { ...options, memory: true });
    expect(agent.store.memories.listFor(null)).toHaveLength(0);
    const action = agent.tasks.detail(agent.tasks.list(conversation.id)[0]!.id).actions.find((a) => a.tool === 'memory_save');
    expect(action?.result?.output).toMatch(/No project is attached/);
  });
  it('persists verification output and does not turn a failed check into a passed result', async () => {
    replies.push(call('verify_command', { criterion: 'build passes', command: 'node -e "process.exit(3)"' }), answer('build failed'));
    const conversation = agent.startConversation({ cwd: project });
    await conversation.send('build', { ...options, task: { criteria: ['build passes'] } });
    const task = agent.tasks.list(conversation.id)[0]!;
    const action = agent.tasks.detail(task.id).actions[0]!;
    expect(action).toMatchObject({ tool: 'verify_command', status: 'failed', result: { isError: true, meta: { verification: { criterion: 'build passes', passed: false, exitCode: 3 } } } });
    expect(action.result?.output).toContain('Exit code: 3');
  }, 20_000);
  it('persists goal, acceptance criteria, steps, costs, action results and events', async () => {
    replies.push(call('todo_write', { todos: [{ content: 'check', status: 'completed' }] }), answer('finished'));
    const conversation = agent.startConversation({ cwd: project });
    await conversation.send('inspect', { ...options, task: { criteria: ['evidence exists'], limits: { maxSteps: 6 } } });
    const [task] = agent.tasks.list(conversation.id);
    expect(task).toMatchObject({ goal: 'inspect', criteria: ['evidence exists'], status: 'completed', modelCalls: 2, costKnown: true,
      steps: [{ content: 'check', status: 'completed' }], limits: { maxSteps: 6 } });
    expect(task!.cost).toBeCloseTo(0.00004);
    const journal = agent.tasks.detail(task!.id);
    expect(journal.actions[0]).toMatchObject({ tool: 'todo_write', status: 'succeeded', kind: 'tool' });
    expect(journal.events.map((event) => event.type)).toEqual(expect.arrayContaining(['created', 'started', 'action_started', 'action_finished', 'completed']));
    expect(requests[0].messages[0].content).toContain('evidence exists');
    await agent.dispose(); agent = start();
    expect(agent.tasks.detail(task!.id).task).toMatchObject({ status: 'completed', steps: [{ content: 'check', status: 'completed' }] });
  });

  it('halts immediately and requires review if an effect throws after it may have changed state', async () => {
    const marker = join(project, 'marker.txt');
    const tool: Tool = { name: 'effect', risk: 'execute', parameters: { type: 'object', properties: {} }, summary: () => 'effect',
      async run() { appendFileSync(marker, 'once\n'); throw new Error('connection dropped after effect'); } };
    replies.push(call('effect', {}));
    const conversation = agent.startConversation({ cwd: project });
    await expect(conversation.send('effect', { ...options, tools: [tool] })).rejects.toThrow(/review/i);
    const task = agent.tasks.list(conversation.id)[0]!;
    expect(task.status).toBe('needs_review');
    expect(agent.tasks.detail(task.id).actions[0]?.status).toBe('unknown');
    expect(requests).toHaveLength(1);
    expect(readFileSync(marker, 'utf8')).toBe('once\n');
    expect(() => agent.tasks.resume(task.id)).toThrow(/review/i);
    await expect(conversation.send('continue', options)).rejects.toThrow(/review/i);
  });

  it('recovers an actual process crash without repeating the uncertain effect', async () => {
    const childData = join(root, 'child-data');
    const marker = join(project, 'marker.txt');
    const fixture = fileURLToPath(new URL('./fixtures/task-crash.mjs', import.meta.url));
    child = fork(fixture, [childData, project, marker], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
    const [message] = await Promise.race([once(child, 'message'), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Child did not execute the effect')), 10_000))]);
    expect(message).toEqual({ type: 'effect' });
    const exited = once(child, 'exit'); child.kill(); await exited; child = undefined;
    await agent.dispose(); agent = start(childData);
    const task = agent.tasks.list()[0]!;
    const [action] = agent.tasks.detail(task.id).actions;
    expect(task.status).toBe('needs_review');
    expect(action).toMatchObject({ status: 'unknown', tool: 'effect' });
    expect(() => agent.tasks.resume(task.id)).toThrow(/review/i);
    expect(() => agent.store.sessions.delete(task.sessionId)).toThrow(/review uncertain actions/);
    agent.tasks.resolve(task.id, action!.id, 'applied', 'Verified the marker contains exactly one effect.');
    replies.push(answer('continued'));
    await agent.tasks.resume(task.id);
    const final = agent.tasks.detail(task.id);
    expect(final.task.status).toBe('completed');
    expect(final.actions.find((a) => a.id === action!.id)?.status).toBe('succeeded');
    expect(readFileSync(marker, 'utf8')).toBe('effect\n');
    expect(requests.at(-1).messages.some((m: any) => m.role === 'tool' && m.content.includes('User reviewed'))).toBe(true);
  }, 20_000);

  it('reconciles a saved tool result after a crash between the journal and chat writes', async () => {
    const conversation = agent.startConversation({ cwd: project });
    const task = agent.store.tasks.create({ sessionId: conversation.id, goal: 'work', criteria: [],
      request: { mode: 'auto', tools: true, attachments: [], model: 'mock/model' },
      limits: { maxSteps: 10, maxDurationMs: 60_000, maxCostUsd: null } });
    agent.store.messages.append(conversation.id, { role: 'user', content: 'work' }, { meta: { taskId: task.id } });
    agent.store.messages.append(conversation.id, { role: 'assistant', content: null, tool_calls: [{ id: 'persisted-call', type: 'function', function: { name: 'write_file', arguments: '{}' } }] });
    agent.store.tasks.claim(task.id, 'owner', process.pid);
    const action = agent.store.tasks.beginAction(task.id, 'owner', { sessionId: conversation.id, callId: 'persisted-call', tool: 'write_file', input: {}, risk: 'write', kind: 'tool' });
    agent.store.tasks.finishAction(task.id, action.id, 'owner', 'succeeded', { output: 'Saved effect result' });
    agent.store.tasks.finish(task.id, 'owner', 'paused', null, 'interrupted');
    replies.push(answer('continued'));
    await agent.tasks.resume(task.id);
    const sent = requests.at(-1).messages;
    expect(sent.filter((m: any) => m.role === 'tool' && m.tool_call_id === 'persisted-call')).toHaveLength(1);
    expect(sent.find((m: any) => m.role === 'tool').content).toBe('Saved effect result');
    expect(agent.tasks.detail(task.id).actions).toHaveLength(1);
  });

  it('requires fresh approval before repeating an identical completed effect after resumption, even in auto mode', async () => {
    const conversation = agent.startConversation({ cwd: project });
    const input = { path: 'x.txt', content: 'data' };
    const task = agent.store.tasks.create({ sessionId: conversation.id, goal: 'work', criteria: [],
      request: { mode: 'auto', tools: true, attachments: [], model: 'mock/model' },
      limits: { maxSteps: 10, maxDurationMs: 60_000, maxCostUsd: null } });
    agent.store.messages.append(conversation.id, { role: 'user', content: 'work' }, { meta: { taskId: task.id } });
    agent.store.messages.append(conversation.id, { role: 'assistant', content: null, tool_calls: [{ id: 'old', type: 'function', function: { name: 'write_file', arguments: JSON.stringify(input) } }] });
    agent.store.tasks.claim(task.id, 'owner', process.pid);
    const prior = agent.store.tasks.beginAction(task.id, 'owner', { sessionId: conversation.id, callId: 'old', tool: 'write_file', input, risk: 'write', kind: 'tool' });
    agent.store.tasks.finishAction(task.id, prior.id, 'owner', 'succeeded', { output: 'Saved before interruption' });
    agent.store.tasks.finish(task.id, 'owner', 'paused', null, 'interrupted');
    replies.push(call('write_file', { content: 'data', path: 'x.txt' }, 'new'), answer());
    const approvals: string[] = [];
    await agent.tasks.resume(task.id, { approve: async (request) => { approvals.push(request.summary); return { allow: false }; } });
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toContain('Previously completed');
    expect(existsSync(join(project, 'x.txt'))).toBe(false);
    expect(agent.tasks.detail(task.id).actions).toHaveLength(1);
  });

  it('does not execute a tool call from a length-truncated model response', async () => {
    replies.push(response({ role: 'assistant', content: null, tool_calls: [{ id: 'incomplete', type: 'function',
      function: { name: 'write_file', arguments: JSON.stringify({ path: 'x.txt', content: 'data' }) } }] }, 'length'));
    const conversation = agent.startConversation({ cwd: project });
    const result = await conversation.send('work', options);
    expect(result.finishReason).toBe('length');
    expect(agent.tasks.list(conversation.id)[0]?.status).toBe('paused');
    expect(existsSync(join(project, 'x.txt'))).toBe(false);
  });

  it('enforces one shared model-call limit across a parent and a delegated agent', async () => {
    replies.push(call('agent', { task: 'investigate', mode: 'research' }));
    const conversation = agent.startConversation({ cwd: project });
    await expect(conversation.send('work', { ...options, subagents: true, task: { limits: { maxSteps: 1 } } })).rejects.toBeInstanceOf(TaskLimitError);
    const task = agent.tasks.list(conversation.id)[0]!;
    expect(task).toMatchObject({ status: 'limit_reached', modelCalls: 1 });
    expect(requests).toHaveLength(1);
    agent.tasks.update(task.id, { limits: { maxSteps: 4 } });
    replies.push(answer('resumed'));
    await agent.tasks.resume(task.id);
    expect(agent.tasks.detail(task.id).task).toMatchObject({ status: 'completed', modelCalls: 2 });
  });

  it('keeps task ownership until concurrent work has actually stopped after an error', async () => {
    let startSecond!: () => void;
    const secondStarted = new Promise<void>((resolve) => { startSecond = resolve; });
    let secondFinished = false;
    const first: Tool = { name: 'fail_read', risk: 'read', parameters: { type: 'object', properties: {} }, summary: () => 'fail',
      async run() { await secondStarted; throw new TaskLimitError('synthetic failure'); } };
    const second: Tool = { name: 'slow_read', risk: 'read', parameters: { type: 'object', properties: {} }, summary: () => 'slow',
      async run(_input, ctx) { startSecond(); await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => setTimeout(() => { secondFinished = true; resolve(); }, 100), { once: true })); return { output: 'stopped', isError: true }; } };
    replies.push(response({ role: 'assistant', content: null, tool_calls: [
      { id: 'fail', type: 'function', function: { name: 'fail_read', arguments: '{}' } },
      { id: 'slow', type: 'function', function: { name: 'slow_read', arguments: '{}' } },
    ] }, 'tool_calls'));
    const conversation = agent.startConversation({ cwd: project });
    await expect(conversation.send('work', { ...options, tools: [first, second] })).rejects.toThrow(/synthetic failure/);
    expect(secondFinished).toBe(true);
    expect(agent.tasks.list(conversation.id)[0]?.owner).toBeNull();
  });

  it('does not replace the parent task steps with a sub-agent task list on recovery', async () => {
    const conversation = agent.startConversation({ cwd: project });
    const sub = conversation.spawnSubagent('child', 'child instructions');
    const task = agent.store.tasks.create({ sessionId: conversation.id, goal: 'work', criteria: [],
      request: { mode: 'auto', tools: true, attachments: [], model: 'mock/model' }, limits: { maxSteps: 10, maxDurationMs: 60_000, maxCostUsd: null } });
    agent.store.messages.append(conversation.id, { role: 'user', content: 'work' }, { meta: { taskId: task.id } });
    agent.store.messages.append(conversation.id, { role: 'assistant', content: null, tool_calls: [{ id: 'root-todo', type: 'function', function: { name: 'todo_write', arguments: '{}' } }] });
    agent.store.tasks.claim(task.id, 'owner', process.pid);
    const rootAction = agent.store.tasks.beginAction(task.id, 'owner', { sessionId: conversation.id, callId: 'root-todo', tool: 'todo_write', input: {}, risk: 'read', kind: 'tool' });
    agent.store.tasks.finishAction(task.id, rootAction.id, 'owner', 'succeeded', { output: 'root', meta: { todos: [{ content: 'parent', status: 'in_progress' }] } });
    const childAction = agent.store.tasks.beginAction(task.id, 'owner', { sessionId: sub.id, callId: 'child-todo', tool: 'todo_write', input: {}, risk: 'read', kind: 'tool' });
    agent.store.tasks.finishAction(task.id, childAction.id, 'owner', 'succeeded', { output: 'child', meta: { todos: [{ content: 'child', status: 'completed' }] } });
    agent.store.tasks.finish(task.id, 'owner', 'paused', null, 'interrupted');
    replies.push(answer());
    await agent.tasks.resume(task.id);
    expect(agent.tasks.detail(task.id).task.steps).toEqual([{ content: 'parent', status: 'in_progress' }]);
  });

  it('pauses an outstanding approval and requests approval again on resume', async () => {
    replies.push(call('write_file', { path: 'x.txt', content: 'done' }));
    const conversation = agent.startConversation({ cwd: project });
    let waiting!: () => void;
    const approvalReached = new Promise<void>((resolve) => { waiting = resolve; });
    const pending = conversation.send('write', { ...options, mode: 'ask', approve: (request) => new Promise((resolve) => {
      waiting(); request.signal.addEventListener('abort', () => resolve({ allow: false }), { once: true });
    }) });
    await approvalReached;
    const task = agent.tasks.list(conversation.id)[0]!;
    expect(task.status).toBe('waiting_approval');
    agent.tasks.pause(task.id);
    await pending;
    expect(agent.tasks.detail(task.id).task.status).toBe('paused');
    expect(agent.tasks.detail(task.id).actions).toHaveLength(0);
    replies.push(call('write_file', { path: 'x.txt', content: 'done' }, 'call-2'), answer());
    let approvals = 0;
    await agent.tasks.resume(task.id, { approve: async () => { approvals++; return { allow: true }; } });
    expect(approvals).toBe(1);
    expect(readFileSync(join(project, 'x.txt'), 'utf8')).toBe('done');
  });

  it('enforces the active time limit while waiting for a model response', async () => {
    await agent.dispose();
    agent = start(join(root, 'data'), async () => new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } }));
    const conversation = agent.startConversation({ cwd: project });
    await conversation.send('wait', { ...options, task: { limits: { maxDurationMs: 40 } } });
    expect(agent.tasks.list(conversation.id)[0]).toMatchObject({ status: 'limit_reached' });
  });

  it('requires known prices before a cost-limited request and does not spend on an unpriced model', async () => {
    agent.providers.addModel('mock', 'unpriced');
    const conversation = agent.startConversation({ cwd: project, model: 'mock/unpriced' });
    await expect(conversation.send('work', { ...options, task: { limits: { maxCostUsd: 0.01 } } })).rejects.toThrow(/known model prices/);
    expect(requests).toHaveLength(0);
    expect(agent.tasks.list(conversation.id)[0]).toMatchObject({ status: 'limit_reached', modelCalls: 0 });
  });

  it('does not execute a returned tool after usage becomes unknown under a cost limit', async () => {
    replies.push(response({ role: 'assistant', content: null,
      tool_calls: [{ id: 'uncertain-cost', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'x.txt', content: 'bad' }) } }] }, 'tool_calls', null));
    const conversation = agent.startConversation({ cwd: project });
    await expect(conversation.send('work', { ...options, task: { limits: { maxCostUsd: 0.01 } } })).rejects.toThrow(/known model prices and usage/);
    const task = agent.tasks.list(conversation.id)[0]!;
    expect(task).toMatchObject({ status: 'limit_reached', modelCalls: 1, costKnown: false });
    expect(agent.tasks.detail(task.id).actions).toHaveLength(0);
  });

  it('can resume after an error before the initial message is saved', async () => {
    let calls = 0;
    await agent.dispose();
    agent = start(join(root, 'data'), async () => ++calls === 1
      ? new Response(JSON.stringify({ error: { message: 'auth rejected' } }), { status: 401, headers: { 'content-type': 'application/json' } })
      : answer());
    const conversation = agent.startConversation({ cwd: project });
    await expect(conversation.send('original goal', options)).rejects.toThrow(/auth rejected/);
    const task = agent.tasks.list(conversation.id)[0]!;
    expect(task).toMatchObject({ status: 'failed', firstMessageSeq: null });
    await agent.tasks.resume(task.id);
    expect(agent.tasks.detail(task.id).task.status).toBe('completed');
  });

  it('reuses a saved prompt hook result without running the hook again', async () => {
    agent.extensions.addHook('global', 'UserPromptSubmit', { command: 'this-command-must-not-be-run' });
    const conversation = agent.startConversation({ cwd: project });
    const hook = agent.extensions.hooks(agent.project(project))[0]!;
    const task = agent.store.tasks.create({ sessionId: conversation.id, goal: 'original goal', criteria: [],
      request: { mode: 'auto', tools: true, attachments: [], model: 'mock/model' }, limits: { maxSteps: 10, maxDurationMs: 60_000, maxCostUsd: null } });
    agent.store.tasks.claim(task.id, 'owner', process.pid);
    const action = agent.store.tasks.beginAction(task.id, 'owner', { sessionId: conversation.id, callId: 'old-hook', tool: 'hook:UserPromptSubmit',
      input: { command: hook.hook.command, fingerprint: hook.fingerprint, index: 0 }, risk: 'execute', kind: 'hook' });
    agent.store.tasks.finishAction(task.id, action.id, 'owner', 'succeeded', { output: 'saved hook context', meta: { exitCode: 0, timedOut: false } });
    agent.store.tasks.finish(task.id, 'owner', 'paused', null, 'interrupted');
    replies.push(answer());
    await agent.tasks.resume(task.id);
    expect(requests.at(-1).messages.at(-1).content).toContain('saved hook context');
    expect(agent.tasks.detail(task.id).actions.filter((a) => a.kind === 'hook')).toHaveLength(1);
  });

  it('requires approval before repeating an identical completed event hook after resumption', async () => {
    agent.extensions.addHook('global', 'PreToolUse', { matcher: 'read_file', command: 'this-hook-must-not-run-without-approval' });
    const conversation = agent.startConversation({ cwd: project });
    const hook = agent.extensions.hooks(agent.project(project))[0]!;
    const task = agent.store.tasks.create({ sessionId: conversation.id, goal: 'work', criteria: [],
      request: { mode: 'auto', tools: true, attachments: [], model: 'mock/model' }, limits: { maxSteps: 10, maxDurationMs: 60_000, maxCostUsd: null } });
    agent.store.messages.append(conversation.id, { role: 'user', content: 'work' }, { meta: { taskId: task.id } });
    agent.store.tasks.claim(task.id, 'owner', process.pid);
    const payload = { event: 'PreToolUse', sessionId: conversation.id, projectDir: project, tool: 'read_file', input: { path: 'file.txt' } };
    const action = agent.store.tasks.beginAction(task.id, 'owner', { sessionId: conversation.id, callId: 'prior-hook', tool: 'hook:PreToolUse',
      input: { command: hook.hook.command, payload, fingerprint: hook.fingerprint, index: 0 }, risk: 'execute', kind: 'hook' });
    agent.store.tasks.finishAction(task.id, action.id, 'owner', 'succeeded', { output: 'previously run', meta: { exitCode: 0 } });
    agent.store.tasks.finish(task.id, 'owner', 'paused', null, 'interrupted');
    replies.push(call('read_file', { path: 'file.txt' }), answer());
    const approvals: string[] = [];
    await agent.tasks.resume(task.id, { approve: async (request) => { approvals.push(request.summary); return { allow: false }; } });
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toContain('repeat hook');
    expect(agent.tasks.detail(task.id).actions.filter((a) => a.kind === 'hook')).toHaveLength(1);
  });

  it('blocks rewinding an unfinished task and refuses to resume if its history was externally removed', async () => {
    replies.push(call('todo_write', { todos: [{ content: 'still open', status: 'in_progress' }] }), answer(), answer());
    const conversation = agent.startConversation({ cwd: project });
    await conversation.send('long task', options);
    const task = agent.tasks.list(conversation.id)[0]!;
    expect(task.status).toBe('paused');
    expect(task.firstMessageSeq).not.toBeNull();
    await expect(conversation.rewind(task.firstMessageSeq!)).rejects.toThrow(/interrupted task/);
    agent.store.messages.deleteFrom(conversation.id, task.firstMessageSeq!);
    expect(() => agent.tasks.resume(task.id)).toThrow(/history was rewound/);
  });

  it('invalidates a completed task when its file changes are rewound', async () => {
    replies.push(call('write_file', { path: 'created.txt', content: 'data' }), answer());
    const conversation = agent.startConversation({ cwd: project });
    await conversation.send('write a file', options);
    const task = agent.tasks.list(conversation.id)[0]!;
    expect(task.status).toBe('completed');
    expect(existsSync(join(project, 'created.txt'))).toBe(true);
    await conversation.rewind(task.firstMessageSeq!, { files: true, conversation: false });
    expect(existsSync(join(project, 'created.txt'))).toBe(false);
    expect(agent.tasks.detail(task.id).task.status).toBe('invalidated');
    expect(() => agent.tasks.resume(task.id)).toThrow(/not available/);
  });

  it('prevents a second process owner and allows a pause request from another instance', async () => {
    let active!: () => void;
    const started = new Promise<void>((resolve) => { active = resolve; });
    const tool: Tool = { name: 'wait', risk: 'read', parameters: { type: 'object', properties: {} }, summary: () => 'wait',
      async run(_input, context) { active(); await new Promise<void>((resolve) => context.signal.addEventListener('abort', () => resolve(), { once: true })); return { output: 'stopped', isError: true }; } };
    replies.push(call('wait', {}));
    const conversation = agent.startConversation({ cwd: project });
    const pending = conversation.send('work', { ...options, tools: [tool] });
    await started;
    const task = agent.tasks.list(conversation.id)[0]!;
    extra = start();
    expect(extra.tasks.detail(task.id).task.status).toBe('running');
    expect(() => extra!.store.sessions.delete(conversation.id)).toThrow(/Pause the task/);
    expect(() => extra!.tasks.resume(task.id)).toThrow(/already running/);
    expect(() => extra!.tasks.update(task.id, { limits: { maxSteps: 100 } })).toThrow(/Pause/);
    expect(() => extra!.tasks.cancel(task.id)).toThrow(/Pause/);
    extra.tasks.pause(task.id);
    await pending;
    expect(extra.tasks.detail(task.id).task.status).toBe('paused');
  }, 10_000);

  it('completes a task whose only remaining todos are marked blocked', async () => {
    replies.push(
      call('todo_write', {
        todos: [
          { content: 'read file', status: 'completed' },
          { content: 'external api check', status: 'blocked' },
        ],
      }),
      answer('Done with blocked item noted.'),
    );
    const conversation = agent.startConversation({ cwd: project });
    await conversation.send('check project', options);
    const task = agent.tasks.list(conversation.id)[0]!;
    expect(task.status).toBe('completed');
  });

  it('rejects resume immediately with TaskLimitError when maxSteps is already reached', async () => {
    replies.push(call('read_file', { path: 'missing.txt' }), answer());
    const conversation = agent.startConversation({ cwd: project });
    await conversation.send('try one step', { ...options, task: { limits: { maxSteps: 1 } } });
    const task = agent.tasks.list(conversation.id)[0]!;
    expect(task.status).toBe('limit_reached');
    expect(task.modelCalls).toBe(1);
    const beforeRequests = requests.length;
    expect(() => agent.tasks.resume(task.id)).toThrow(TaskLimitError);
    expect(requests.length).toBe(beforeRequests);
    expect(agent.tasks.detail(task.id).task.modelCalls).toBe(1);
  });

  it('preserves user-switched session model across resume instead of reverting to task.request.model', async () => {
    agent.providers.addModel('mock', 'alt-model', { priceInput: 1, priceOutput: 2 });
    replies.push(call('todo_write', { todos: [{ content: 'step 1', status: 'in_progress' }] }), answer('paused cleanly'));
    const conversation = agent.startConversation({ cwd: project });
    await conversation.send('start on default', options);
    const task = agent.tasks.list(conversation.id)[0]!;
    expect(task.status).toBe('paused');
    expect(task.request.model).toBe('mock/model');

    conversation.setModel('mock/alt-model');
    replies.push(call('todo_write', { todos: [{ content: 'step 1', status: 'completed' }] }), answer('finished on alt'));
    const resumed = await agent.tasks.resume(task.id, {}, conversation);
    expect(resumed.model.ref).toBe('mock/alt-model');
    expect(conversation.session.model).toBe('mock/alt-model');
    expect(requests.at(-1)?.model).toBe('alt-model');
  });
});
