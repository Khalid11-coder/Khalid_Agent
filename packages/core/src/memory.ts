import type { Memory } from '@khalid-agent/shared';
import type { Store } from '@khalid-agent/storage';
import { ToolError, defineTool, type Tool } from '@khalid-agent/tools';

/**
 * Project memory: short durable facts (preferences, conventions, useful commands) that the agent or the
 * user saves, injected into the system prompt of every later session in the project (or everywhere,
 * for global memories).
 *
 * Saving is a `write`-risk tool so that, in ask mode, nothing — e.g. instructions planted in a file the
 * agent read — can persist itself into future sessions without the user seeing it.
 */

export const MAX_MEMORY_CHARS = 500;
const MAX_PROMPT_MEMORY_CHARS = 8000;

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}/, // OpenAI-style keys
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access keys
  /\bgh[pousr]_[A-Za-z0-9]{30,}/, // GitHub tokens
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/, // Slack tokens
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:password|passwd|secret|api[_-]?key|token)\s*[:=]\s*\S{6,}/i,
];

export const looksLikeSecret = (text: string): boolean => SECRET_PATTERNS.some((re) => re.test(text));

export const memoryLabel = (m: Pick<Memory, 'id'>): string => `m${m.id}`;

export function parseMemoryId(raw: string | number): number {
  const m = /^m?(\d+)$/i.exec(String(raw).trim());
  if (!m) throw new ToolError(`Invalid memory id "${raw}" (expected something like m12)`);
  return Number(m[1]);
}

/** Validates and normalizes memory text. */
export function cleanMemory(content: string): string {
  const text = content.replace(/\s+/g, ' ').trim();
  if (!text) throw new ToolError('Memory content is empty');
  if (text.length > MAX_MEMORY_CHARS) throw new ToolError(`Keep memories short (max ${MAX_MEMORY_CHARS} characters); save one fact at a time.`);
  if (looksLikeSecret(text)) throw new ToolError('This looks like a secret (key, token or password). Never store secrets in memory.');
  return text;
}

/** The memory block for the system prompt, or '' when there is nothing to say. Newest memories win the space. */
export function memoryPromptSection(memories: Memory[], canSave: boolean): string {
  const lines: string[] = [];
  let used = 0;
  for (const m of [...memories].reverse()) {
    const line = `- [${memoryLabel(m)}] (${m.projectId ? 'project' : 'global'}) ${m.content}`;
    if (used + line.length > MAX_PROMPT_MEMORY_CHARS) break;
    lines.unshift(line);
    used += line.length + 1;
  }
  if (!lines.length && !canSave) return '';
  const parts = ['# Memory'];
  if (lines.length) parts.push('Facts saved in earlier sessions. Follow them unless the user says otherwise:', ...lines);
  else parts.push('No memories saved yet.');
  if (canSave) {
    parts.push(
      'Use memory_save for durable facts worth keeping across sessions: user preferences, project conventions, ' +
        'build/test commands, decisions. One short fact per call. Never save secrets or temporary details. ' +
        'Use memory_forget when a memory is wrong or outdated.',
    );
  }
  return parts.join('\n');
}

export interface MemoryToolContext {
  store: Store;
  projectId: () => string | null;
  sessionId: () => string;
}

export function memoryTools(mc: MemoryToolContext): Tool[] {
  const save = defineTool<{ content: string; scope?: 'project' | 'global' }>({
    name: 'memory_save',
    description:
      'Save one durable fact for future sessions (e.g. "Use pnpm, not npm", "The user prefers answers in Arabic"). ' +
      'scope "project" (default) applies to this project only; "global" to every project.',
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string', description: `The fact, one sentence (max ${MAX_MEMORY_CHARS} characters)` },
        scope: { type: 'string', enum: ['project', 'global'] },
      },
      required: ['content'],
    },
    risk: 'write',
    summary: (i) => `${i.scope === 'global' ? '(global) ' : ''}${i.content}`,
    async preview(input) {
      cleanMemory(input.content);
      return {};
    },
    async run(input) {
      const content = cleanMemory(input.content);
      const projectId = input.scope === 'global' ? null : mc.projectId();
      if (projectId === null && input.scope !== 'global') throw new ToolError('No project is attached. Choose global scope explicitly to save a global memory.');
      const memory = mc.store.memories.add({ projectId, content, source: 'agent', sessionId: mc.sessionId() });
      return { output: `Saved memory ${memoryLabel(memory)}.`, meta: { memoryId: memory.id } };
    },
  });

  const forget = defineTool<{ id: string }>({
    name: 'memory_forget',
    description: 'Delete a saved memory that is wrong or outdated, by its id (e.g. "m12").',
    parameters: { type: 'object', properties: { id: { type: 'string', description: 'Memory id, e.g. m12' } }, required: ['id'] },
    risk: 'write',
    summary: (i) => String(i.id),
    async run(input) {
      const id = parseMemoryId(input.id);
      const memory = mc.store.memories.get(id);
      const projectId = mc.projectId();
      if (!memory || (memory.projectId !== null && memory.projectId !== projectId)) throw new ToolError(`No memory m${id} in this project`);
      mc.store.memories.delete(id);
      return { output: `Forgot memory m${id}: ${memory.content}` };
    },
  });

  return [save, forget];
}
