import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { builtinTools, collapseRepeatedLines, defineTool, type Tool } from '@khalid-agent/tools';
import {
  COMPACT_THRESHOLD,
  DEFAULT_CONTEXT_WINDOW,
  KhalidAgent,
  LoopGuard,
  MAX_EFFECTIVE_CONTEXT_WINDOW,
  TaskLimitError,
  TaskReviewRequiredError,
  actionFingerprint,
  classifyShellCommandKind,
  classifyToolError,
  contextBudget,
  errorFingerprint,
  mcpToolName,
  normalizeErrorText,
  pruneVisibleMessages,
} from '../src/index.js';

let root: string;
let project: string;
let agent: KhalidAgent;
let replies: Response[];
let requests: any[];

const response = (message: unknown, reason = 'stop', usage: unknown = { prompt_tokens: 10, completion_tokens: 5 }) =>
  new Response(JSON.stringify({ choices: [{ message, finish_reason: reason }], usage }), {
    headers: { 'content-type': 'application/json' },
  });
const answer = (text = 'done') => response({ role: 'assistant', content: text });
const call = (name: string, args: unknown, id = `call-${Math.random().toString(36).slice(2, 9)}`) =>
  response(
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    },
    'tool_calls',
  );

const fetchMock: typeof fetch = async (_url, init) => {
  requests.push(JSON.parse(String(init?.body)));
  return replies.shift() ?? answer();
};

const baseOptions = () => ({
  tools: builtinTools(),
  mode: 'auto' as const,
  autoTitle: false,
  mcp: false,
  web: false,
  subagents: false,
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ka-loopguard-'));
  project = join(root, 'project');
  mkdirSync(project);
  replies = [];
  requests = [];
  agent = KhalidAgent.open({ dataDir: join(root, 'data'), fetch: fetchMock });
  agent.providers.add({ name: 'mock', baseUrl: 'https://mock.invalid/v1' });
  agent.providers.addModel('mock', 'model', { priceInput: 1, priceOutput: 2 });
  agent.providers.setDefaultModel('mock/model');
  agent.providers.setTitleModel('off');
});

afterEach(async () => {
  await agent.dispose();
  rmSync(root, { recursive: true, force: true });
});

describe('LoopGuard fingerprinting and error classification', () => {
  it('normalizes tool inputs so equivalent calls share one fingerprint', () => {
    expect(actionFingerprint('read_file', { path: './src\\app.ts' })).toBe(
      actionFingerprint('read_file', { path: 'src/app.ts', offset: 1, limit: 2000 }),
    );
    expect(actionFingerprint('run_command', { command: '  npm   test  ', cwd: '.' })).toBe(
      actionFingerprint('run_command', { command: 'npm test' }),
    );
    expect(actionFingerprint('read_file', { path: 'src/app.ts', offset: 1, limit: 50 })).not.toBe(
      actionFingerprint('read_file', { path: 'src/app.ts', offset: 51, limit: 50 }),
    );
  });

  it('normalizes dynamic timestamps, durations, ports and temp paths in error outputs', () => {
    const out1 =
      'FAIL src/tasks.test.ts\nAssertionError: expected 0 to be 1\nServer at 127.0.0.1:54123\nDuration 412ms at 2026-11-02T00:17:06.123Z in C:\\Temp\\ka-tools-AbCdEf';
    const out2 =
      'FAIL src/tasks.test.ts\nAssertionError: expected 0 to be 1\nServer at 127.0.0.1:61999\nDuration 1.25s at 2026-11-02T00:19:55.999Z in C:\\Temp\\ka-tools-XyZ123';
    expect(normalizeErrorText(out1)).toBe(normalizeErrorText(out2));
    expect(errorFingerprint('run_command', out1)).toBe(errorFingerprint('run_command', out2));
  });

  it('classifies invalid actions, timeouts and execution failures accurately', () => {
    expect(classifyToolError('old_string and new_string are identical — nothing to change.')).toBe('invalid_action');
    expect(classifyToolError('old_string was not found in app.ts.')).toBe('invalid_action');
    expect(classifyToolError('Read app.ts with read_file before changing it.')).toBe('invalid_action');
    expect(classifyToolError('Timed out after 120000ms', { timedOut: true })).toBe('timeout');
    expect(classifyToolError('FAIL test\nExit code: 1')).toBe('execution_failure');
  });
});

describe('LoopGuard pre-execution blocking and workspace state tracking', () => {
  it('blocks repeating an identical failing command when no files changed, then allows it after a file edit', async () => {
    writeFileSync(join(project, 'app.ts'), 'export const v = 1;\n');
    let executions = 0;
    const testCmd: Tool<{ command: string }> = defineTool({
      name: 'run_command',
      description: 'Run command',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      risk: 'execute',
      summary: (i) => i.command,
      async run() {
        executions++;
        const content = readFileSync(join(project, 'app.ts'), 'utf8');
        if (content.includes('v = 2')) return { output: 'PASS all tests\nExit code: 0', isError: false };
        return { output: 'FAIL expected v to be 2\nExit code: 1', isError: true };
      },
    });

    const tools = [...builtinTools().filter((t) => t.name !== 'run_command'), testCmd];
    replies.push(
      call('run_command', { command: 'npm test' }), // 1: executes & fails
      call('run_command', { command: 'npm test' }), // 2: blocked pre-execution (no file changed!)
      call('read_file', { path: 'app.ts' }), // 3: reads file
      call('edit_file', { path: 'app.ts', old_string: 'v = 1', new_string: 'v = 2' }), // 4: edits file (advances state)
      call('run_command', { command: 'npm test' }), // 5: allowed again & passes!
      answer('All tests pass now.'),
    );

    const convo = agent.startConversation({ cwd: project });
    const result = await convo.send('run tests and fix', { ...baseOptions(), tools });

    expect(result.finishReason).toBe('stop');
    expect(executions).toBe(2); // step 2 was blocked without executing!
    const toolMessages = convo.history().filter((m) => m.message.role === 'tool');
    expect(toolMessages[1]!.message.content).toContain('[LoopGuard] Blocked repeated command');
    expect(toolMessages[4]!.message.content).toContain('PASS all tests');
  });

  it('blocks edit_file when old_string and new_string are identical and skips redundant read_file calls', async () => {
    writeFileSync(join(project, 'app.ts'), 'export const v = 1;\n');
    replies.push(
      call('read_file', { path: 'app.ts' }),
      call('read_file', { path: 'app.ts' }), // redundant identical read at same state
      call('edit_file', { path: 'app.ts', old_string: 'v = 1', new_string: 'v = 1' }), // identical old/new
      answer('stopped'),
    );

    const convo = agent.startConversation({ cwd: project });
    await convo.send('check file', baseOptions());

    const toolMessages = convo.history().filter((m) => m.message.role === 'tool');
    expect(toolMessages[0]!.meta?.isError).toBe(false);
    expect(toolMessages[1]!.message.content).toContain('[LoopGuard] Skipped redundant read_file');
    expect(toolMessages[1]!.meta?.loopGuardBlocked).toBe(true);
    expect(toolMessages[2]!.message.content).toContain('[LoopGuard] Blocked invalid edit_file: old_string and new_string are identical');
    expect(toolMessages[2]!.meta?.loopGuardBlocked).toBe(true);
  });

  it('flags no-op write_file calls (+0 -0 lines) and blocks repeating them', async () => {
    writeFileSync(join(project, 'app.ts'), 'export const v = 1;\n');
    replies.push(
      call('read_file', { path: 'app.ts' }),
      call('write_file', { path: 'app.ts', content: 'export const v = 1;\n' }), // 0 changes
      call('write_file', { path: 'app.ts', content: 'export const v = 1;\n' }), // blocked repeat
      answer('done'),
    );

    const convo = agent.startConversation({ cwd: project });
    await convo.send('overwrite file', baseOptions());

    const toolMessages = convo.history().filter((m) => m.message.role === 'tool');
    expect(toolMessages[1]!.message.content).toContain('[LoopGuard Notice] This write_file call made 0 changes');
    expect(toolMessages[1]!.meta?.noOpWrite).toBe(true);
    expect(toolMessages[2]!.message.content).toContain('[LoopGuard] Blocked redundant write_file');
    expect(toolMessages[2]!.meta?.loopGuardBlocked).toBe(true);
  });
});

