/**
 * The contract between the Electron main process and the UI. Every call is `api.call('<ns>.<method>', ...args)`;
 * main implements exactly this map (see src/main/ipc.ts). Types only — safe to import from the renderer.
 */
import type { Attachment, Memory, ProviderOptions, Session, SessionSummary, StoredMessage, Todo, ToolCall, Usage, Task, TaskDetail, TaskLimits } from '@khalid-agent/shared';

export type PermissionMode = 'ask' | 'auto' | 'plan';
export type RuleAction = 'allow' | 'ask' | 'deny';
export type Language = 'ar' | 'en';
export type Theme = 'dark' | 'light' | 'system';

export interface ToolResultView {
  output: string;
  isError?: boolean;
  meta?: Record<string, unknown>;
}

/** AgentEvent from core, minus anything that cannot cross IPC. */
export type ChatEventPayload =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'tool_call_delta'; index: number; name?: string }
  | { type: 'usage'; usage: Usage }
  | { type: 'finish'; reason: string }
  | { type: 'step_start'; step: number }
  | { type: 'tool_mode_fallback'; reason: string }
  | { type: 'tool_start'; call: ToolCall; toolName: string; summary: string }
  | { type: 'tool_end'; call: ToolCall; toolName: string; summary: string; result: ToolResultView; durationMs: number }
  | { type: 'compaction_start'; reason: string; messages: number; tokensBefore: number }
  | { type: 'compaction_end'; reason: string; uptoSeq: number; tokensBefore: number; tokensAfter: number }
  | { type: 'compaction_failed'; error: string }
  | { type: 'subagent'; callId: string; sessionId: string; event: ChatEventPayload }
  | { type: 'hook'; run: { event: string; command: string; exitCode: number | null; blocking: boolean; output: string; timedOut: boolean } }
  | { type: 'mcp_error'; server: string; error: string };

export interface CompactionView {
  uptoSeq: number;
  summary: string;
  tokensBefore: number | null;
  createdAt: number;
}

export interface ExtensionsView {
  mcp: { name: string; scope: string; trusted: boolean; state: string; tools: string[]; error?: string; target: string }[];
  skills: { name: string; description: string; scope: string; path: string }[];
  hooks: { event: string; matcher: string; command: string; scope: string; trusted: boolean }[];
  /** Entries from .khalid/settings.json, which run only once trusted. */
  shared: { kind: 'mcp' | 'hook'; label: string; fingerprint: string; trusted: boolean; detail: string }[];
}

export interface UpdateStatus {
  /** disabled: dev build, or built without an update URL. */
  state: 'disabled' | 'idle' | 'checking' | 'none' | 'downloading' | 'ready' | 'error';
  current: string;
  version?: string;
  progress?: number;
  error?: string;
}

export interface CliStatus {
  /** This build can install the ka command (Windows, CLI bundled). */
  supported: boolean;
  installed: boolean;
  /** Installed and pointing at this copy of the app. */
  current: boolean;
  path: string;
}

export interface WebSearchView {
  provider: 'tavily' | 'brave' | 'searxng' | null;
  keyStatus: string;
  url?: string;
}

export type WebSearchInput = { provider: 'tavily' | 'brave' | 'searxng'; apiKey?: string; apiKeyEnv?: string; url?: string };

export type McpServerInput = { command: string; args?: string[]; env?: Record<string, string> } | { url: string; headers?: Record<string, string> };

export interface TurnSummary {
  finishReason: string;
  steps: number;
  toolCalls: number;
  usage?: Usage;
  cost: number | null;
  durationMs: number;
  modelRef: string;
}

export interface ApprovalPrompt {
  id: string;
  sessionId: string;
  callId: string;
  toolName: string;
  risk: 'read' | 'write' | 'execute';
  summary: string;
  diff?: string;
  rule?: string;
  suggestedRules: string[];
}

export type ApprovalAnswer = { allow: true; remember?: 'session' | 'project' } | { allow: false; feedback?: string };

/** Events pushed from main to the UI. */
export interface MainEvents {
  'chat:event': { sessionId: string; event: ChatEventPayload };
  'chat:approval': ApprovalPrompt;
  'chat:approval-cancelled': { id: string };
  'chat:done': { sessionId: string; result?: TurnSummary; error?: string };
  'session:updated': { sessionId: string };
  'update:status': UpdateStatus;
}

