import { basename, join, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import type { Project } from '@khalid-agent/shared';
import { LocalSecretCodec, defaultDataDir, openStore, type SecretCodec, type Store } from '@khalid-agent/storage';
import { Conversation, type StartOptions } from './conversation.js';
import { ExtensionsService } from './extensions.js';
import { McpManager } from './mcp.js';
import { PermissionService } from './permission-service.js';
import { ProviderService } from './provider-service.js';
import { WebService } from './web.js';
import { TaskService } from './tasks.js';
import { ProcessManager } from '@khalid-agent/tools';

export interface KhalidAgentOptions {
  /** Defaults to `KHALID_AGENT_HOME` or `~/.khalid_agent`. */
  dataDir?: string;
  /** Override the database location (':memory:' for tests). */
  dbFile?: string;
  secrets?: SecretCodec;
  /** better_sqlite3.node built for this runtime (the Electron app passes its own). */
  nativeBinding?: string;
  fetch?: typeof fetch;
}

/** The application root: one per process. Owns the database and every service built on it. */
export class KhalidAgent {
  readonly dataDir: string;
  readonly dbFile: string;
  readonly store: Store;
  readonly secrets: SecretCodec;
  readonly providers: ProviderService;
  readonly permissions: PermissionService;
  readonly extensions: ExtensionsService;
  readonly web: WebService;
  readonly tasks: TaskService;
  private readonly processManagers = new Map<string, ProcessManager>();
  /** MCP connections, shared by every conversation in this process. */
  readonly mcp = new McpManager();

  private constructor(options: KhalidAgentOptions) {
    this.dataDir = options.dataDir ?? defaultDataDir();
    this.dbFile = options.dbFile ?? join(this.dataDir, 'khalid_agent.db');
    this.store = openStore(this.dbFile, { nativeBinding: options.nativeBinding });
    this.secrets = options.secrets ?? new LocalSecretCodec(join(this.dataDir, 'secret.key'));
    this.providers = new ProviderService(this.store, this.secrets, options.fetch);
    this.permissions = new PermissionService(this.store);
    this.extensions = new ExtensionsService(this.store);
    this.web = new WebService(this.store, this.secrets, options.fetch);
    this.tasks = new TaskService(this);
  }

  static open(options: KhalidAgentOptions = {}): KhalidAgent {
    return new KhalidAgent(options);
  }

  /** The project for a folder, registered on first use. */
  project(path: string): Project {
    const normalized = normalizeProjectPath(path);
    return this.store.projects.ensure(normalized, basename(normalized) || normalized);
  }

  /** Shared working folder for chats that are not attached to a project. */
  generalWorkspace(): string {
    const path = resolve(this.dataDir, 'general-workspace');
    mkdirSync(path, { recursive: true });
    return path;
  }

  startConversation(options: StartOptions): Conversation {
    return Conversation.start(this, options);
  }

  resumeConversation(idOrPrefix: string): Conversation {
    return Conversation.resume(this, idOrPrefix);
  }

  processes(sessionId: string): ProcessManager {
    let manager = this.processManagers.get(sessionId);
    if (!manager) { manager = new ProcessManager(); this.processManagers.set(sessionId, manager); }
    return manager;
  }

  close(): void {
    this.tasks.shutdown();
    for (const manager of this.processManagers.values()) manager.shutdown();
    void this.mcp.closeAll(); // stops stdio MCP server processes
    this.store.close();
  }

  /** Like close(), but waits for MCP servers to shut down. */
  async dispose(): Promise<void> {
    await this.tasks.dispose();
    await Promise.all([...this.processManagers.values()].map((manager) => manager.dispose()));
    await this.mcp.closeAll();
    this.store.close();
  }
}

/** Absolute path; on Windows the drive letter is upper-cased so `d:\x` and `D:\x` are one project. */
export function normalizeProjectPath(path: string): string {
  const abs = resolve(path);
  return process.platform === 'win32' && /^[a-z]:/.test(abs) ? abs[0]!.toUpperCase() + abs.slice(1) : abs;
}
