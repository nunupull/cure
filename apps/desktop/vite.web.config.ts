import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  root: resolve(__dirname, 'src/renderer'),
  resolve: {
    alias: {
      '@renderer': resolve(__dirname, 'src/renderer/src'),
      '@cure/core': resolve(__dirname, '../../packages/core/src/index.ts'),
      '@cure/sync-protocol': resolve(__dirname, '../../packages/sync-protocol/src/index.ts'),
      '@cure/design-tokens': resolve(__dirname, '../../packages/design-tokens')
    }
  },
  plugins: [react(), tailwindcss()],
  server: {
    port: 5189,
    strictPort: true
  }
});
