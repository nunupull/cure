import { useEffect, useState } from 'react';
import type katexType from 'katex';

type KatexModule = typeof katexType;

let katexMod: KatexModule | null = null;
let katexLoadPromise: Promise<KatexModule | null> | null = null;
let katexCssInjected = false;
const readyListeners = new Set<() => void>();

const MAX_MATH_CACHE = 512;
const mathHtmlCache = new Map<string, string>();

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function containsMathSyntax(text: string): boolean {
  if (!text) return false;
  return text.includes('$') || text.includes('data-cure-math');
}

export function isKatexReady(): boolean {
  return katexMod !== null;
}

export async function ensureKatexLoaded(): Promise<KatexModule | null> {
  if (katexMod) return katexMod;
  if (!katexLoadPromise) {
    if (typeof window !== 'undefined' && typeof document !== 'undefined' && !katexCssInjected) {
      katexCssInjected = true;
      void import('katex/dist/katex.min.css').catch(() => {});
    }
    katexLoadPromise = import('katex')
      .then((mod) => {
        const resolved = (mod as unknown as { default?: KatexModule }).default ?? mod;
        katexMod = resolved;
        for (const listener of readyListeners) {
          listener();
        }
        return resolved;
      })
      .catch(() => {
        katexLoadPromise = null;
        return null;
      });
  }
  return katexLoadPromise;
}

export function renderMathHtmlSync(latex: string, displayMode: boolean): string | null {
  if (!katexMod) return null;
  const trimmed = latex.trim();
  if (!trimmed) return '';

  const cacheKey = `${displayMode ? 'D' : 'I'}:${trimmed}`;
  const hit = mathHtmlCache.get(cacheKey);
  if (hit !== undefined) {
    // Refresh LRU order
    mathHtmlCache.delete(cacheKey);
    mathHtmlCache.set(cacheKey, hit);
    return hit;
  }

  let rendered: string;
  try {
    rendered = katexMod.renderToString(trimmed, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
      output: 'htmlAndMathml'
    });
  } catch {
    rendered = `<code class="cure-math-fallback">${escapeHtml(trimmed)}</code>`;
  }

  if (mathHtmlCache.size >= MAX_MATH_CACHE) {
    const oldestKey = mathHtmlCache.keys().next().value;
    if (oldestKey !== undefined) {
      mathHtmlCache.delete(oldestKey);
    }
  }
  mathHtmlCache.set(cacheKey, rendered);
  return rendered;
}

export function renderMathWithFallback(latex: string, displayMode: boolean): string {
  const trimmed = latex.trim();
  if (!trimmed) {
    return `<span class="cure-math-empty">${displayMode ? '点击输入公式…' : '公式'}</span>`;
  }
  const rendered = renderMathHtmlSync(trimmed, displayMode);
  if (rendered !== null) {
    return rendered;
  }
  void ensureKatexLoaded();
  return `<code class="cure-math-fallback">${escapeHtml(trimmed)}</code>`;
}

export function useKatexReady(needed: boolean): boolean {
  const [ready, setReady] = useState<boolean>(() => katexMod !== null);

  useEffect(() => {
    if (!needed) return;
    if (katexMod !== null) {
      if (!ready) setReady(true);
      return;
    }
    const onReady = (): void => setReady(true);
    readyListeners.add(onReady);
    void ensureKatexLoaded();
    return () => {
      readyListeners.delete(onReady);
    };
  }, [needed, ready]);

  return ready;
}
