import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@cure/core': resolve(import.meta.dirname, 'packages/core/src/index.ts'),
      '@cure/sync-protocol': resolve(import.meta.dirname, 'packages/sync-protocol/src/index.ts'),
      '@cure/design-tokens': resolve(import.meta.dirname, 'packages/design-tokens')
    }
  },
  test: {
    include: ['packages/*/src/**/*.test.ts', 'apps/*/src/**/*.test.ts'],
    environment: 'node',
    globals: false
  }
});
