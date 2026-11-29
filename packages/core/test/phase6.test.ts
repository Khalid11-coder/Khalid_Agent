import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { builtinTools } from '@khalid-agent/tools';
// @ts-expect-error — plain JS dev script
import { startMockServer } from '../../../scripts/mock-openai.mjs';
import {
  Conversation,
  KhalidAgent,
  chooseCut,
  estimateTokens,
  expandSkill,
  loadSkills,
  mcpToolName,
  parseSkillFile,
  type AgentEvent,
  type ApprovalRequest,
} from '../src/index.js';

type Mock = { url: string; requests: { body: any }[]; close(): Promise<void> };
const MOCK_MCP = fileURLToPath(new URL('./fixtures/mock-mcp.mjs', import.meta.url));
const node = (code: string) => `node -e "${code}"`;

let mock: Mock;
let agent: KhalidAgent;
let dataDir: string;
let projectDir: string;
const tools = builtinTools();
const auto = { tools, mode: 'auto' as const };
const chatBodies = () => mock.requests.filter((r) => r.body?.messages).map((r) => r.body);
const systemOf = (body: any): string => body.messages[0].content;

beforeEach(async () => {
  mock = await startMockServer();
  dataDir = mkdtempSync(join(tmpdir(), 'ka-data-'));
  projectDir = mkdtempSync(join(tmpdir(), 'ka-proj-'));
  writeFileSync(join(projectDir, 'README.md'), '# Demo\nHello from the readme.\n');
  agent = KhalidAgent.open({ dataDir });
  agent.providers.add({ name: 'mock', baseUrl: mock.url });
  await agent.providers.syncModels('mock');
  agent.providers.setDefaultModel('mock/mock-tools');
  agent.providers.setTitleModel('off');
});

