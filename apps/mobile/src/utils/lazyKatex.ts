/**
 * Lazy-loaded offline KaTeX math renderer for Cure Mobile:
 * - Zero cold-start cost (`0 KB`) on cards without `$` / `$$` math delimiters
 * - Protects fenced ` ``` ` and inline `` `...` `` code spans so `$PATH` is never treated as math
 */

type KatexModule = {
  renderToString: (
    tex: string,
    options?: { displayMode?: boolean; throwOnError?: boolean; output?: 'html' | 'mathml' | 'htmlAndMathml' }
  ) => string;
};

let cachedKatex: KatexModule | null = null;
let loadingPromise: Promise<KatexModule | null> | null = null;
const listeners = new Set<() => void>();

const CODE_MASK_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`/g;
const BLOCK_MATH_RE = /\$\$([\s\S]+?)\$\$/g;
const INLINE_MATH_RE = /(?<!\\|\$)\$(?!\s|\$)([^$\n]+?)(?<!\s|\\|\$)\$(?!\$)/g;

export function hasMathDelimiters(md: string): boolean {
  if (!md || !md.includes('$')) return false;
  const stripped = md.replace(CODE_MASK_RE, '');
  BLOCK_MATH_RE.lastIndex = 0;
  INLINE_MATH_RE.lastIndex = 0;
  return BLOCK_MATH_RE.test(stripped) || INLINE_MATH_RE.test(stripped);
}

export function getLoadedKatex(): KatexModule | null {
  return cachedKatex;
}

export function subscribeKatexReady(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function ensureKatexLoaded(): Promise<KatexModule | null> {
  if (cachedKatex) return Promise.resolve(cachedKatex);
  if (loadingPromise) return loadingPromise;
  loadingPromise = (async () => {
    try {
      await import('katex/dist/katex.min.css');
    } catch {
      // ignore CSS import in Node/Vitest environment
    }
    try {
      const mod = await import('katex');
      const resolved = ('default' in mod && mod.default ? mod.default : mod) as KatexModule;
      cachedKatex = resolved;
      for (const fn of listeners) fn();
      return resolved;
    } catch {
      return null;
    } finally {
      loadingPromise = null;
    }
  })();
  return loadingPromise;
}

export function replaceMathWithKatexHtml(md: string, katexMod: KatexModule | null): string {
  if (!katexMod || !hasMathDelimiters(md)) return md;

  const codeVault: string[] = [];
  const masked = md.replace(CODE_MASK_RE, (code) => {
    const idx = codeVault.push(code) - 1;
    return `\u0000CURECODE${idx}\u0000`;
  });

  const withBlocks = masked.replace(BLOCK_MATH_RE, (_m, tex: string) => {
    const clean = tex.trim();
    if (!clean) return _m;
    try {
      const html = katexMod.renderToString(clean, {
        displayMode: true,
        throwOnError: false,
        output: 'html'
      });
      return `<div class="cure-math-block">${html}</div>`;
    } catch {
      return _m;
    }
  });

  const withInline = withBlocks.replace(INLINE_MATH_RE, (_m, tex: string) => {
    const clean = tex.trim();
    if (!clean || /^\d+(?:[.,]\d+)?$/.test(clean)) return _m;
    try {
      const html = katexMod.renderToString(clean, {
        displayMode: false,
        throwOnError: false,
        output: 'html'
      });
      return `<span class="cure-math-inline">${html}</span>`;
    } catch {
      return _m;
    }
  });

  return withInline.replace(/\u0000CURECODE(\d+)\u0000/g, (_m, idxStr: string) => {
    return codeVault[Number(idxStr)] ?? '';
  });
}
