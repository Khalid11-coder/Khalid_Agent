import type { Attachment } from './messages.js';
import type { Todo } from './sessions.js';

export type TaskStatus = 'queued' | 'running' | 'waiting_approval' | 'paused' | 'needs_review' | 'limit_reached' | 'completed' | 'failed' | 'cancelled' | 'invalidated';
export interface TaskLimits {
  maxSteps: number;
  maxDurationMs: number;
  /** USD based on configured model prices and reported usage, checked between requests. */
  maxCostUsd: number | null;
}
export interface TaskRequest {
  mode: 'ask' | 'auto' | 'plan';
  tools: boolean;
  attachments: Attachment[];
  model: string;
  memory?: boolean;
  mcp?: boolean;
  web?: boolean;
  subagents?: boolean;
  sessionRules?: { allow: string[]; ask: string[]; deny: string[] };
}
export interface Task {
  id: string;
  sessionId: string;
  goal: string;
  criteria: string[];
  steps: Todo[];
  status: TaskStatus;
  request: TaskRequest;
  limits: TaskLimits;
  modelCalls: number;
  cost: number;
  costKnown: boolean;
  elapsedMs: number;
  attempts: number;
  firstMessageSeq: number | null;
  pauseRequested: boolean;
  result: string | null;
  error: string | null;
  owner: string | null;
  ownerPid: number | null;
  heartbeatAt: number | null;
  startedAt: number | null;
  createdAt: number;
  updatedAt: number;
}
export interface TaskAction {
  id: string;
  taskId: string;
  sessionId: string;
  callId: string;
  tool: string;
  input: unknown;
  risk: 'read' | 'write' | 'execute';
  kind: 'tool' | 'hook';
  status: 'running' | 'succeeded' | 'failed' | 'unknown' | 'not_applied';
  result: { output: string; isError?: boolean; meta?: Record<string, unknown> } | null;
  resolution: string | null;
  createdAt: number;
  updatedAt: number;
}
export interface TaskEvent {
  id: number;
  taskId: string;
  type: string;
  data: unknown;
  createdAt: number;
}
export interface TaskDetail { task: Task; actions: TaskAction[]; events: TaskEvent[] }

export interface CriterionCheck {
  criterion: string;
  status: 'unverified' | 'passed_command' | 'failed_command' | 'unresolved' | 'stale';
  actionId: string | null;
}

/** Summarizes recorded commands only; cannot detect changes made outside the task journal. */
export function criterionChecks(criteria: string[], actions: TaskAction[]): CriterionCheck[] {
  return criteria.map((criterion) => {
    const index = actions.findLastIndex((action) => action.tool === 'verify_command' &&
      (action.input as { criterion?: unknown } | null)?.criterion === criterion);
    if (index < 0) return { criterion, status: 'unverified', actionId: null };
    const check = actions[index]!;
    if (check.status !== 'succeeded' && check.status !== 'failed') return { criterion, status: 'unresolved', actionId: check.id };
    // Include overlapping effects, not just actions started after the check.
    if (actions.some((a, i) => a.id !== check.id && a.risk !== 'read' &&
      (i > index || (i < index && (a.status === 'running' || a.status === 'unknown' || a.updatedAt >= check.createdAt))))) {
      return { criterion, status: 'stale', actionId: check.id };
    }
    const recorded = check.result?.meta?.verification as { passed?: unknown } | undefined;
    if (typeof recorded?.passed !== 'boolean') return { criterion, status: 'unresolved', actionId: check.id };
    return { criterion, status: recorded.passed && check.status === 'succeeded' ? 'passed_command' : 'failed_command', actionId: check.id };
  });
}
