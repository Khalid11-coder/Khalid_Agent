import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';
import electronUpdater from 'electron-updater';
import type { UpdateStatus } from '../shared/api.js';

const { autoUpdater } = electronUpdater;

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

/**
 * Auto-update through electron-updater. Active only in installed builds made with an update URL
 * (KA_UPDATE_URL at build time, which writes resources/app-update.yml). Updates download in the
 * background; the user chooses when to restart.
 */
export class Updater {
  private status: UpdateStatus;

  constructor(private readonly emit: (status: UpdateStatus) => void) {
    const enabled = app.isPackaged && existsSync(join(process.resourcesPath, 'app-update.yml'));
    this.status = { state: enabled ? 'idle' : 'disabled', current: app.getVersion() };
    if (!enabled) return;

    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('checking-for-update', () => this.set({ state: 'checking' }));
    autoUpdater.on('update-not-available', () => this.set({ state: 'none' }));
    autoUpdater.on('update-available', (info) => this.set({ state: 'downloading', version: info.version, progress: 0 }));
    autoUpdater.on('download-progress', (p) => this.set({ state: 'downloading', progress: Math.round(p.percent) }));
    autoUpdater.on('update-downloaded', (info) => this.set({ state: 'ready', version: info.version }));
    autoUpdater.on('error', (err) => this.set({ state: 'error', error: err.message }));

    setTimeout(() => void this.check(), 10_000);
    setInterval(() => void this.check(), CHECK_EVERY_MS).unref();
  }

  get(): UpdateStatus {
    return this.status;
  }

  async check(): Promise<UpdateStatus> {
    if (this.status.state === 'disabled' || this.status.state === 'downloading' || this.status.state === 'ready') return this.status;
    try {
      await autoUpdater.checkForUpdates();
    } catch (err) {
      this.set({ state: 'error', error: err instanceof Error ? err.message : String(err) });
    }
    return this.status;
  }

  install(): void {
    if (this.status.state === 'ready') autoUpdater.quitAndInstall();
  }

  private set(patch: Partial<UpdateStatus>): void {
    this.status = { ...this.status, ...patch, current: app.getVersion() };
    this.emit(this.status);
  }
}