export interface AppInfo {
  version: string;
  dataDir: string;
  platform: string;
  shell: string;
}

export interface UiSettings {
  taskLimits?: TaskLimits;
  taskCriteria?: string[];
  language: Language;
  theme: Theme;
  mode: PermissionMode;
  tools: boolean;
}

export interface ProviderPresetView {
  id: string;
  label: string;
  baseUrl: string;
  apiKeyEnv?: string;
  requiresKey: boolean;
  local?: boolean;
}

export interface ProviderView {
  id: string;
  name: string;
  baseUrl: string;
  /** "none" | "$VAR" | "encrypted" — never the key itself. */
  keyStatus: string;
  headers: Record<string, string>;
  options: ProviderOptions;
  enabled: boolean;
  modelCount: number;
}

export interface NewProviderInput {
  name: string;
  baseUrl: string;
  apiKey?: string;
  apiKeyEnv?: string;
  headers?: Record<string, string>;
}

export interface ProviderPatch {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  clearKey?: boolean;
  enabled?: boolean;
  options?: ProviderOptions;
}

export interface ModelView {
  ref: string;
  providerName: string;
  modelId: string;
  contextWindow: number | null;
  priceInput: number | null;
  priceOutput: number | null;
  supportsTools: boolean | null;
  supportsVision: boolean | null;
  enabled: boolean;
}

export interface ProjectView {
  id: string;
  name: string;
  path: string;
  updatedAt: number;
  exists: boolean;
}

export interface TurnView {
  seq: number;
  prompt: string;
  createdAt: number;
  files: string[];
}

export interface SessionDetail {
  session: Session;
  messages: StoredMessage[];
  turns: TurnView[];
  todos: Todo[];
  /** null when no model is configured yet. */
  modelRef: string | null;
  toolMode: 'native' | 'xml' | null;
  running: boolean;
  cwd: string;
  compactions: CompactionView[];
}

export interface SessionNodeView {
  session: SessionSummary;
  branchedAfterTurn: number | null;
  children: SessionNodeView[];
}

export interface SearchHitView {
  messageId: number;
  sessionId: string;
  sessionTitle: string | null;
  seq: number;
  role: string;
  snippet: string;
  createdAt: number;
}

export interface RuleSets {
  session: Required<Record<RuleAction, string[]>> | null;
  project: Required<Record<RuleAction, string[]>>;
  file: Required<Record<RuleAction, string[]>>;
  fileError?: string;
  global: Required<Record<RuleAction, string[]>>;
}

export interface RewindView {
  prompt: string;
  restored: string[];
  deleted: string[];
  removedMessages: number;
}

export interface ApiMethods {
  'app.info': () => AppInfo;
  'app.ui': () => UiSettings;
  'app.setUi': (patch: Partial<UiSettings>) => UiSettings;
  'app.pickFolder': () => string | null;
  'app.openExternal': (url: string) => void;
  'app.openPath': (path: string) => void;
  'app.reveal': (path: string) => void;
  /** File picker for attachments: images and text/code files, read in the main process. */
  'app.pickAttachments': () => { attachments: Attachment[]; errors: string[] };
  'app.update': () => UpdateStatus;
  'app.checkUpdates': () => UpdateStatus;
  'app.installUpdate': () => void;
  'app.cliStatus': () => CliStatus;
  'app.installCli': () => CliStatus;
  'app.uninstallCli': () => CliStatus;

  'providers.list': () => ProviderView[];
  'providers.presets': () => ProviderPresetView[];
  'providers.add': (input: NewProviderInput) => ProviderView;
  'providers.update': (name: string, patch: ProviderPatch) => ProviderView;
  'providers.remove': (name: string) => void;
  'providers.test': (name: string) => { ok: boolean; latencyMs: number; modelCount?: number; error?: string };
  'providers.sync': (name: string) => number;

  'models.list': () => ModelView[];
  'models.default': () => string | null;
  'models.setDefault': (ref: string) => string;
  'models.titleModel': () => string | null;
  'models.setTitleModel': (ref: string | 'off' | null) => string | null;
  'models.add': (provider: string, modelId: string) => ModelView;

