import { existsSync, statSync } from 'node:fs';
import { BrowserWindow, app, dialog, ipcMain, shell } from 'electron';
import {
  cleanMemory,
  readAttachment,
  createProjectFolder,
  inspectWorktree,
  createWorktree,
  existingProjectMarkers,
  loadSkills,
  formatModelRef,
  readProjectRulesFile,
  sessionToMarkdown,
  sessionTree,
  type Conversation,
  type KhalidAgent,
  type PermissionRules,
} from '@khalid-agent/core';
import { PROVIDER_PRESETS } from '@khalid-agent/providers';
import { APP_NAME, APP_VERSION, type Attachment, type ModelInfo, type ProviderConfig } from '@khalid-agent/shared';
import { describeSecretRef } from '@khalid-agent/storage';
import { detectShell } from '@khalid-agent/tools';
import {
  API_CHANNEL,
  type ApiMethod,
  type ApiMethods,
  type MainEvents,
  type ModelView,
  type ProjectView,
  type ProviderView,
  type RuleAction,
  type SessionDetail,
  type UiSettings,
} from '../shared/api.js';
import { ChatManager } from './chat-manager.js';
import { cliStatus, installCli, uninstallCli } from './cli-install.js';
import { Updater } from './updater.js';

type Handlers = { [K in ApiMethod]: (...args: Parameters<ApiMethods[K]>) => ReturnType<ApiMethods[K]> | Promise<ReturnType<ApiMethods[K]>> };

const UI_KEY = 'desktop_ui';
const LAST_PARENT_KEY = 'desktop_last_project_parent';
const DEFAULT_UI: UiSettings = { language: 'ar', theme: 'dark', mode: 'ask', tools: true };

const allRules = (r: PermissionRules | undefined): Record<RuleAction, string[]> => ({
  allow: [...(r?.allow ?? [])],
  ask: [...(r?.ask ?? [])],
  deny: [...(r?.deny ?? [])],
});

