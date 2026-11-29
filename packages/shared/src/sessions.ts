import type { ChatMessage } from './messages.js';

export interface Project {
  id: string;
  name: string;
  path: string;
  settings: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface Session {
  id: string;
  projectId: string | null;
  title: string | null;
  /** Model ref `<provider>/<model-id>` last used in this session. */
  model: string | null;
  systemPrompt: string | null;
  parentSessionId: string | null;
  forkedFromSeq: number | null;
  /** "subagent" sessions are runs of the agent tool, hidden from chat lists. */
  kind: 'chat' | 'subagent';
  promptTokens: number;
  completionTokens: number;
  totalCost: number;
  createdAt: number;
  updatedAt: number;
}

export interface SessionSummary extends Session {
  messageCount: number;
  taskCount: number;
}

export interface StoredMessage {
  id: number;
  sessionId: string;
  seq: number;
  message: ChatMessage;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cost: number | null;
  finishReason: string | null;
  /** UI-only data (tool name, diff, exit code…). Never sent to the model. */
  meta: Record<string, unknown> | null;
  createdAt: number;
}

/** A durable fact the agent (or user) saved, injected into future sessions. */
export interface Memory {
  id: number;
  /** null = global (every project). */
  projectId: string | null;
  content: string;
  source: 'agent' | 'user';
  /** Session it was saved in, if any. */
  sessionId: string | null;
  createdAt: number;
  updatedAt: number;
}

export type TodoStatus = 'pending' | 'in_progress' | 'completed' | 'blocked';

export interface Todo {
  content: string;
  status: TodoStatus;
}
