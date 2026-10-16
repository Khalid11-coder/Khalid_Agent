import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { builtinTools } from '@khalid-agent/tools';
// @ts-expect-error — plain JS dev script
import { startMockServer } from '../../../scripts/mock-openai.mjs';
import {
  Conversation,
  KhalidAgent,
  cleanTitle,
  looksLikeSecret,
  memoryPromptSection,
  sessionTree,
  type ApprovalRequest,
} from '../src/index.js';

type Mock = { url: string; requests: { body: any }[]; close(): Promise<void> };
let mock: Mock;
let agent: KhalidAgent;
let dataDir: string;
let projectDir: string;
let otherDir: string;
const tools = builtinTools();
const auto = { tools, mode: 'auto' as const };
const systemOf = (body: any) => body.messages[0].content as string;
const chatBodies = () => mock.requests.filter((r) => r.body?.messages && !systemOf(r.body).includes('short title')).map((r) => r.body);

beforeEach(async () => {
  mock = await startMockServer();
  dataDir = mkdtempSync(join(tmpdir(), 'ka-data-'));
  projectDir = mkdtempSync(join(tmpdir(), 'ka-proj-'));
  otherDir = mkdtempSync(join(tmpdir(), 'ka-other-'));
  agent = KhalidAgent.open({ dataDir });
  agent.providers.add({ name: 'mock', baseUrl: mock.url });
  await agent.providers.syncModels('mock');
  agent.providers.setDefaultModel('mock/mock-tools');
});
afterEach(async () => {
  agent.close();
  await mock.close();
  for (const d of [dataDir, projectDir, otherDir]) rmSync(d, { recursive: true, force: true });
});

describe('memory', () => {
  it('lets the agent save project memories that later sessions see', async () => {
    const first = agent.startConversation({ cwd: projectDir });
    const turn = await first.send('@tool memory_save {"content":"Use pnpm, not npm"}', auto);
    expect(turn.message.content).toMatch(/Saved memory m\d+/);

    const later = agent.startConversation({ cwd: projectDir });
    await later.send('hello', auto);
    const system = systemOf(chatBodies().at(-1));
    expect(system).toMatch(/- \[m\d+\] \(project\) Use pnpm, not npm/);
    expect(system).toContain('memory_save');

    // Another project does not see it; a global memory is seen everywhere.
    agent.store.memories.add({ projectId: null, content: 'Answer in Arabic', source: 'user' });
    const elsewhere = agent.startConversation({ cwd: otherDir });
    await elsewhere.send('hi', auto);
    const otherSystem = systemOf(chatBodies().at(-1));
    expect(otherSystem).not.toContain('Use pnpm');
    expect(otherSystem).toContain('(global) Answer in Arabic');
  });

  it('asks before saving in ask mode, and refuses secrets', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    const asked: ApprovalRequest[] = [];
    await convo.send('@tool memory_save {"content":"Deploy with make ship"}', { tools, approve: async (r) => (asked.push(r), { allow: false }) });
    expect(asked).toMatchObject([{ toolName: 'memory_save', summary: 'Deploy with make ship' }]);
    expect(convo.memories()).toHaveLength(0);

    await convo.send('@tool memory_save {"content":"api_key = sk-abcdefghijklmnopqrstu"}', auto);
    expect(convo.history().at(-2)!.message.content).toMatch(/looks like a secret/);
    expect(looksLikeSecret('The password: hunter22')).toBe(true);
    expect(looksLikeSecret('Run pnpm test before committing')).toBe(false);
  });

  it('forgets memories by id, only within the project', async () => {
    const mine = agent.store.memories.add({ projectId: agent.project(projectDir).id, content: 'old fact', source: 'agent' });
    const theirs = agent.store.memories.add({ projectId: agent.project(otherDir).id, content: 'their fact', source: 'agent' });
    const convo = agent.startConversation({ cwd: projectDir });
    await convo.send(`@tool memory_forget {"id":"m${theirs.id}"}`, auto);
    expect(agent.store.memories.get(theirs.id)).not.toBeNull();
    await convo.send(`@tool memory_forget {"id":"m${mine.id}"}`, auto);
    expect(agent.store.memories.get(mine.id)).toBeNull();
  });

  it('is not offered in plan mode or with memory: false, but is still shown', async () => {
    agent.store.memories.add({ projectId: null, content: 'Prefer small commits', source: 'user' });
    const convo = agent.startConversation({ cwd: projectDir });
    await convo.send('look around', { tools, mode: 'plan' });
    const body = chatBodies().at(-1);
    expect(body.tools.map((t: any) => t.function.name)).not.toContain('memory_save');
    expect(systemOf(body)).toContain('Prefer small commits');
    expect(memoryPromptSection([], false)).toBe('');
  });
});

