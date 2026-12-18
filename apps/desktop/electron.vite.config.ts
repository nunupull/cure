import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const workspaceAliases = {
  '@cure/core': resolve(__dirname, '../../packages/core/src/index.ts'),
  '@cure/sync-protocol': resolve(__dirname, '../../packages/sync-protocol/src/index.ts'),
  '@cure/design-tokens': resolve(__dirname, '../../packages/design-tokens')
};

export default defineConfig({
  main: {
    resolve: {
      alias: workspaceAliases
    },
    build: {
      externalizeDeps: {
        exclude: ['@cure/core', '@cure/sync-protocol']
      },
      rollupOptions: {
        external: ['node:sqlite'],
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          dbWorker: resolve(__dirname, 'src/main/db/worker.ts')
        }
      }
    }
  },
  preload: {
    build: {
      externalizeDeps: true,
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts')
        },
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs'
        }
      }
    }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    resolve: {
      alias: {
        '@renderer': resolve(__dirname, 'src/renderer/src'),
        ...workspaceAliases
      }
    },
    plugins: [react(), tailwindcss()]
  }
});
