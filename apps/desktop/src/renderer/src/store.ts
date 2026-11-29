import { create } from 'zustand';
import type { Attachment, SessionSummary } from '@khalid-agent/shared';
import { buildContent } from './attachments';
import type {
  ApprovalAnswer,
  ApprovalPrompt,
  AppInfo,
  ChatEventPayload,
  MainEvents,
  ModelView,
  PermissionMode,
  ProjectView,
  ProviderView,
  SessionDetail,
  ToolResultView,
  TurnSummary,
  UiSettings,
} from '../../shared/api';

export const api = window.ka;
export const GENERAL_SESSIONS = '__general__';

/** What is streaming right now in a session (not yet persisted). */
export interface LiveTurn {
  text: string;
  reasoning: string;
  /** Results that arrived before the tool message was saved. */
  results: Record<string, ToolResultView>;
  fallback: boolean;
  /** Older messages are being summarized right now. */
  compacting: boolean;
  /** Per `agent` tool call: what its sub-agent is doing. */
  subagents: Record<string, SubagentStep[]>;
}

export interface SubagentStep {
  callId: string;
  toolName: string;
  summary: string;
  done: boolean;
  failed: boolean;
}

const emptyLive = (): LiveTurn => ({ text: '', reasoning: '', results: {}, fallback: false, compacting: false, subagents: {} });

/** MCP servers already reported as down, per session (one toast each). */
const reportedMcp = new Set<string>();

export type SettingsTab = 'general' | 'providers' | 'models' | 'permissions' | 'memory' | 'extensions';

interface Toast {
  id: number;
  text: string;
  kind: 'info' | 'error';
}

interface AppState {
  ready: boolean;
  info: AppInfo | null;
  ui: UiSettings;
  providers: ProviderView[];
  models: ModelView[];
  defaultModel: string | null;
  projects: ProjectView[];
  sessions: Record<string, SessionSummary[]>;
  activeProjectId: string | null;
  activeSessionId: string | null;
  detail: SessionDetail | null;
  live: Record<string, LiveTurn>;
  running: Record<string, boolean>;
  approvals: ApprovalPrompt[];
  lastTurn: Record<string, TurnSummary | undefined>;
  turnError: Record<string, string | undefined>;
  settingsTab: SettingsTab | null;
  newProjectOpen: boolean;
  draft: string;
  /** Files waiting to be sent with the next message. */
  draftAttachments: Attachment[];
  toasts: Toast[];
}

export const useApp = create<AppState>(() => ({
  ready: false,
  info: null,
  ui: { language: 'ar', theme: 'dark', mode: 'ask', tools: true },
  providers: [],
  models: [],
  defaultModel: null,
  projects: [],
  sessions: {},
  activeProjectId: null,
  activeSessionId: null,
  detail: null,
  live: {},
  running: {},
  approvals: [],
  lastTurn: {},
  turnError: {},
  settingsTab: null,
  newProjectOpen: false,
  draft: '',
  draftAttachments: [],
  toasts: [],
}));

const set = useApp.setState;
const get = useApp.getState;

let toastId = 0;
export function toast(text: string, kind: Toast['kind'] = 'info'): void {
  const id = ++toastId;
  set((s) => ({ toasts: [...s.toasts, { id, text, kind }] }));
  setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), kind === 'error' ? 6000 : 2500);
}

/** Runs an action, turning failures into an error toast. */
export async function attempt<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), 'error');
    return undefined;
  }
}

// ---------- loading ----------

export async function boot(): Promise<void> {
  const [info, ui] = await Promise.all([api.call('app.info'), api.call('app.ui')]);
  set({ info, ui });
  await Promise.all([refreshProviders(), refreshProjects(), refreshSessions(null)]);
  const first = get().projects.find((p) => p.exists);
  if (first) await selectProject(first.id);
  else await selectGeneral();
  set({ ready: true });
}

