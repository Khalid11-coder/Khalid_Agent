import type { JsonSchema, Todo } from '@khalid-agent/shared';

/** read: no side effects · write: changes files · execute: runs programs. Drives the permission prompts. */
export type ToolRisk = 'read' | 'write' | 'execute';

/** Per-conversation state shared by tools. */
export interface ToolState {
  /** Files the agent has read (absolute path → mtimeMs at read time). Changing an existing file requires a fresh read. */
  readFiles: Map<string, number>;
  todos: Todo[];
}

export interface ToolContext {
  /** Project root. Tools refuse to change files outside it. */
  root: string;
  /** Directory relative paths resolve against. */
  cwd: string;
  signal: AbortSignal;
  state: ToolState;
}

export interface ToolResult {
  /** Text returned to the model. */
  output: string;
  isError?: boolean;
  /** Data for UIs (diffs, exit codes). Stored with the message, never sent to the model. */
  meta?: Record<string, unknown>;
}

export interface ToolPreview {
  /** Unified diff of the change the tool would make. */
  diff?: string;
}

export interface Tool<I = any> {
  name: string;
  description: string;
  /** JSON Schema (object) for the arguments. */
  parameters: JsonSchema;
  risk: ToolRisk;
  /** One line describing a call, e.g. the command or the file path. */
  summary(input: I): string;
  /** Computes what the call would do, for approval prompts. Throws if the call would fail. */
  preview?(input: I, ctx: ToolContext): Promise<ToolPreview>;
  run(input: I, ctx: ToolContext): Promise<ToolResult>;
}

/** An expected failure, reported to the model as a tool error (not a crash). */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolError';
  }
}

export const defineTool = <I>(tool: Tool<I>): Tool<I> => tool;

export function createToolState(): ToolState {
  return { readFiles: new Map(), todos: [] };
}
