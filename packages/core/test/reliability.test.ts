import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { builtinTools } from '@khalid-agent/tools';
// @ts-expect-error — plain JS dev script
import { startMockServer } from '../../../scripts/mock-openai.mjs';
import { KhalidAgent, buildSystemPrompt, existingProjectMarkers, inferContextWindow, isUsableSummary, modelBaseName } from '../src/index.js';

/**
 * Failures seen with a weak model on Windows: compaction every few steps (unknown context size), a junk
 * "summary" that made the agent forget its task, a task list it could no longer see, replies claiming work
 * was done while steps were open, cmd.exe syntax in PowerShell, and a project created inside the real one.
 */

type Mock = { url: string; requests: { body: any }[]; close(): Promise<void> };

let mock: Mock;
let agent: KhalidAgent;
let dataDir: string;
let projectDir: string;
const tools = builtinTools();
const auto = { tools, mode: 'auto' as const };
const chatBodies = () => mock.requests.filter((r) => r.body?.messages && !String(r.body.messages[0]?.content).includes('compress conversations')).map((r) => r.body);
const todoCall = (todos: { content: string; status: string }[]) => `@tool todo_write ${JSON.stringify({ todos })}`;

beforeEach(async () => {
  mock = await startMockServer();
  dataDir = mkdtempSync(join(tmpdir(), 'ka-data-'));
  projectDir = mkdtempSync(join(tmpdir(), 'ka-proj-'));
  writeFileSync(join(projectDir, 'README.md'), '# Demo\n');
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

describe('context size of models without metadata', () => {
  it('matches models by name across provider prefixes and variants', () => {
    expect(modelBaseName('free/deepseek-v4.1-flash')).toBe('deepseek-v4.1-flash');
    expect(modelBaseName('deepseek/deepseek-v4.1-flash:batch')).toBe('deepseek-v4.1-flash');
    const known = [
      { modelId: 'deepseek/deepseek-v4.1-flash', contextWindow: 1_048_576 },
      { modelId: 'deepseek-v4.1-flash:batch', contextWindow: 524_288 },
      { modelId: 'other', contextWindow: 8000 },
    ];
    expect(inferContextWindow('free/deepseek-v4.1-flash', known)).toBe(524_288); // the smaller is the safe one
    expect(inferContextWindow('unknown-model', known)).toBeNull();
  });

  it('borrows the window from another provider instead of assuming 32k', () => {
    agent.providers.add({ name: 'gateway', baseUrl: mock.url });
    agent.providers.addModel('gateway', 'free/mock-chat'); // the gateway reports no context size
    agent.providers.addModel('gateway', 'never-seen');
    expect(agent.startConversation({ cwd: projectDir, model: 'gateway/free/mock-chat' }).contextBudget().window).toBe(32768);
    expect(agent.startConversation({ cwd: projectDir, model: 'gateway/never-seen' }).contextBudget().window).toBe(32_000);
  });
});

describe('summaries', () => {
  it('rejects replies that are not a summary', () => {
    expect(isUsableSummary('→ read_file({"path": "D:\\\\skybound_obby\\\\src\\\\WorldBuilder.lua"})')).toBe(false);
    expect(isUsableSummary('## Goal\nshort')).toBe(false);
    expect(isUsableSummary(`## Goal\n${'Build the game. '.repeat(10)}\n## Current state\n${'Two files read. '.repeat(5)}`)).toBe(true);
  });

  it('asks again once when the first reply is junk', async () => {
    const convo = agent.startConversation({ cwd: projectDir, model: 'mock/mock-chat' });
    for (const text of ['BAD-SUMMARY one', 'two', 'three']) await convo.send(`${text} ${'words '.repeat(200)}`, { tools });
    const compaction = await convo.compact();
    expect(compaction!.summary).toContain('## Goal');
  });

  it('keeps the history instead of saving a junk summary', async () => {
    const convo = agent.startConversation({ cwd: projectDir, model: 'mock/mock-chat' });
    for (const text of ['BAD-SUMMARY-ALWAYS one', 'two', 'three']) await convo.send(`${text} ${'words '.repeat(200)}`, { tools });
    await expect(convo.compact()).rejects.toThrow(/usable summary/);
    expect(convo.compactions()).toHaveLength(0);
  });
});

describe('task list', () => {
  const open = [
    { content: 'Read GameConfig.lua', status: 'completed' },
    { content: 'Read WorldBuilder.lua', status: 'in_progress' },
    { content: 'Write the report', status: 'pending' },
  ];

  it('is shown to the model in the system prompt while steps are open', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    await convo.send(todoCall(open), auto);
    const system = String(convo.buildMessages({ tools: builtinTools() })[0]!.content);
    expect(system).toContain('# Your task list');
    expect(system).toContain('- [in_progress] Read WorldBuilder.lua');
  });

  it('reminds the model once when it stops with open steps, and the turn continues', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    const result = await convo.send(todoCall(open), auto);
    const bodies = chatBodies();
    // 1: todo_write call · 2: "Done…" (stops with open steps) · 3: reminded, works on · 4: stops again → ends.
    expect(bodies).toHaveLength(4);
    const reminded = bodies[2].messages.at(-1);
    expect(reminded.role).toBe('user');
    expect(reminded.content).toContain('Automatic reminder');
    expect(reminded.content).toContain('- [pending] Write the report');
    expect(bodies[3].messages.some((m: any) => String(m.content).includes('Automatic reminder'))).toBe(true);
    expect(result.steps).toBe(4);

    // The reminder is not stored, and the reply before it is joined to the next one for later requests.
    expect(convo.history().some((m) => JSON.stringify(m.message).includes('Automatic reminder'))).toBe(false);
    const later = convo.buildMessages({ tools });
    for (let i = 1; i < later.length; i++) {
      const pair = [later[i - 1]!, later[i]!];
      expect(pair[0].role === 'assistant' && pair[1].role === 'assistant' && !pair[0].tool_calls?.length).toBe(false);
    }
  });

  it('does not remind when every step is done', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    const result = await convo.send(todoCall(open.map((t) => ({ ...t, status: 'completed' }))), auto);
    expect(result.steps).toBe(2);
    expect(String(convo.buildMessages({ tools })[0]!.content)).not.toContain('# Your task list');
  });
});

describe('prompt and project hints', () => {
  it('warns about PowerShell 5.1 syntax and claims of work not done', () => {
    const system = buildSystemPrompt({ cwd: projectDir, agentic: true, shell: 'Windows PowerShell 5.1' });
    expect(system).toContain('`&&` and `||` do not exist');
    expect(system).toContain('`cd /d`');
    expect(system).toContain('Only say that a file was created or changed after a tool call did it');
    expect(buildSystemPrompt({ cwd: projectDir, agentic: true, shell: 'bash' })).not.toContain('# Shell notes');
  });

  it('spots a location that already holds a project', () => {
    const existing = join(projectDir, 'game');
    mkdirSync(join(existing, 'src'), { recursive: true });
    writeFileSync(join(existing, 'default.project.json'), '{}');
    writeFileSync(join(existing, 'SkyboundObby.rbxlx'), '<roblox/>');
    expect(existingProjectMarkers(existing)).toEqual(['src', 'default.project.json', 'SkyboundObby.rbxlx']);
    const empty = join(projectDir, 'empty');
    mkdirSync(empty);
    expect(existingProjectMarkers(empty)).toEqual([]);
    expect(existingProjectMarkers(join(projectDir, 'missing'))).toEqual([]);
  });
});
