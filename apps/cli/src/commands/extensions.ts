import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Command } from 'commander';
import { HOOK_EVENTS, PROJECT_SETTINGS_FILE, SEARCH_PROVIDERS, loadSkills, type HookEvent, type McpServerConfig, type SearchProvider } from '@khalid-agent/core';
import { getAgent } from '../context.js';
import { askSecret, confirm, isInteractive } from '../input.js';
import { c, info, out, success, table, truncate, warn } from '../ui.js';

const collect = (value: string, previous: string[]) => [...previous, value];

function parseKeyValues(pairs: string[], sep: '=' | ':'): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of pairs) {
    const at = pair.indexOf(sep);
    if (at <= 0) throw new Error(`Expected NAME${sep}value, got "${pair}"`);
    out[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
  }
  return out;
}

// ---------------- MCP ----------------

export async function printMcpStatus(cwd: string): Promise<void> {
  const agent = getAgent();
  const servers = agent.extensions.mcpServers(agent.project(cwd));
  if (servers.length === 0) {
    out('No MCP servers. Add one, e.g.:');
    out(c.dim('  ka mcp add files -- npx -y @modelcontextprotocol/server-filesystem .'));
    out(c.dim('  ka mcp add docs --url https://example.com/mcp'));
    return;
  }
  info('Connecting…');
  const status = await agent.mcp.status(servers);
  table(
    ['NAME', 'SCOPE', 'STATE', 'TOOLS', 'COMMAND / URL'],
    servers.map((s, i) => {
      const st = status[i]!;
      const state =
        st.state === 'connected' ? c.green('connected') : st.state === 'error' ? c.red('error') : st.state === 'untrusted' ? c.yellow('untrusted') : c.dim('disabled');
      const target = 'command' in s.config ? [s.config.command, ...(s.config.args ?? [])].join(' ') : s.config.url;
      return [s.name, s.scope, state, st.tools.length ? truncate(st.tools.join(', '), 40) : '–', truncate(target, 50)];
    }),
  );
  for (const st of status) if (st.error) warn(`${st.name}: ${st.error}`);
  if (status.some((s) => s.state === 'untrusted')) info(`\nShared servers from ${PROJECT_SETTINGS_FILE} run only after: ka trust`);
}

// ---------------- skills ----------------

export function printSkills(cwd: string): void {
  const agent = getAgent();
  const skills = loadSkills(agent.dataDir, agent.project(cwd).path);
  if (skills.length === 0) {
    out('No skills yet. Create one with: ka skills new <name>');
    return;
  }
  table(
    ['SKILL', 'SCOPE', 'DESCRIPTION'],
    skills.map((s) => [c.cyan(`/${s.name}`), s.scope, truncate(s.description, 70)]),
  );
  info('\nUse one by typing /<name> [arguments] in the chat; the agent can also load them itself.');
}

// ---------------- hooks ----------------

export function printHooks(cwd: string): void {
  const agent = getAgent();
  const hooks = agent.extensions.hooks(agent.project(cwd));
  if (hooks.length === 0) {
    out('No hooks. Example: run prettier after every edit:');
    out(c.dim('  ka hooks add PostToolUse "npx prettier --write \\"$KA_FILE\\"" --matcher "edit_file|write_file"'));
    return;
  }
  table(
    ['EVENT', 'MATCHER', 'SCOPE', 'COMMAND'],
    hooks.map((h) => [h.event, h.hook.matcher ?? '*', h.trusted ? h.scope : c.yellow(`${h.scope} (untrusted)`), truncate(h.hook.command, 70)]),
  );
}

// ---------------- trust ----------------

/** Lists shared-file entries that are not trusted yet (for a warning at chat start). */
export function untrustedShared(cwd: string): number {
  const agent = getAgent();
  return agent.extensions.sharedItems(agent.project(cwd)).filter((i) => !i.trusted).length;
}