export function registerIpc(agent: KhalidAgent, getWindow: () => BrowserWindow | null, nativeBinding: string): ChatManager {
  const { store, providers, permissions } = agent;

  const emit = <E extends keyof MainEvents>(event: E, payload: MainEvents[E]) => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(event, payload);
  };
  const chat = new ChatManager(agent, emit);
  const updater = new Updater((status) => emit('update:status', status));

  const providerView = (p: ProviderConfig): ProviderView => ({
    id: p.id,
    name: p.name,
    baseUrl: p.baseUrl,
    keyStatus: describeSecretRef(p.apiKeyRef),
    headers: p.headers,
    options: p.options,
    enabled: p.enabled,
    modelCount: store.models.count(p.id),
  });

  const modelView = (provider: ProviderConfig, m: ModelInfo): ModelView => ({
    ref: formatModelRef(provider.name, m.modelId),
    providerName: provider.name,
    modelId: m.modelId,
    contextWindow: m.contextWindow,
    priceInput: m.priceInput,
    priceOutput: m.priceOutput,
    supportsTools: m.supportsTools,
    supportsVision: m.supportsVision,
    enabled: m.enabled,
  });

  const projectView = (p: { id: string; name: string; path: string; updatedAt: number }): ProjectView => ({
    id: p.id,
    name: p.name,
    path: p.path,
    updatedAt: p.updatedAt,
    exists: existsSync(p.path),
  });

  const detail = (convo: Conversation): SessionDetail => {
    let modelRef: string | null = null;
    let toolMode: SessionDetail['toolMode'] = null;
    try {
      const model = convo.model();
      modelRef = model.ref;
      toolMode = convo.toolMode(model);
    } catch {
      // no model configured yet
    }
    return {
      session: convo.session,
      messages: convo.history(),
      turns: convo.turns(),
      todos: convo.todos,
      modelRef,
      toolMode,
      running: chat.isRunning(convo.id) || agent.tasks.list(convo.id).some((task) => task.owner !== null),
      cwd: convo.cwd,
      compactions: convo.compactions().map((c) => ({ uptoSeq: c.uptoSeq, summary: c.summary, tokensBefore: c.tokensBefore, createdAt: c.createdAt })),
    };
  };

  const ui = (): UiSettings => ({ ...DEFAULT_UI, ...store.settings.get<Partial<UiSettings>>(UI_KEY) });

  const handlers: Handlers = {
    'tasks.list': (sessionId) => agent.tasks.list(sessionId).map((task) => ({ ...task, request: { ...task.request, attachments: [] } })),
    'tasks.get': (id) => {
      const detail = agent.tasks.detail(id);
      return { ...detail, task: { ...detail.task, request: { ...detail.task.request, attachments: [] } } };
    },
    'tasks.update': (id, input) => agent.tasks.update(id, input),
    'tasks.resume': (id) => chat.resumeTask(id),
    'tasks.pause': (id) => agent.tasks.pause(id),
    'tasks.cancel': (id) => agent.tasks.cancel(id),
    'tasks.resolve': (id, actionId, outcome, note) => agent.tasks.resolve(id, actionId, outcome, note),
    'app.info': () => ({ version: APP_VERSION, dataDir: agent.dataDir, platform: process.platform, shell: detectShell().label }),
    'app.ui': ui,
    'app.setUi': (patch) => {
      const next = { ...ui(), ...patch };
      store.settings.set(UI_KEY, next);
      return next;
    },
    'app.pickFolder': async () => {
      const win = getWindow();
      const options = { title: APP_NAME, properties: ['openDirectory', 'createDirectory'] as ('openDirectory' | 'createDirectory')[] };
      const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    'app.openExternal': (url) => {
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    },
    'app.openPath': async (target) => {
      if (!existsSync(target)) throw new Error('Folder not found');
      if (statSync(target).isDirectory()) {
        const err = await shell.openPath(target);
        if (err) throw new Error(err);
      } else {
        shell.showItemInFolder(target);
      }
    },
    'app.reveal': (path) => shell.showItemInFolder(path),
    'app.pickAttachments': async () => {
      const win = getWindow();
      const options = { properties: ['openFile', 'multiSelections'] as ('openFile' | 'multiSelections')[] };
      const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
      const attachments: Attachment[] = [];
      const errors: string[] = [];
      for (const path of picked.canceled ? [] : picked.filePaths) {
        try {
          attachments.push(readAttachment(path));
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
      }
      return { attachments, errors };
    },
    'app.update': () => updater.get(),
    'app.checkUpdates': () => updater.check(),
    'app.installUpdate': () => updater.install(),
    'app.cliStatus': () => cliStatus(nativeBinding),
    'app.installCli': () => installCli(nativeBinding),
    'app.uninstallCli': () => uninstallCli(nativeBinding),

    'providers.list': () => providers.list().map(providerView),
    'providers.presets': () => PROVIDER_PRESETS.map((p) => ({ ...p })),
    'providers.add': async (input) => {
      const provider = providers.add(input);
      try {
        await providers.syncModels(provider.id);
      } catch {
        // Saved anyway; the settings screen shows the test result.
      }
      return providerView(providers.get(provider.id));
    },
    'providers.update': (name, patch) => providerView(providers.update(name, patch)),
    'providers.remove': (name) => providers.remove(name),
    'providers.test': (name) => providers.test(name),
    'providers.sync': (name) => providers.syncModels(name),

    'models.list': () => providers.models().map(({ provider, model }) => modelView(provider, model)),
    'models.default': () => providers.defaultModelRef(),
    'models.setDefault': (ref) => providers.setDefaultModel(ref).ref,
    'models.titleModel': () => providers.titleModelRef(),
    'models.setTitleModel': (ref) => providers.setTitleModel(ref),
    'models.add': (provider, modelId) => {
      const model = providers.addModel(provider, modelId);
      return modelView(providers.get(provider), model);
    },

    'projects.list': () => store.projects.list().map(projectView),
    'projects.open': (path) => projectView(agent.project(path)),
    'projects.defaultParent': () => store.settings.get<string>(LAST_PARENT_KEY) ?? app.getPath('documents'),
    'projects.markers': (dir) => existingProjectMarkers(dir),
    'projects.create': async (parent, name, options) => {
      const result = await createProjectFolder(parent, name, options);
      store.settings.set(LAST_PARENT_KEY, parent);
      return { ...projectView(agent.project(result.path)), warnings: result.warnings };
    },
    'projects.inspectWorktree': async (id) => {
      const project = store.projects.get(id);
      if (!project) throw new Error('Project not found');
      return inspectWorktree(project.path);
    },
    'projects.createWorktree': async (id, parent, commit) => {
      const project = store.projects.get(id);
      if (!project) throw new Error('Project not found');
      const result = await createWorktree(project.path, parent, commit);
      return projectView(agent.project(result.path));
    },

    'sessions.list': (projectId) => store.sessions.list({ projectId, limit: 200 }),
    'sessions.create': (projectId, model) => {
      if (projectId === null) return detail(chat.adopt(agent.startConversation({ cwd: null, model: model ?? null })));
      const project = store.projects.get(projectId);
      if (!project) throw new Error('Project not found');
      store.projects.touch(project.id);
      return detail(chat.adopt(agent.startConversation({ cwd: project.path, model: model ?? null })));
    },
    'sessions.get': (id) => detail(chat.get(id)),
    'sessions.rename': (id, title) => {
      const convo = chat.get(id);
      convo.setTitle(title);
      return detail(convo);
    },
    'sessions.generateTitle': (id) => chat.get(id).generateTitle(),
    'sessions.setModel': (id, ref) => {
      const convo = chat.get(id);
      convo.setModel(ref);
      return detail(convo);
    },
    'sessions.remove': (id) => {
      agent.tasks.recoverInterrupted();
      if (agent.tasks.list(id).some((task) => task.owner !== null || task.status === 'needs_review')) throw new Error('Pause the task and review uncertain actions before deleting this chat');
      chat.forget(id);
      store.sessions.delete(id);
    },
    'sessions.fork': (id) => detail(chat.adopt(chat.get(id).fork())),
    'sessions.branch': (id, turnSeq) => detail(chat.adopt(chat.get(id).branch(turnSeq))),
    'sessions.tree': (id) => sessionTree(store, id),
    'sessions.rewind': (id, turnSeq, options) => {
      if (chat.isRunning(id)) throw new Error('Stop the session before rewinding.');
      return chat.get(id).rewind(turnSeq, options);
    },
    'sessions.search': (query) => store.messages.search(query, 50),
    'sessions.exportMarkdown': (id) => {
      const convo = chat.get(id);
      return sessionToMarkdown(convo.session, convo.history());
    },

    'sessions.compact': async (id) => {
      if (chat.isRunning(id)) throw new Error('Stop the session before compacting.');
      return (await chat.get(id).compact({ reason: 'manual' })) !== null;
    },

    'extensions.get': async (projectId) => {
      const project = projectId ? store.projects.get(projectId) : null;
      if (projectId && !project) throw new Error('Project not found');
      const servers = agent.extensions.mcpServers(project);
      const status = await agent.mcp.status(servers);
      return {
        mcp: servers.map((s, i) => ({
          name: s.name,
          scope: s.scope,
          trusted: s.trusted,
          state: status[i]!.state,
          tools: status[i]!.tools,
          error: status[i]!.error,
          target: 'command' in s.config ? [s.config.command, ...(s.config.args ?? [])].join(' ') : s.config.url,
        })),
        skills: loadSkills(agent.dataDir, project?.path ?? agent.generalWorkspace()).map((s) => ({ name: s.name, description: s.description, scope: s.scope, path: s.path })),
        hooks: agent.extensions
          .hooks(project)
          .map((h) => ({ event: h.event, matcher: h.hook.matcher ?? '*', command: h.hook.command, scope: h.scope, trusted: h.trusted })),
        shared: project ? agent.extensions.sharedItems(project) : [],
      };
    },
    'extensions.addMcp': (scope, name, config, projectId) => agent.extensions.addMcpServer(scope, name, config, projectId),
    'extensions.removeMcp': (scope, name, projectId) => agent.extensions.removeMcpServer(scope, name, projectId),
    'extensions.trust': (projectId, fingerprints) => agent.extensions.trust(projectId, fingerprints),

    'web.get': () => agent.web.view(),
    'web.set': (input) => agent.web.configure(input),
    'web.test': async (query) => {
      const results = await agent.web.search(query, 5);
      return { count: results.length, first: results[0] ? { title: results[0].title, url: results[0].url } : undefined };
    },

    'chat.send': (sessionId, text, options, attachments) => chat.send(sessionId, text, options, attachments),
    'chat.stop': (sessionId) => chat.stop(sessionId),
    'chat.respond': (approvalId, answer) => chat.respond(approvalId, answer),

    'permissions.get': (projectId, sessionId) => {
      const project = projectId ? store.projects.get(projectId) : null;
      if (projectId && !project) throw new Error('Project not found');
      const file = project ? readProjectRulesFile(project.path) : { rules: undefined, error: undefined };
      const session = sessionId ? chat.cached(sessionId)?.sessionRules : undefined;
      return {
        session: session ? allRules(session) : null,
        project: allRules(projectId ? permissions.project(projectId) : undefined),
        file: allRules(file.rules),
        fileError: file.error,
        global: allRules(permissions.global()),
      };
    },
    'permissions.add': (scope, action, rule, projectId) => permissions.add(scope, action, rule, projectId),
    'permissions.remove': (scope, rule, projectId) => permissions.remove(scope, rule, projectId),

    'memory.list': (projectId) => store.memories.listFor(projectId),
    'memory.add': (projectId, content) => store.memories.add({ projectId, content: cleanMemory(content), source: 'user' }),
    'memory.update': (id, content) => store.memories.update(id, cleanMemory(content)),
    'memory.remove': (id) => {
      store.memories.delete(id);
    },
  };

  ipcMain.handle(API_CHANNEL, async (event, method: string, ...args: unknown[]) => {
    // Only our own window may call in.
    const win = getWindow();
    if (!win || event.sender.id !== win.webContents.id) return { ok: false, error: 'Forbidden' };
    const handler = (handlers as Record<string, (...a: unknown[]) => unknown>)[method];
    if (!handler) return { ok: false, error: `Unknown method ${method}` };
    try {
      return { ok: true, value: await handler(...args) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  return chat;
}
