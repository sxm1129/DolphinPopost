import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['server/tests/**/*.test.ts', 'web/src/tests/**/*.test.ts'],
    environment: 'node',
    setupFiles: ['./web/src/tests/setup.ts'],
  },
});
