/**
 * OpenAI-compatible chat shapes — the single wire format every provider speaks.
 */

export type JsonSchema = Record<string, unknown>;

/** Opaque continuation fields, replayed only to the same provider endpoint and model. */
export interface ProviderState {
  scope: string;
  fields: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
  providerState?: ProviderState;
}

export interface ToolDefinition {
  type: 'function';
  function: { name: string; description?: string; parameters: JsonSchema };
}

export type ToolChoice = 'auto' | 'none' | 'required' | { type: 'function'; function: { name: string } };

export interface TextPart {
  type: 'text';
  text: string;
}

export interface ImagePart {
  type: 'image_url';
  image_url: { url: string; detail?: 'auto' | 'low' | 'high' };
}

export type ContentPart = TextPart | ImagePart;

export interface SystemMessage {
  role: 'system';
  content: string;
}

export interface UserMessage {
  role: 'user';
  content: string | ContentPart[];
}

export interface AssistantMessage {
  role: 'assistant';
  content: string | null;
  tool_calls?: ToolCall[];
  /** Model "thinking" text. Stored locally, never sent back to the provider. */
  reasoning?: string;
  providerState?: ProviderState;
}

export interface ToolMessage {
  role: 'tool';
  content: string;
  tool_call_id: string;
}

export type ChatMessage = SystemMessage | UserMessage | AssistantMessage | ToolMessage;
export type Role = ChatMessage['role'];

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens?: number;
  reasoningTokens?: number;
}

export type FinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'aborted' | (string & {});

/** Normalized streaming events, identical across providers. */
export type StreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'tool_call_delta'; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: 'provider_state'; scope?: string; message?: Record<string, unknown>; toolCalls?: { index: number; fields: Record<string, unknown> }[] }
  | { type: 'usage'; usage: Usage }
  | { type: 'finish'; reason: FinishReason };

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
  temperature?: number;
  maxTokens?: number;
  /** Provider-specific fields merged into the request body as-is. */
  extraBody?: Record<string, unknown>;
}

/** A file attached to a user message. */
export interface Attachment {
  name: string;
  mimeType: string;
  kind: 'image' | 'text';
  /** A data: URL for images; the file's text for text files. */
  data: string;
  /** Bytes on disk (for display). */
  size: number;
}

/** Plain-text view of a message (used for search, titles and exports). */
export function messageText(message: ChatMessage): string {
  const { content } = message;
  if (content === null) return '';
  if (typeof content === 'string') return content;
  return content
    .filter((part): part is TextPart => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}