afterEach(async () => {
  await agent.dispose();
  await mock.close();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- compaction

describe('context compaction', () => {
  it('estimates tokens for Latin and Arabic text', () => {
    expect(estimateTokens('abcd'.repeat(10))).toBe(10);
    expect(estimateTokens('مرحبا')).toBe(3);
  });

  it('only cuts at turn or step boundaries', () => {
    const msg = (seq: number, message: any) => ({ id: seq, sessionId: 's', seq, message, model: null, promptTokens: null, completionTokens: null, cost: null, finishReason: null, meta: null, createdAt: 0 });
    const history = [
      msg(1, { role: 'user', content: 'a'.repeat(400) }),
      msg(2, { role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'x', arguments: '{}' } }] }),
      msg(3, { role: 'tool', tool_call_id: 'c', content: 'r'.repeat(400) }),
      msg(4, { role: 'assistant', content: 'done' }),
      msg(5, { role: 'user', content: 'next' }),
    ];
    expect(chooseCut(history, 6)).toBe(4); // room for the last user message only
    expect(chooseCut(history, 120)).toBe(3); // the step after the tool result fits too
    expect(chooseCut(history.slice(0, 3), 1000)).toBeNull(); // a call and its result cannot be split
  });

  it('summarizes on request; the model then sees summary + recent messages, history stays intact', async () => {
    const convo = agent.startConversation({ cwd: projectDir, model: 'mock/mock-chat' });
    for (const text of ['first', 'second', 'third', 'fourth']) await convo.send(`${text} ${'words '.repeat(200)}`, { tools });
    const compaction = await convo.compact();
    expect(compaction).not.toBeNull();
    expect(convo.history()).toHaveLength(8);

    const sent = convo.buildMessages({ tools });
    expect(sent[0]!.content).toContain('# Summary of the earlier conversation');
    expect(sent[0]!.content).toContain('The user is testing Khalid_Agent.');
    expect(sent.length).toBeLessThan(9);
    expect(sent[1]!.role).toBe('user');

    // A second compaction folds the previous summary in.
    await convo.send(`fifth ${'words '.repeat(200)}`, { tools });
    await convo.send(`sixth ${'words '.repeat(200)}`, { tools });
    const second = await convo.compact();
    expect(second!.summary).toContain('merged with the previous summary');
  });

  it('compacts automatically when the model context fills up', async () => {
    const convo = agent.startConversation({ cwd: projectDir, model: 'mock/mock-small' });
    const events: AgentEvent[] = [];
    for (let i = 0; i < 4; i++) await convo.send(`message ${i} ${'lorem ipsum '.repeat(60)}`, { tools, onEvent: (e) => events.push(e) });
    expect(events.some((e) => e.type === 'compaction_end' && e.reason === 'auto')).toBe(true);
    expect(convo.compactions().length).toBeGreaterThan(0);
  });

  it('compacts and retries when the provider reports an overflow', async () => {
    agent.providers.add({ name: 'unknown', baseUrl: mock.url });
    agent.providers.addModel('unknown', 'mock-small'); // no context size known → 32k assumed
    agent.providers.removeModel('mock', 'mock-small'); // …and none to borrow from another provider
    const convo = agent.startConversation({ cwd: projectDir, model: 'unknown/mock-small' });
    const events: AgentEvent[] = [];
    for (let i = 0; i < 6; i++) await convo.send(`message ${i} ${'lorem ipsum '.repeat(60)}`, { tools, onEvent: (e) => events.push(e) });
    expect(events.some((e) => e.type === 'compaction_end' && e.reason === 'overflow')).toBe(true);
  });

  it('drops summaries on rewind and copies them on fork', async () => {
    const convo = agent.startConversation({ cwd: projectDir, model: 'mock/mock-chat' });
    for (const text of ['one', 'two', 'three']) await convo.send(`${text} ${'x '.repeat(300)}`, { tools });
    const c = (await convo.compact())!;
    expect(convo.fork().compactions()).toHaveLength(1);
    await convo.rewind(convo.turns()[0]!.seq);
    expect(convo.compactions()).toHaveLength(0);
    expect(c.uptoSeq).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------- MCP

describe('MCP', () => {
  beforeEach(() => agent.extensions.addMcpServer('global', 'mock', { command: process.execPath, args: [MOCK_MCP] }));

  it('exposes MCP tools; read-only ones run freely, others need approval', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    const asked: ApprovalRequest[] = [];
    const approve = async (r: ApprovalRequest) => (asked.push(r), { allow: true as const });

    const echo = await convo.send(`@tool ${mcpToolName('mock', 'echo')} {"text":"مرحبا"}`, { tools, approve });
    expect(echo.message.content).toContain('echo: مرحبا');
    expect(asked).toHaveLength(0);

    const note = await convo.send(`@tool ${mcpToolName('mock', 'write_note')} {"note":"hi"}`, { tools, approve });
    expect(asked.map((a) => a.toolName)).toEqual(['mcp__mock__write_note']);
    expect(note.message.content).toContain('saved 1 note');

    await convo.send('@tool mcp__mock__fail {}', { tools, approve });
    expect(convo.history().at(-2)!.meta).toMatchObject({ tool: 'mcp__mock__fail', isError: true });

    const status = await agent.mcp.status(agent.extensions.mcpServers(agent.project(projectDir)));
    expect(status).toMatchObject([{ name: 'mock', state: 'connected', tools: ['echo', 'write_note', 'fail'] }]);
  }, 30_000);

  it('allows MCP tools by name pattern', async () => {
    agent.permissions.add('global', 'allow', 'mcp__mock__*');
    const convo = agent.startConversation({ cwd: projectDir });
    const turn = await convo.send('@tool mcp__mock__write_note {"note":"x"}', { tools }); // no approver: would be denied
    expect(turn.message.content).toContain('saved');
  }, 30_000);

  it('ignores servers from the shared settings file until trusted', async () => {
    agent.extensions.removeMcpServer('global', 'mock');
    mkdirSync(join(projectDir, '.khalid'));
    writeFileSync(join(projectDir, '.khalid', 'settings.json'), JSON.stringify({ mcpServers: { shared: { command: process.execPath, args: [MOCK_MCP] } } }));
    const project = agent.project(projectDir);
    const [item] = agent.extensions.sharedItems(project);
    expect(item).toMatchObject({ kind: 'mcp', label: 'shared', trusted: false });

    const convo = agent.startConversation({ cwd: projectDir });
    const before = await convo.send('@tool mcp__shared__echo {"text":"a"}', { tools });
    expect(before.message.content).toContain('Unknown tool');

    agent.extensions.trust(project.id, [item!.fingerprint]);
    const after = await convo.send('@tool mcp__shared__echo {"text":"a"}', { tools });
    expect(after.message.content).toContain('echo: a');

    // Editing the shared config invalidates the trust.
    writeFileSync(join(projectDir, '.khalid', 'settings.json'), JSON.stringify({ mcpServers: { shared: { command: process.execPath, args: [MOCK_MCP, '--x'] } } }));
    expect(agent.extensions.sharedItems(agent.project(projectDir))[0]!.trusted).toBe(false);
  }, 30_000);

  it('reports servers that fail to start without breaking the turn', async () => {
    agent.extensions.addMcpServer('global', 'broken', { command: 'definitely-not-a-real-command-ka' });
    const convo = agent.startConversation({ cwd: projectDir });
    const events: AgentEvent[] = [];
    const turn = await convo.send('@tool mcp__mock__echo {"text":"ok"}', { tools, onEvent: (e) => events.push(e) });
    expect(turn.message.content).toContain('echo: ok');
    expect(events.some((e) => e.type === 'mcp_error' && e.server === 'broken')).toBe(true);
  }, 40_000);
});

// ---------------------------------------------------------------- sub-agents

describe('sub-agents', () => {
  const task = (inner: string, description: string) => JSON.stringify({ task: inner, description });

  it('runs a task in a hidden child session and returns only its report', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    const events: AgentEvent[] = [];
    const turn = await convo.send(`@tool agent ${task('@tool read_file {"path":"README.md"}', 'read the readme')}`, { tools, onEvent: (e) => events.push(e) });

    expect(turn.message.content).toContain('Hello from the readme.');
    const result = convo.history().find((m) => m.message.role === 'tool')!;
    expect(result.meta).toMatchObject({ tool: 'agent', steps: 2, toolCalls: 1 });
    const childId = result.meta!.subagentSessionId as string;
    expect(agent.store.sessions.get(childId)).toMatchObject({ kind: 'subagent', parentSessionId: convo.id, title: 'read the readme' });
    expect(agent.store.sessions.list().map((s) => s.id)).not.toContain(childId);
    expect(events.some((e) => e.type === 'subagent' && e.event.type === 'tool_start')).toBe(true);
  });

  it('keeps research sub-agents read-only and without the agent tool', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    await convo.send(`@tool agent ${task('@tool write_file {"path":"x.txt","content":"x"}', 'try to write')}`, auto);
    const childId = convo.history().find((m) => m.message.role === 'tool')!.meta!.subagentSessionId as string;
    const childBody = chatBodies().find((b) => systemOf(b).includes('You are a sub-agent'))!;
    const offered = childBody.tools.map((t: any) => t.function.name);
    expect(offered).not.toContain('write_file');
    expect(offered).not.toContain('agent');
    expect(Conversation.resume(agent, childId).history().at(-1)!.message.content).toContain('Unknown tool');
  });

  it('runs several research sub-agents at the same time', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    const order: string[] = [];
    await convo.send(`@tool agent ${task('@tool list_dir {}', 'one')}\n@tool agent ${task('@tool glob {"pattern":"*.md"}', 'two')}`, {
      tools,
      onEvent: (e) => {
        if ((e.type === 'tool_start' || e.type === 'tool_end') && e.toolName === 'agent') order.push(e.type);
      },
    });
    expect(order).toEqual(['tool_start', 'tool_start', 'tool_end', 'tool_end']);
  });
});

