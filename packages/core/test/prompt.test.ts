import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { builtinTools } from '@khalid-agent/tools';
import { KhalidAgent, buildSystemPrompt } from '../src/index.js';

const tempRoots: string[] = [];

function makeWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'ka-prompt-'));
  const project = join(root, 'project');
  mkdirSync(project);
  tempRoots.push(root);
  return { root, project };
}

afterEach(() => {
  while (tempRoots.length) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

describe('buildSystemPrompt', () => {
  it('defines Khalid_Agent clearly for Khalid without directive cloud or container examples', () => {
    const { project } = makeWorkspace();
    const system = buildSystemPrompt({
      cwd: project,
      projectName: 'Demo',
      agentic: true,
      shell: 'Windows PowerShell 5.1',
    });

    expect(system).toContain('You are Khalid_Agent');
    expect(system).toContain('Khalid (خالد)');
    expect(system).toContain('المساعد الذكي والوكيل البرمجي الشخصي المطوّر خصيصاً لـ خالد');
    expect(system).toContain('# Identity & behavior');
    expect(system).toContain('do not call tools for greetings, self-introductions, or general chat');
    expect(system).toContain('Only invoke tools when there is an explicit technical request');
    expect(system).toContain('# Working with tools');
    expect(system).toContain('# Shell notes (Windows PowerShell 5.1)');
    expect(system).toContain('`&&` and `||` do not exist');
    expect(system).toContain('`cd /d`');
    expect(system).toContain('Only say that a file was created or changed after a tool call did it');
    expect(system).not.toMatch(/docker|linux|aws|oracle|custom image/i);
  });

  it('keeps identity and chat-only capability guidance when tools are disabled', () => {
    const { project } = makeWorkspace();
    const system = buildSystemPrompt({
      cwd: project,
      agentic: false,
      planMode: true,
    });

    expect(system).toContain('You are Khalid_Agent');
    expect(system).toContain('المساعد الذكي والوكيل البرمجي الشخصي المطوّر خصيصاً لـ خالد');
    expect(system).toContain('chat-only turn');
    expect(system).toContain('# Plan mode');
    expect(system).not.toContain('# Working with tools');
    expect(system).not.toContain('# Shell notes');
  });

  it('sends the updated identity prompt in Conversation turns and stays tool-free on introductions', async () => {
    const { root, project } = makeWorkspace();
    const requests: any[] = [];
    const fetchMock: typeof fetch = async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: { role: 'assistant', content: 'أنا Khalid_Agent، المساعد الذكي والوكيل البرمجي الشخصي المطوّر خصيصاً لخالد.' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 12 },
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    };

    const agent = KhalidAgent.open({ dataDir: join(root, 'data'), fetch: fetchMock });
    try {
      agent.providers.add({ name: 'mock', baseUrl: 'https://mock.invalid/v1' });
      agent.providers.addModel('mock', 'model');
      agent.providers.setDefaultModel('mock/model');
      agent.providers.setTitleModel('off');

      const convo = agent.startConversation({ cwd: project });
      const result = await convo.send('عرفني بنفسك ..', {
        tools: builtinTools(),
        mode: 'ask',
        autoTitle: false,
        mcp: false,
        web: false,
        subagents: false,
      });

      expect(result.toolCalls).toBe(0);
      expect(result.steps).toBe(1);
      expect(requests).toHaveLength(1);
      const sentSystem = String(requests[0].messages[0].content);
      expect(sentSystem).toContain('You are Khalid_Agent');
      expect(sentSystem).toContain('المساعد الذكي والوكيل البرمجي الشخصي المطوّر خصيصاً لـ خالد');
      expect(sentSystem).toContain('Only run tools for an explicit technical request');
    } finally {
      await agent.dispose();
    }
  });
});
