import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { builtinTools } from '@khalid-agent/tools';
// @ts-expect-error — plain JS dev script
import { startMockServer } from '../../../scripts/mock-openai.mjs';
import { Conversation, KhalidAgent } from '../src/index.js';

type Mock = { url: string; close(): Promise<void> };
let mock: Mock;
let agent: KhalidAgent;
let dataDir: string;
let projectDir: string;
const tools = builtinTools();
const opts = { tools, mode: 'auto' as const };
const read = (rel: string) => readFileSync(join(projectDir, rel), 'utf8');
const edit = (from: string, to: string) => `@tool edit_file ${JSON.stringify({ path: 'app.ts', old_string: from, new_string: to })}`;

beforeEach(async () => {
  mock = await startMockServer();
  dataDir = mkdtempSync(join(tmpdir(), 'ka-data-'));
  projectDir = mkdtempSync(join(tmpdir(), 'ka-proj-'));
  writeFileSync(join(projectDir, 'app.ts'), 'const v = 1;\n');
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

async function threeTurns(convo: Conversation) {
  await convo.send('@tool read_file {"path":"app.ts"}', opts);
  await convo.send(edit('v = 1', 'v = 2'), opts);
  await convo.send(`${edit('v = 2', 'v = 3')}\n@tool write_file {"path":"notes/new.md","content":"hi"}`, opts);
}

describe('checkpoints', () => {
  it('lists turns with the files each changed', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    await threeTurns(convo);
    const turns = convo.turns();
    expect(turns.map((t) => t.files.length)).toEqual([0, 1, 2]);
    expect(turns[2]!.files.some((f) => f.endsWith('new.md'))).toBe(true);
  });

  it('undoes the last turn: restores edits, deletes created files, removes the messages', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    await threeTurns(convo);
    expect(read('app.ts')).toBe('const v = 3;\n');

    const last = convo.turns().at(-1)!;
    const result = await convo.rewind(last.seq);
    expect(read('app.ts')).toBe('const v = 2;\n');
    expect(existsSync(join(projectDir, 'notes', 'new.md'))).toBe(false);
    expect(result).toMatchObject({ restored: [expect.stringContaining('app.ts')], deleted: [expect.stringContaining('new.md')] });
    expect(result.prompt).toContain('v = 3');
    expect(convo.turns()).toHaveLength(2);

    // The agent must re-read before editing again, and later turns keep working.
    const turn = await convo.send(edit('v = 2', 'v = 9'), opts);
    expect(turn.message.content).toMatch(/Read app.ts/);
  });

  it('rewinds several turns back to the original content', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    await threeTurns(convo);
    await convo.rewind(convo.turns()[1]!.seq);
    expect(read('app.ts')).toBe('const v = 1;\n');
    expect(convo.history().map((m) => m.message.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
  });

  it('can restore files only, or rewind the conversation only', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    await threeTurns(convo);
    const count = convo.history().length;

    await convo.rewind(convo.turns()[2]!.seq, { conversation: false });
    expect(read('app.ts')).toBe('const v = 2;\n');
    expect(convo.history()).toHaveLength(count);
    expect(convo.turns()[2]!.files).toEqual([]); // nothing left to undo for that turn

    await convo.rewind(convo.turns()[1]!.seq, { files: false });
    expect(read('app.ts')).toBe('const v = 2;\n');
    expect(convo.turns()).toHaveLength(1);
  });

  it('survives a restart: snapshots live in the database', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    await threeTurns(convo);
    const resumed = Conversation.resume(agent, convo.id);
    await resumed.rewind(resumed.turns()[1]!.seq);
    expect(read('app.ts')).toBe('const v = 1;\n');
  });
});