describe('LoopGuard file oscillation, forced replan, and graceful termination', () => {
  it('detects file edit ping-pong oscillation (A -> B -> A) and injects a replan warning', async () => {
    writeFileSync(join(project, 'app.ts'), 'export const v = 1;\n');
    replies.push(
      call('read_file', { path: 'app.ts' }),
      call('edit_file', { path: 'app.ts', old_string: 'v = 1', new_string: 'v = 2' }),
      call('edit_file', { path: 'app.ts', old_string: 'v = 2', new_string: 'v = 1' }), // reverted back to initial hash!
      answer('stopped after oscillation warning'),
    );

    const convo = agent.startConversation({ cwd: project });
    await convo.send('edit app', baseOptions());

    const toolMessages = convo.history().filter((m) => m.message.role === 'tool');
    expect(toolMessages[2]!.message.content).toContain('[LoopGuard Warning: File Oscillation Detected]');
    expect(toolMessages[2]!.message.content).toContain('[LoopGuard: REPLAN REQUIRED]');
    expect(toolMessages[2]!.meta?.fileOscillation).toBe(true);
    expect(requests.at(-1)!.messages[0].content).toContain('# LoopGuard: Replan Required');
  });

  it('injects a Forced Replan directive when the same test error repeats across edits, and clears it once fixed', async () => {
    writeFileSync(join(project, 'app.ts'), 'export const v = 1;\n');
    let testRuns = 0;
    const testCmd: Tool<{ command: string }> = defineTool({
      name: 'run_command',
      description: 'Run command',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      risk: 'execute',
      summary: (i) => i.command,
      async run() {
        testRuns++;
        const content = readFileSync(join(project, 'app.ts'), 'utf8');
        if (content.includes('v = 3')) return { output: 'PASS 1 test in 120ms\nExit code: 0', isError: false };
        return { output: `FAIL src/app.test.ts > expected 3\nDuration ${100 + testRuns * 15}ms\nExit code: 1`, isError: true };
      },
    });
    const tools = [...builtinTools().filter((t) => t.name !== 'run_command'), testCmd];

    replies.push(
      call('read_file', { path: 'app.ts' }),
      call('run_command', { command: 'npm test' }), // Fail #1
      call('edit_file', { path: 'app.ts', old_string: 'v = 1', new_string: 'v = 2' }), // Wrong fix
      call('run_command', { command: 'npm test' }), // Fail #2 with same error -> triggers REPLAN REQUIRED
      call('edit_file', { path: 'app.ts', old_string: 'v = 2', new_string: 'v = 3' }), // Correct fix after replan!
      call('run_command', { command: 'npm test' }), // Pass!
      answer('Fixed after replanning.'),
    );

    const convo = agent.startConversation({ cwd: project });
    const result = await convo.send('fix tests', { ...baseOptions(), tools });

    expect(result.finishReason).toBe('stop');
    const toolMessages = convo.history().filter((m) => m.message.role === 'tool');
    // 2nd test run output should have triggered replan
    expect(toolMessages[3]!.message.content).toContain('[LoopGuard: REPLAN REQUIRED]');
    // Final request after the test passed should no longer have Replan Required in system prompt
    expect(requests.at(-1)!.messages[0].content).not.toContain('# LoopGuard: Replan Required');
    expect(agent.tasks.list(convo.id)[0]?.status).toBe('completed');
  });

  it('gracefully terminates a stuck loop well before maxSteps=50 and marks the task as limit_reached', async () => {
    let shellRuns = 0;
    const alwaysFailCmd: Tool<{ command: string }> = defineTool({
      name: 'run_command',
      description: 'Run command',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      risk: 'execute',
      summary: (i) => i.command,
      async run() {
        shellRuns++;
        return { output: 'FAIL: syntax error in app.ts\nExit code: 1', isError: true };
      },
    });
    const tools = [...builtinTools().filter((t) => t.name !== 'run_command'), alwaysFailCmd];

    // Queue 25 identical failing tool calls to simulate a model stuck in an infinite retry loop
    for (let i = 0; i < 25; i++) {
      replies.push(call('run_command', { command: 'npm test' }, `stuck-${i}`));
    }

    const convo = agent.startConversation({ cwd: project });
    const result = await convo.send('run tests forever', { ...baseOptions(), tools, maxSteps: 50 });

    // Should stop at step 6 (5 no-progress steps + 1 synthesis step), not 50!
    expect(result.steps).toBeLessThanOrEqual(6);
    expect(result.finishReason).toBe('loop_detected');
    // Only the very first call actually ran the shell command; repeats were blocked pre-execution!
    expect(shellRuns).toBe(1);
    expect(result.message.content).toContain('LoopGuard');
    // Stored history must remain valid with no dangling tool_calls on the final assistant message
    const lastStored = convo.history().at(-1)!;
    expect(lastStored.message.role).toBe('assistant');
    expect(lastStored.message.tool_calls).toBeUndefined();

    const task = agent.tasks.list(convo.id)[0]!;
    expect(task.status).toBe('limit_reached');
    expect(task.error).toMatch(/No forward progress|blocked|failed/i);
  });

  it('does not force the model back into the loop with openTasksReminder when stopping on an unresolved failure', async () => {
    const failCmd: Tool<{ command: string }> = defineTool({
      name: 'run_command',
      description: 'Run command',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      risk: 'execute',
      summary: (i) => i.command,
      async run() {
        return { output: 'Error: missing native dependency\nExit code: 1', isError: true };
      },
    });
    const tools = [...builtinTools().filter((t) => t.name !== 'run_command'), failCmd];

    replies.push(
      call('todo_write', { todos: [{ content: 'Run test suite', status: 'in_progress' }] }),
      call('run_command', { command: 'npm test' }),
      answer('Tests failed due to a missing native dependency. Please install it first.'),
    );

    const convo = agent.startConversation({ cwd: project });
    const result = await convo.send('run suite', { ...baseOptions(), tools });

    // Model stopped at step 3 to report the error; openTasksReminder must NOT have forced step 4
    expect(result.steps).toBe(3);
    expect(result.finishReason).toBe('stop');
    expect(requests.some((r) => JSON.stringify(r.messages).includes('Automatic reminder'))).toBe(false);
  });
});