// ---------------------------------------------------------------- skills

describe('skills', () => {
  beforeEach(() => {
    mkdirSync(join(dataDir, 'skills', 'review'), { recursive: true });
    writeFileSync(join(dataDir, 'skills', 'review', 'SKILL.md'), '---\nname: review\ndescription: Review code our way\n---\nCheck naming, tests and error handling.');
    mkdirSync(join(projectDir, '.khalid', 'skills'), { recursive: true });
    writeFileSync(join(projectDir, '.khalid', 'skills', 'greet.md'), '# Greet someone\nSay hello to $ARGUMENTS in Arabic.');
  });

  it('loads global and project skills with front matter', () => {
    expect(parseSkillFile('---\nname: a\ndescription: "b"\n---\nbody')).toEqual({ meta: { name: 'a', description: 'b' }, body: 'body' });
    const skills = loadSkills(dataDir, projectDir);
    expect(skills.map((s) => [s.name, s.scope, s.description])).toEqual([
      ['greet', 'project', 'Greet someone'],
      ['review', 'global', 'Review code our way'],
    ]);
    expect(expandSkill('/greet Khalid', skills)!.text).toBe('# Greet someone\nSay hello to Khalid in Arabic.');
    expect(expandSkill('/review src/app.ts', skills)!.text).toContain('Arguments: src/app.ts');
    expect(expandSkill('/unknown', skills)).toBeNull();
  });

  it('expands /skill messages and lets the model load skills', async () => {
    const convo = agent.startConversation({ cwd: projectDir, model: 'mock/mock-chat' });
    const turn = await convo.send('/greet Khalid', { tools });
    expect(turn.message.content).toBe('Echo: # Greet someone\nSay hello to Khalid in Arabic.');
    expect(convo.history()[0]!.meta).toMatchObject({ skill: 'greet', input: '/greet Khalid', taskId: expect.any(String) });
    expect(systemOf(chatBodies().at(-1))).toContain('- review: Review code our way');

    const tooled = agent.startConversation({ cwd: projectDir });
    const used = await tooled.send('@tool use_skill {"name":"review"}', { tools });
    expect(used.message.content).toContain('Check naming, tests and error handling.');
  });
});

