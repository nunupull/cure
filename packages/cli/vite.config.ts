import { resolve } from 'node:path';
import { builtinModules } from 'node:module';
import { defineConfig } from 'vite';

const builtins = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
  'node:sqlite',
  'node:test'
]);

export default defineConfig({
  build: {
    target: 'node24',
    outDir: resolve(import.meta.dirname, 'dist'),
    emptyOutDir: true,
    ssr: resolve(import.meta.dirname, 'src/index.ts'),
    sourcemap: true,
    rollupOptions: {
      external: (id) => builtins.has(id) || id === 'zod' || id.startsWith('zod/'),
      output: {
        format: 'es',
        entryFileNames: 'index.mjs',
        banner: '#!/usr/bin/env node'
      }
    }
  },
  ssr: {
    external: ['zod'],
    noExternal: [
      '@cure/core',
      'fractional-indexing',
      'rbush',
      'potpack',
      'd3-hierarchy',
      'd3-path',
      'sucrase',
      'yjs',
      'lib0',
      'fflate'
    ]
  }
});
