import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { app } from 'electron';
import type { CliStatus } from '../shared/api.js';

/**
 * "Install the ka command": writes a small ka.cmd into %LOCALAPPDATA%\Microsoft\WindowsApps (on the user's
 * PATH by default on Windows 10/11). It runs the bundled CLI with this app's runtime and SQLite binding,
 * so the terminal and the app share one database without a separate Node.js install.
 */
function paths(nativeBinding: string) {
  const script = app.isPackaged ? join(process.resourcesPath, 'cli', 'ka.mjs') : join(app.getAppPath(), '..', 'cli', 'dist', 'index.js');
  const target = join(process.env.LOCALAPPDATA ?? join(app.getPath('home'), 'AppData', 'Local'), 'Microsoft', 'WindowsApps', 'ka.cmd');
  return { exe: process.execPath, script, binding: nativeBinding, target };
}

function launcher(p: ReturnType<typeof paths>): string {
  return [
    '@echo off',
    'rem Created by Khalid_Agent ("Install the ka command"). Safe to delete.',
    'setlocal',
    'set "ELECTRON_RUN_AS_NODE=1"',
    `set "KA_NATIVE_BINDING=${p.binding}"`,
    `"${p.exe}" "${p.script}" %*`,
    '',
  ].join('\r\n');
}

export function cliStatus(nativeBinding: string): CliStatus {
  const p = paths(nativeBinding);
  if (process.platform !== 'win32') return { supported: false, installed: false, path: p.target, current: false };
  const installed = existsSync(p.target);
  // "current": points at this installation (an older install elsewhere would not be).
  const current = installed && readFileSync(p.target, 'utf8') === launcher(p);
  return { supported: existsSync(p.script), installed, path: p.target, current };
}

export function installCli(nativeBinding: string): CliStatus {
  if (process.platform !== 'win32') throw new Error('Installing the ka command from the app is only supported on Windows for now.');
  const p = paths(nativeBinding);
  if (!existsSync(p.script)) throw new Error(`The CLI is missing from this build (${p.script}).`);
  mkdirSync(dirname(p.target), { recursive: true });
  writeFileSync(p.target, launcher(p), 'utf8');
  return cliStatus(nativeBinding);
}

export function uninstallCli(nativeBinding: string): CliStatus {
  const p = paths(nativeBinding);
  if (existsSync(p.target) && readFileSync(p.target, 'utf8').includes('Created by Khalid_Agent')) rmSync(p.target);
  return cliStatus(nativeBinding);
}
