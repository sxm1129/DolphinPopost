import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const rootDir = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  root: resolve(rootDir, 'web'),
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5178,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4320',
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: resolve(rootDir, 'dist/web'),
    emptyOutDir: true,
  },
});