describe('Phase 2 (P1) — Context Pruning, Skill Deduplication & Effective Context Budget', () => {
  it('collapses runs of more than 3 identical lines in shell output while keeping distinct lines intact', () => {
    const noisy = [
      'Starting test runner...',
      'Warning: deprecated API used',
      'Warning: deprecated API used',
      'Warning: deprecated API used',
      'Warning: deprecated API used',
      'Warning: deprecated API used',
      'FAIL src/app.test.ts',
    ].join('\n');
    const cleaned = collapseRepeatedLines(noisy);
    expect(cleaned).toContain('Starting test runner...');
    expect(cleaned).toContain('FAIL src/app.test.ts');
    expect(cleaned).toContain('… [identical line repeated 3 more times] …');
    expect(cleaned.split('Warning: deprecated API used').length - 1).toBe(2);
  });

  it('caps contextBudget trigger for huge-window models (e.g. 1M tokens) while preserving reported window', () => {
    const defaultBudget = contextBudget(null);
    expect(defaultBudget.window).toBe(DEFAULT_CONTEXT_WINDOW);

    const hugeBudget = contextBudget({
      id: 'qwen-coder',
      providerId: 'mock',
      contextWindow: 1_000_000,
      maxOutputTokens: 16_384,
      supportsTools: true,
      supportsVision: false,
      supportsReasoning: false,
      priceInput: 1,
      priceOutput: 2,
    } as any);
    expect(hugeBudget.window).toBe(1_000_000);
    // Effective window is capped at 80,000; usable = 80,000 - 16,384 = 63,616; trigger = floor(63,616 * 0.8) = 50,892
    expect(hugeBudget.trigger).toBeLessThanOrEqual(Math.floor(MAX_EFFECTIVE_CONTEXT_WINDOW * COMPACT_THRESHOLD));
    expect(hugeBudget.trigger).toBe(Math.floor((MAX_EFFECTIVE_CONTEXT_WINDOW - 16_384) * COMPACT_THRESHOLD));
  });

  it('ephemerally prunes superseded read_file outputs in LLM requests while keeping SQLite history untouched', async () => {
    const bigContentV1 = Array.from({ length: 60 }, (_, i) => `const line${i} = "version_1_payload_${i}";`).join('\n');
    writeFileSync(join(project, 'data.ts'), bigContentV1, 'utf8');

    replies.push(
      call('read_file', { path: 'data.ts' }, 'read-1'),
      call('edit_file', {
        path: 'data.ts',
        old_string: 'const line0 = "version_1_payload_0";',
        new_string: 'const line0 = "version_2_payload_0";',
      }, 'edit-1'),
      call('read_file', { path: 'data.ts' }, 'read-2'),
      answer('updated and verified'),
    );

    const convo = agent.startConversation({ cwd: project });
    await convo.send('update data.ts and re-read it', baseOptions());

    // In the final LLM request (after read-2), read-1's tool message should be pruned, while read-2 is full
    const finalRequestMessages = requests.at(-1)!.messages as Array<{ role: string; tool_call_id?: string; content: string }>;
    const read1InPrompt = finalRequestMessages.find((m) => m.role === 'tool' && m.tool_call_id === 'read-1')!;
    const read2InPrompt = finalRequestMessages.find((m) => m.role === 'tool' && m.tool_call_id === 'read-2')!;

    expect(read1InPrompt.content).toContain('stale read_file(data.ts) output superseded by a later read or edit');
    expect(read1InPrompt.content).not.toContain('version_1_payload_30');
    expect(read2InPrompt.content).toContain('version_2_payload_0');
    expect(read2InPrompt.content).toContain('version_1_payload_30');

    // Meanwhile, SQLite stored history must still have the full unpruned read-1 output for UI/export
    const storedRead1 = convo.history().find((m) => m.message.role === 'tool' && m.message.tool_call_id === 'read-1')!;
    expect(storedRead1.message.content).toContain('version_1_payload_0');
    expect(storedRead1.message.content).toContain('version_1_payload_30');
  });

  it('prunes earlier duplicate command error outputs and trims old bulky tool outputs outside the recent window', () => {
    const longStackTrace =
      'FAIL src/tasks.test.ts\nAssertionError: expected false to be true\n' +
      Array.from({ length: 40 }, (_, i) => `    at Object.test (src/tasks.test.ts:${i + 10}:5)`).join('\n') +
      '\nExit code: 1';
    const bigOldOutput = 'OLD_TOOL_HEADER\n' + 'x'.repeat(4_000) + '\nOLD_TOOL_FOOTER';

    const messages: any[] = [
      {
        id: '1', sessionId: 's', seq: 1, createdAt: '',
        message: { role: 'tool', tool_call_id: 'c1', content: longStackTrace },
        meta: { tool: 'run_command', summary: 'npm test', isError: true },
      },
      {
        id: '2', sessionId: 's', seq: 2, createdAt: '',
        message: { role: 'tool', tool_call_id: 'c2', content: bigOldOutput },
        meta: { tool: 'search_files', summary: 'todo', isError: false },
      },
      // 6 more recent tool results so c2 falls outside RECENT_FULL_TOOL_RESULTS (6)
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `r${i}`, sessionId: 's', seq: i + 3, createdAt: '',
        message: { role: 'tool', tool_call_id: `cr${i}`, content: `recent output ${i}` },
        meta: { tool: 'list_dir', summary: '.', isError: false },
      })),
      {
        id: '9', sessionId: 's', seq: 9, createdAt: '',
        message: { role: 'tool', tool_call_id: 'c9', content: longStackTrace },
        meta: { tool: 'run_command', summary: 'npm test -- --run', isError: true },
      },
    ];

    const pruned = pruneVisibleMessages(messages);
    // Earlier duplicate failure (c1) is replaced with a concise reference to the newer failure
    expect((pruned[0] as any).content).toContain('duplicate run_command error output repeated in a later step');
    // Latest failure (c9) is preserved in full
    expect((pruned[7] as any).content).toBe(longStackTrace);
    // Old bulky tool output (c2, outside last 6 tool results) is head/tail trimmed
    expect((pruned[1] as any).content).toContain('OLD_TOOL_HEADER');
    expect((pruned[1] as any).content).toContain('OLD_TOOL_FOOTER');
    expect((pruned[1] as any).content).toContain('older search_files output pruned from context');
    expect((pruned[1] as any).content.length).toBeLessThan(2_000);
  });

  it('blocks duplicate use_skill calls across steps and turns within the active context window', async () => {
    const skillsDir = join(project, '.khalid', 'skills', 'testing');
    mkdirSync(skillsDir, { recursive: true });
    const skillBody = '# Testing Skill\n\nAlways run targeted unit tests first.\n' + 'Rule detail line.\n'.repeat(50);
    writeFileSync(join(skillsDir, 'SKILL.md'), `---\nname: testing\ndescription: Testing guidelines\n---\n${skillBody}`, 'utf8');

    replies.push(
      call('use_skill', { name: 'testing' }, 'sk-1'),
      call('use_skill', { name: 'testing' }, 'sk-2'),
      answer('loaded skill once'),
    );

    const convo = agent.startConversation({ cwd: project });
    await convo.send('run with testing skill', baseOptions());

    const toolMsgs = convo.history().filter((m) => m.message.role === 'tool');
    expect(toolMsgs).toHaveLength(2);
    expect(toolMsgs[0]!.meta?.isError).toBe(false);
    expect(toolMsgs[0]!.message.content).toContain('# Skill: testing');

    // Second call in the same turn is blocked pre-execution without re-injecting the skill body
    expect(toolMsgs[1]!.meta?.isError).toBe(true);
    expect(toolMsgs[1]!.meta?.loopGuardBlocked).toBe(true);
    expect(toolMsgs[1]!.message.content).toContain('Skipped redundant use_skill("testing")');
    expect(toolMsgs[1]!.message.content).not.toContain('Rule detail line.');

    // Even in a subsequent turn (before compaction), calling use_skill('testing') again is blocked
    replies.push(
      call('use_skill', { name: 'testing' }, 'sk-3'),
      answer('still in context'),
    );
    await convo.send('do another step', baseOptions());
    const lastToolMsg = convo.history().filter((m) => m.message.role === 'tool').at(-1)!;
    expect(lastToolMsg.meta?.loopGuardBlocked).toBe(true);
    expect(lastToolMsg.message.content).toContain('Skipped redundant use_skill("testing")');
  });
});

