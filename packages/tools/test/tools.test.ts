import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createToolState,
  editFileTool,
  globTool,
  grepTool,
  listDirTool,
  readFileTool,
  runCommandTool,
  todoWriteTool,
  translatePowerShellChain,
  validateArgs,
  writeFileTool,
  type ToolContext,
} from '../src/index.js';

let root: string;
let ctx: ToolContext;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ka-tools-'));
  ctx = { root, cwd: root, signal: new AbortController().signal, state: createToolState() };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const file = (rel: string, content: string) => {
  const abs = join(root, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content);
  return abs;
};

describe('validateArgs', () => {
  const schema = editFileTool.parameters;
  it('reports missing fields and coerces stringly-typed values', () => {
    expect(validateArgs(schema, { path: 'a' })).toEqual({ ok: false, error: expect.stringContaining('old_string is required') });
    expect(validateArgs(schema, { path: 'a', old_string: 'x', new_string: 1, replace_all: 'true' })).toEqual({
      ok: true,
      value: { path: 'a', old_string: 'x', new_string: '1', replace_all: true },
    });
    expect(validateArgs(grepTool.parameters, { pattern: 'x', output_mode: 'lines' }).ok).toBe(false);
  });
});

describe('read_file', () => {
  it('numbers lines, pages with offset/limit and records the read', async () => {
    const abs = file('a.txt', 'one\r\ntwo\nthree\n');
    const all = await readFileTool.run({ path: 'a.txt' }, ctx);
    expect(all.output).toBe('     1\tone\n     2\ttwo\n     3\tthree');
    expect(ctx.state.readFiles.has(abs)).toBe(true);
    const page = await readFileTool.run({ path: 'a.txt', offset: 2, limit: 1 }, ctx);
    expect(page.output).toContain('     2\ttwo');
    expect(page.output).toContain('showing lines 2-2 of 3');
  });
  it('explains missing files, directories and binaries', async () => {
    await expect(readFileTool.run({ path: 'nope.txt' }, ctx)).rejects.toThrow(/not found/);
    mkdirSync(join(root, 'dir'));
    await expect(readFileTool.run({ path: 'dir' }, ctx)).rejects.toThrow(/directory/);
    writeFileSync(join(root, 'bin'), Buffer.from([1, 0, 2]));
    expect((await readFileTool.run({ path: 'bin' }, ctx)).output).toMatch(/binary/);
  });
});

describe('write_file / edit_file', () => {
  it('creates files freely but requires a fresh read before changing existing ones', async () => {
    const created = await writeFileTool.run({ path: 'src/new.ts', content: 'export {}\n' }, ctx);
    expect(created.output).toMatch(/Created src\/new.ts/);

    const abs = file('old.ts', 'a\n');
    await expect(writeFileTool.run({ path: 'old.ts', content: 'b\n' }, ctx)).rejects.toThrow(/Read old.ts/);
    await readFileTool.run({ path: 'old.ts' }, ctx);
    utimesSync(abs, new Date(), new Date(Date.now() + 5000));
    await expect(writeFileTool.run({ path: 'old.ts', content: 'b\n' }, ctx)).rejects.toThrow(/changed since/);
  });

  it('edits exact unique matches, preserves CRLF and returns a diff', async () => {
    const abs = file('app.ts', 'const a = 1;\r\nconst b = 2;\r\nconst c = 1;\r\n');
    await readFileTool.run({ path: 'app.ts' }, ctx);

    await expect(editFileTool.run({ path: 'app.ts', old_string: 'const x', new_string: 'y' }, ctx)).rejects.toThrow(/not found/);
    await expect(editFileTool.run({ path: 'app.ts', old_string: '= 1;', new_string: '= 9;' }, ctx)).rejects.toThrow(/appears 2 times/);

    const preview = await editFileTool.preview!({ path: 'app.ts', old_string: 'const b = 2;\nconst c', new_string: 'const b = 3;\nconst c' }, ctx);
    expect(preview.diff).toContain('-const b = 2;');
    expect(readFileSync(abs, 'utf8')).toContain('const b = 2;'); // preview never writes

    const res = await editFileTool.run({ path: 'app.ts', old_string: 'const b = 2;\nconst c', new_string: 'const b = 3;\nconst c' }, ctx);
    expect(res.output).toMatch(/1 replacement \(\+1 −1 lines\)/);
    expect(readFileSync(abs, 'utf8')).toBe('const a = 1;\r\nconst b = 3;\r\nconst c = 1;\r\n');

    // The edit refreshed the read record, so a follow-up edit works without re-reading.
    await editFileTool.run({ path: 'app.ts', old_string: '= 1;', new_string: '= 0;', replace_all: true }, ctx);
    expect(readFileSync(abs, 'utf8')).toBe('const a = 0;\r\nconst b = 3;\r\nconst c = 0;\r\n');
  });

  it('refuses to write outside the project folder', async () => {
    await expect(writeFileTool.run({ path: join(root, '..', 'escape.txt'), content: 'x' }, ctx)).rejects.toThrow(/outside the project/);
  });

  it('skips rewriting identical content in write_file and handles mixed CRLF/LF in edit_file', async () => {
    const unchangedAbs = file('same.txt', 'alpha\nbeta\n');
    const past = new Date(Date.now() - 60_000);
    utimesSync(unchangedAbs, past, past);
    const beforeMtime = statSync(unchangedAbs).mtimeMs;
    await readFileTool.run({ path: 'same.txt' }, ctx);
    let beforeWriteCalls = 0;
    const sameRes = await writeFileTool.run(
      { path: 'same.txt', content: 'alpha\nbeta\n' },
      { ...ctx, beforeWrite: () => { beforeWriteCalls++; } },
    );
    expect(sameRes.output).toBe('Updated same.txt (+0 −0 lines)');
    expect(beforeWriteCalls).toBe(0);
    expect(statSync(unchangedAbs).mtimeMs).toBe(beforeMtime);

    const mixedAbs = file('mixed.txt', 'header\r\nline1\nline2\n');
    await readFileTool.run({ path: 'mixed.txt' }, ctx);
    const editRes = await editFileTool.run({ path: 'mixed.txt', old_string: 'line1\nline2', new_string: 'line1\nupdated' }, ctx);
    expect(editRes.output).toContain('Updated lines');
    expect(readFileSync(mixedAbs, 'utf8')).toBe('header\r\nline1\nupdated\n');
  });
});

