import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Project } from '@khalid-agent/shared';
import type { Store } from '@khalid-agent/storage';

/**
 * Configuration for things that run code on the user's machine: MCP servers and hooks.
 *
 * Three sources: global and per-project settings (stored in the database, written only by the user), and
 * the project's shared `.khalid/settings.json` (committed in the repo). Anything from the shared file is
 * inert until the user trusts it — a cloned repository must not be able to start processes on its own.
 * Trust is pinned to a fingerprint of the exact config, so a later edit of the file needs trusting again.
 */

export type McpServerConfig =
  | { command: string; args?: string[]; env?: Record<string, string>; cwd?: string; disabled?: boolean }
  | { url: string; headers?: Record<string, string>; disabled?: boolean };

export type HookEvent = 'PreToolUse' | 'PostToolUse' | 'UserPromptSubmit' | 'Stop';
export const HOOK_EVENTS: readonly HookEvent[] = ['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop'];

export interface HookConfig {
  /** Regular expression matched against the tool name (PreToolUse/PostToolUse). Empty = every tool. */
  matcher?: string;
  command: string;
  /** Seconds. Default 60. */
  timeout?: number;
}

export type HooksConfig = Partial<Record<HookEvent, HookConfig[]>>;

export type ExtensionScope = 'global' | 'project' | 'project-file';

export interface ResolvedMcpServer {
  name: string;
  config: McpServerConfig;
  scope: ExtensionScope;
  fingerprint: string;
  /** false only for shared-file entries the user has not trusted yet. */
  trusted: boolean;
}

export interface ResolvedHook {
  event: HookEvent;
  hook: HookConfig;
  scope: ExtensionScope;
  fingerprint: string;
  trusted: boolean;
}

export const PROJECT_SETTINGS_FILE = '.khalid/settings.json';

export interface ProjectSettingsFile {
  mcpServers?: Record<string, McpServerConfig>;
  hooks?: HooksConfig;
  permissions?: unknown;
}

export function readProjectSettingsFile(root: string): { settings: ProjectSettingsFile; error?: string } {
  const file = join(root, PROJECT_SETTINGS_FILE);
  if (!existsSync(file)) return { settings: {} };
  try {
    return { settings: JSON.parse(readFileSync(file, 'utf8')) as ProjectSettingsFile };
  } catch (err) {
    return { settings: {}, error: `${PROJECT_SETTINGS_FILE}: ${(err as Error).message}` };
  }
}

export function fingerprint(kind: 'mcp' | 'hook', name: string, config: unknown): string {
  return `${kind}:${name}:${createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 16)}`;
}

const MCP_KEY = 'mcp_servers';
const HOOKS_KEY = 'hooks';
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

export class ExtensionsService {
  constructor(private readonly store: Store) {}

  // ---------- MCP ----------

  mcpServers(project: Project | null): ResolvedMcpServer[] {
    const out: ResolvedMcpServer[] = [];
    const add = (scope: ExtensionScope, servers: Record<string, McpServerConfig> | undefined, trusted: (fp: string) => boolean) => {
      for (const [name, config] of Object.entries(servers ?? {})) {
        if (!config || typeof config !== 'object' || (!('command' in config) && !('url' in config))) continue;
        const fp = fingerprint('mcp', name, config);
        out.push({ name, config, scope, fingerprint: fp, trusted: trusted(fp) });
      }
    };
    add('global', this.store.settings.get<Record<string, McpServerConfig>>(MCP_KEY), () => true);
    if (project) {
      add('project', project.settings.mcpServers as Record<string, McpServerConfig> | undefined, () => true);
      const trusted = this.trustedSet(project);
      add('project-file', readProjectSettingsFile(project.path).settings.mcpServers, (fp) => trusted.has(fp));
    }
    // A name defined in a narrower scope wins (project over global).
    const byName = new Map<string, ResolvedMcpServer>();
    for (const s of out) byName.set(s.name, s);
    return [...byName.values()];
  }

  addMcpServer(scope: 'global' | 'project', name: string, config: McpServerConfig, projectId?: string): void {
    if (!NAME_RE.test(name)) throw new Error(`Invalid server name "${name}": letters, digits, "-" or "_"`);
    if (!('command' in config) && !('url' in config)) throw new Error('An MCP server needs a command (stdio) or a url (HTTP)');
    this.mutate(scope, MCP_KEY, 'mcpServers', projectId, (current: Record<string, McpServerConfig>) => ({ ...current, [name]: config }));
  }