  'projects.list': () => ProjectView[];
  'projects.open': (path: string) => ProjectView;
  /** Where new projects go by default: the last location used, else Documents. */
  'projects.defaultParent': () => string;
  /** Names in `dir` that show it is already a project (empty if none): "New project" there is likely a mistake. */
  'projects.markers': (dir: string) => string[];
  /** Creates <parent>/<name> and opens it as a project. */
  'projects.create': (parent: string, name: string, options: { git: boolean; instructions: boolean }) => ProjectView & { warnings: string[] };
  'projects.inspectWorktree': (projectId: string) => { root: string; commit: string; hasChanges: boolean };
  'projects.createWorktree': (projectId: string, parent: string, commit: string) => ProjectView;

  'sessions.list': (projectId: string | null) => SessionSummary[];
  'sessions.create': (projectId: string | null, model?: string | null) => SessionDetail;
  'sessions.get': (id: string) => SessionDetail;
  'sessions.rename': (id: string, title: string) => SessionDetail;
  'sessions.generateTitle': (id: string) => string | null;
  'sessions.setModel': (id: string, ref: string) => SessionDetail;
  'sessions.remove': (id: string) => void;
  'sessions.fork': (id: string) => SessionDetail;
  'sessions.branch': (id: string, turnSeq: number) => SessionDetail;
  'sessions.tree': (id: string) => SessionNodeView;
  'sessions.rewind': (id: string, turnSeq: number, options: { files: boolean; conversation: boolean }) => RewindView;
  'sessions.search': (query: string) => SearchHitView[];
  'sessions.exportMarkdown': (id: string) => string;
  /** Summarize older messages now. false when there was nothing to compact. */
  'sessions.compact': (id: string) => boolean;

  'extensions.get': (projectId: string | null) => ExtensionsView;
  'extensions.addMcp': (scope: 'project' | 'global', name: string, config: McpServerInput, projectId?: string) => void;
  'extensions.removeMcp': (scope: 'project' | 'global', name: string, projectId?: string) => boolean;
  'extensions.trust': (projectId: string, fingerprints: string[]) => void;

  'web.get': () => WebSearchView;
  /** null turns web search off. */
  'web.set': (input: WebSearchInput | null) => WebSearchView;
  'web.test': (query: string) => { count: number; first?: { title: string; url: string } };

  'chat.send': (sessionId: string, text: string, options: { mode: PermissionMode; tools: boolean; task?: { limits?: Partial<TaskLimits>; criteria?: string[] } }, attachments?: Attachment[]) => void;
  'chat.stop': (sessionId: string) => void;
  'chat.respond': (approvalId: string, answer: ApprovalAnswer) => void;

  'tasks.list': (sessionId: string) => Task[];
  'tasks.get': (id: string) => TaskDetail;
  'tasks.update': (id: string, input: { limits?: Partial<TaskLimits>; criteria?: string[] }) => Task;
  'tasks.resume': (id: string) => void;
  'tasks.pause': (id: string) => void;
  'tasks.cancel': (id: string) => Task;
  'tasks.resolve': (id: string, actionId: string, outcome: 'applied' | 'not_applied', note: string) => Task;

  'permissions.get': (projectId: string | null, sessionId?: string) => RuleSets;
  'permissions.add': (scope: 'project' | 'global', action: RuleAction, rule: string, projectId?: string) => string;
  'permissions.remove': (scope: 'project' | 'global', rule: string, projectId?: string) => boolean;

  'memory.list': (projectId: string | null) => Memory[];
  'memory.add': (projectId: string | null, content: string) => Memory;
  'memory.update': (id: number, content: string) => Memory;
  'memory.remove': (id: number) => void;
}

export type ApiMethod = keyof ApiMethods;

/** What preload exposes on `window.ka`. */
export interface Bridge {
  call<K extends ApiMethod>(method: K, ...args: Parameters<ApiMethods[K]>): Promise<Awaited<ReturnType<ApiMethods[K]>>>;
  on<E extends keyof MainEvents>(event: E, listener: (payload: MainEvents[E]) => void): () => void;
}

export const API_CHANNEL = 'ka:call';
export const EVENT_NAMES: (keyof MainEvents)[] = ['chat:event', 'chat:approval', 'chat:approval-cancelled', 'chat:done', 'session:updated', 'update:status'];
