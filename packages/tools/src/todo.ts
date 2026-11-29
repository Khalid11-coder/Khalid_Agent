import type { Todo } from '@khalid-agent/shared';
import { defineTool } from './types.js';

export const todoWriteTool = defineTool<{ todos: Todo[] }>({
  name: 'todo_write',
  description:
    'Replace your task list for the current request. Use it for work with 3+ steps: list the steps, keep at most one ' +
    '"in_progress" while working, mark steps "completed" as soon as they are done, or mark a step "blocked" if an external ' +
    'or environment constraint (e.g. headless GUI display or missing system dependency) prevents completing it. The user sees this list.',
  parameters: {
    type: 'object',
    properties: {
      todos: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            content: { type: 'string', description: 'Short imperative description of the step' },
            status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'blocked'] },
          },
          required: ['content', 'status'],
        },
      },
    },
    required: ['todos'],
  },
  risk: 'read',
  summary: (i) => {
    const done = i.todos.filter((t) => t.status === 'completed').length;
    const blocked = i.todos.filter((t) => t.status === 'blocked').length;
    return blocked > 0 ? `${done}/${i.todos.length} done (${blocked} blocked)` : `${done}/${i.todos.length} done`;
  },
  async run(input, ctx) {
    ctx.state.todos = input.todos.map((t) => ({ content: t.content, status: t.status }));
    const done = input.todos.filter((t) => t.status === 'completed').length;
    const blocked = input.todos.filter((t) => t.status === 'blocked').length;
    const suffix = blocked > 0 ? `, ${blocked} blocked` : '';
    return { output: `Todo list updated (${done}/${input.todos.length} done${suffix}).`, meta: { todos: ctx.state.todos } };
  },
});
