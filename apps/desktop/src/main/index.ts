import { join } from 'node:path';
import { BrowserWindow, app, shell } from 'electron';
import { KhalidAgent } from '@khalid-agent/core';
import { APP_NAME } from '@khalid-agent/shared';
import type { ChatManager } from './chat-manager.js';
import { attachContextMenu } from './context-menu.js';
import { registerIpc } from './ipc.js';

// The main process is bundled as CommonJS (see electron.vite.config.ts).
const here = __dirname;
const devUrl = process.env.ELECTRON_RENDERER_URL;

/** better_sqlite3.node built for Electron: next to the app when installed, in ./native during development. */
const nativeBinding = join(
  app.isPackaged ? process.resourcesPath : app.getAppPath(),
  'native',
  `better_sqlite3-electron-v${process.versions.modules}-${process.platform}-${process.arch}.node`,
);
const icon = app.isPackaged ? join(process.resourcesPath, 'icon.png') : join(app.getAppPath(), 'build', 'icon.png');

let window: BrowserWindow | null = null;
let agent: KhalidAgent | null = null;
let chat: ChatManager | null = null;

function createWindow(): void {
  window = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 920,
    minHeight: 600,
    title: APP_NAME,
    backgroundColor: '#0d1017',
    autoHideMenuBar: true,
    show: false,
    icon,
    webPreferences: {
      preload: join(here, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  window.once('ready-to-show', () => window?.show());
  attachContextMenu(window, () => (agent?.store.settings.get<{ language?: 'ar' | 'en' }>('desktop_ui')?.language === 'en' ? 'en' : 'ar'));

  // Surface UI-side failures in the terminal / log file.
  window.webContents.on('console-message', (...args: unknown[]) => {
    // Electron passes either (event{level,message,…}) or the legacy (event, level, message, line, source).
    const e = args[0] as { level?: string | number; message?: string; sourceId?: string; lineNumber?: number };
    const level = e.level ?? args[1];
    const message = e.message ?? args[2];
    const source = e.sourceId ?? args[4];
    const line = e.lineNumber ?? args[3];
    if (level === 'error' || level === 'warning' || level === 2 || level === 3) console.error(`[renderer ${String(level)}] ${String(message)} (${String(source)}:${String(line)})`);
  });
  window.webContents.on('preload-error', (_event, path, error) => console.error(`[preload error] ${path}: ${error.message}`));
  window.webContents.on('render-process-gone', (_event, details) => console.error(`[renderer gone] ${details.reason}`));
  window.on('closed', () => (window = null));

  // Links open in the user's browser; the app window never navigates away.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, url) => {
    if (!devUrl || !url.startsWith(devUrl)) event.preventDefault();
  });

  if (devUrl) void window.loadURL(devUrl);
  else void window.loadFile(join(here, '../renderer/index.html'));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });

  void app.whenReady().then(() => {
    agent = KhalidAgent.open({ nativeBinding });
    chat = registerIpc(agent, () => window, nativeBinding);
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  let quitting = false;
  app.on('will-quit', (event) => {
    if (quitting) return;
    chat?.shutdown();
    if (!agent) return;
    event.preventDefault();
    quitting = true;
    const target = agent;
    agent = null;
    void Promise.race([
      target.dispose().catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 5000)),
    ]).finally(() => {
      app.quit();
    });
  });
}
