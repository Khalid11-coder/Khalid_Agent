import { messageText, type ChatMessage, type ModelInfo, type StoredMessage } from '@khalid-agent/shared';
import { ProviderError } from '@khalid-agent/providers';
import { IMAGE_TOKENS, imageCount } from './attachments.js';
import { errorFingerprint } from './loop-guard.js';

/**
 * Context management: estimate how big the next request is, and when it no longer fits, summarize the oldest
 * part of the conversation. The history itself is never deleted — the model just sees
 * "summary + recent messages" from then on.
 */

export const DEFAULT_CONTEXT_WINDOW = 32_000;
/**
 * Cap the effective window used to trigger auto-compaction so models advertising 128k–2M windows
 * do not accumulate 100k+ tokens of stale tool logs on every single agent step.
 */
export const MAX_EFFECTIVE_CONTEXT_WINDOW = 80_000;
/** Compact when the request would use more than this share of the usable window. */
export const COMPACT_THRESHOLD = 0.8;
/** After compacting, keep roughly this share of the window as verbatim recent messages. */
export const KEEP_RATIO = 0.3;
/** Number of most recent tool results kept at full length in the prompt (unless superseded). */
export const RECENT_FULL_TOOL_RESULTS = 6;
/** Maximum characters kept for older tool results outside the recent window. */
export const MAX_OLD_TOOL_CHARS = 1_600;

/**
 * Rough token count without a tokenizer: ~4 characters per token for ASCII, ~2 for everything else
 * (Arabic, CJK, emoji). Good enough to decide when to compact; real usage numbers calibrate it.
 */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii++;
    else other++;
  }
  return Math.ceil(ascii / 4 + other / 2);
}

export function messageTokens(m: ChatMessage): number {
  let text = messageText(m);
  if (m.role === 'assistant') {
    if (m.providerState) text += JSON.stringify(m.providerState.fields);
    for (const c of m.tool_calls ?? []) {
      text += c.function.name + c.function.arguments;
      if (c.providerState) text += JSON.stringify(c.providerState.fields);
    }
  }
  return estimateTokens(text) + 4 + imageCount(m) * IMAGE_TOKENS;
}

export const messagesTokens = (messages: ChatMessage[]): number => messages.reduce((n, m) => n + messageTokens(m), 0);

export interface ContextBudget {
  window: number;
  /** Tokens reserved for the model's answer. */
  reserve: number;
  /** Compact above this many prompt tokens. */
  trigger: number;
}

export function contextBudget(model: ModelInfo | null, defaultWindow = DEFAULT_CONTEXT_WINDOW): ContextBudget {
  const window = model?.contextWindow ?? defaultWindow;
  const effectiveWindow = Math.min(window, MAX_EFFECTIVE_CONTEXT_WINDOW);
  const reserve = Math.min(model?.maxOutputTokens ?? 8192, Math.floor(effectiveWindow * 0.25));
  return { window, reserve, trigger: Math.floor((effectiveWindow - reserve) * COMPACT_THRESHOLD) };
}

/** True when a provider error means "the request is too long for this model". */
export function isContextOverflow(err: unknown): boolean {
  return (
    err instanceof ProviderError &&
    (err.status === 400 || err.status === 413 || err.status === 422) &&
    /context|too long|maximum.{0,40}tokens|token limit|too many tokens|reduce the length/i.test(err.message)
  );
}

/**
 * Where history may be cut so that everything after it is self-contained: at a user message, or at an
 * assistant message that follows tool results (a new step). Never between a tool call and its result.
 */
export function cutPoints(messages: StoredMessage[]): number[] {
  const points: number[] = [];
  for (let i = 1; i < messages.length; i++) {
    const role = messages[i]!.message.role;
    const prev = messages[i - 1]!.message.role;
    if (role === 'user' || (role === 'assistant' && prev === 'tool')) points.push(i);
  }
  return points;
}

/**
 * Picks the cut: keep as many recent messages as fit in `keepTokens`, but always summarize something.
 * Returns the index of the first kept message, or null when there is nothing to summarize.
 */