describe('list_dir / glob / grep', () => {
  beforeEach(() => {
    file('.gitignore', 'build/\n*.log\n');
    file('src/index.ts', 'export const greet = (name: string) => `مرحبا ${name}`;\n');
    file('src/util/math.ts', 'export function add(a: number, b: number) {\n  return a + b;\n}\n');
    file('build/out.js', 'greet()');
    file('debug.log', 'greet');
    file('node_modules/pkg/index.js', 'greet');
    file('README.md', '# Demo\nGreet people.\n');
  });

  it('lists a directory with folders first', async () => {
    const res = await listDirTool.run({}, ctx);
    expect(res.output.split('\n').slice(1, 4)).toEqual(['build/', 'node_modules/', 'src/']);
  });

  it('globs while honoring .gitignore and skipping node_modules', async () => {
    const res = await globTool.run({ pattern: '**/*.ts' }, ctx);
    expect(res.output.split('\n').sort()).toEqual(['src/index.ts', 'src/util/math.ts']);
    expect((await globTool.run({ pattern: '*.js' }, ctx)).output).toBe('No files found.');
    expect((await globTool.run({ pattern: 'math.ts', path: 'src' }, ctx)).output).toBe('src/util/math.ts');
  });

  it('greps contents with line numbers, context and modes', async () => {
    const res = await grepTool.run({ pattern: 'greet', ignore_case: true }, ctx);
    expect(res.output.split('\n').sort()).toEqual(['README.md:2:Greet people.', 'src/index.ts:1:export const greet = (name: string) => `مرحبا ${name}`;']);
    expect((await grepTool.run({ pattern: 'مرحبا', output_mode: 'files' }, ctx)).output).toBe('src/index.ts');
    const ctxRes = await grepTool.run({ pattern: 'return', context: 1, glob: '*.ts' }, ctx);
    expect(ctxRes.output).toBe('src/util/math.ts-1-export function add(a: number, b: number) {\nsrc/util/math.ts:2:  return a + b;\nsrc/util/math.ts-3-}');
    await expect(grepTool.run({ pattern: '(' }, ctx)).rejects.toThrow(/Invalid regular expression/);
  });
});

