import { randomUUID } from 'node:crypto';
import type { AssistantMessage, ChatMessage, ToolCall, UserMessage } from '@khalid-agent/shared';
import type { Tool } from '@khalid-agent/tools';

/**
 * Tool calling for models without native function calling: tools are described in the system prompt and the
 * model replies with `<tool_call>{json}</tool_call>` blocks, which we parse back into regular ToolCalls.
 * History is stored in the canonical (native) form and converted on the way out, so a session can switch
 * between native and XML models freely.
 */

const OPEN = '<tool_call>';
const CLOSE = '</tool_call>';

export function xmlToolInstructions(tools: Tool[]): string {
  const list = tools
    .map((t) => `## ${t.name}\n${t.description}\nArguments (JSON Schema): ${JSON.stringify(t.parameters)}`)
    .join('\n\n');
  return [
    '# Tool calling',
    'You can call tools. To call one, write a block exactly like this, with a single JSON object inside:',
    '<tool_call>',
    '{"name": "read_file", "arguments": {"path": "src/index.ts"}}',
    '</tool_call>',
    'You may write several blocks in one reply. Write nothing after your last block: stop and wait.',
    'The results arrive in the next message inside <tool_result> blocks. Never write <tool_result> blocks yourself.',
    'When you need no more tools, answer normally without any <tool_call> block.',
    '',
    '# Available tools',
    list,
  ].join('\n');
}

function stripFences(s: string): string {
  return s
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
}

function toCall(body: string): ToolCall | null {
  const text = stripFences(body);
  const id = `call_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const name = typeof parsed.name === 'string' ? parsed.name : typeof parsed.tool === 'string' ? parsed.tool : '';
    const args = parsed.arguments ?? parsed.parameters ?? parsed.input ?? {};
    if (!name) return null;
    return { id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } };
  } catch {
    // Malformed JSON: keep the call so the tool runner can tell the model exactly what went wrong.
    const name = /"name"\s*:\s*"([^"]+)"/.exec(text)?.[1];
    return name ? { id, type: 'function', function: { name, arguments: text } } : null;
  }
}

/** Extracts `<tool_call>` blocks from assistant text. A final unclosed block (model stopped early) is accepted too. */
export function parseXmlToolCalls(text: string): { text: string; calls: ToolCall[] } {
  const calls: ToolCall[] = [];
  let rest = text.replace(/<tool_call>([\s\S]*?)<\/tool_call>/g, (_, body: string) => {
    const call = toCall(body);
    if (call) calls.push(call);
    return '';
  });
  const open = rest.lastIndexOf(OPEN);
  if (open >= 0) {
    const call = toCall(rest.slice(open + OPEN.length));
    if (call) {
      calls.push(call);
      rest = rest.slice(0, open);
    }
  }
  return { text: rest.replace(/\n{3,}/g, '\n\n').trim(), calls };
}

/** Converts an assistant message produced in XML mode into canonical form (text + tool_calls). */
export function extractXmlToolCalls(message: AssistantMessage): AssistantMessage {
  if (!message.content) return message;
  const { text, calls } = parseXmlToolCalls(message.content);
  if (calls.length === 0) return message;
  const out: AssistantMessage = { ...message, content: text || null, tool_calls: [...(message.tool_calls ?? []), ...calls] };
  return out;
}

/**
 * Hides `<tool_call>` blocks from streamed text so users see prose, not JSON.
 * Holds back a possible partial tag at the end of each chunk.
 */
export class ToolCallTextFilter {
  private buffer = '';
  private inside = false;

  push(delta: string): string {
    this.buffer += delta;
    let visible = '';
    for (;;) {
      if (this.inside) {
        const end = this.buffer.indexOf(CLOSE);
        if (end < 0) {
          this.buffer = this.buffer.slice(-(CLOSE.length - 1));
          return visible;
        }
        this.buffer = this.buffer.slice(end + CLOSE.length);
        this.inside = false;
        continue;
      }
      const start = this.buffer.indexOf(OPEN);
      if (start >= 0) {
        visible += this.buffer.slice(0, start);
        this.buffer = this.buffer.slice(start + OPEN.length);
        this.inside = true;
        continue;
      }
      const keep = partialSuffix(this.buffer, OPEN);
      visible += this.buffer.slice(0, this.buffer.length - keep);
      this.buffer = this.buffer.slice(this.buffer.length - keep);
      return visible;
    }
  }

  flush(): string {
    const out = this.inside ? '' : this.buffer;
    this.buffer = '';
    return out;
  }
}

/** Length of the longest suffix of `s` that is a proper prefix of `tag`. */
function partialSuffix(s: string, tag: string): number {
  for (let n = Math.min(s.length, tag.length - 1); n > 0; n--) if (tag.startsWith(s.slice(-n))) return n;
  return 0;
}

function renderCall(call: ToolCall): string {
  let args: unknown = call.function.arguments;
  try {
    args = JSON.parse(call.function.arguments);
  } catch {
    // keep the raw string
  }
  return `${OPEN}\n${JSON.stringify({ name: call.function.name, arguments: args })}\n${CLOSE}`;
}

const escapeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** Rewrites canonical history for an XML-mode model: tool calls become text, tool results become user messages. */
export function toXmlHistory(messages: ChatMessage[]): ChatMessage[] {
  const names = new Map<string, string>();
  const out: ChatMessage[] = [];
  const pushUser = (text: string) => {
    const last = out.at(-1);
    if (last?.role === 'user' && typeof last.content === 'string') (last as UserMessage).content = `${last.content}\n\n${text}`;
    else out.push({ role: 'user', content: text });
  };

  for (const m of messages) {
    if (m.role === 'assistant' && m.tool_calls?.length) {
      for (const call of m.tool_calls) names.set(call.id, call.function.name);
      const text = [m.content ?? '', ...m.tool_calls.map(renderCall)].filter(Boolean).join('\n\n');
      out.push({ role: 'assistant', content: text });
    } else if (m.role === 'tool') {
      const name = names.get(m.tool_call_id) ?? 'tool';
      pushUser(`<tool_result name="${escapeAttr(name)}" id="${escapeAttr(m.tool_call_id)}">\n${m.content}\n</tool_result>`);
    } else if (m.role === 'user' && typeof m.content === 'string') {
      pushUser(m.content);
    } else {
      out.push(m);
    }
  }
  return out;
}

export const INTERRUPTED_RESULT = 'Tool call was interrupted before it returned a result.';

/**
 * Makes history valid for strict APIs: every assistant tool call gets a result (synthetic if the run was
 * interrupted) and tool results without a matching call are dropped.
 */
export function repairToolHistory(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  let pending: string[] = [];
  const closePending = () => {
    for (const id of pending) out.push({ role: 'tool', tool_call_id: id, content: INTERRUPTED_RESULT });
    pending = [];
  };
  for (const m of messages) {
    if (m.role === 'tool') {
      const i = pending.indexOf(m.tool_call_id);
      if (i < 0) continue;
      pending.splice(i, 1);
      out.push(m);
      continue;
    }
    closePending();
    out.push(m);
    if (m.role === 'assistant' && m.tool_calls?.length) pending = m.tool_calls.map((c) => c.id);
  }
  closePending();
  return out;
}
