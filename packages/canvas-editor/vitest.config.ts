import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { alias: { '@editor': path.resolve(import.meta.dirname, 'src') } },
  test: {
    root: import.meta.dirname,
    environment: 'happy-dom',
    // Let happy-dom supply localStorage even when Node exposes an unconfigured global.
    poolOptions: { forks: { execArgv: ['--no-experimental-webstorage'] } },
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
  },
});