  removeMcpServer(scope: 'global' | 'project', name: string, projectId?: string): boolean {
    let removed = false;
    this.mutate(scope, MCP_KEY, 'mcpServers', projectId, (current: Record<string, McpServerConfig>) => {
      removed = name in current;
      const { [name]: _gone, ...rest } = current;
      return rest;
    });
    return removed;
  }

  // ---------- hooks ----------

  hooks(project: Project | null): ResolvedHook[] {
    const out: ResolvedHook[] = [];
    const add = (scope: ExtensionScope, config: HooksConfig | undefined, trusted: (fp: string) => boolean) => {
      for (const event of HOOK_EVENTS) {
        for (const hook of config?.[event] ?? []) {
          if (!hook?.command) continue;
          const fp = fingerprint('hook', event, hook);
          out.push({ event, hook, scope, fingerprint: fp, trusted: trusted(fp) });
        }
      }
    };
    add('global', this.store.settings.get<HooksConfig>(HOOKS_KEY), () => true);
    if (project) {
      add('project', project.settings.hooks as HooksConfig | undefined, () => true);
      const trusted = this.trustedSet(project);
      add('project-file', readProjectSettingsFile(project.path).settings.hooks, (fp) => trusted.has(fp));
    }
    return out;
  }

  addHook(scope: 'global' | 'project', event: HookEvent, hook: HookConfig, projectId?: string): void {
    if (!HOOK_EVENTS.includes(event)) throw new Error(`Unknown hook event "${event}". Use one of: ${HOOK_EVENTS.join(', ')}`);
    if (!hook.command.trim()) throw new Error('A hook needs a command');
    if (hook.matcher) new RegExp(hook.matcher); // throws on an invalid pattern
    this.mutate(scope, HOOKS_KEY, 'hooks', projectId, (current: HooksConfig) => ({ ...current, [event]: [...(current[event] ?? []), hook] }));
  }

  /** Removes hooks of `event` running `command`. Returns how many were removed. */
  removeHook(scope: 'global' | 'project', event: HookEvent, command: string, projectId?: string): number {
    let removed = 0;
    this.mutate(scope, HOOKS_KEY, 'hooks', projectId, (current: HooksConfig) => {
      const before = current[event] ?? [];
      const after = before.filter((h) => h.command !== command);
      removed = before.length - after.length;
      return { ...current, [event]: after };
    });
    return removed;
  }

  // ---------- trust ----------

  /** Shared-file entries and whether each is trusted. */
  sharedItems(project: Project): { kind: 'mcp' | 'hook'; label: string; fingerprint: string; trusted: boolean; detail: string }[] {
    const servers = this.mcpServers(project).filter((s) => s.scope === 'project-file');
    const hooks = this.hooks(project).filter((h) => h.scope === 'project-file');
    return [
      ...servers.map((s) => ({
        kind: 'mcp' as const,
        label: s.name,
        fingerprint: s.fingerprint,
        trusted: s.trusted,
        detail: 'command' in s.config ? [s.config.command, ...(s.config.args ?? [])].join(' ') : s.config.url,
      })),
      ...hooks.map((h) => ({ kind: 'hook' as const, label: h.event, fingerprint: h.fingerprint, trusted: h.trusted, detail: h.hook.command })),
    ];
  }

  trust(projectId: string, fingerprints: string[]): void {
    const project = this.store.projects.get(projectId);
    if (!project) throw new Error('Project not found');
    const trusted = new Set([...this.trustedSet(project), ...fingerprints]);
    this.store.projects.update(projectId, { settings: { ...project.settings, trusted: [...trusted] } });
  }

  untrust(projectId: string, fingerprints: string[]): void {
    const project = this.store.projects.get(projectId);
    if (!project) throw new Error('Project not found');
    const drop = new Set(fingerprints);
    this.store.projects.update(projectId, { settings: { ...project.settings, trusted: [...this.trustedSet(project)].filter((f) => !drop.has(f)) } });
  }

  private trustedSet(project: Project): Set<string> {
    const list = project.settings.trusted;
    return new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : []);
  }

  private mutate<T extends object>(scope: 'global' | 'project', globalKey: string, projectKey: string, projectId: string | undefined, fn: (current: T) => T): void {
    if (scope === 'global') {
      this.store.settings.set(globalKey, fn((this.store.settings.get<T>(globalKey) ?? {}) as T));
      return;
    }
    if (!projectId) throw new Error('A project is required');
    const project = this.store.projects.get(projectId);
    if (!project) throw new Error('Project not found');
    const current = (project.settings[projectKey] ?? {}) as T;
    this.store.projects.update(projectId, { settings: { ...project.settings, [projectKey]: fn(current) } });
  }
}
