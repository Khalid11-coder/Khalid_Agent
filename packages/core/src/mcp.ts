import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { APP_VERSION, type JsonSchema } from '@khalid-agent/shared';
import { ToolError, defineTool, type Tool } from '@khalid-agent/tools';
import type { McpServerConfig, ResolvedMcpServer } from './extensions.js';

/**
 * MCP client: connects to the configured servers (stdio or Streamable HTTP), lists their tools and exposes
 * each as a regular agent tool named `mcp__<server>__<tool>`. Connections are shared by every conversation
 * in the process and keyed by the config's fingerprint, so editing a server's config reconnects it.
 */

const CONNECT_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_CHARS = 30_000;

interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema: JsonSchema;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; title?: string };
}

interface Connection {
  server: ResolvedMcpServer;
  client: Client;
  tools: McpToolInfo[];
  evict: () => void;
}

export interface McpServerStatus {
  name: string;
  scope: ResolvedMcpServer['scope'];
  trusted: boolean;
  state: 'connected' | 'error' | 'disabled' | 'untrusted';
  tools: string[];
  error?: string;
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '_');

/** Tool names must match ^[a-zA-Z0-9_-]{1,64}$ for most providers. */
export function mcpToolName(server: string, tool: string): string {
  const full = `mcp__${safe(server)}__${safe(tool)}`;
  if (full.length <= 64) return full;
  const hash = createHash('sha256').update(`${server}\0${tool}`).digest('hex').slice(0, 8);
  return `${full.slice(0, 55)}_${hash}`;
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms);
    promise.then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e: unknown) => (clearTimeout(timer), reject(e)),
    );
  });
}

function transportFor(config: McpServerConfig) {
  if ('command' in config) {
    return new StdioClientTransport({
      command: config.command,
      args: config.args ?? [],
      env: { ...getDefaultEnvironment(), ...config.env },
      cwd: config.cwd,
      stderr: 'pipe',
    });
  }
  return new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers ?? {} } });
}

/** MCP content blocks → text for the model. */
function contentToText(result: { content?: unknown[]; structuredContent?: unknown }): string {
  const parts: string[] = [];
  for (const raw of result.content ?? []) {
    const c = raw as { type?: string; text?: string; mimeType?: string; uri?: string; resource?: { uri?: string; text?: string } };
    if (c.type === 'text' && typeof c.text === 'string') parts.push(c.text);
    else if (c.type === 'image' || c.type === 'audio') parts.push(`[${c.type} ${c.mimeType ?? ''}]`);
    else if (c.type === 'resource') parts.push(c.resource?.text ?? `[resource ${c.resource?.uri ?? ''}]`);
    else if (c.type === 'resource_link') parts.push(`[resource ${c.uri ?? ''}]`);
    else parts.push(JSON.stringify(c));
  }
  if (!parts.length && result.structuredContent !== undefined) parts.push(JSON.stringify(result.structuredContent, null, 2));
  const text = parts.join('\n').trim() || '(no output)';
  return text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n… [output truncated]` : text;
}

export class McpManager {
  private readonly connections = new Map<string, Promise<Connection>>();

  private connect(server: ResolvedMcpServer): Promise<Connection> {
    let pending = this.connections.get(server.fingerprint);
    if (!pending) {
      pending = (async () => {
        const client = new Client({ name: 'khalid-agent', version: APP_VERSION });
        const evict = () => {
          if (this.connections.get(server.fingerprint) === pending) {
            this.connections.delete(server.fingerprint);
          }
        };
        client.onclose = evict;
        try {
          await withTimeout(client.connect(transportFor(server.config)), CONNECT_TIMEOUT_MS, `Connecting to MCP server "${server.name}"`);
          const tools: McpToolInfo[] = [];
          let cursor: string | undefined;
          do {
            const page = await client.listTools(cursor ? { cursor } : {});
            tools.push(...(page.tools as McpToolInfo[]));
            cursor = page.nextCursor;
          } while (cursor);
          return { server, client, tools, evict };
        } catch (err) {
          evict();
          await client.close().catch(() => {});
          throw err;
        }
      })();
      this.connections.set(server.fingerprint, pending);
    }
    return pending;
  }

  private wrap(conn: Connection, info: McpToolInfo): Tool {
    const schema = info.inputSchema && typeof info.inputSchema === 'object' ? info.inputSchema : { type: 'object', properties: {} };
    return defineTool<Record<string, unknown>>({
      name: mcpToolName(conn.server.name, info.name),
      description: `[MCP: ${conn.server.name}] ${info.description ?? info.annotations?.title ?? info.name}`,
      parameters: { type: 'object', ...schema },
      // Servers mark read-only tools; anything else may have side effects, so it is asked about in ask mode.
      risk: info.annotations?.readOnlyHint ? 'read' : 'execute',
      summary: (input) => {
        const text = JSON.stringify(input);
        return text.length > 120 ? `${text.slice(0, 117)}…` : text;
      },
      async run(input, ctx) {
        try {
          const result = await conn.client.callTool({ name: info.name, arguments: input }, undefined, { signal: ctx.signal, timeout: CALL_TIMEOUT_MS });
          return { output: contentToText(result as { content?: unknown[] }), isError: Boolean(result.isError), meta: { mcpServer: conn.server.name } };
        } catch (err) {
          const transportBroken = !ctx.signal?.aborted && (!(err instanceof McpError) || err.code === ErrorCode.ConnectionClosed);
          if (transportBroken) {
            conn.evict();
            void conn.client.close().catch(() => {});
          }
          throw new ToolError(`MCP server "${conn.server.name}" failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });
  }

  /** Tools from every usable server; servers that fail are reported in `errors` (never thrown). */
  async tools(servers: ResolvedMcpServer[]): Promise<{ tools: Tool[]; errors: { server: string; error: string }[] }> {
    const usable = servers.filter((s) => s.trusted && !s.config.disabled);
    const results = await Promise.allSettled(usable.map((s) => this.connect(s)));
    const tools: Tool[] = [];
    const errors: { server: string; error: string }[] = [];
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') tools.push(...r.value.tools.map((t) => this.wrap(r.value, t)));
      else errors.push({ server: usable[i]!.name, error: r.reason instanceof Error ? r.reason.message : String(r.reason) });
    });
    return { tools, errors };
  }

  async status(servers: ResolvedMcpServer[]): Promise<McpServerStatus[]> {
    return Promise.all(
      servers.map(async (s): Promise<McpServerStatus> => {
        const base = { name: s.name, scope: s.scope, trusted: s.trusted, tools: [] as string[] };
        if (!s.trusted) return { ...base, state: 'untrusted' };
        if (s.config.disabled) return { ...base, state: 'disabled' };
        try {
          const conn = await this.connect(s);
          return { ...base, state: 'connected', tools: conn.tools.map((t) => t.name) };
        } catch (err) {
          return { ...base, state: 'error', error: err instanceof Error ? err.message : String(err) };
        }
      }),
    );
  }

  async closeAll(): Promise<void> {
    const all = [...this.connections.values()];
    this.connections.clear();
    await Promise.allSettled(all.map(async (p) => (await p).client.close()));
  }
}
