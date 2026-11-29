import { homedir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type Db, type OpenOptions } from './db.js';
import { ModelsRepo, ProvidersRepo } from './providers.js';
import { MessagesRepo, ProjectsRepo, SessionsRepo, SettingsRepo } from './sessions.js';
import { CompactionsRepo } from './compactions.js';
import { MemoriesRepo } from './memories.js';
import { SnapshotsRepo } from './snapshots.js';
import { TasksRepo } from './tasks.js';

export { openDatabase, type Db, type OpenOptions } from './db.js';
export { SCHEMA_VERSION } from './migrations.js';
export * from './providers.js';
export * from './sessions.js';
export * from './secrets.js';
export * from './snapshots.js';
export * from './memories.js';
export * from './compactions.js';
export * from './tasks.js';

/** `KHALID_AGENT_HOME`, or `~/.khalid_agent`. Holds the database and the local secret key. */
export function defaultDataDir(): string {
  return process.env.KHALID_AGENT_HOME || join(homedir(), '.khalid_agent');
}

export interface Store {
  db: Db;
  providers: ProvidersRepo;
  models: ModelsRepo;
  projects: ProjectsRepo;
  sessions: SessionsRepo;
  messages: MessagesRepo;
  settings: SettingsRepo;
  snapshots: SnapshotsRepo;
  memories: MemoriesRepo;
  compactions: CompactionsRepo;
  tasks: TasksRepo;
  close(): void;
}

export function openStore(file: string, options: OpenOptions = {}): Store {
  const db = openDatabase(file, options);
  return {
    db,
    providers: new ProvidersRepo(db),
    models: new ModelsRepo(db),
    projects: new ProjectsRepo(db),
    sessions: new SessionsRepo(db),
    messages: new MessagesRepo(db),
    settings: new SettingsRepo(db),
    snapshots: new SnapshotsRepo(db),
    memories: new MemoriesRepo(db),
    compactions: new CompactionsRepo(db),
    tasks: new TasksRepo(db),
    close: () => db.close(),
  };
}