export async function refreshProviders(): Promise<void> {
  const [providers, models, defaultModel] = await Promise.all([api.call('providers.list'), api.call('models.list'), api.call('models.default')]);
  set({ providers, models, defaultModel });
}

export async function refreshProjects(): Promise<void> {
  set({ projects: await api.call('projects.list') });
}

export async function refreshSessions(projectId: string | null): Promise<void> {
  const list = await api.call('sessions.list', projectId);
  set((s) => ({ sessions: { ...s.sessions, [projectId ?? GENERAL_SESSIONS]: list } }));
}

export async function refreshDetail(sessionId = get().activeSessionId): Promise<void> {
  if (!sessionId) return;
  const detail = await api.call('sessions.get', sessionId);
  if (get().activeSessionId === sessionId) set({ detail });
}

// ---------- navigation ----------

export async function selectProject(projectId: string): Promise<void> {
  set({ activeProjectId: projectId });
  await refreshSessions(projectId);
  const latest = get().sessions[projectId]?.find((s) => s.messageCount > 0 || s.taskCount > 0);
  if (latest) await openSession(latest.id);
  // A fresh, empty chat (dropped again on quit if nothing is sent).
  else if (get().projects.find((p) => p.id === projectId)?.exists) await newChat(projectId);
  else set({ activeSessionId: null, detail: null });
}

export async function selectGeneral(): Promise<void> {
  set({ activeProjectId: null });
  await refreshSessions(null);
  const latest = get().sessions[GENERAL_SESSIONS]?.find((s) => s.messageCount > 0 || s.taskCount > 0);
  if (latest) await openSession(latest.id);
  else await newChat(null);
}

export async function openFolder(): Promise<void> {
  const path = await api.call('app.pickFolder');
  if (!path) return;
  const project = await api.call('projects.open', path);
  await refreshProjects();
  await selectProject(project.id);
}

export async function openSession(sessionId: string): Promise<void> {
  const detail = await api.call('sessions.get', sessionId);
  set((s) => ({ activeSessionId: sessionId, activeProjectId: detail.session.projectId, detail,
    running: { ...s.running, [sessionId]: detail.running } }));
}

export async function newChat(projectId: string | null = get().activeProjectId): Promise<void> {
  const current = get().detail;
  const model = current?.session.model ?? null;
  const detail = await api.call('sessions.create', projectId, model);
  set({ activeProjectId: projectId, activeSessionId: detail.session.id, detail });
}

export async function renameSession(sessionId: string, title: string): Promise<void> {
  const detail = await api.call('sessions.rename', sessionId, title);
  if (get().activeSessionId === sessionId) set({ detail });
  await refreshSessions(detail.session.projectId);
}

/** Deletes a chat; if it was open, moves to the most recent remaining one (or a fresh chat). */
export async function deleteSession(sessionId: string): Promise<void> {
  const key = Object.entries(get().sessions).find(([, list]) => list.some((s) => s.id === sessionId))?.[0];
  const projectId = key === GENERAL_SESSIONS ? null : key ?? get().activeProjectId;
  await api.call('sessions.remove', sessionId);
  set((s) => ({ approvals: s.approvals.filter((a) => a.sessionId !== sessionId) }));
  await refreshSessions(projectId);
  if (get().activeSessionId !== sessionId) return;
  const next = get().sessions[projectId ?? GENERAL_SESSIONS]?.find((s) => s.messageCount > 0 || s.taskCount > 0);
  if (next) await openSession(next.id);
  else await newChat(projectId);
}

export function adoptDetail(detail: SessionDetail): void {
  set({ activeSessionId: detail.session.id, activeProjectId: detail.session.projectId, detail });
  void refreshSessions(detail.session.projectId);
}

// ---------- chat ----------

