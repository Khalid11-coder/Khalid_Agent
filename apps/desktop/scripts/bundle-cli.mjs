#!/usr/bin/env node
// Bundles the `ka` CLI (and every workspace package and library it uses) into cli-bundle/ka.mjs, which the
// installer ships next to the app. The app's "Install the ka command" button points a ka.cmd at it, run with
// the app's own runtime (ELECTRON_RUN_AS_NODE) and the app's SQLite binding — no separate Node.js needed.
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const entry = join(appDir, '..', 'cli', 'dist', 'index.js');
const outDir = join(appDir, 'cli-bundle');

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [entry],
  outfile: join(outDir, 'ka.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  // Bundled CommonJS libraries (e.g. better-sqlite3) call require(); give ESM output a real one.
  banner: { js: "import { createRequire as __kaCreateRequire } from 'node:module'; const require = __kaCreateRequire(import.meta.url);" },
  legalComments: 'none',
  logLevel: 'warning',
});
console.log(`Bundled the CLI into ${join(outDir, 'ka.mjs')}`);
