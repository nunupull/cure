import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { solveMarginaliaLayout, solveMarginaliaLayoutDetailed } from '../index';
import { PAPER_STOCK_CHROME_HEX, PAPER_STOCKS, resolvePaperChromeHex } from '../../../design-tokens/paperStocks';

function noOverlap(items: Array<{ id: string; top: number }>, heights: Record<string, number>, gap: number): boolean {
  const sorted = [...items].sort((a, b) => a.top - b.top);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    if (sorted[i]!.top < prev.top + heights[prev.id]! + gap - 1e-9) return false;
  }
  return true;
}

describe('v0.8.0 two-pass Tufte marginalia solver', () => {
  const heights = { a: 100, b: 100, c: 100, d: 100 };

  it('keeps legacy forward-push behavior when no bottom limit is given', () => {
    const boxes = [
      { id: 'a', anchorTop: 0, height: 100 },
      { id: 'b', anchorTop: 10, height: 100 },
      { id: 'c', anchorTop: 20, height: 100 }
    ];
    const items = solveMarginaliaLayout(boxes, 16);
    expect(items.map((i) => i.top)).toEqual([0, 116, 232]);
  });

  it('pulls a late cascade back up so notes never overflow the article bottom', () => {
    const boxes = [
      { id: 'a', anchorTop: 600, height: 100 },
      { id: 'b', anchorTop: 610, height: 100 },
      { id: 'c', anchorTop: 620, height: 100 },
      { id: 'd', anchorTop: 630, height: 100 }
    ];
    const forward = solveMarginaliaLayoutDetailed(boxes, 16);
    expect(forward.bottom).toBe(600 + 3 * 116 + 100);

    const bounded = solveMarginaliaLayoutDetailed(boxes, 16, { bottomLimit: 760 });
    expect(bounded.bottom).toBeLessThanOrEqual(760);
    expect(Math.min(...bounded.items.map((i) => i.top))).toBeGreaterThanOrEqual(0);
    expect(noOverlap(bounded.items, heights, 16)).toBe(true);
    // Order is preserved by anchor
    expect(bounded.items.map((i) => i.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('keeps the forward result when the notes cannot fit inside the limit', () => {
    const boxes = [
      { id: 'a', anchorTop: 0, height: 300 },
      { id: 'b', anchorTop: 0, height: 300 },
      { id: 'c', anchorTop: 0, height: 300 }
    ];
    const r = solveMarginaliaLayoutDetailed(boxes, 16, { bottomLimit: 400 });
    expect(r.items.map((i) => i.top)).toEqual([0, 316, 632]);
    expect(r.bottom).toBe(932);
  });

  it('returns zero extent for an empty gutter', () => {
    expect(solveMarginaliaLayoutDetailed([], 16, { bottomLimit: 100 })).toEqual({ items: [], bottom: 0 });
  });
});

describe('v0.8.0 paper stock single source of truth', () => {
  it('exports four stocks whose chrome hex mirrors the stylesheet bootstrap', () => {
    expect(PAPER_STOCKS.map((s) => s.id)).toEqual(['xuan', 'linen', 'porcelain', 'travertine']);
    expect(PAPER_STOCKS.map((s) => s.label)).toEqual(['宣纸', '亚麻', '钛瓷', '洞石']);
    const bootstrap = readFileSync(new URL('../../../design-tokens/theme-bootstrap.js', import.meta.url), 'utf8');
    for (const stock of PAPER_STOCKS) {
      for (const polarity of ['light', 'dark'] as const) {
        const hex = PAPER_STOCK_CHROME_HEX[stock.id][polarity];
        expect(hex).toMatch(/^#[0-9A-F]{6}$/);
        expect(bootstrap).toContain(`'${hex}'`);
      }
    }
    expect(resolvePaperChromeHex('xuan', 'dark')).toBe('#1D1B19');
    expect(resolvePaperChromeHex('nope' as never, 'light')).toBe('#F8F5EF');
  });

  it('defines the 4px concentric radius ladder and 12px-floored derived type tokens', () => {
    const css = readFileSync(new URL('../../../design-tokens/tokens.css', import.meta.url), 'utf8');
    for (const t of ['--radius-xs: 4px', '--radius-sm: 8px', '--radius-md: 12px', '--radius-lg: 16px', '--radius-xl: 20px']) {
      expect(css).toContain(t);
    }
    for (const t of ['code', 'pre', 'table', 'quote', 'chip']) {
      expect(css).toMatch(new RegExp(`--type-${t}: max\\(12px,`));
    }
    for (const paper of ['linen', 'porcelain', 'travertine']) {
      expect(css).toContain(`[data-paper='${paper}'][data-theme='dark']`);
    }
    expect(css).toContain("data-reading-voice='mixed'");
    expect(css).not.toMatch(/\d(?:\.\d+)?rem\b/);
  });
});
