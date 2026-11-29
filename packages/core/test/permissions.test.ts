import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { builtinTools, editFileTool, grepTool, readFileTool, runCommandTool, writeFileTool } from '@khalid-agent/tools';
// @ts-expect-error — plain JS dev script
import { startMockServer } from '../../../scripts/mock-openai.mjs';
import { KhalidAgent, PermissionPolicy, parseRule, splitCommand, suggestRules, type ApprovalRequest, type RuleSet } from '../src/index.js';

const root = process.platform === 'win32' ? 'C:\\proj' : '/proj';
const policy = (rules: RuleSet['rules'], scope: RuleSet['scope'] = 'project') => new PermissionPolicy([{ scope, rules }], root);
const cmd = (command: string) => ({ command });

describe('rule parsing', () => {
  it('accepts tools, groups and patterns', () => {
    expect(parseRule('run_command(npm test*)')).toEqual({ raw: 'run_command(npm test*)', target: 'run_command', pattern: 'npm test*' });
    expect(parseRule(' Write ')).toEqual({ raw: 'Write', target: 'write', pattern: null });
    expect(() => parseRule('run_command()')).toThrow(/empty pattern/);
    expect(() => parseRule('not a rule!')).toThrow(/Invalid permission rule/);
  });
});

describe('splitCommand', () => {
  it('splits on operators outside quotes and ignores redirections', () => {
    expect(splitCommand('npm test && rm -rf dist | tee "a && b"; echo ok').segments).toEqual(['npm test', 'rm -rf dist', 'tee "a && b"', 'echo ok']);
    expect(splitCommand('npm test 2>&1').segments).toEqual(['npm test 2>&1']);
    expect(splitCommand('echo $(whoami)').opaque).toBe(true);
  });
});

describe('PermissionPolicy', () => {
  it.each([
    'git status > ../outside.txt', 'git status 2>&1', 'git status $(whoami)',
    'git status (whoami)', 'git status $env:EXTRA', 'git status %EXTRA%',
    'git status { Get-Content secret }', 'git status "unterminated',
  ])('does not authorize shell syntax through a command prefix: %s', (command) => {
    expect(policy({ allow: ['run_command(git status*)'] }).evaluate(runCommandTool, cmd(command)).action).toBe('default');
  });
  it('allows commands only when every part of a chain matches', () => {
    const p = policy({ allow: ['run_command(npm test*)', 'run_command(git status)'] });
    expect(p.evaluate(runCommandTool, cmd('npm test -- --watch=false'))).toMatchObject({ action: 'allow', rule: 'run_command(npm test*)' });
    expect(p.evaluate(runCommandTool, cmd('npm test && git status'))).toMatchObject({ action: 'allow' });
    expect(p.evaluate(runCommandTool, cmd('npm test && rm -rf /'))).toEqual({ action: 'default' });
    expect(p.evaluate(runCommandTool, cmd('npm test $(rm -rf /)'))).toEqual({ action: 'default' });
    expect(p.evaluate(runCommandTool, cmd('git status --short'))).toEqual({ action: 'default' });
  });

  it('applies deny > ask > allow, with deny/ask matching any part of a chain', () => {
    const p = policy({ allow: ['execute'], ask: ['run_command(git push*)'], deny: ['run_command(rm -rf*)'] });
    expect(p.evaluate(runCommandTool, cmd('ls'))).toMatchObject({ action: 'allow', rule: 'execute' });
    expect(p.evaluate(runCommandTool, cmd('git add . && git push origin main'))).toMatchObject({ action: 'ask' });
    expect(p.evaluate(runCommandTool, cmd('echo hi; rm -rf build'))).toMatchObject({ action: 'deny', rule: 'run_command(rm -rf*)' });
  });

  it('matches paths relative to the project root, with groups and globs', () => {
    const p = policy({ allow: ['write(src/**)'], deny: ['read(**/.env*)', 'read_file(secrets/**)'] });
    expect(p.evaluate(editFileTool, { path: 'src/a/b.ts' })).toMatchObject({ action: 'allow' });
    expect(p.evaluate(writeFileTool, { path: join(root, 'src', 'new.ts') })).toMatchObject({ action: 'allow' });
    expect(p.evaluate(writeFileTool, { path: 'README.md' })).toEqual({ action: 'default' });
    expect(p.evaluate(readFileTool, { path: '.env.local' })).toMatchObject({ action: 'deny' });
    expect(p.evaluate(readFileTool, { path: 'config/.env' })).toMatchObject({ action: 'deny' });
    expect(p.evaluate(readFileTool, { path: 'secrets/key.pem' })).toMatchObject({ action: 'deny' });
    expect(p.evaluate(grepTool, { pattern: 'x', path: 'src' })).toEqual({ action: 'default' });
  });

  it('reports malformed rules instead of applying them', () => {
    const p = policy({ allow: ['bad rule!', 'read'] });
    expect(p.invalid).toHaveLength(1);
    expect(p.evaluate(readFileTool, { path: 'a' })).toMatchObject({ action: 'allow', rule: 'read' });
  });
});

