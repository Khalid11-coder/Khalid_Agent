import { createInterface } from 'node:readline/promises';
import type { Command } from 'commander';
import { criterionChecks } from '@khalid-agent/shared';
import { getAgent } from '../context.js';
import { isInteractive } from '../input.js';
import { TurnRenderer } from '../render.js';
import { out } from '../ui.js';
import { promptToolApproval } from './chat.js';

export function registerTaskCommands(program: Command): void {
  const command = program.command('tasks').description('inspect and resume durable tasks');
  command.command('list', { isDefault: true }).option('--session <id>', 'only this chat').action((flags: { session?: string }) => {
    for (const task of getAgent().tasks.list(flags.session)) out(`${task.id}  ${task.status}  ${task.modelCalls}/${task.limits.maxSteps}  ${task.goal.slice(0, 100)}`);
  });
  command.command('show <id>').action((id: string) => { const detail = getAgent().tasks.detail(id); out(JSON.stringify({ ...detail, checks: criterionChecks(detail.task.criteria, detail.actions) }, null, 2)); });
  command.command('pause <id>').action((id: string) => { getAgent().tasks.pause(id); out('Pause requested.'); });
  command.command('cancel <id>').action((id: string) => { getAgent().tasks.cancel(id); out('Task cancelled.'); });
  command.command('resolve <id> <actionId> <outcome>').requiredOption('--note <text>', 'what you inspected; outcome is applied or not_applied')
    .action((id: string, actionId: string, outcome: 'applied' | 'not_applied', flags: { note: string }) => {
      out(getAgent().tasks.resolve(id, actionId, outcome, flags.note).status);
    });
  command.command('limits <id>').option('--steps <n>', 'total model calls, including delegated work').option('--minutes <n>', 'total active time')
    .option('--cost <usd>', 'spend threshold using configured prices').option('--clear-cost', 'remove the spend threshold')
    .action((id: string, flags: { steps?: string; minutes?: string; cost?: string; clearCost?: boolean }) => {
      const limits = { ...(flags.steps === undefined ? {} : { maxSteps: Number(flags.steps) }),
        ...(flags.minutes === undefined ? {} : { maxDurationMs: Number(flags.minutes) * 60_000 }),
        ...(flags.clearCost ? { maxCostUsd: null } : flags.cost === undefined ? {} : { maxCostUsd: Number(flags.cost) }) };
      out(JSON.stringify(getAgent().tasks.update(id, { limits }).limits));
    });
  command.command('resume <id>').action(async (id: string) => {
    const agent = getAgent();
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.on('SIGINT', stop);
    const renderer = new TurnRenderer();
    try {
      await agent.tasks.resume(id, { signal: controller.signal, onEvent: renderer.onEvent, approve: async (request) => {
        if (!isInteractive()) return { allow: false, feedback: 'Resume interactively to approve this action.' };
        const reader = createInterface({ input: process.stdin, output: process.stdout });
        try {
          return await promptToolApproval(
            request,
            (prompt) => reader.question(prompt, { signal: request.signal }).catch(() => null),
            renderer.diffShown,
          );
        } finally { reader.close(); }
      } });
    } finally { renderer.finish(); process.off('SIGINT', stop); }
    out(`Task: ${agent.tasks.detail(id).task.status}`);
  });
}
