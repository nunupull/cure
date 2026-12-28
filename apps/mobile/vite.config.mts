import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/**
 * Android System WebView (Chromium) & modern mobile browsers natively support WOFF2 everywhere
 * and never fall back to legacy `.woff` or `.ttf` declarations in `@font-face`.
 * Stripping those dead fallback descriptors from KaTeX CSS saves ~817 kB in the compiled APK.
 */
function stripLegacyKatexFontFallbacks(): Plugin {
  return {
    name: 'cure-mobile-strip-legacy-katex-fonts',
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
  base: './',
  plugins: [stripLegacyKatexFontFallbacks(), react(), tailwindcss()],
  server: {
    host: '0.0.0.0',
    port: 5178
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('pdfjs-dist')) {
            return 'vendor-pdf';
          }
          if (id.includes('node_modules/katex') || id.includes('node_modules\\katex')) {
            return 'vendor-katex';
          }
          if (
            id.includes('node_modules/react-dom') ||
            id.includes('node_modules\\react-dom') ||
            id.includes('node_modules/react/') ||
            id.includes('node_modules\\react\\') ||
            id.includes('node_modules/scheduler') ||
            id.includes('node_modules\\scheduler') ||
            id.includes('node_modules/zustand') ||
            id.includes('node_modules\\zustand')
          ) {
            return 'vendor-react';
          }
          if (
            id.includes('node_modules/yjs') ||
            id.includes('node_modules\\yjs') ||
            id.includes('node_modules/lib0') ||
            id.includes('node_modules\\lib0') ||
            id.includes('packages/sync-protocol') ||
            id.includes('packages\\sync-protocol') ||
            id.includes('node_modules/zod') ||
            id.includes('node_modules\\zod')
          ) {
            return 'vendor-sync';
          }
          if (
            id.includes('node_modules/motion') ||
            id.includes('node_modules\\motion') ||
            id.includes('framer-motion') ||
            id.includes('@use-gesture')
          ) {
            return 'vendor-motion';
          }
          if (
            id.includes('node_modules/marked') ||
            id.includes('node_modules\\marked') ||
            id.includes('dompurify')
          ) {
            return 'vendor-markdown';
          }
          return undefined;
        }
      }
    }
  }
});
