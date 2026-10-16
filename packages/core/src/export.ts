import { messageText, type Session, type StoredMessage } from '@khalid-agent/shared';

const usd = (n: number) => (n === 0 ? '$0' : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);

/** A readable Markdown transcript of a session (used by `ka sessions export` and the desktop app). */
export function sessionToMarkdown(session: Session, messages: StoredMessage[]): string {
  const lines = [
    `# ${session.title ?? 'Untitled session'}`,
    '',
    `- Session: \`${session.id}\``,
    `- Model: ${session.model ?? '–'}`,
    `- Created: ${new Date(session.createdAt).toISOString()}`,
    `- Tokens: ${session.promptTokens} in / ${session.completionTokens} out · Cost: ${usd(session.totalCost)}`,
    '',
  ];
  for (const { message, model } of messages) {
    const heading =
      message.role === 'assistant' ? `## Assistant${model ? ` · ${model}` : ''}` : `## ${message.role[0]!.toUpperCase()}${message.role.slice(1)}`;
    lines.push(heading, '');
    if (message.role === 'assistant' && message.reasoning) lines.push('<details><summary>Reasoning</summary>', '', message.reasoning, '', '</details>', '');
    lines.push(messageText(message), '');
    if (message.role === 'assistant') for (const call of message.tool_calls ?? []) lines.push(`> tool call: \`${call.function.name}(${call.function.arguments})\``, '');
  }
  return lines.join('\n');
}