async function trust(flags: { yes?: boolean }): Promise<void> {
  const agent = getAgent();
  const project = agent.project(process.cwd());
  const pending = agent.extensions.sharedItems(project).filter((i) => !i.trusted);
  if (pending.length === 0) {
    out(`Nothing to trust: ${PROJECT_SETTINGS_FILE} has no untrusted MCP servers or hooks.`);
    return;
  }
  out(`${c.bold(PROJECT_SETTINGS_FILE)} in ${project.path} wants to run:`);
  for (const i of pending) out(`  ${c.yellow(i.kind === 'mcp' ? 'MCP server' : `hook ${i.label}`)} ${i.kind === 'mcp' ? c.bold(i.label) : ''} ${c.dim(i.detail)}`);
  out(c.dim('These run commands on your computer. Trust them only if you trust this repository.'));
  if (!flags.yes) {
    if (!isInteractive()) throw new Error('Run interactively, or pass --yes');
    if (!(await confirm('Trust all of them?'))) return;
  }
  agent.extensions.trust(project.id, pending.map((i) => i.fingerprint));
  success(`Trusted ${pending.length}. (If the file changes, you will be asked again.)`);
}

export function registerExtensionCommands(program: Command): void {
  const mcp = program.command('mcp').description('MCP servers: tools from other programs and services');
  mcp.command('list', { isDefault: true }).alias('ls').description('servers and their tools').action(() => printMcpStatus(process.cwd()));
  mcp
    .command('add <name> [command...]')
    .description('add a server: `ka mcp add files -- npx -y <package> .` or `ka mcp add docs --url <url>`')
    .option('--url <url>', 'Streamable HTTP server instead of a command')
    .option('-e, --env <NAME=value>', 'environment variable for the server (repeatable)', collect, [])
    .option('-H, --header <Name: value>', 'HTTP header (repeatable)', collect, [])
    .option('-g, --global', 'for every project (default: this project)')
    .action((name: string, command: string[], flags: { url?: string; env: string[]; header: string[]; global?: boolean }) => {
      const agent = getAgent();
      let config: McpServerConfig;
      if (flags.url) config = { url: flags.url, ...(flags.header.length ? { headers: parseKeyValues(flags.header, ':') } : {}) };
      else {
        const [cmd, ...args] = command;
        if (!cmd) throw new Error('Give the command after the name (use -- before it), or --url');
        config = { command: cmd, args, ...(flags.env.length ? { env: parseKeyValues(flags.env, '=') } : {}) };
      }
      if (flags.global) agent.extensions.addMcpServer('global', name, config);
      else agent.extensions.addMcpServer('project', name, config, agent.project(process.cwd()).id);
      success(`Added MCP server ${c.bold(name)} ${c.dim(flags.global ? '(global)' : '(this project)')} — check it with: ka mcp`);
    });
  mcp
    .command('remove <name>')
    .alias('rm')
    .option('-g, --global', 'from the global servers')
    .action((name: string, flags: { global?: boolean }) => {
      const agent = getAgent();
      const removed = flags.global ? agent.extensions.removeMcpServer('global', name) : agent.extensions.removeMcpServer('project', name, agent.project(process.cwd()).id);
      if (removed) success(`Removed ${name}`);
      else warn(`No ${flags.global ? 'global' : 'project'} MCP server named ${name}`);
    });

  const skills = program.command('skills').alias('skill').description('saved instructions you run with /<name>');
  skills.command('list', { isDefault: true }).alias('ls').action(() => printSkills(process.cwd()));
  skills
    .command('new <name>')
    .description('create a skill file to edit')
    .option('-g, --global', 'for every project (default: this project, in .khalid/skills)')
    .action((name: string, flags: { global?: boolean }) => {
      if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) throw new Error('Skill names use lowercase letters, digits, "-" and "_"');
      const agent = getAgent();
      const dir = flags.global ? join(agent.dataDir, 'skills', name) : join(agent.project(process.cwd()).path, '.khalid', 'skills', name);
      const file = join(dir, 'SKILL.md');
      if (existsSync(file)) throw new Error(`${file} already exists`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, `---\nname: ${name}\ndescription: What this skill is for (shown to the agent)\n---\nInstructions for the agent. Use $ARGUMENTS for whatever follows /${name}.\n`, 'utf8');
      success(`Created ${file}`);
    });

  const hooks = program.command('hooks').alias('hook').description('shell commands that run on agent events');
  hooks.command('list', { isDefault: true }).alias('ls').action(() => printHooks(process.cwd()));
  hooks
    .command('add <event> <command>')
    .description(`event: ${HOOK_EVENTS.join(', ')}`)
    .option('-m, --matcher <regex>', 'only for tools whose name matches (PreToolUse/PostToolUse)')
    .option('-t, --timeout <seconds>', 'time limit', '60')
    .option('-g, --global', 'for every project (default: this project)')
    .action((event: string, command: string, flags: { matcher?: string; timeout: string; global?: boolean }) => {
      const agent = getAgent();
      const hook = { command, ...(flags.matcher ? { matcher: flags.matcher } : {}), timeout: Number(flags.timeout) };
      if (flags.global) agent.extensions.addHook('global', event as HookEvent, hook);
      else agent.extensions.addHook('project', event as HookEvent, hook, agent.project(process.cwd()).id);
      success(`Added ${event} hook`);
    });
  hooks
    .command('remove <event> <command>')
    .alias('rm')
    .option('-g, --global', 'from the global hooks')
    .action((event: string, command: string, flags: { global?: boolean }) => {
      const agent = getAgent();
      const n = flags.global
        ? agent.extensions.removeHook('global', event as HookEvent, command)
        : agent.extensions.removeHook('project', event as HookEvent, command, agent.project(process.cwd()).id);
      if (n) success(`Removed ${n} hook${n === 1 ? '' : 's'}`);
      else warn('No matching hook');
    });

  const web = program.command('web').description('web search for the agent (web_fetch needs no setup)');
  web
    .command('show', { isDefault: true })
    .description('current search service')
    .action(() => {
      const v = getAgent().web.view();
      if (!v.provider) {
        out('Web search is off. The agent can still read pages with web_fetch.');
        out(c.dim('  ka web set tavily --key        (free key: tavily.com)'));
        out(c.dim('  ka web set brave --key         (free key: api-dashboard.search.brave.com)'));
        out(c.dim('  ka web set searxng --url http://localhost:8080'));
        return;
      }
      out(`Web search: ${c.bold(v.provider)}${v.url ? ` ${c.dim(v.url)}` : ''} ${c.dim(`· key: ${v.keyStatus}`)}`);
    });
  web
    .command('set <provider>')
    .description(`provider: ${SEARCH_PROVIDERS.join(', ')}`)
    .option('--key [api-key]', 'API key (omit the value to be prompted)')
    .option('--key-env <VAR>', 'read the key from this environment variable')
    .option('--url <url>', 'SearXNG instance URL')
    .action(async (provider: string, flags: { key?: string | boolean; keyEnv?: string; url?: string }) => {
      let apiKey = typeof flags.key === 'string' ? flags.key : undefined;
      if (flags.key === true) apiKey = await askSecret('API key');
      const v = getAgent().web.configure({ provider: provider.toLowerCase() as SearchProvider, apiKey, apiKeyEnv: flags.keyEnv, url: flags.url });
      success(`Web search: ${v.provider} — try it with: ka web test`);
    });
  web
    .command('off')
    .description('turn web search off')
    .action(() => {
      getAgent().web.configure(null);
      success('Web search is off');
    });
  web
    .command('test [query...]')
    .description('run a search')
    .action(async (query: string[]) => {
      const results = await getAgent().web.search(query.join(' ') || 'Khalid_Agent OpenAI compatible API', 5);
      if (!results.length) return out('No results.');
      for (const r of results) out(`${c.bold(r.title)}\n  ${c.cyan(r.url)}\n  ${c.dim(truncate(r.snippet, 160))}`);
    });

  program
    .command('trust')
    .description(`allow the MCP servers and hooks in this project's ${PROJECT_SETTINGS_FILE}`)
    .option('-y, --yes', 'do not ask')
    .action(trust);
}
