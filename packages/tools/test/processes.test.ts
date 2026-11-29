import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createToolState, inspectProcessTool, ProcessManager, startProcessTool, stopProcessTool, verifyCommandTool, type ToolContext } from '../src/index.js';

let root: string;
let ctx: ToolContext;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ka-process-')); ctx = { root, cwd: root, signal: new AbortController().signal, state: createToolState() }; });
afterEach(async () => { await ctx.state.processes?.dispose(); rmSync(root, { recursive: true, force: true }); });

describe('managed processes', () => {
  it('starts a long-running command, captures output, and stops the process tree', async () => {
    const start = await startProcessTool.run({ command: `node -e "console.log('server-ready'); setInterval(()=>{},1000)"` }, ctx);
    const id = (start.meta!.process as { id: string }).id;
    let inspected = '';
    for (let i = 0; i < 50; i++) {
      inspected = (await inspectProcessTool.run({ id }, ctx)).output;
      if (inspected.includes('server-ready')) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(inspected).toContain('server-ready');
    expect(JSON.parse(inspected).running).toBe(true);
    const stopped = await stopProcessTool.run({ id }, ctx);
    expect(JSON.parse(stopped.output)).toMatchObject({ running: false, stopRequested: true });
    expect(() => new ProcessManager().inspect(id)).toThrow(/not found/);
  }, 20_000);

  it('records actual success and failure for verification commands', async () => {
    const passed = await verifyCommandTool.run({ criterion: 'tests pass', command: 'node -e "console.log(42)"' }, ctx);
    const failed = await verifyCommandTool.run({ criterion: 'build passes', command: 'node -e "process.exit(3)"' }, ctx);
    expect(passed.meta?.verification).toMatchObject({ criterion: 'tests pass', passed: true, exitCode: 0 });
    expect(passed.output).toContain('42');
    expect(failed).toMatchObject({ isError: true, meta: { verification: { criterion: 'build passes', passed: false, exitCode: 3 } } });
  }, 20_000);
});
