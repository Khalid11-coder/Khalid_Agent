import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const pkg = (name: string) => fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@khalid-agent/shared': pkg('shared'),
      '@khalid-agent/providers': pkg('providers'),
      '@khalid-agent/storage': pkg('storage'),
      '@khalid-agent/tools': pkg('tools'),
      '@khalid-agent/core': pkg('core'),
    },
  },
  test: {
    // Bound native SQLite/MCP/shell test concurrency on desktop machines.
    pool: 'threads',
    maxWorkers: 2,
    include: ['packages/**/test/**/*.test.ts', 'apps/**/test/**/*.test.ts'],
  },
});