describe('run_command', () => {
  it('returns output and exit code, flagging failures', async () => {
    const ok = await runCommandTool.run({ command: 'echo hello-ka' }, ctx);
    expect(ok.output).toContain('hello-ka');
    expect(ok.output).toContain('Exit code: 0');
    expect(ok.isError).toBe(false);
    const bad = await runCommandTool.run({ command: 'exit 3' }, ctx);
    expect(bad.output).toContain('Exit code: 3');
    expect(bad.isError).toBe(true);
    // A native program's own exit code survives the shell (PowerShell -Command would turn it into 1).
    const native = await runCommandTool.run({ command: `node -e "process.exit(7)"` }, ctx);
    expect(native.output).toContain('Exit code: 7');
    const comment = await runCommandTool.run({ command: 'echo ok # trailing comment' }, ctx);
    expect(comment.output).toContain('Exit code: 0');

    // Chained && in PowerShell 5.1 is seamlessly translated so bash-style compound commands do not crash
    const chained = await runCommandTool.run({ command: 'echo first && echo second' }, ctx);
    expect(chained.output).toContain('first');
    expect(chained.output).toContain('second');
    expect(chained.isError).toBe(false);

    // A succeeding cmdlet or `|| fallback` after a failing native command must report exit code 0 (not stale $LASTEXITCODE)
    if (process.platform === 'win32') {
      const recovered = await runCommandTool.run({ command: 'node -e "process.exit(2)" || echo recovered' }, ctx);
      expect(recovered.output).toContain('recovered');
      expect(recovered.output).toContain('Exit code: 0');
      expect(recovered.isError).toBe(false);

      const cmdletAfterFail = await runCommandTool.run({ command: 'node -e "process.exit(2)"; Write-Output "done-ok"' }, ctx);
      expect(cmdletAfterFail.output).toContain('done-ok');
      expect(cmdletAfterFail.output).toContain('Exit code: 0');
      expect(cmdletAfterFail.isError).toBe(false);

      // Mixed `||` + `&&` chains must follow left-to-right short-circuit semantics instead of nesting `&&` inside `||`
      const okThenAnd = await runCommandTool.run({ command: 'echo started || echo skipped && echo after' }, ctx);
      expect(okThenAnd.output).toContain('started');
      expect(okThenAnd.output).not.toContain('skipped');
      expect(okThenAnd.output).toContain('after');
      expect(okThenAnd.isError).toBe(false);

      const failThenOrThenAnd = await runCommandTool.run({ command: 'node -e "process.exit(3)" || echo healed && echo final' }, ctx);
      expect(failThenOrThenAnd.output).toContain('healed');
      expect(failThenOrThenAnd.output).toContain('final');
      expect(failThenOrThenAnd.isError).toBe(false);

      const failThenAndThenOr = await runCommandTool.run({ command: 'node -e "process.exit(4)" && echo skipped || echo rescued' }, ctx);
      expect(failThenAndThenOr.output).not.toContain('skipped');
      expect(failThenAndThenOr.output).toContain('rescued');
      expect(failThenAndThenOr.isError).toBe(false);
    }
  }, 30_000);

  it('translates bash-style && and || chains into valid PowerShell statements without mangling quotes', () => {
    expect(translatePowerShellChain('cd sub && npm test')).toBe('cd sub ; if ($?) {  npm test }');
    expect(translatePowerShellChain('echo "foo && bar" && npm test')).toBe('echo "foo && bar" ; if ($?) {  npm test }');
    expect(translatePowerShellChain('npm test || echo fallback')).toBe('npm test ; if (-not $?) {  echo fallback }');
    expect(translatePowerShellChain('echo "a `"&&`" b" && npm test')).toBe('echo "a `"&&`" b" ; if ($?) {  npm test }');
    expect(translatePowerShellChain('echo "a ""&&"" b" && npm test')).toBe('echo "a ""&&"" b" ; if ($?) {  npm test }');
    expect(translatePowerShellChain('node -e "console.log(\\"a && b\\")" && npm test')).toBe('node -e "console.log(\\"a && b\\")" ; if ($?) {  npm test }');
    expect(translatePowerShellChain('cd "C:\\dir\\" && npm test')).toBe('cd "C:\\dir\\" ; if ($?) {  npm test }');
    expect(translatePowerShellChain('echo "" && npm test')).toBe('echo "" ; if ($?) {  npm test }');
  });

  it('kills commands on timeout and abort', async () => {
    const sleep = process.platform === 'win32' ? 'Start-Sleep -Seconds 20' : 'sleep 20';
    const timedOut = await runCommandTool.run({ command: sleep, timeout_ms: 1500 }, ctx);
    expect(timedOut.output).toMatch(/Timed out/);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 800);
    const started = Date.now();
    const aborted = await runCommandTool.run({ command: sleep }, { ...ctx, signal: controller.signal });
    expect(aborted.output).toMatch(/Stopped by the user/);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 30_000);
});

describe('todo_write', () => {
  it('replaces the todo list in shared state', async () => {
    const res = await todoWriteTool.run({ todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }] }, ctx);
    expect(res.output).toBe('Todo list updated (1/2 done).');
    expect(ctx.state.todos).toHaveLength(2);
  });
});
