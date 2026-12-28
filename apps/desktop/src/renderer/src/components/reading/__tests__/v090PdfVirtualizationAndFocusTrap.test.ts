import { describe, expect, it, vi } from 'vitest';
import { getTabbableElements } from '../../../hooks/useDialogFocusTrap';
import {
  computeScaledPdfPageSize,
  computeVirtualizedPdfWindow,
  schedulePdfFullTextIndex,
  type PdfUnscaledPageSize
} from '../pdfBlobTransport';

describe('v0.9.0 400-Page PDF Virtualization, Zero-Drift Spacers & Idle-Deferred Full-Text Indexer', () => {
  it('mounts at most 25 pages (currentPage +- 12) on a 400-page PDF with 0.00px total height drift across scroll, zoom, and rotation', () => {
    const unrotatedSizes = new Map<number, PdfUnscaledPageSize>();
    // Mix standard portrait A4 pages with landscape figure pages (e.g. p. 15, p. 200, p. 395)
    for (const landscapePage of [15, 200, 395]) {
      unrotatedSizes.set(landscapePage, { width: 842, height: 595 });
    }
    const fallback = { width: 595, height: 842 };
    const gapPx = 20;

    for (const scale of [1.0, 1.25, 2.0]) {
      for (const rotation of [0, 90, 180, 270] as const) {
        // True full unvirtualized content height = sum(H_p) + (N - 1) * gapPx
        let expectedFullHeight = (400 - 1) * gapPx;
        for (let p = 1; p <= 400; p++) {
          expectedFullHeight += computeScaledPdfPageSize(
            unrotatedSizes.get(p),
            fallback,
            scale,
            rotation
          ).height;
        }

        for (const anchor of [1, 13, 14, 200, 387, 388, 400]) {
          const win = computeVirtualizedPdfWindow({
            numPages: 400,
            currentPage: anchor,
            pageLayout: 'continuous',
            radius: 12,
            unrotatedSizes,
            fallbackUnrotated: fallback,
            scale,
            rotation,
            gapPx
          });

          expect(win.pages.length).toBeLessThanOrEqual(25);
          expect(win.pages).toContain(anchor);

          // Sum rendered block inside `flex-col gap-5`:
          // [topSpacer?] + mounted pages + [bottomSpacer?], with gapPx between every flex child
          let mountedSum = 0;
          for (const p of win.pages) {
            const box = win.pageSizesByNum.get(p)!;
            expect(box).toBeDefined();
            mountedSum += box.height;
          }
          const childCount =
            win.pages.length + (win.topSpacerPx > 0 ? 1 : 0) + (win.bottomSpacerPx > 0 ? 1 : 0);
          const actualTotalHeight =
            win.topSpacerPx + mountedSum + win.bottomSpacerPx + Math.max(0, childCount - 1) * gapPx;

          expect(actualTotalHeight).toBe(expectedFullHeight);
        }
      }
    }

    // Single-page layout mounts strictly 1 page with 0px spacers
    const single = computeVirtualizedPdfWindow({
      numPages: 400,
      currentPage: 256,
      pageLayout: 'single',
      unrotatedSizes,
      fallbackUnrotated: fallback,
      scale: 1.5,
      rotation: 90
    });
    expect(single.pages).toEqual([256]);
    expect(single.topSpacerPx).toBe(0);
    expect(single.bottomSpacerPx).toBe(0);
    // Page 256 (595x842) rotated 90deg at 1.5x -> width = round(842*1.5)=1263, height = round(595*1.5)=893
    expect(single.pageSizesByNum.get(256)).toEqual({ width: 1263, height: 893 });

    // O(log N) binary search maps fast scrollbar thumb drag offsets back to exact page numbers (1..400)
    const continuous = computeVirtualizedPdfWindow({
      numPages: 400,
      currentPage: 1,
      pageLayout: 'continuous',
      unrotatedSizes,
      fallbackUnrotated: fallback,
      scale: 1.25,
      rotation: 0,
      gapPx
    });
    for (const target of [1, 15, 200, 312, 400]) {
      const topPx = continuous.getPageScrollOffset(target, 24);
      expect(continuous.findPageAtScrollOffset(topPx + 4, 24)).toBe(target);
    }
  });

  it('defers schedulePdfFullTextIndex behind settleMs and pauses while user scroll/zoom is busy', async () => {
    vi.useFakeTimers();
    try {
      let userBusy = true;
      const indexedBatches: number[][] = [];
      const fakeDoc = {
        numPages: 3,
        getPage: async (p: number) => ({
          getTextContent: async () => ({ items: [{ str: `Page ${p} content` }] }),
          cleanup: () => {}
        })
      };

      const cancel = schedulePdfFullTextIndex(
        'src-400',
        fakeDoc as never,
        {
          getIndexedPdfPageCount: async () => 0,
          indexPdfSourcePages: async ({ pages }) => {
            indexedBatches.push(pages.map((x) => x.page));
            return { indexedPages: pages.length };
          }
        },
        {
          settleMs: 1500,
          isUserBusy: () => userBusy
        }
      );

      // Before 1500ms settle window: 0 background page reads
      await vi.advanceTimersByTimeAsync(1200);
      expect(indexedBatches).toHaveLength(0);

      // Past 1500ms, still userBusy === true: remains paused without contending with foreground scroll
      await vi.advanceTimersByTimeAsync(800);
      expect(indexedBatches).toHaveLength(0);

      // User stops scrolling -> indexing completes cleanly
      userBusy = false;
      await vi.advanceTimersByTimeAsync(600);
      expect(indexedBatches).toEqual([[1, 2, 3]]);
      cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  it('filters disabled, hidden, aria-hidden, and negative-tabIndex elements in getTabbableElements', () => {
    if (typeof document === 'undefined') return;
    const host = document.createElement('div');
    host.innerHTML = [
      '<button id="b-ok">确定</button>',
      '<button id="b-dis" disabled>禁用</button>',
      '<input id="i-hid" type="hidden" />',
      '<input id="i-ok" type="text" />',
      '<button id="b-neg" tabindex="-1">跳过</button>',
      '<div id="d-aria" aria-hidden="true"><button id="b-aria">隐藏子树</button></div>',
      '<textarea id="t-ok"></textarea>'
    ].join('');
    const ids = getTabbableElements(host).map((el) => el.id);
    expect(ids).toEqual(['b-ok', 'i-ok', 't-ok']);
  });
});
