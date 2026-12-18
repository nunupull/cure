import { resolve } from 'node:path';
import { builtinModules } from 'node:module';
import { defineConfig } from 'vite';

const builtins = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
  'node:sqlite',
  'node:test'
]);

const externals = [
  'fastify',
  '@fastify/cors',
  '@fastify/helmet',
  '@fastify/rate-limit',
  '@fastify/websocket',
  'jose',
  'zod'
];

export default defineConfig({
  resolve: {
    alias: {
      '@cure/core': resolve(import.meta.dirname, '../../packages/core/src/index.ts'),
      '@cure/sync-protocol': resolve(import.meta.dirname, '../../packages/sync-protocol/src/index.ts')
    }
  },
  build: {
    target: 'node24',
    outDir: resolve(import.meta.dirname, 'dist'),
    emptyOutDir: true,
    ssr: resolve(import.meta.dirname, 'src/index.ts'),
    sourcemap: true,
    rollupOptions: {
      external: (id) =>
        builtins.has(id) ||
        externals.some((pkg) => id === pkg || id.startsWith(`${pkg}/`)),
      output: {
        format: 'es',
        entryFileNames: 'index.mjs'
      }
    }
  },
  ssr: {
    external: externals,
    noExternal: [
      '@cure/core',
      '@cure/sync-protocol',
      'fractional-indexing',
      'rbush',
      'potpack',
      'd3-hierarchy',
      'd3-path',
      'sucrase'
    ]
  }
});
