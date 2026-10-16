import type { Todo } from '@khalid-agent/shared';
import { defineTool } from './types.js';

export const todoWriteTool = defineTool<{ todos: Todo[] }>({
  name: 'todo_write',
  description:
    'Replace your task list for the current request. Use it for work with 3+ steps: list the steps, keep exactly one ' +
    '"in_progress" while working, and mark steps "completed" as soon as they are done. The user sees this list.',
  parameters: {
    type: 'object',
    properties: {
      todos: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            content: { type: 'string', description: 'Short imperative description of the step' },
            status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
          },
          required: ['content', 'status'],
        },
      },
    },
    required: ['todos'],
  },
  risk: 'read',
  summary: (i) => `${i.todos.filter((t) => t.status === 'completed').length}/${i.todos.length} done`,
  async run(input, ctx) {
    ctx.state.todos = input.todos.map((t) => ({ content: t.content, status: t.status }));
    const done = input.todos.filter((t) => t.status === 'completed').length;
    return { output: `Todo list updated (${done}/${input.todos.length} done).`, meta: { todos: ctx.state.todos } };
  },
});
