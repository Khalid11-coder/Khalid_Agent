#!/usr/bin/env node
import { Command } from 'commander';
import { APP_NAME, APP_VERSION } from '@khalid-agent/shared';
import { SCHEMA_VERSION } from '@khalid-agent/storage';
import { addChatOptions, registerChatCommand, runChat, type ChatFlags } from './commands/chat.js';
import { registerExtensionCommands } from './commands/extensions.js';
import { registerMemoryCommands } from './commands/memory.js';
import { registerModelCommands } from './commands/models.js';
import { registerPermissionCommands } from './commands/permissions.js';
import { registerProviderCommands } from './commands/providers.js';
import { registerSessionCommands } from './commands/sessions.js';
import { registerTaskCommands } from './commands/tasks.js';
import { closeAgent, disposeAgent, getAgent } from './context.js';
import { InputCancelled } from './input.js';
import { fail, out } from './ui.js';

// `ka -p … | head` closes our stdout early: stop quietly instead of crashing on EPIPE.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EPIPE') throw err;
    closeAgent();
    process.exit(0);
  });
}

const program = new Command()
  .name('ka')
  .description(`${APP_NAME} — a local AI agent that works with any OpenAI-compatible provider`)
  .version(APP_VERSION, '-v, --version')
  .enablePositionalOptions()
  .showHelpAfterError('(run "ka --help" for usage)');

addChatOptions(
  program.argument('[prompt...]', 'optional first message'),
).action((prompt: string[], flags: ChatFlags) => runChat(flags, prompt.join(' ')));
registerChatCommand(program);
registerProviderCommands(program);
registerModelCommands(program);
registerSessionCommands(program);
registerTaskCommands(program);
registerPermissionCommands(program);
registerMemoryCommands(program);
registerExtensionCommands(program);

program
  .command('info')
  .description('where data is stored')
  .action(() => {
    const agent = getAgent();
    out(`${APP_NAME} v${APP_VERSION}`);
    out(`Data dir:  ${agent.dataDir}`);
    out(`Database:  ${agent.dbFile} (schema v${SCHEMA_VERSION})`);
    out(`Providers: ${agent.providers.list().length}`);
    out(`Default:   ${agent.providers.defaultModelRef() ?? '–'}`);
  });

try {
  // Explicit: under Electron (the desktop app's ka.cmd) Commander would otherwise read argv like a packaged app.
  await program.parseAsync(process.argv, { from: 'node' });
} catch (err) {
  if (err instanceof InputCancelled) process.exitCode = 130;
  else {
    fail(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
} finally {
  await disposeAgent();
}
