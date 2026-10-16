#!/usr/bin/env node
// Prepares native pieces the desktop app needs:
//  1. the Electron binary (re-runs electron's own installer if the package manager skipped it)
//  2. better_sqlite3.node built for Electron's ABI, in ./native — the CLI keeps using the Node build,
//     so both can share the same database without rebuilding anything in place.
//
// Usage: node scripts/native.mjs [--if-missing]
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');
const requireHere = createRequire(join(appDir, 'package.json'));
const ifMissing = process.argv.includes('--if-missing');

// 1. Electron binary
const electronDir = dirname(requireHere.resolve('electron/package.json'));
if (!existsSync(join(electronDir, 'path.txt'))) {
  console.log('Downloading the Electron binary…');
  execFileSync(process.execPath, [join(electronDir, 'install.js')], { cwd: electronDir, stdio: 'inherit' });
}
const electronVersion = JSON.parse(readFileSync(join(electronDir, 'package.json'), 'utf8')).version;
const abi = readFileSync(join(electronDir, 'abi_version'), 'utf8').trim();

// 2. SQLite binding for Electron
const out = join(appDir, 'native', `better_sqlite3-electron-v${abi}-${process.platform}-${process.arch}.node`);
if (ifMissing && existsSync(out)) process.exit(0);

// The storage package's `exports` hides package.json; its entry (dist/index.js) is two levels below the root.
const requireStorage = createRequire(join(dirname(requireHere.resolve('@khalid-agent/storage')), '..', 'package.json'));
const sqliteDir = dirname(requireStorage.resolve('better-sqlite3/package.json'));
const prebuildBin = createRequire(join(sqliteDir, 'package.json')).resolve('prebuild-install/bin.js');
const sqliteVersion = JSON.parse(readFileSync(join(sqliteDir, 'package.json'), 'utf8')).version;

console.log(`Fetching better-sqlite3 ${sqliteVersion} for Electron ${electronVersion} (ABI ${abi}, ${process.platform}-${process.arch})…`);
const work = mkdtempSync(join(tmpdir(), 'ka-sqlite-'));
try {
  cpSync(join(sqliteDir, 'package.json'), join(work, 'package.json'));
  execFileSync(
    process.execPath,
    [prebuildBin, '--runtime', 'electron', '--target', electronVersion, '--arch', process.arch, '--platform', process.platform],
    { cwd: work, stdio: 'inherit' },
  );
  const built = join(work, 'build', 'Release', 'better_sqlite3.node');
  if (!existsSync(built)) throw new Error('prebuild-install did not produce better_sqlite3.node');
  mkdirSync(dirname(out), { recursive: true });
  copyFileSync(built, out);
  console.log(`Saved ${out}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