/** Sends `text` with the pending attachments (they are restored if sending fails). */
export async function sendMessage(text: string): Promise<boolean> {
  const attachments = get().draftAttachments;
  let { activeSessionId: sessionId } = get();
  const { ui, activeProjectId } = get();
  if (!sessionId) {
    await newChat(activeProjectId);
    sessionId = get().activeSessionId;
  }
  if (!sessionId) return false;
  const id = sessionId;
  toolFlushEpoch.set(id, (toolFlushEpoch.get(id) ?? 0) + 1);
  set((s) => ({
    running: { ...s.running, [id]: true },
    live: { ...s.live, [id]: emptyLive() },
    turnError: { ...s.turnError, [id]: undefined },
    lastTurn: { ...s.lastTurn, [id]: undefined },
  }));
  // Show the user's message right away.
  set((s) =>
    s.detail && s.detail.session.id === id
      ? {
          detail: {
            ...s.detail,
            messages: [
              ...s.detail.messages,
              {
                id: -Date.now(),
                sessionId: id,
                seq: (s.detail.messages.at(-1)?.seq ?? 0) + 1,
                message: { role: 'user', content: buildContent(text, attachments) },
                model: null,
                promptTokens: null,
                completionTokens: null,
                cost: null,
                finishReason: null,
                meta: null,
                createdAt: Date.now(),
              },
            ],
          },
        }
      : {},
  );
  set({ draftAttachments: [] });
  try {
    await api.call('chat.send', id, text, { mode: ui.mode, tools: ui.tools, task: { limits: ui.taskLimits, criteria: ui.taskCriteria } }, attachments);
    return true;
  } catch (err) {
    set((s) => ({ running: { ...s.running, [id]: false }, draftAttachments: [...attachments, ...s.draftAttachments] }));
    toast(err instanceof Error ? err.message : String(err), 'error');
    await refreshDetail(id);
    return false;
  }
}

export function stopTurn(): void {
  const id = get().activeSessionId;
  if (id) void api.call('chat.stop', id);
}

export async function answerApproval(prompt: ApprovalPrompt, answer: ApprovalAnswer): Promise<void> {
  set((s) => ({ approvals: s.approvals.filter((a) => a.id !== prompt.id) }));
  await api.call('chat.respond', prompt.id, answer);
}

export async function setUi(patch: Partial<UiSettings>): Promise<void> {
  set({ ui: await api.call('app.setUi', patch) });
}

export const setMode = (mode: PermissionMode) => setUi({ mode });

// ---------- events from main ----------

function patchLive(sessionId: string, fn: (live: LiveTurn) => LiveTurn): void {
  set((s) => ({ live: { ...s.live, [sessionId]: fn(s.live[sessionId] ?? emptyLive()) } }));
}

const toolFlushEpoch = new Map<string, number>();