describe('Phase 3 (P2) — Tool Upgrades (todo blocked, edit_file snippet, command cwd) & Failure Ledger', () => {
  it('allows todo_write steps to be marked "blocked" and finishes cleanly without triggering openTasksReminder', async () => {
    replies.push(
      call('todo_write', {
        todos: [
          { content: 'Implement application logic', status: 'completed' },
          { content: 'Launch interactive GUI window test', status: 'in_progress' },
        ],
      }),
      call('todo_write', {
        todos: [
          { content: 'Implement application logic', status: 'completed' },
          { content: 'Launch interactive GUI window test', status: 'blocked' },
        ],
      }),
      answer('Application is complete; GUI window launch is marked blocked in headless mode.'),
    );

    const convo = agent.startConversation({ cwd: project });
    const result = await convo.send('build and test GUI app', baseOptions());

    expect(result.steps).toBe(3);
    expect(result.finishReason).toBe('stop');
    expect(convo.todos).toEqual([
      { content: 'Implement application logic', status: 'completed' },
      { content: 'Launch interactive GUI window test', status: 'blocked' },
    ]);
    // openTasksReminder must NOT have fired because all steps are either completed or blocked
    expect(requests.some((r) => JSON.stringify(r.messages).includes('Automatic reminder'))).toBe(false);
  });

  it('returns numbered surrounding context lines in edit_file output so the model sees its edit immediately', async () => {
    const initial = [
      'function one() {',
      '  return 1;',
      '}',
      'function two() {',
      '  return 2;',
      '}',
    ].join('\n');
    writeFileSync(join(project, 'math.ts'), initial, 'utf8');

    replies.push(
      call('read_file', { path: 'math.ts' }),
      call('edit_file', { path: 'math.ts', old_string: '  return 2;', new_string: '  return 22;' }),
      answer('updated'),
    );

    const convo = agent.startConversation({ cwd: project });
    await convo.send('edit math.ts', baseOptions());

    const editToolMsg = convo.history().filter((m) => m.message.role === 'tool')[1]!;
    expect(editToolMsg.message.content).toContain('Edited math.ts: 1 replacement (+1 −1 lines)');
    expect(editToolMsg.message.content).toContain('Updated lines (1-6):');
    expect(editToolMsg.message.content).toContain('     5\t  return 22;');
  });

  it('supports optional cwd inside the project for run_command and rejects cwd outside the project', async () => {
    const subApp = join(project, 'tasks-app');
    mkdirSync(subApp, { recursive: true });
    writeFileSync(join(subApp, 'marker.txt'), 'inside-subapp', 'utf8');

    replies.push(
      call('run_command', { command: 'node -e "console.log(process.cwd())"', cwd: 'tasks-app' }, 'cmd-sub'),
      call('run_command', { command: 'echo escape', cwd: '../outside' }, 'cmd-escape'),
      answer('done'),
    );

    const convo = agent.startConversation({ cwd: project });
    await convo.send('check subapp cwd', baseOptions());

    const toolMsgs = convo.history().filter((m) => m.message.role === 'tool');
    expect(toolMsgs[0]!.meta?.isError).toBe(false);
    expect(toolMsgs[0]!.message.content).toContain('tasks-app');
    expect(toolMsgs[1]!.meta?.isError).toBe(true);
    expect(toolMsgs[1]!.message.content).toMatch(/outside the project/i);
  });

  it('prunes superseded inspect_process outputs and bulky historical reasoning_content on older assistant messages', () => {
    const hugeReasoning = 'Thinking step by step... '.repeat(80); // > 1,000 chars
    const bigProcOutput1 = JSON.stringify({ id: 'p1', running: true, output: 'log line 1\n'.repeat(40) });
    const bigProcOutput2 = JSON.stringify({ id: 'p1', running: false, output: 'log line 1\n'.repeat(40) + 'Server ready\n' });

    const messages: any[] = [
      {
        id: '1', sessionId: 's', seq: 1, createdAt: '',
        message: {
          role: 'assistant',
          content: null,
          reasoning: hugeReasoning,
          providerState: { scope: 's1', fields: { reasoning_content: hugeReasoning, extra_content: { keep: true } } },
          tool_calls: [{ id: 'ip1', type: 'function', function: { name: 'inspect_process', arguments: '{"id":"p1"}' } }],
        },
        meta: null,
      },
      {
        id: '2', sessionId: 's', seq: 2, createdAt: '',
        message: { role: 'tool', tool_call_id: 'ip1', content: bigProcOutput1 },
        meta: { tool: 'inspect_process', summary: 'Inspect process p1', isError: false },
      },
      {
        id: '3', sessionId: 's', seq: 3, createdAt: '',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'ip2', type: 'function', function: { name: 'inspect_process', arguments: '{"id":"p1"}' } }],
        },
        meta: null,
      },
      {
        id: '4', sessionId: 's', seq: 4, createdAt: '',
        message: { role: 'tool', tool_call_id: 'ip2', content: bigProcOutput2 },
        meta: { tool: 'inspect_process', summary: 'Inspect process p1', isError: false },
      },
      {
        id: '5', sessionId: 's', seq: 5, createdAt: '',
        message: {
          role: 'assistant',
          content: 'Final check',
          reasoning: hugeReasoning,
          providerState: { scope: 's1', fields: { reasoning_content: hugeReasoning } },
        },
        meta: null,
      },
    ];

    const pruned = pruneVisibleMessages(messages);
    // Oldest assistant message (index 0, outside last 2 assistant messages) has bulky reasoning_content stripped
    expect((pruned[0] as any).reasoning).toBeUndefined();
    expect((pruned[0] as any).providerState.fields.reasoning_content).toBeUndefined();
    expect((pruned[0] as any).providerState.fields.extra_content).toEqual({ keep: true });
    // Most recent assistant message (index 4) keeps its reasoning_content intact
    expect((pruned[4] as any).providerState.fields.reasoning_content).toBe(hugeReasoning);
    // Earlier inspect_process (index 1) is pruned, while latest inspect_process (index 3) is kept in full
    expect((pruned[1] as any).content).toContain('stale inspect_process output superseded by a later inspection');
    expect((pruned[3] as any).content).toBe(bigProcOutput2);
  });

  it('keeps providerState.reasoning_content on all tool-call steps of an active turn while pruning prior turns', () => {
    const hugeReasoning = 'Reasoning detail block '.repeat(60); // > 1,000 chars
    const asstTool = (id: string, callId: string) => ({
      id,
      sessionId: 's',
      seq: Number(id),
      createdAt: '',
      message: {
        role: 'assistant',
        content: null,
        reasoning: hugeReasoning,
        providerState: { scope: 's1', fields: { reasoning_content: hugeReasoning } },
        tool_calls: [{ id: callId, type: 'function', function: { name: 'list_dir', arguments: '{}' } }],
      },
      meta: null,
    });
    const toolRes = (id: string, callId: string) => ({
      id,
      sessionId: 's',
      seq: Number(id),
      createdAt: '',
      message: { role: 'tool', tool_call_id: callId, content: 'ok' },
      meta: { tool: 'list_dir', summary: '.', isError: false },
    });

    const messages: any[] = [
      { id: '1', sessionId: 's', seq: 1, createdAt: '', message: { role: 'user', content: 'turn 1' }, meta: null },
      asstTool('2', 'c1'),
      toolRes('3', 'c1'),
      { id: '4', sessionId: 's', seq: 4, createdAt: '', message: { role: 'assistant', content: 'turn 1 done', reasoning: hugeReasoning, providerState: { scope: 's1', fields: { reasoning_content: hugeReasoning } } }, meta: null },
      { id: '5', sessionId: 's', seq: 5, createdAt: '', message: { role: 'user', content: 'turn 2' }, meta: null },
      asstTool('6', 'c2'),
      toolRes('7', 'c2'),
      asstTool('8', 'c3'),
      toolRes('9', 'c3'),
      asstTool('10', 'c4'),
      toolRes('11', 'c4'),
    ];

    const pruned = pruneVisibleMessages(messages);
    // Turn 1 messages (indices 1, 3) can safely drop reasoning_content & display reasoning
    expect((pruned[1] as any).providerState.fields.reasoning_content).toBeUndefined();
    expect((pruned[3] as any).providerState.fields.reasoning_content).toBeUndefined();
    // All 3 assistant tool_calls steps inside active turn 2 (indices 5, 7, 9) MUST retain wire reasoning_content
    expect((pruned[5] as any).providerState.fields.reasoning_content).toBe(hugeReasoning);
    expect((pruned[7] as any).providerState.fields.reasoning_content).toBe(hugeReasoning);
    expect((pruned[9] as any).providerState.fields.reasoning_content).toBe(hugeReasoning);
    // Display-only field is still pruned on older active step (index 5)
    expect((pruned[5] as any).reasoning).toBeUndefined();
  });

  it('classifies trivial, diagnostic, and substantive shell commands conservatively', () => {
    expect(classifyShellCommandKind('pwd')).toBe('trivial');
    expect(classifyShellCommandKind('cd sub && echo ok')).toBe('trivial');
    expect(classifyShellCommandKind('Write-Output "done"')).toBe('trivial');
    expect(classifyShellCommandKind('git status')).toBe('diagnostic');
    expect(classifyShellCommandKind('git -C sub diff 2>&1')).toBe('diagnostic');
    expect(classifyShellCommandKind('cat app.ts | head -n 10')).toBe('diagnostic');
    expect(classifyShellCommandKind('echo hi > out.txt')).toBe('substantive');
    expect(classifyShellCommandKind('find . -name "*.tmp" -delete')).toBe('substantive');
    expect(classifyShellCommandKind('npm run lint')).toBe('substantive');
    expect(classifyShellCommandKind('npm test')).toBe('substantive');
  });

  it('does not let trivial/diagnostic commands unlock failing commands or bypass no-progress termination', async () => {
    let npmTestRuns = 0;
    const cmdTool: Tool<{ command: string }> = defineTool({
      name: 'run_command',
      description: 'Run command',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      risk: 'execute',
      summary: (i) => i.command,
      async run(input) {
        if (input.command === 'npm test') {
          npmTestRuns++;
          return { output: 'FAIL expected 1 to be 2\nExit code: 1', isError: true };
        }
        return { output: 'ok\nExit code: 0', isError: false };
      },
    });
    const tools = [...builtinTools().filter((t) => t.name !== 'run_command'), cmdTool];

    replies.push(
      call('run_command', { command: 'npm test' }, 't1'), // fail #1 (noProgress = 1)
      call('run_command', { command: 'pwd' }, 'p1'), // trivial -> no progress (2)
      call('run_command', { command: 'npm test' }, 't2'), // MUST still be blocked! (3)
      call('run_command', { command: 'echo ok' }, 'e1'), // trivial -> no progress (4)
      call('run_command', { command: 'npm test' }, 't3'), // blocked & hits no-progress termination (5)
      answer('Stopped cleanly.'),
    );

    const convo = agent.startConversation({ cwd: project });
    const result = await convo.send('run tests', { ...baseOptions(), tools, maxSteps: 20 });

    expect(npmTestRuns).toBe(1);
    expect(result.finishReason).toBe('loop_detected');
    const toolMsgs = convo.history().filter((m) => m.message.role === 'tool');
    expect(toolMsgs[2]!.meta?.loopGuardBlocked).toBe(true);
    expect(toolMsgs[2]!.message.content).toContain('Blocked repeated command');
  });

  it('does not clear failing test state or Replan Required when an unrelated check passes', async () => {
    writeFileSync(join(project, 'app.ts'), 'export const v = 1;\n');
    const cmdTool: Tool<{ command: string }> = defineTool({
      name: 'run_command',
      description: 'Run command',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      risk: 'execute',
      summary: (i) => i.command,
      async run(input) {
        if (input.command === 'npm run lint') return { output: 'lint ok\nExit code: 0', isError: false };
        if (input.command === 'npm test') {
          const content = readFileSync(join(project, 'app.ts'), 'utf8');
          if (content.includes('v = 2')) return { output: 'PASS 1 test\nExit code: 0', isError: false };
          return { output: 'FAIL expected v=2\nExit code: 1', isError: true };
        }
        return { output: 'ok\nExit code: 0', isError: false };
      },
    });
    const tools = [...builtinTools().filter((t) => t.name !== 'run_command'), cmdTool];

    replies.push(
      call('read_file', { path: 'app.ts' }, 'r1'),
      call('run_command', { command: 'npm test' }, 't1'), // fail #1
      call('edit_file', { path: 'app.ts', old_string: 'v = 1', new_string: 'v = 1 /* retry */' }, 'ed1'),
      call('run_command', { command: 'npm test' }, 't2'), // fail #2 (same error) -> triggers REPLAN REQUIRED
      call('run_command', { command: 'npm run lint' }, 'lint1'), // unrelated passing check MUST NOT clear npm test failure
      call('edit_file', { path: 'app.ts', old_string: 'v = 1 /* retry */', new_string: 'v = 2' }, 'ed2'),
      call('run_command', { command: 'npm test' }, 't3'), // npm test itself passes -> clears Replan Required
      answer('All resolved.'),
    );

    const convo = agent.startConversation({ cwd: project });
    const result = await convo.send('fix and test', { ...baseOptions(), tools });

    expect(result.finishReason).toBe('stop');
    // Request right after `npm run lint` (before npm test passed) MUST STILL carry Replan Required!
    const requestAfterLint = requests[5]!;
    expect(requestAfterLint.messages[0].content).toContain('# LoopGuard: Replan Required');
    // Final request after `npm test` passed clears Replan Required
    expect(requests.at(-1)!.messages[0].content).not.toContain('# LoopGuard: Replan Required');
  });

  it('keeps concurrent duplicate read batches deterministic without poisoning inFlight or action state', async () => {
    writeFileSync(join(project, 'app.ts'), 'export const ok = true;\n');
    const tools = builtinTools();

    replies.push(
      response(
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'dup-1', type: 'function', function: { name: 'read_file', arguments: '{"path":"app.ts"}' } },
            { id: 'dup-2', type: 'function', function: { name: 'read_file', arguments: '{"path":"app.ts"}' } },
          ],
        },
        'tool_calls',
      ),
      call('read_file', { path: 'app.ts' }, 'dup-3'),
      answer('done'),
    );

    const convo = agent.startConversation({ cwd: project });
    await convo.send('read concurrently', { ...baseOptions(), tools });

    const toolMsgs = convo.history().filter((m) => m.message.role === 'tool');
    expect(toolMsgs[0]!.meta?.isError).toBe(false);
    expect(toolMsgs[1]!.meta?.loopGuardBlocked).toBe(true);
    expect(toolMsgs[1]!.message.content).toContain('Blocked duplicate concurrent call');
    // Next step must treat prior read as SUCCEEDED ('Skipped redundant read_file'), never 'already failed'
    expect(toolMsgs[2]!.meta?.loopGuardBlocked).toBe(true);
    expect(toolMsgs[2]!.message.content).toContain('Skipped redundant read_file');

    // Direct determinism check on LoopGuard independent of async completion order
    const guard = new LoopGuard({ cwd: project });
    const readTool = tools.find((t) => t.name === 'read_file')!;
    const state = { readFiles: new Map<string, number>(), todos: [] };
    const c1 = await guard.beforeToolCall(readTool, { path: 'app.ts' }, state);
    const c2 = await guard.beforeToolCall(readTool, { path: 'app.ts' }, state);
    expect(c1.blocked).toBe(false);
    expect(c2.blocked).toBe(true);
    // Suppose duplicate c2 records first while c1 is still executing
    const out2 = guard.recordBlockedCall(readTool, { path: 'app.ts' }, 'app.ts', c2 as any);
    // Subsequent concurrent call c3 must STILL see c1 in-flight!
    const c3 = await guard.beforeToolCall(readTool, { path: 'app.ts' }, state);
    expect(c3.blocked).toBe(true);
    const out1 = await guard.afterToolCall(readTool, { path: 'app.ts' }, 'app.ts', { output: 'ok', isError: false });
    guard.afterStep([out1, out2]);
    // Ordered as [ok, blocked_error] => consecutiveToolErrors MUST equal 1 deterministically
    expect(guard.consecutiveToolErrors).toBe(1);
  });
});

