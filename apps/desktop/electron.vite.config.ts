import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';

export default defineConfig({
  main: {
    // Everything (workspace packages, MCP SDK, better-sqlite3's JS, electron-updater) is bundled into one file,
    // so the installed app needs no node_modules. Only the SQLite native addon ships separately (see native/).
    // CommonJS output, because bundled Node libraries use runtime require() (e.g. for the .node addon).
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } },
      // Keep runtime require(path) calls (better-sqlite3 loads its .node addon that way) instead of stubbing them.
      commonjsOptions: { ignoreDynamicRequires: true },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    // Sandboxed preloads must be CommonJS.
    build: { rollupOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } } },
  },
  renderer: {
    plugins: [react(), tailwindcss()],
    resolve: { alias: { '@': resolve('src/renderer/src') } },
  },
});