describe('branching', () => {
  it('branches before a turn and shows the family tree', async () => {
    agent.providers.setTitleModel('off');
    const convo = agent.startConversation({ cwd: projectDir, model: 'mock/mock-chat' });
    await convo.send('first question', { tools });
    await convo.send('second question', { tools });
    await convo.send('third question', { tools });
    const [, second] = convo.turns();

    const branch = convo.branch(second!.seq);
    expect(branch.history().map((m) => m.message.content)).toEqual(['first question', 'Echo: first question']);
    await branch.send('a different second question', { tools });
    const whole = convo.fork();

    const tree = sessionTree(agent.store, branch.id);
    expect(tree.session.id).toBe(convo.id);
    expect(tree.children.map((c) => [c.session.id, c.branchedAfterTurn])).toEqual([
      [branch.id, 1],
      [whole.id, 3],
    ]);
    expect(tree.children[0]!.session).toMatchObject({ title: 'first question (branch)', messageCount: 4 });
    expect(convo.history()).toHaveLength(6); // the original is untouched
  });
});

describe('LLM titles', () => {
  it('replaces the heuristic title in the background after the first turn', async () => {
    const convo = agent.startConversation({ cwd: projectDir, model: 'mock/mock-chat' });
    await convo.send('مرحبا كيف أبني منصة agent احترافية؟', { tools });
    await convo.settle();
    expect(convo.session.title).toBe('مرحبا كيف أبني chat');
    expect(Conversation.resume(agent, convo.id).session.title).toBe('مرحبا كيف أبني chat');

    const titleBody = mock.requests.map((r) => r.body).find((b) => b?.messages && systemOf(b).includes('short title'));
    expect(titleBody.tools).toBeUndefined();
    expect(titleBody.messages[1].content).toContain('Assistant: Echo:');
  });

  it('uses the configured title model, keeps titles set by the user, and can be turned off', async () => {
    agent.providers.setTitleModel('mock/mock-reasoner');
    const convo = agent.startConversation({ cwd: projectDir, model: 'mock/mock-chat' });
    const turn = convo.send('build a todo app please', { tools });
    await turn;
    convo.setTitle('My own title'); // set before the background title lands
    await convo.settle();
    expect(convo.session.title).toBe('My own title');
    expect(mock.requests.some((r) => r.body?.model === 'mock-reasoner' && systemOf(r.body).includes('short title'))).toBe(true);

    expect(await convo.generateTitle()).toBe('build a todo chat');

    agent.providers.setTitleModel('off');
    const quiet = agent.startConversation({ cwd: projectDir, model: 'mock/mock-chat' });
    await quiet.send('no titles here', { tools });
    await quiet.settle();
    expect(quiet.session.title).toBe('no titles here');
  });

  it('cleans up chatty model replies', () => {
    expect(cleanTitle('"Building an Agent Platform."')).toBe('Building an Agent Platform');
    expect(cleanTitle('<think>hmm, short title</think>\n**Title: React Router Setup**')).toBe('React Router Setup');
    expect(cleanTitle('العنوان: بناء منصة وكيل ذكي.')).toBe('بناء منصة وكيل ذكي');
    expect(cleanTitle('\n\n')).toBe('');
  });
});