describe('Conversation.send loop hardening (Step 3)', () => {
  it('omits tools on the halting step and appends LoopGuard termination report even when model emits prose', async () => {
    const failCmd: Tool<{ command: string }> = defineTool({
      name: 'run_command',
      description: 'Run command',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      risk: 'execute',
      summary: (i) => i.command,
      async run() {
        return { output: 'FAIL test broken\nExit code: 1', isError: true };
      },
    });
    const tools = [...builtinTools().filter((t) => t.name !== 'run_command'), failCmd];

    // Queue 5 stuck calls to hit LoopGuard termination, then emit plain prose that omits the word "LoopGuard"
    for (let i = 0; i < 5; i++) {
      replies.push(call('run_command', { command: 'npm test' }, `halt-${i}`));
    }
    replies.push(answer('Let me check another file next.'));

    const convo = agent.startConversation({ cwd: project });
    const result = await convo.send('fix broken suite', { ...baseOptions(), tools, maxSteps: 20 });

    expect(result.finishReason).toBe('loop_detected');
    // Final halting request MUST NOT offer tools
    expect(requests.at(-1)!.tools).toBeUndefined();
    // Final message still surfaces LoopGuard report even though model returned unrelated prose
    expect(result.message.content).toContain('Let me check another file next.');
    expect(result.message.content).toContain('Stopped execution because LoopGuard');
  });

  it('consumes openTasksReminder after one injection instead of re-injecting on every subsequent step', async () => {
    writeFileSync(join(project, 'a.ts'), 'export const a = 1;\n');
    const tools = builtinTools();

    replies.push(
      call('todo_write', { todos: [{ content: 'Read a.ts', status: 'pending' }] }, 'todo-1'),
      answer('Pause before finishing.'), // triggers one-shot openTasksReminder
      call('read_file', { path: 'a.ts' }, 'read-after-reminder'),
      call('todo_write', { todos: [{ content: 'Read a.ts', status: 'completed' }] }, 'todo-2'),
      answer('All completed now.'),
    );

    const convo = agent.startConversation({ cwd: project });
    const result = await convo.send('finish task', { ...baseOptions(), tools });

    expect(result.finishReason).toBe('stop');
    // Step 3 (requests[2]) sees the reminder once; step 4 (requests[3]) and step 5 (requests[4]) must NOT contain it
    expect(JSON.stringify(requests[2]!.messages)).toContain('Automatic reminder');
    expect(JSON.stringify(requests[3]!.messages)).not.toContain('Automatic reminder');
    expect(JSON.stringify(requests[4]!.messages)).not.toContain('Automatic reminder');
  });

  it('persists completed tool results in a batch before throwing mid-batch and deduplicates step_start on retry', async () => {
    const okTool: Tool<Record<string, never>> = defineTool({
      name: 'ok_exec',
      description: 'Fast exec tool',
      parameters: { type: 'object', properties: {} },
      risk: 'execute',
      summary: () => 'ok_exec',
      async run() {
        return { output: 'ok_exec completed', isError: false };
      },
    });
    const timeoutTool: Tool<Record<string, never>> = defineTool({
      name: 'timeout_exec',
      description: 'Timed out exec tool',
      parameters: { type: 'object', properties: {} },
      risk: 'execute',
      summary: () => 'timeout_exec',
      async run() {
        return { output: 'Timed out after 10ms', isError: true, meta: { timedOut: true } };
      },
    });
    const tools = [okTool, timeoutTool];

    const stepStartCounts: number[] = [];
    // Response 1 fails with HTTP 400 "tools not supported" -> triggers xml fallback & steps-- retry
    replies.push(
      new Response(JSON.stringify({ error: { message: 'tools not supported' } }), { status: 400 }),
      response(
        {
          role: 'assistant',
          content: '<tool_call>{"name":"ok_exec","arguments":{}}</tool_call>\n<tool_call>{"name":"timeout_exec","arguments":{}}</tool_call>',
        },
        'stop',
      ),
    );

    const convo = agent.startConversation({ cwd: project });
    await expect(
      convo.send('run two tools', {
        ...baseOptions(),
        tools,
        onEvent: (e) => {
          if (e.type === 'step_start') stepStartCounts.push(e.step);
        },
      }),
    ).rejects.toThrow(TaskReviewRequiredError);

    // step_start for step 1 emitted only once despite fallback retry
    expect(stepStartCounts).toEqual([1]);
    // ok_exec completed BEFORE timeout_exec threw TaskReviewRequiredError and MUST be saved in SQLite
    const savedOk = convo.history().find((m) => m.message.role === 'tool' && m.meta?.tool === 'ok_exec');
    expect(savedOk).toBeDefined();
    expect(savedOk!.message.content).toBe('ok_exec completed');
  });

  it('propagates TaskLimitError from auto-compaction without swallowing it and preserves TurnResult if a Stop hook throws', async () => {
    agent.providers.addModel('mock', 'tiny', { contextWindow: 4_000, maxOutputTokens: 500, priceInput: 1, priceOutput: 2 });
    const events: string[] = [];
    // Build a conversation history large enough to cross trigger (~2,800 tokens = ~11k chars)
    const convo = agent.startConversation({ cwd: project, model: 'mock/tiny' });
    replies.push(
      answer('First reply ' + 'x '.repeat(2_000)),
    );
    await convo.send('First prompt ' + 'y '.repeat(4_000), { tools: [], mode: 'auto', autoTitle: false, mcp: false, web: false, subagents: false });

    // Second turn triggers auto-compaction immediately, hits maxSteps: 1 on compaction retry -> TaskLimitError must propagate directly
    replies.push(answer('not usable')); // bad summary triggers summarize(true), hitting maxSteps: 1 limit
    await expect(
      convo.send('Follow up', {
        tools: [],
        mode: 'auto',
        autoTitle: false,
        mcp: false,
        web: false,
        subagents: false,
        task: { limits: { maxSteps: 1 } },
        onEvent: (e) => events.push(e.type),
      }),
    ).rejects.toThrow(TaskLimitError);
    expect(events).not.toContain('compaction_failed');

    // Separate conversation: failing/throwing Stop hook after final answer must NOT discard TurnResult
    agent.extensions.addHook('global', 'Stop', { command: `${JSON.stringify(process.execPath)} -e "process.exit(1)"` });
    const stopConvo = agent.startConversation({ cwd: project });
    replies.push(answer('Final answer preserved.'));
    const turn = await stopConvo.send('hi', { tools: [], mode: 'auto', autoTitle: false, mcp: false, web: false, subagents: false });
    expect(turn.finishReason).toBe('stop');
    expect(turn.message.content).toBe('Final answer preserved.');
  });

  it('marks pre-spawn hook errors as failed instead of unknown so tasks do not stall in needs_review', async () => {
    const missingDir = join(root, 'does-not-exist-cwd');
    agent.extensions.addHook('global', 'PreToolUse', { matcher: 'read_file', command: 'echo check' });
    writeFileSync(join(project, 'a.txt'), 'ok', 'utf8');
    // Force spawn ENOENT inside hooks by using a non-existent projectDir cwd
    const badCwdConvo = agent.startConversation({ cwd: missingDir });
    replies.push(call('read_file', { path: 'a.txt' }, 'r-hook'), answer('recovered after hook error'));

    const result = await badCwdConvo.send('try read', { tools: builtinTools(), mode: 'auto', autoTitle: false, mcp: false, web: false, subagents: false });
    expect(result.finishReason).toBe('stop');
    const preToolMsg = badCwdConvo.history().find((m) => m.message.role === 'tool')!;
    expect(preToolMsg.meta?.isError).toBe(true);
    expect(preToolMsg.message.content).toMatch(/Could not start|ENOENT/);

    const preTask = agent.tasks.list(badCwdConvo.id)[0]!;
    expect(preTask.status).toBe('completed');
    expect(agent.tasks.detail(preTask.id).actions[0]?.status).toBe('failed');

    // UserPromptSubmit outside runTool rejects loudly, yet STILL marks hook/task 'failed' instead of 'needs_review'
    agent.extensions.addHook('global', 'UserPromptSubmit', { command: 'echo prompt-hook' });
    const promptConvo = agent.startConversation({ cwd: missingDir });
    await expect(
      promptConvo.send('hello', { tools: [], mode: 'auto', autoTitle: false, mcp: false, web: false, subagents: false }),
    ).rejects.toThrow(/Could not start|ENOENT/);
    const promptTask = agent.tasks.list(promptConvo.id)[0]!;
    expect(promptTask.status).toBe('failed');
    expect(agent.tasks.detail(promptTask.id).actions[0]?.status).toBe('failed');
  });

  it('avoids silent collisions on long MCP tool names and evicts broken MCP connections', async () => {
    expect(mcpToolName('mock', 'echo')).toBe('mcp__mock__echo');
    const a = mcpToolName('very-long-server-namespace', 'very_long_operation_name_variant_alpha');
    const b = mcpToolName('very-long-server-namespace', 'very_long_operation_name_variant_beta');
    expect(a.length).toBeLessThanOrEqual(64);
    expect(b.length).toBeLessThanOrEqual(64);
    expect(a).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(b).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(a).not.toBe(b);

    const serverScript = join(root, 'mcp-ephemeral.mjs');
    const bootFile = join(root, 'mcp-boots.txt');
    writeFileSync(
      serverScript,
      [
        "import { appendFileSync } from 'node:fs';",
        "import { createInterface } from 'node:readline';",
        'const bootFile = process.argv[2];',
        "appendFileSync(bootFile, 'boot\\n');",
        'const rl = createInterface({ input: process.stdin });',
        "const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');",
        "rl.on('line', (line) => {",
        '  if (!line.trim()) return;',
        '  const req = JSON.parse(line);',
        "  if (req.method === 'initialize') {",
        "    return send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'ephemeral', version: '1.0.0' } } });",
        '  }',
        "  if (req.method === 'tools/list') {",
        "    return send({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'crash', inputSchema: { type: 'object', properties: {} } }, { name: 'ping', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }] } });",
        '  }',
        "  if (req.method === 'tools/call') {",
        "    if (req.params?.name === 'crash') process.exit(1);",
        "    return send({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'pong' }] } });",
        '  }',
        "  if (req.id !== undefined) send({ jsonrpc: '2.0', id: req.id, result: {} });",
        '});',
      ].join('\n'),
      'utf8',
    );

    agent.extensions.addMcpServer('global', 'ephemeral', { command: process.execPath, args: [serverScript, bootFile] });
    const servers = agent.extensions.mcpServers(agent.project(project));

    const firstBatch = await agent.mcp.tools(servers);
    expect(firstBatch.errors).toEqual([]);
    const crashTool = firstBatch.tools.find((t) => t.name === mcpToolName('ephemeral', 'crash'))!;
    await expect(crashTool.run({}, { cwd: project, signal: new AbortController().signal })).rejects.toThrow(/ephemeral/);

    // Subsequent tools() fetch must reconnect cleanly rather than caching the dead client forever
    const secondBatch = await agent.mcp.tools(servers);
    expect(secondBatch.errors).toEqual([]);
    const pingTool = secondBatch.tools.find((t) => t.name === mcpToolName('ephemeral', 'ping'))!;
    const pingRes = await pingTool.run({}, { cwd: project, signal: new AbortController().signal });
    expect(pingRes.output).toBe('pong');
    expect(readFileSync(bootFile, 'utf8').trim().split('\n')).toHaveLength(2);
  }, 15_000);
});
