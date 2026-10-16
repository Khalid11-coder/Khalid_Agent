import type { Command } from 'commander';
import { PROJECT_RULES_FILE, RULE_ACTIONS, readProjectRulesFile, type PermissionRules, type RuleAction } from '@khalid-agent/core';
import { getAgent } from '../context.js';
import { c, info, out, success, warn } from '../ui.js';

const ACTION_COLOR: Record<RuleAction, (s: string) => string> = { allow: c.green, ask: c.yellow, deny: c.red };

function printSet(title: string, rules: PermissionRules): void {
  const rows = RULE_ACTIONS.flatMap((a) => (rules[a] ?? []).map((r) => `    ${ACTION_COLOR[a](a.padEnd(5))}  ${r}`));
  out(`  ${c.bold(title)}${rows.length ? '' : c.dim('  (none)')}`);
  for (const row of rows) out(row);
}

/** Prints every rule set in force for the project at `cwd` (and the session's, when given). */
export function printPermissions(cwd: string, session?: PermissionRules): void {
  const agent = getAgent();
  const project = agent.project(cwd);
  if (session) printSet('This session', session);
  printSet(`Project (${project.name})`, agent.permissions.project(project.id));
  const file = readProjectRulesFile(project.path);
  printSet(`Shared file (${PROJECT_RULES_FILE})`, file.rules);
  if (file.error) warn(file.error);
  printSet('Global', agent.permissions.global());
  info('\n  deny > ask > allow > mode default. Patterns: tool(path-glob) or run_command(command with *).');
}

function parseAction(value: string): RuleAction {
  const action = value.toLowerCase() as RuleAction;
  if (!RULE_ACTIONS.includes(action)) throw new Error(`Action must be one of: ${RULE_ACTIONS.join(', ')}`);
  return action;
}

export function registerPermissionCommands(program: Command): void {
  const cmd = program
    .command('permissions')
    .alias('perms')
    .description('rules that allow, ask or deny tool calls (per project or global)')
    .addHelpText(
      'after',
      `
Rules:
  run_command(npm test*)     a command (and its arguments); * matches anything
  edit_file(src/**)          a tool on paths matching a glob (relative to the project root)
  write(docs/**)             a group: read, write (edit_file, write_file) or execute (run_command)
  read_file(**/.env*)        e.g. deny reading secrets
  execute                    every call of a tool or group

Examples:
  ka permissions add allow "run_command(npm test*)"
  ka permissions add deny "read(**/.env*)" --global
  ka permissions add ask "run_command(git push*)"

Teams can also commit rules in ${PROJECT_RULES_FILE}:  { "permissions": { "allow": [...], "deny": [...] } }`,
    );

  cmd
    .command('list', { isDefault: true })
    .alias('ls')
    .description('rules in force for the current folder')
    .action(() => printPermissions(process.cwd()));

  cmd
    .command('add <action> <rule>')
    .description('add a rule: action is allow, ask or deny')
    .option('-g, --global', 'apply to every project (default: this project only)')
    .action((action: string, rule: string, flags: { global?: boolean }) => {
      const agent = getAgent();
      const a = parseAction(action);
      const saved = flags.global
        ? agent.permissions.add('global', a, rule)
        : agent.permissions.add('project', a, rule, agent.project(process.cwd()).id);
      success(`${ACTION_COLOR[a](a)} ${saved} ${c.dim(flags.global ? '(global)' : '(this project)')}`);
    });

  cmd
    .command('remove <rule>')
    .alias('rm')
    .description('remove a rule')
    .option('-g, --global', 'from the global rules (default: this project)')
    .action((rule: string, flags: { global?: boolean }) => {
      const agent = getAgent();
      const removed = flags.global
        ? agent.permissions.remove('global', rule)
        : agent.permissions.remove('project', rule, agent.project(process.cwd()).id);
      if (removed) success(`Removed ${rule}`);
      else warn(`No such rule: ${rule}`);
    });
}
