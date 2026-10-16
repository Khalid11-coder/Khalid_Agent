import type { Command } from 'commander';
import { cleanMemory, memoryLabel, parseMemoryId } from '@khalid-agent/core';
import type { Memory } from '@khalid-agent/shared';
import { getAgent } from '../context.js';
import { c, info, out, success, timeAgo, warn } from '../ui.js';

export function printMemories(memories: Memory[]): void {
  if (memories.length === 0) {
    out('No memories yet. The agent saves them with memory_save, or add one: ka memory add "Use pnpm, not npm"');
    return;
  }
  for (const m of memories) {
    const scope = m.projectId ? c.dim('project') : c.magenta('global ');
    const by = m.source === 'user' ? c.dim('you') : c.dim('agent');
    out(`  ${c.cyan(memoryLabel(m).padEnd(5))} ${scope}  ${m.content}  ${c.dim(`· ${by} · ${timeAgo(m.updatedAt)}`)}`);
  }
}

/** Adds a user memory for the project at `cwd` (or globally). Returns its label. */
export function addMemory(cwd: string, text: string, global: boolean): string {
  const agent = getAgent();
  const projectId = global ? null : agent.project(cwd).id;
  const memory = agent.store.memories.add({ projectId, content: cleanMemory(text), source: 'user' });
  return memoryLabel(memory);
}

export function forgetMemory(cwd: string, rawId: string): void {
  const agent = getAgent();
  const id = parseMemoryId(rawId);
  const memory = agent.store.memories.get(id);
  const projectId = agent.project(cwd).id;
  if (!memory || (memory.projectId !== null && memory.projectId !== projectId)) throw new Error(`No memory m${id} in this project`);
  agent.store.memories.delete(id);
  success(`Forgot m${id}: ${memory.content}`);
}

export function registerMemoryCommands(program: Command): void {
  const cmd = program
    .command('memory')
    .alias('memories')
    .description('durable facts the agent remembers across sessions (per project or global)');

  cmd
    .command('list', { isDefault: true })
    .alias('ls')
    .description("this project's memories and the global ones")
    .action(() => {
      const agent = getAgent();
      printMemories(agent.store.memories.listFor(agent.project(process.cwd()).id));
      info('\n  Memories are added to the system prompt of every new session.');
    });

  cmd
    .command('add <text...>')
    .description('remember a fact')
    .option('-g, --global', 'for every project (default: this project)')
    .action((text: string[], flags: { global?: boolean }) => {
      success(`Saved ${addMemory(process.cwd(), text.join(' '), Boolean(flags.global))}`);
    });

  cmd
    .command('edit <id> <text...>')
    .description('change a memory')
    .action((id: string, text: string[]) => {
      const agent = getAgent();
      const memory = agent.store.memories.update(parseMemoryId(id), cleanMemory(text.join(' ')));
      success(`Updated ${memoryLabel(memory)}`);
    });

  cmd
    .command('remove <id>')
    .alias('rm')
    .description('forget a memory (e.g. m3)')
    .action((id: string) => {
      try {
        forgetMemory(process.cwd(), id);
      } catch (err) {
        warn((err as Error).message);
        process.exitCode = 1;
      }
    });
}
