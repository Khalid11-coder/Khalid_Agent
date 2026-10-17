#!/usr/bin/env node
// A tiny MCP server (stdio) for tests: echo (read-only), write_note (side effects), fail (error result).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'mock-mcp', version: '1.0.0' });
const notes = [];

server.registerTool(
  'echo',
  { description: 'Echo the text back', inputSchema: { text: z.string() }, annotations: { readOnlyHint: true } },
  async ({ text }) => ({ content: [{ type: 'text', text: `echo: ${text}` }] }),
);

server.registerTool('write_note', { description: 'Store a note', inputSchema: { note: z.string() } }, async ({ note }) => {
  notes.push(note);
  return { content: [{ type: 'text', text: `saved ${notes.length} note(s)` }] };
});

server.registerTool('fail', { description: 'Always fails', inputSchema: {} }, async () => ({
  content: [{ type: 'text', text: 'something went wrong' }],
  isError: true,
}));

await server.connect(new StdioServerTransport());