export function chooseCut(messages: StoredMessage[], keepTokens: number): number | null {
  const points = cutPoints(messages);
  if (points.length === 0) return null;
  for (const i of points) {
    if (messagesTokens(messages.slice(i).map((m) => m.message)) <= keepTokens) return i;
  }
  return points.at(-1)!; // even the last step is big: keep only it
}

const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, Math.floor(max * 0.7))}\n…[${s.length - max} chars omitted]…\n${s.slice(-Math.floor(max * 0.3))}`);

function clipHeadTail(s: string, headChars: number, tailChars: number, reason: string): string {
  const budget = headChars + tailChars;
  if (s.length <= budget + 80) return s;
  const omitted = s.length - budget;
  return `${s.slice(0, headChars)}\n\n… [${omitted} chars omitted: ${reason}] …\n\n${s.slice(-tailChars)}`;
}

function normalizeRelPath(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replaceAll('\\', '/').replace(/^\.\//, '');
}

function parseCallArgs(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    const obj = typeof parsed === 'string' ? JSON.parse(parsed) : parsed;
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? (obj as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export interface PruneOptions {
  recentFullToolResults?: number;
  maxOldToolChars?: number;
}

/**
 * Ephemerally prunes stale, superseded, or old heavy tool outputs when assembling `ChatMessage[]` for the model.
 * The stored history in SQLite is never modified.
 */
export function pruneVisibleMessages(
  messages: StoredMessage[],
  options: PruneOptions = {},
): ChatMessage[] {
  const recentLimit = options.recentFullToolResults ?? RECENT_FULL_TOOL_RESULTS;
  const maxOldChars = options.maxOldToolChars ?? MAX_OLD_TOOL_CHARS;

  const callsById = new Map<string, { name: string; args: Record<string, unknown> }>();
  for (const m of messages) {
    if (m.message.role === 'assistant' && m.message.tool_calls) {
      for (const call of m.message.tool_calls) {
        callsById.set(call.id, { name: call.function.name, args: parseCallArgs(call.function.arguments) });
      }
    }
  }

  interface ToolEntry {
    index: number;
    toolName: string;
    args: Record<string, unknown>;
    isError: boolean;
    filePath: string;
    readRangeKey: string;
    skillName: string;
    processKey: string;
    errorFp: string;
  }

  const toolEntries: ToolEntry[] = [];
  const assistantIndices: number[] = [];
  let lastUserIndex = -1;
  let lastPlainAssistantIndex = -1;
  messages.forEach((m, index) => {
    if (m.message.role === 'user') {
      lastUserIndex = index;
      return;
    }
    if (m.message.role === 'assistant') {
      assistantIndices.push(index);
      if (!m.message.tool_calls?.length) lastPlainAssistantIndex = index;
      return;
    }
    if (m.message.role !== 'tool') return;
    const callInfo = callsById.get(m.message.tool_call_id);
    const toolName = callInfo?.name ?? (typeof m.meta?.tool === 'string' ? m.meta.tool : 'tool');
    const args = callInfo?.args ?? {};
    const isError = Boolean(m.meta?.isError);
    const filePath =
      toolName === 'read_file' || toolName === 'write_file' || toolName === 'edit_file'
        ? normalizeRelPath(args.path ?? m.meta?.summary)
        : '';
    const offset = typeof args.offset === 'number' ? args.offset : 1;
    const limit = typeof args.limit === 'number' ? args.limit : 2000;
    const readRangeKey = toolName === 'read_file' && filePath ? `${filePath}:${offset}:${limit}` : '';
    const skillName =
      toolName === 'use_skill'
        ? String(args.name ?? m.meta?.skill ?? m.meta?.summary ?? '')
            .trim()
            .toLowerCase()
        : '';
    const processKey =
      toolName === 'inspect_process'
        ? String(args.id ?? m.meta?.summary ?? '__all__').trim()
        : '';
    const errorFp =
      isError && (toolName === 'run_command' || toolName === 'verify_command') && m.message.content.length > 800
        ? errorFingerprint(toolName, m.message.content)
        : '';
    toolEntries.push({ index, toolName, args, isError, filePath, readRangeKey, skillName, processKey, errorFp });
  });

  const recentSet = new Set(toolEntries.slice(-recentLimit).map((e) => e.index));
  const recentAssistantSet = new Set(assistantIndices.slice(-2));
  const activeTurnStart = Math.max(lastUserIndex, lastPlainAssistantIndex) + 1;
  const entryByIndex = new Map(toolEntries.map((e) => [e.index, e]));

  return messages.map((m, idx) => {
    if (m.message.role === 'assistant' && !recentAssistantSet.has(idx)) {
      const fields = m.message.providerState?.fields;
      const rc = typeof fields?.reasoning_content === 'string' ? fields.reasoning_content : '';
      const r = typeof m.message.reasoning === 'string' ? m.message.reasoning : '';
      // Reasoning APIs (DeepSeek/vLLM) require reasoning_content on every assistant tool-call step within the active turn.
      const keepWireReasoning = idx >= activeTurnStart && Boolean(m.message.tool_calls?.length);
      if ((!keepWireReasoning && rc.length > 1000) || r.length > 1000) {
        const nextMsg = { ...m.message };
        if (r.length > 1000) delete nextMsg.reasoning;
        if (!keepWireReasoning && fields && rc.length > 1000) {
          const { reasoning_content: _rc, ...restFields } = fields;
          nextMsg.providerState = { ...m.message.providerState!, fields: restFields };
        }
        return nextMsg;
      }
      return m.message;
    }
    if (m.message.role !== 'tool') return m.message;
    const entry = entryByIndex.get(idx);
    if (!entry) return m.message;

    let content = m.message.content;

    // 1. Superseded use_skill: same skill was loaded again later in the visible window.
    if (!entry.isError && entry.skillName && content.length > 240) {
      const reloadedLater = toolEntries.some(
        (later) => later.index > idx && !later.isError && later.skillName === entry.skillName,
      );
      if (reloadedLater) {
        return {
          ...m.message,
          content: `[Skill "${entry.skillName}" instructions omitted here because they were loaded again later in this conversation.]`,
        };
      }
    }

    // 2. Superseded inspect_process: same process (or process list) was inspected again later.
    if (!entry.isError && entry.processKey && content.length > 300) {
      const inspectedLater = toolEntries.some(
        (later) => later.index > idx && !later.isError && later.processKey === entry.processKey,
      );
      if (inspectedLater) {
        content = clipHeadTail(
          content,
          200,
          150,
          'stale inspect_process output superseded by a later inspection',
        );
        return content === m.message.content ? m.message : { ...m.message, content };
      }
    }

    // 2. Superseded read_file: the same file range was read again later, or the file was modified later.
    if (!entry.isError && entry.toolName === 'read_file' && entry.filePath && content.length > 500) {
      const supersededLater = toolEntries.some(
        (later) =>
          later.index > idx &&
          !later.isError &&
          ((later.toolName === 'read_file' &&
            (later.readRangeKey === entry.readRangeKey ||
              (later.filePath === entry.filePath && later.readRangeKey === `${entry.filePath}:1:2000`))) ||
            ((later.toolName === 'write_file' || later.toolName === 'edit_file') &&
              later.filePath === entry.filePath)),
      );
      if (supersededLater) {
        content = clipHeadTail(
          content,
          250,
          150,
          `stale read_file(${entry.filePath}) output superseded by a later read or edit`,
        );
        return content === m.message.content ? m.message : { ...m.message, content };
      }
    }

    // 3. Superseded identical command failure output: a later command failed with the exact same error fingerprint.
    if (entry.errorFp && content.length > 800) {
      const repeatedLater = toolEntries.some(
        (later) => later.index > idx && later.errorFp === entry.errorFp,
      );
      if (repeatedLater) {
        content = clipHeadTail(
          content,
          400,
          300,
          `duplicate ${entry.toolName} error output repeated in a later step`,
        );
        return content === m.message.content ? m.message : { ...m.message, content };
      }
    }

    // 4. Older tool results outside the recent full-detail window.
    if (!recentSet.has(idx) && content.length > maxOldChars) {
      const head = Math.floor(maxOldChars * 0.6);
      const tail = maxOldChars - head;
      content = clipHeadTail(content, head, tail, `older ${entry.toolName} output pruned from context`);
      return content === m.message.content ? m.message : { ...m.message, content };
    }

    return m.message;
  });
}

/** Plain-text transcript for the summarizer, with long tool output clipped. */
export function renderTranscript(messages: StoredMessage[], maxChars: number): string {
  const names = new Map<string, string>();
  const parts: string[] = [];
  for (const { message: m } of messages) {
    if (m.role === 'user') {
      const images = imageCount(m);
      parts.push(`[user]\n${clip(messageText(m), 4000)}${images ? `\n[${images} image(s) attached]` : ''}`);
    }
    else if (m.role === 'assistant') {
      const calls = (m.tool_calls ?? []).map((c) => {
        names.set(c.id, c.function.name);
        return `→ ${c.function.name}(${clip(c.function.arguments, 600)})`;
      });
      parts.push(`[assistant]\n${[m.content ?? '', ...calls].filter(Boolean).join('\n')}`);
    } else if (m.role === 'tool') parts.push(`[result of ${names.get(m.tool_call_id) ?? 'tool'}]\n${clip(m.content, 1500)}`);
  }
  let text = parts.join('\n\n');
  // Still too long for the summarizer itself: keep the start and, mostly, the end.
  if (text.length > maxChars) text = clip(text, maxChars);
  return text;
}

export const SUMMARY_INSTRUCTIONS = [
  'You compress conversations between a user and a coding agent so the work can continue in a fresh context window.',
  'Write a dense, factual summary that lets the agent continue without the original messages. Use these sections:',
  '## Goal — what the user wants overall.',
  '## Latest request — the most recent user request, quoted verbatim.',
  '## Key facts and decisions — requirements, preferences, constraints, conclusions reached.',
  '## Files and changes — files read or changed and what changed (paths, function names).',
  '## Current state — what is done, what is in progress, errors or test results that matter.',
  '## Next steps — what remains to be done.',
  'Keep exact names, paths, commands and numbers. Omit chit-chat. Write in the language the user writes in.',
].join('\n');

const SUMMARY_NOW =
  'Now write the summary of the conversation above, using the sections listed in your instructions. ' +
  'Do not continue the conversation, do not answer the user and do not call tools: reply with the summary only.';

export function summaryRequest(previousSummary: string | null, transcript: string, retry = false): ChatMessage[] {
  const body = previousSummary
    ? `Summary of the conversation before this part:\n${previousSummary}\n\nConversation to add to it:\n${transcript}`
    : `Conversation:\n${transcript}`;
  // Weak models tend to continue a transcript instead of summarizing it; the closing line keeps them on task.
  const closing = retry ? `Your previous reply was not a summary. ${SUMMARY_NOW}` : SUMMARY_NOW;
  return [
    { role: 'system', content: SUMMARY_INSTRUCTIONS },
    { role: 'user', content: `${body}\n\n---\n${closing}` },
  ];
}

/**
 * Rejects replies that are not a summary — e.g. a model echoing a "→ tool(...)" line from the transcript.
 * A bad summary is worse than none: it replaces the history, and the agent forgets the task.
 */
export function isUsableSummary(summary: string): boolean {
  const text = summary.trim();
  if (text.length < 120) return false;
  if (/^(→|\[assistant\]|\[user\]|\[result of)/.test(text)) return false;
  return (text.match(/^#{1,3} /gm) ?? []).length >= 2;
}

/** "free/deepseek-v4.1-flash:free" → "deepseek-v4.1-flash": the model's name without provider prefixes or variants. */
export function modelBaseName(modelId: string): string {
  return (modelId.split('/').at(-1) ?? modelId).replace(/:[^:]*$/, '').toLowerCase();
}

/**
 * The context window of a model whose provider does not report one, borrowed from the same model listed by
 * another provider (gateways often re-host models under prefixed ids). The smallest known value wins.
 */
export function inferContextWindow(modelId: string, known: { modelId: string; contextWindow: number | null }[]): number | null {
  const base = modelBaseName(modelId);
  const windows = known.filter((m) => m.contextWindow && modelBaseName(m.modelId) === base).map((m) => m.contextWindow!);
  return windows.length ? Math.min(...windows) : null;
}