describe('suggestRules', () => {
  it('does not suggest broad interpreter or redirect permissions', () => {
    expect(suggestRules(runCommandTool, cmd('node -e "doSomething()"'), root)).toEqual([]);
    expect(suggestRules(runCommandTool, cmd('git status > out.txt'), root)).toEqual([]);
  });
  it('suggests command prefixes and top-level folders', () => {
    expect(suggestRules(runCommandTool, cmd('npm run build -- --prod'), root)).toEqual(['run_command(npm run*)']);
    expect(suggestRules(runCommandTool, cmd('git status && git diff --stat'), root)).toEqual(['run_command(git status*)', 'run_command(git diff*)']);
    expect(suggestRules(runCommandTool, cmd('ls -la'), root)).toEqual(['run_command(ls*)']);
    expect(suggestRules(runCommandTool, cmd('echo $(id)'), root)).toEqual([]);
    expect(suggestRules(editFileTool, { path: 'src/deep/file.ts' }, root)).toEqual(['write(src/**)']);
    expect(suggestRules(writeFileTool, { path: 'README.md' }, root)).toEqual(['write(README.md)']);
  });
});

describe('permissions in the agent loop', () => {
  type Mock = { url: string; close(): Promise<void> };
  let mock: Mock;
  let agent: KhalidAgent;
  let dataDir: string;
  let projectDir: string;
  const tools = builtinTools();

  beforeEach(async () => {
    mock = await startMockServer();
    dataDir = mkdtempSync(join(tmpdir(), 'ka-data-'));
    projectDir = mkdtempSync(join(tmpdir(), 'ka-proj-'));
    writeFileSync(join(projectDir, '.env'), 'SECRET=1');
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

  it('denies by rule even in auto mode, and tells the model which rule', async () => {
    agent.permissions.add('global', 'deny', 'read_file(.env)');
    const convo = agent.startConversation({ cwd: projectDir });
    const turn = await convo.send('@tool read_file {"path":".env"}', { tools, mode: 'auto' });
    expect(turn.message.content).toContain('Blocked by the permission rule "read_file(.env)" (global)');
    expect(convo.history().find((m) => m.message.role === 'tool')!.meta).toMatchObject({ blocked: 'read_file(.env)' });
  });

  it('skips the prompt for allowed calls and asks for "ask" rules even in auto mode', async () => {
    const project = agent.project(projectDir);
    agent.permissions.add('project', 'allow', 'run_command(echo allowed*)', project.id);
    agent.permissions.add('project', 'ask', 'write(**)', project.id);
    const convo = agent.startConversation({ cwd: projectDir });
    const asked: ApprovalRequest[] = [];
    const approve = async (r: ApprovalRequest) => (asked.push(r), { allow: true as const });

    await convo.send('@tool run_command {"command":"echo allowed-cmd"}', { tools, approve });
    expect(asked).toHaveLength(0);
    await convo.send('@tool write_file {"path":"x.txt","content":"x"}', { tools, mode: 'auto', approve });
    expect(asked).toMatchObject([{ toolName: 'write_file', rule: 'write(**)' }]);
  }, 30_000);

  it('reads shared rules from .khalid/settings.json', async () => {
    mkdirSync(join(projectDir, '.khalid'));
    writeFileSync(join(projectDir, '.khalid', 'settings.json'), JSON.stringify({ permissions: { deny: ['execute'] } }));
    const convo = agent.startConversation({ cwd: projectDir });
    const turn = await convo.send('@tool run_command {"command":"echo hi"}', { tools, mode: 'auto' });
    expect(turn.message.content).toContain('"execute" (project-file)');

    writeFileSync(join(projectDir, '.khalid', 'settings.json'), '{ broken');
    expect(convo.permissionWarnings()[0]).toMatch(/settings.json/);
  });

  it('remembers "always allow" for the session or the project', async () => {
    const convo = agent.startConversation({ cwd: projectDir });
    let prompts = 0;
    const once = async (r: ApprovalRequest) => (prompts++, { allow: true as const, remember: 'session' as const });
    await convo.send('@tool run_command {"command":"echo ka one"}', { tools, approve: once });
    await convo.send('@tool run_command {"command":"echo ka two"}', { tools, approve: once });
    expect(prompts).toBe(1);
    expect(convo.sessionRules.allow).toEqual(["run_command(echo ka*)"]);

    const other = agent.startConversation({ cwd: projectDir });
    await other.send('@tool write_file {"path":"a/b.txt","content":"x"}', { tools, approve: async () => ({ allow: true, remember: 'project' }) });
    expect(agent.permissions.project(agent.project(projectDir).id).allow).toEqual(['write(a/**)']);
  }, 30_000);
});
