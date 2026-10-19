import { messageText, type ChatMessage, type ModelInfo, type StoredMessage } from '@khalid-agent/shared';
import { ProviderError } from '@khalid-agent/providers';
import { IMAGE_TOKENS, imageCount } from './attachments.js';

/**
 * Context management: estimate how big the next request is, and when it no longer fits, summarize the oldest
 * part of the conversation. The history itself is never deleted — the model just sees
 * "summary + recent messages" from then on.
 */

export const DEFAULT_CONTEXT_WINDOW = 32_000;
/** Compact when the request would use more than this share of the usable window. */
export const COMPACT_THRESHOLD = 0.8;
/** After compacting, keep roughly this share of the window as verbatim recent messages. */
export const KEEP_RATIO = 0.3;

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
  if (m.role === 'assistant') for (const c of m.tool_calls ?? []) text += c.function.name + c.function.arguments;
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
  const reserve = Math.min(model?.maxOutputTokens ?? 8192, Math.floor(window * 0.25));
  return { window, reserve, trigger: Math.floor((window - reserve) * COMPACT_THRESHOLD) };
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