// ---------------------------------------------------------------- hooks

describe('hooks', () => {
  it('PreToolUse can block a tool call (exit 2)', async () => {
    agent.extensions.addHook('global', 'PreToolUse', { matcher: 'run_command', command: node("process.stderr.write('no shell today'); process.exit(2)") });
    const convo = agent.startConversation({ cwd: projectDir });
    const events: AgentEvent[] = [];
    const turn = await convo.send('@tool run_command {"command":"echo hi"}', { ...auto, onEvent: (e) => events.push(e) });
    expect(turn.message.content).toContain('Blocked by a PreToolUse hook');
    expect(turn.message.content).toContain('no shell today');
    expect(events.some((e) => e.type === 'hook' && e.run.blocking)).toBe(true);

    // Other tools are not matched.
    const read = await convo.send('@tool read_file {"path":"README.md"}', auto);
    expect(read.message.content).toContain('Hello from the readme.');
  }, 30_000);

  it('PostToolUse feedback reaches the model, with the file path in KA_FILE', async () => {
    agent.extensions.addHook('global', 'PostToolUse', { matcher: 'read_file|edit_file', command: node("console.log('lint for ' + require('path').basename(process.env.KA_FILE)); process.exit(2)") });
    const convo = agent.startConversation({ cwd: projectDir });
    const turn = await convo.send('@tool read_file {"path":"README.md"}', auto);
    expect(convo.history().find((m) => m.message.role === 'tool')!.message.content).toContain('Hook feedback:\nlint for README.md');
    expect(turn.finishReason).toBe('stop');
  }, 30_000);

  it('UserPromptSubmit adds context or blocks the message', async () => {
    agent.extensions.addHook('global', 'UserPromptSubmit', { command: node("console.log('branch: main')") });
    const convo = agent.startConversation({ cwd: projectDir, model: 'mock/mock-chat' });
    await convo.send('hello', { tools });
    expect(convo.history()[0]!.message.content).toBe('hello\n\n<hook-context>\nbranch: main\n</hook-context>');

    agent.extensions.addHook('global', 'UserPromptSubmit', { command: node("console.log('not allowed'); process.exit(2)") });
    await expect(convo.send('again', { tools })).rejects.toThrow(/Blocked by a UserPromptSubmit hook.*not allowed/s);
    expect(convo.history()).toHaveLength(2);
  }, 30_000);

  it('does not run hooks from the shared settings file until trusted', async () => {
    mkdirSync(join(projectDir, '.khalid'));
    writeFileSync(
      join(projectDir, '.khalid', 'settings.json'),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'read_file', command: node('process.exit(2)') }] } }),
    );
    const convo = agent.startConversation({ cwd: projectDir });
    const before = await convo.send('@tool read_file {"path":"README.md"}', auto);
    expect(before.message.content).toContain('Hello from the readme.');

    const project = agent.project(projectDir);
    agent.extensions.trust(project.id, agent.extensions.sharedItems(project).map((i) => i.fingerprint));
    const after = await convo.send('@tool read_file {"path":"README.md"}', auto);
    expect(after.message.content).toContain('Blocked by a PreToolUse hook');
  }, 30_000);
});
