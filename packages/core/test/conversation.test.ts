import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error — plain JS dev script
import { startMockServer } from '../../../scripts/mock-openai.mjs';
import { Conversation, KhalidAgent } from '../src/index.js';

type Mock = { url: string; requests: { body: any }[]; close(): Promise<void> };

let mock: Mock;
let agent: KhalidAgent;
let dataDir: string;
let projectDir: string;

beforeEach(async () => {
  mock = await startMockServer({ apiKey: 'secret-key' });
  dataDir = mkdtempSync(join(tmpdir(), 'ka-data-'));
  projectDir = mkdtempSync(join(tmpdir(), 'ka-proj-'));
  agent = KhalidAgent.open({ dataDir });
});

afterEach(async () => {
  agent.close();
  await mock.close();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

describe('ProviderService', () => {
  it('adds providers without limit, syncs models and resolves refs', async () => {
    agent.providers.add({ name: 'Mock', baseUrl: `${mock.url}/`, apiKey: 'secret-key' });
    agent.providers.add({ name: 'mock2', baseUrl: mock.url, apiKey: 'secret-key' });
    expect(agent.providers.list().map((p) => p.name)).toEqual(['mock', 'mock2']);
    expect(agent.providers.get('mock').apiKeyRef).toMatch(/^enc:v1:/);
    expect(() => agent.providers.add({ name: 'mock', baseUrl: mock.url })).toThrow(/already exists/);
    expect(() => agent.providers.add({ name: 'bad name!', baseUrl: mock.url })).toThrow(/Invalid provider name/);

    expect(await agent.providers.test('mock')).toMatchObject({ ok: true, modelCount: 5 });
    expect(await agent.providers.syncModels('mock')).toBe(5);

    expect(agent.providers.resolveModel('mock/mock-chat')).toMatchObject({ ref: 'mock/mock-chat', modelId: 'mock-chat' });
    expect(agent.providers.resolveModel('mock-chat').ref).toBe('mock/mock-chat'); // unique across providers
    await agent.providers.syncModels('mock2');
    expect(() => agent.providers.resolveModel('mock-chat')).toThrow(/several providers/);

    // Model ids with slashes (OpenRouter style) stay intact after the provider prefix.
    expect(agent.providers.resolveModel('mock2/openai/gpt-4o').modelId).toBe('openai/gpt-4o');

    agent.providers.setDefaultModel('mock2/mock-chat');
    agent.providers.update('mock2', { name: 'renamed' });
    expect(agent.providers.defaultModelRef()).toBe('renamed/mock-chat');
    agent.providers.remove('renamed');
    expect(agent.providers.defaultModelRef()).toBeNull();
  });

  it('reads keys from environment variable references', async () => {
    agent.providers.add({ name: 'envy', baseUrl: mock.url, apiKeyEnv: 'KA_TEST_MOCK_KEY' });
    delete process.env.KA_TEST_MOCK_KEY;
    expect(() => agent.providers.client(agent.providers.get('envy'))).toThrow(/KA_TEST_MOCK_KEY is not set/);
    process.env.KA_TEST_MOCK_KEY = 'secret-key';
    expect((await agent.providers.test('envy')).ok).toBe(true);
  });
});

describe('Conversation', () => {
  beforeEach(async () => {
    agent.providers.add({ name: 'mock', baseUrl: mock.url, apiKey: 'secret-key' });
    await agent.providers.syncModels('mock');
    agent.providers.setDefaultModel('mock/mock-chat');
    agent.providers.setTitleModel('off'); // exact token/cost totals below; titles have their own tests
  });

  it('streams, persists messages, usage and cost, and titles the session', async () => {
    writeFileSync(join(projectDir, 'AGENTS.md'), 'Always answer in Arabic.');
    const convo = agent.startConversation({ cwd: projectDir });
    const deltas: string[] = [];
    const turn = await convo.send('مرحبا يا خالد', { onEvent: (e) => e.type === 'text' && deltas.push(e.delta) });

    expect(deltas.join('')).toBe('Echo: مرحبا يا خالد');
    expect(turn).toMatchObject({ finishReason: 'stop', model: { ref: 'mock/mock-chat' } });
    expect(turn.cost).toBeGreaterThan(0);

    const system = mock.requests.at(-1)!.body.messages[0];
    expect(system.role).toBe('system');
    expect(system.content).toContain('Always answer in Arabic.');

    await convo.send('ثانياً');
    const resumed = Conversation.resume(agent, convo.id.slice(0, 8));
    expect(resumed.history().map((m) => m.message.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(resumed.session).toMatchObject({ title: 'مرحبا يا خالد', model: 'mock/mock-chat' });
    expect(resumed.session.promptTokens).toBeGreaterThan(0);
    expect(resumed.session.totalCost).toBeCloseTo(turn.cost! + resumed.history()[3]!.cost!);

    expect(Conversation.latest(agent, projectDir)?.id).toBe(convo.id);
  });

  it('switches models per session and keeps the choice on resume', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    convo.setModel('mock/mock-reasoner');
    const turn = await convo.send('think');
    expect(turn.message.reasoning).toBe('Thinking it through.');
    expect(Conversation.resume(agent, convo.id).model().ref).toBe('mock/mock-reasoner');
  });

  it('rolls back the user message but keeps the failed task available for recovery', async () => {
    const convo = agent.startConversation({ cwd: projectDir, model: 'mock/does-not-exist' });
    await expect(convo.send('hello')).rejects.toThrow(/not found/);
    expect(convo.history()).toHaveLength(0);
    convo.close();
    expect(agent.store.sessions.get(convo.id)).not.toBeNull();
    expect(agent.tasks.list(convo.id)[0]).toMatchObject({ status: 'failed', goal: 'hello' });
  });

  it('forks a conversation', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    await convo.send('one');
    await convo.send('two');
    const fork = convo.fork(2);
    expect(fork.history().map((m) => m.message.content)).toEqual(['one', 'Echo: one']);
    await fork.send('branch');
    expect(convo.history()).toHaveLength(4);
    expect(fork.history()).toHaveLength(4);
  });
});
