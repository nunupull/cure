import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';
import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/**
 * Electron 45 (Chromium 140) natively supports WOFF2 everywhere and never falls back to legacy
 * `.woff` or `.ttf` declarations in `@font-face`. Stripping those unused fallback `url(...)`
 * descriptors from KaTeX CSS prevents Vite from copying 40 dead `.woff`/`.ttf` font files (~817 kB).
 */
function stripLegacyKatexFontFallbacks(): Plugin {
  return {
    name: 'cure-strip-legacy-katex-fonts',
    enforce: 'pre',
    transform(code, id) {
      const cleanId = id.split('?')[0] ?? id;
      if (!cleanId.endsWith('.css') || !cleanId.toLowerCase().includes('katex')) {
        return null;
      }
      const next = code.replace(
        /,\s*url\([^)]+\.(?:woff|ttf)\)\s*format\(["']?(?:woff|truetype)["']?\)/gi,
        ''
      );
      return next === code ? null : { code: next, map: null };
    }
  };
}

export default defineConfig({
  main: {
    build: {
      externalizeDeps: {
        exclude: ['@cure/core', '@cure/sync-protocol', '@cure/design-tokens']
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
        '@renderer': resolve(__dirname, 'src/renderer/src')
      }
    },
    build: {
      minify: true,
      target: 'chrome140'
    },
    plugins: [stripLegacyKatexFontFallbacks(), react(), tailwindcss()]
  }
});
