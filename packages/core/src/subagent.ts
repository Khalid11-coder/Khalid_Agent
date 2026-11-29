import { defineTool, type Tool } from '@khalid-agent/tools';
import type { AgentEvent, ApprovalDecision, ApprovalRequest, Conversation, PermissionMode } from './conversation.js';
import type { TaskExecution } from './tasks.js';

/**
 * Sub-agents: the `agent` tool hands a self-contained task to a fresh conversation (its own context window)
 * and returns only its final report. Good for broad research — reading twenty files costs the main
 * conversation one tool result — and for independent subtasks.
 *
 *   research (default)  read-only tools; several can run at the same time
 *   general             the parent's tools; changes still go through the parent's approvals and rules
 *
 * Sub-agents cannot start sub-agents. Their sessions are stored (kind "subagent", linked to the parent)
 * but hidden from chat lists; their usage is added to the parent session's totals.
 */

export const SUBAGENT_MAX_STEPS = 30;

export const SUBAGENT_INSTRUCTIONS = [
  'You are a sub-agent: another agent gave you the task below and will receive only your final message.',
  'Work autonomously — you cannot ask questions; state assumptions instead.',
  'Finish with a complete, self-contained report: findings, exact file paths and line numbers, code excerpts that matter,',
  'and what you changed (if anything). Do not mention that you are a sub-agent.',
].join('\n');

export interface AgentToolDeps {
  parent: Conversation;
  /** Tools a "general" sub-agent may use (never including this tool). */
  tools: Tool[];
  mode: PermissionMode;
  approve?: (request: ApprovalRequest) => Promise<ApprovalDecision>;
  emit: (event: AgentEvent) => void;
  execution?: TaskExecution;
}

export function createAgentTool(deps: AgentToolDeps): Tool<{ task: string; description?: string; mode?: 'research' | 'general' }> {
  return defineTool({
    name: 'agent',
    description:
      'Delegate a self-contained task to a sub-agent with a fresh context, and get back only its final report. ' +
      'Use it for broad research across many files, or for independent subtasks. The sub-agent sees nothing of this ' +
      'conversation, so describe the task completely (goal, relevant paths, what to report). mode "research" (default) ' +
      'is read-only and several research agents can run in parallel; "general" can also edit files and run commands.',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Complete instructions for the sub-agent' },
        description: { type: 'string', description: 'A 3–6 word label shown to the user' },
        mode: { type: 'string', enum: ['research', 'general'] },
      },
      required: ['task'],
    },
    risk: 'read', // its own tool calls are permission-checked individually
    summary: (i) => `${i.mode === 'general' ? '[general] ' : ''}${i.description ?? i.task.slice(0, 80)}`,
    async run(input, ctx) {
      const general = input.mode === 'general';
      const sub = deps.parent.spawnSubagent(input.description ?? input.task.slice(0, 60), SUBAGENT_INSTRUCTIONS);
      const callId = ctx.callId ?? '';
      const forwarded = new Set<AgentEvent['type']>(['step_start', 'tool_start', 'tool_end', 'compaction_start', 'compaction_end']);
      const result = await sub.send(input.task, {
        execution: deps.execution,
        signal: ctx.signal,
        tools: general ? deps.tools : deps.tools.filter((t) => t.risk === 'read'),
        mode: general ? deps.mode : 'plan',
        approve: deps.approve,
        maxSteps: SUBAGENT_MAX_STEPS,
        autoTitle: false,
        onEvent: (event) => {
          if (forwarded.has(event.type)) deps.emit({ type: 'subagent', callId, sessionId: sub.id, event });
        },
      });
      deps.parent.addUsageFrom(result.usage, result.cost);
      const report = typeof result.message.content === 'string' && result.message.content.trim() ? result.message.content.trim() : '(The sub-agent returned no report.)';
      const note =
        result.finishReason === 'max_steps'
          ? '\n\n(The sub-agent stopped at its step limit; the report may be incomplete.)'
          : result.finishReason === 'loop_detected'
            ? '\n\n(The sub-agent was stopped by LoopGuard after repeating failing or redundant actions.)'
            : '';
      return {
        output: report + note,
        isError: result.finishReason === 'aborted' || result.finishReason === 'loop_detected',
        meta: { subagentSessionId: sub.id, steps: result.steps, toolCalls: result.toolCalls, cost: result.cost },
      };
    },
  });
}