function onChatEvent({ sessionId, event }: MainEvents['chat:event']): void {
  const e: ChatEventPayload = event;
  switch (e.type) {
    case 'text':
      patchLive(sessionId, (l) => ({ ...l, text: l.text + e.delta }));
      break;
    case 'reasoning':
      patchLive(sessionId, (l) => ({ ...l, reasoning: l.reasoning + e.delta }));
      break;
    case 'step_start':
      // The previous step and its tool results are saved by now. (Its text was already moved out of the live
      // block at tool_start, so nothing is reset here — new deltas may already be arriving.)
      if (e.step > 1) void refreshDetail(sessionId);
      break;
    case 'tool_start': {
      // The assistant message that made this call is saved before the tool runs.
      const snap = get().live[sessionId];
      const snapText = snap?.text ?? '';
      const snapReasoning = snap?.reasoning ?? '';
      const epoch = toolFlushEpoch.get(sessionId) ?? 0;
      void refreshDetail(sessionId).then(() => {
        if ((toolFlushEpoch.get(sessionId) ?? 0) !== epoch) return;
        toolFlushEpoch.set(sessionId, epoch + 1);
        if (!snapText && !snapReasoning) return;
        patchLive(sessionId, (l) => ({
          ...l,
          text: snapText && l.text.startsWith(snapText) ? l.text.slice(snapText.length) : l.text,
          reasoning: snapReasoning && l.reasoning.startsWith(snapReasoning) ? l.reasoning.slice(snapReasoning.length) : l.reasoning,
        }));
      });
      break;
    }
    case 'tool_end':
      patchLive(sessionId, (l) => ({ ...l, results: { ...l.results, [e.call.id]: e.result } }));
      break;
    case 'tool_mode_fallback':
      patchLive(sessionId, (l) => ({ ...l, fallback: true }));
      break;
    case 'compaction_start':
      patchLive(sessionId, (l) => ({ ...l, compacting: true }));
      break;
    case 'compaction_end':
      void refreshDetail(sessionId).then(() => patchLive(sessionId, (l) => ({ ...l, compacting: false })));
      break;
    case 'compaction_failed':
      patchLive(sessionId, (l) => ({ ...l, compacting: false }));
      toast(e.error, 'error');
      break;
    case 'subagent': {
      const inner = e.event;
      if (inner.type !== 'tool_start' && inner.type !== 'tool_end') break;
      patchLive(sessionId, (l) => {
        const steps = [...(l.subagents[e.callId] ?? [])];
        if (inner.type === 'tool_start') {
          steps.push({ callId: inner.call.id, toolName: inner.toolName, summary: inner.summary, done: false, failed: false });
        } else {
          const i = steps.findIndex((s) => s.callId === inner.call.id);
          if (i >= 0) steps[i] = { ...steps[i]!, done: true, failed: Boolean(inner.result.isError) };
        }
        return { ...l, subagents: { ...l.subagents, [e.callId]: steps } };
      });
      break;
    }
    case 'mcp_error': {
      const key = `${sessionId}:${e.server}`;
      if (!reportedMcp.has(key)) {
        reportedMcp.add(key);
        toast(`MCP "${e.server}": ${e.error}`, 'error');
      }
      break;
    }
    default:
      break;
  }
}

export function subscribe(): () => void {
  const offs = [
    api.on('chat:event', onChatEvent),
    api.on('chat:approval', (prompt) => set((s) => ({ approvals: [...s.approvals, prompt] }))),
    api.on('chat:approval-cancelled', ({ id }) => set((s) => ({ approvals: s.approvals.filter((a) => a.id !== id) }))),
    api.on('chat:done', async ({ sessionId, result, error }) => {
      set((s) => ({
        running: { ...s.running, [sessionId]: false },
        lastTurn: { ...s.lastTurn, [sessionId]: result },
        turnError: { ...s.turnError, [sessionId]: error },
        approvals: s.approvals.filter((a) => a.sessionId !== sessionId),
      }));
      await refreshDetail(sessionId);
      if (!get().running[sessionId]) {
        toolFlushEpoch.set(sessionId, (toolFlushEpoch.get(sessionId) ?? 0) + 1);
        set((s) => ({ live: { ...s.live, [sessionId]: emptyLive() } }));
      }
      const key = Object.entries(get().sessions).find(([, list]) => list.some((s) => s.id === sessionId))?.[0];
      if (key) void refreshSessions(key === GENERAL_SESSIONS ? null : key);
      else if (get().activeSessionId === sessionId) void refreshSessions(get().activeProjectId);
    }),
    api.on('session:updated', ({ sessionId }) => {
      void refreshDetail(sessionId);
      const projectId = get().activeProjectId;
      void refreshSessions(projectId);
    }),
  ];
  return () => offs.forEach((off) => off());
}

const MAX_ATTACHMENTS = 10;

export function addAttachments(items: Attachment[]): void {
  const current = get().draftAttachments;
  const room = MAX_ATTACHMENTS - current.length;
  if (items.length > room) toast(`Up to ${MAX_ATTACHMENTS} attachments per message`, 'error');
  set({ draftAttachments: [...current, ...items.slice(0, Math.max(0, room))] });
}

export function removeAttachment(index: number): void {
  set((s) => ({ draftAttachments: s.draftAttachments.filter((_, i) => i !== index) }));
}
