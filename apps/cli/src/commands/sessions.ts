import { writeFileSync } from 'node:fs';
import type { Command } from 'commander';
import { sessionTree, type SessionNode } from '@khalid-agent/core';
import { messageText, type Session, type StoredMessage } from '@khalid-agent/shared';
import { getAgent } from '../context.js';
import { confirm } from '../input.js';
import { c, formatCost, formatTokens, out, shortId, success, table, timeAgo, truncate } from '../ui.js';

export function printSessionList(projectPath: string | null, limit = 20): void {
  const agent = getAgent();
  const projectId = projectPath ? agent.project(projectPath).id : undefined;
  const sessions = agent.store.sessions.list({ projectId, limit }).filter((s) => s.messageCount > 0);
  if (sessions.length === 0) {
    out(projectPath ? 'No sessions in this project yet. Use --all to see every project.' : 'No sessions yet.');
    return;
  }
  const projects = new Map(agent.store.projects.list().map((p) => [p.id, p.name]));
  table(
    ['ID', 'TITLE', ...(projectPath ? [] : ['PROJECT']), 'MODEL', 'MSGS', 'COST', 'UPDATED'],
    sessions.map((s) => [
      c.cyan(shortId(s.id)),
      (s.parentSessionId ? c.dim('⑂ ') : '') + truncate(s.title ?? '(untitled)', 46),
      ...(projectPath ? [] : [s.projectId ? (projects.get(s.projectId) ?? '?') : '–']),
      s.model ?? '–',
      String(s.messageCount),
      formatCost(s.totalCost || null),
      timeAgo(s.updatedAt),
    ]),
  );
}

export function sessionToMarkdown(session: Session, messages: StoredMessage[]): string {
  const lines = [
    `# ${session.title ?? 'Untitled session'}`,
    '',
    `- Session: \`${session.id}\``,
    `- Model: ${session.model ?? '–'}`,
    `- Created: ${new Date(session.createdAt).toISOString()}`,
    `- Tokens: ${session.promptTokens} in / ${session.completionTokens} out · Cost: ${formatCost(session.totalCost)}`,
    '',
  ];
  for (const { message, model } of messages) {
    const heading = message.role === 'assistant' ? `## Assistant${model ? ` · ${model}` : ''}` : `## ${message.role[0]!.toUpperCase()}${message.role.slice(1)}`;
    lines.push(heading, '');
    if (message.role === 'assistant' && message.reasoning) lines.push('<details><summary>Reasoning</summary>', '', message.reasoning, '', '</details>', '');
    lines.push(messageText(message), '');
    if (message.role === 'assistant') for (const call of message.tool_calls ?? []) lines.push(`> tool call: \`${call.function.name}(${call.function.arguments})\``, '');
  }
  return lines.join('\n');
}

/** Prints the session's family: its root and every fork/branch, marking `currentId`. */
export function printSessionTree(sessionId: string, currentId = sessionId): void {
  const walk = (node: SessionNode, prefix: string, last: boolean, isRoot: boolean) => {
    const s = node.session;
    const here = s.id === currentId ? c.green('  ← you are here') : '';
    const from = node.branchedAfterTurn !== null ? c.dim(` · after turn ${node.branchedAfterTurn}`) : '';
    const branch = isRoot ? '' : last ? '└─ ' : '├─ ';
    out(`${prefix}${branch}${c.cyan(shortId(s.id))}  ${truncate(s.title ?? '(untitled)', 50)}${from}${c.dim(` · ${s.messageCount} msgs · ${timeAgo(s.updatedAt)}`)}${here}`);
    const childPrefix = isRoot ? '' : prefix + (last ? '   ' : '│  ');
    node.children.forEach((child, i) => walk(child, childPrefix, i === node.children.length - 1, false));
  };
  walk(sessionTree(getAgent().store, sessionId), '', true, true);
}

export function printTranscript(messages: StoredMessage[], max = Infinity): void {
  const shown = messages.slice(-max);
  if (shown.length < messages.length) out(c.dim(`… ${messages.length - shown.length} earlier messages`));
  for (const { message, meta } of shown) {
    if (message.role === 'user') out(`${c.cyan('›')} ${messageText(message)}`);
    else if (message.role === 'assistant' && messageText(message)) out(`${messageText(message)}\n`);
    else if (message.role === 'tool') {
      const mark = meta?.isError ? c.red('✗') : c.magenta('⚙');
      out(`${mark} ${c.bold(String(meta?.tool ?? 'tool'))} ${c.dim(truncate(String(meta?.summary ?? ''), 120))}`);
    }
  }
}

export function registerSessionCommands(program: Command): void {
  const cmd = program.command('sessions').alias('session').description('browse, search and export saved sessions');

  cmd
    .command('list', { isDefault: true })
    .alias('ls')
    .description('sessions in the current project')
    .option('-a, --all', 'every project')
    .option('-n, --limit <n>', 'how many', '20')
    .action((flags: { all?: boolean; limit: string }) => printSessionList(flags.all ? null : process.cwd(), Number(flags.limit)));

  cmd
    .command('show <id>')
    .description('print a session transcript')
    .action((id: string) => {
      const agent = getAgent();
      const session = agent.store.sessions.resolve(id);
      out(c.bold(session.title ?? '(untitled)') + c.dim(`  ${session.id} · ${session.model ?? '–'}`));
      out();
      printTranscript(agent.store.messages.list(session.id));
    });

  cmd
    .command('export <id>')
    .description('export a session as Markdown')
    .option('-o, --output <file>', 'write to a file instead of stdout')
    .action((id: string, flags: { output?: string }) => {
      const agent = getAgent();
      const session = agent.store.sessions.resolve(id);
      const md = sessionToMarkdown(session, agent.store.messages.list(session.id));
      if (flags.output) {
        writeFileSync(flags.output, md, 'utf8');
        success(`Wrote ${flags.output}`);
      } else out(md);
    });

  cmd
    .command('search <query...>')
    .description('full-text search across all sessions')
    .option('-n, --limit <n>', 'how many results', '20')
    .action((query: string[], flags: { limit: string }) => {
      const hits = getAgent().store.messages.search(query.join(' '), Number(flags.limit));
      if (hits.length === 0) return out('No matches.');
      for (const h of hits) {
        const snippet = h.snippet.replace(/\[([^\]]*)\]/g, (_, w: string) => c.yellow(w)).replace(/\s+/g, ' ');
        out(`${c.cyan(shortId(h.sessionId))} ${c.bold(truncate(h.sessionTitle ?? '(untitled)', 40))} ${c.dim(`#${h.seq} ${h.role}`)}`);
        out(`  ${snippet}`);
      }
    });

  cmd
    .command('remove <id>')
    .alias('rm')
    .description('delete a session')
    .option('-y, --yes', 'do not ask for confirmation')
    .action(async (id: string, flags: { yes?: boolean }) => {
      const agent = getAgent();
      const session = agent.store.sessions.resolve(id);
      if (!flags.yes && !(await confirm(`Delete "${session.title ?? shortId(session.id)}"?`))) return;
      agent.store.sessions.delete(session.id);
      success('Deleted');
    });

  cmd
    .command('tree <id>')
    .description('show a session with all its forks and branches')
    .action((id: string) => printSessionTree(getAgent().store.sessions.resolve(id).id));

  cmd
    .command('stats')
    .description('token and cost totals')
    .action(() => {
      const t = getAgent().store.sessions.totals();
      out(`${t.sessions} sessions · ${formatTokens(t.promptTokens)} in · ${formatTokens(t.completionTokens)} out · ${formatCost(t.cost)}`);
    });
}
