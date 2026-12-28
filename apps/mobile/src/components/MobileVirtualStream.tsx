/**
 * Height-cached viewport virtualizer for `MobileStreamColumn` (`2,000+` cards).
 * - Below `VIRTUALIZE_THRESHOLD` (`28` rows), renders direct DOM with zero spacer overhead.
 * - At `28..10,000+` rows, mounts only `[startIdx - OVERSCAN, endIdx + OVERSCAN]` (`< 22` cards in DOM)
 *   using cached `ResizeObserver` row heights + binary-searched cumulative Y offsets (`O(log N)`),
 *   and supports instant offscreen jumps (`SpineScrubber` & `jumpToPlacement`).
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject
} from 'react';
import type { ManuscriptProjection } from '@cure/core';

export type MobileStreamFlatRow =
  | {
      kind: 'chapter';
      key: string;
      title: string;
      count: number;
    }
  | {
      kind: 'card';
      key: string;
      placementId: string;
      item: ManuscriptProjection['chapters'][number]['items'][number];
    };

export const VIRTUALIZE_ROW_THRESHOLD = 28;
export const VIRTUAL_OVERSCAN_ROWS = 6;
const DEFAULT_CHAPTER_ROW_HEIGHT = 40;
const DEFAULT_CARD_ROW_HEIGHT = 204;
const ROW_GAP_PX = 14;

export function flattenProjectionToStreamRows(
  projection: ManuscriptProjection | null
): MobileStreamFlatRow[] {
  if (!projection) return [];
  const rows: MobileStreamFlatRow[] = [];
  for (const ch of projection.chapters) {
    if (ch.folioId) {
      rows.push({
        kind: 'chapter',
        key: `ch:${ch.id}`,
        title: ch.title,
        count: ch.items.length
      });
    }
    for (const item of ch.items) {
      rows.push({
        kind: 'card',
        key: `card:${item.placement.id}`,
        placementId: item.placement.id,
        item
      });
    }
  }
  return rows;
}

export function computeVirtualWindowRange(params: {
  offsets: Float64Array;
  heights: Float64Array;
  scrollTop: number;
  viewportHeight: number;
  overscan?: number;
}): { startIdx: number; endIdx: number; topSpacer: number; bottomSpacer: number } {
  const count = params.heights.length;
  if (count === 0) return { startIdx: 0, endIdx: -1, topSpacer: 0, bottomSpacer: 0 };
  const overscan = params.overscan ?? VIRTUAL_OVERSCAN_ROWS;
  const viewTop = Math.max(0, params.scrollTop);
  const viewBottom = viewTop + Math.max(320, params.viewportHeight);

  // Binary search first row whose bottom edge > viewTop
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (params.offsets[mid]! + params.heights[mid]! < viewTop) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const firstVisible = lo;

  let lastVisible = firstVisible;
  while (lastVisible + 1 < count && params.offsets[lastVisible + 1]! <= viewBottom) {
    lastVisible += 1;
  }

  const startIdx = Math.max(0, firstVisible - overscan);
  const endIdx = Math.min(count - 1, lastVisible + overscan);
  const topSpacer = params.offsets[startIdx] ?? 0;
  const totalHeight =
    (params.offsets[count - 1] ?? 0) + (params.heights[count - 1] ?? 0);
  const endBottom = (params.offsets[endIdx] ?? 0) + (params.heights[endIdx] ?? 0);
  const bottomSpacer = Math.max(0, totalHeight - endBottom);

  return { startIdx, endIdx, topSpacer, bottomSpacer };
}

export function MobileVirtualStream({
  deskKey,
  rows,
  scrollRef,
  renderCard
}: {
  deskKey?: string;
  rows: MobileStreamFlatRow[];
  scrollRef: RefObject<HTMLDivElement | null>;
  renderCard: (
    item: ManuscriptProjection['chapters'][number]['items'][number]
  ) => ReactNode;
}) {
  const isVirtualized = rows.length > VIRTUALIZE_ROW_THRESHOLD;
  const heightMapRef = useRef<Map<string, number>>(new Map());
  const [measureVersion, setMeasureVersion] = useState(0);
  const [scrollState, setScrollState] = useState({ scrollTop: 0, viewportHeight: 820 });

  useLayoutEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
    setScrollState((prev) => (prev.scrollTop === 0 ? prev : { ...prev, scrollTop: 0 }));
  }, [deskKey, scrollRef]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !isVirtualized) return;
    let rafId: number | null = null;
    const syncScroll = () => {
      rafId = null;
      setScrollState((prev) => {
        const nextTop = Math.round(el.scrollTop);
        const nextH = el.clientHeight || 820;
        if (Math.abs(prev.scrollTop - nextTop) < 16 && prev.viewportHeight === nextH) {
          return prev;
        }
        return { scrollTop: nextTop, viewportHeight: nextH };
      });
    };
    const onScroll = () => {
      if (rafId === null) rafId = window.requestAnimationFrame(syncScroll);
    };
    syncScroll();
    el.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      el.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [scrollRef, isVirtualized]);

  const { offsets, heights, indexByPlacementId } = useMemo(() => {
    const n = rows.length;
    const offs = new Float64Array(n);
    const hs = new Float64Array(n);
    const idxMap = new Map<string, number>();
    let cursor = 0;
    for (let i = 0; i < n; i++) {
      const r = rows[i]!;
      if (r.kind === 'card') idxMap.set(r.placementId, i);
      const est =
        heightMapRef.current.get(r.key) ??
        (r.kind === 'chapter' ? DEFAULT_CHAPTER_ROW_HEIGHT : DEFAULT_CARD_ROW_HEIGHT);
      offs[i] = cursor;
      hs[i] = est;
      cursor += est + ROW_GAP_PX;
    }
    return { offsets: offs, heights: hs, indexByPlacementId: idxMap };
  }, [rows, measureVersion]);

  const measureRowRef = useCallback(
    (key: string, node: HTMLDivElement | null) => {
      if (!node || !isVirtualized) return;
      const h = Math.round(node.getBoundingClientRect().height);
      if (h > 12) {
        const prev = heightMapRef.current.get(key);
        if (prev === undefined || Math.abs(prev - h) >= 4) {
          heightMapRef.current.set(key, h);
          setMeasureVersion((v) => v + 1);
        }
      }
    },
    [isVirtualized]
  );

  // Instant offscreen jump support for `SpineScrubber` & `jumpToPlacement`
  useLayoutEffect(() => {
    const onJump = (ev: Event) => {
      const detail = (ev as CustomEvent<{ placementId?: string; behavior?: ScrollBehavior }>).detail;
      const pid = detail?.placementId;
      if (!pid) return;
      const existingNode = document.querySelector(`[data-mobile-placement="${pid}"]`);
      if (existingNode) {
        existingNode.scrollIntoView({ behavior: detail?.behavior ?? 'auto', block: 'center' });
        return;
      }
      const rowIdx = indexByPlacementId.get(pid);
      const scroller = scrollRef.current;
      if (rowIdx === undefined || !scroller) return;
      const targetOffset = offsets[rowIdx] ?? 0;
      const targetH = heights[rowIdx] ?? DEFAULT_CARD_ROW_HEIGHT;
      const viewH = scroller.clientHeight || 720;
      const centeredTop = Math.max(0, targetOffset - (viewH - targetH) * 0.5);
      scroller.scrollTop = centeredTop;
      setScrollState({ scrollTop: Math.round(centeredTop), viewportHeight: viewH });
      window.requestAnimationFrame(() => {
        document
          .querySelector(`[data-mobile-placement="${pid}"]`)
          ?.scrollIntoView({ behavior: 'auto', block: 'center' });
      });
    };
    window.addEventListener('cure:mobile:scroll-to-placement', onJump);
    return () => window.removeEventListener('cure:mobile:scroll-to-placement', onJump);
  }, [indexByPlacementId, offsets, heights, scrollRef]);

  const win = useMemo(
    () =>
      isVirtualized
        ? computeVirtualWindowRange({
            offsets,
            heights,
            scrollTop: scrollState.scrollTop,
            viewportHeight: scrollState.viewportHeight
          })
        : { startIdx: 0, endIdx: rows.length - 1, topSpacer: 0, bottomSpacer: 0 },
    [isVirtualized, offsets, heights, scrollState.scrollTop, scrollState.viewportHeight, rows.length]
  );

  const visibleRows = isVirtualized ? rows.slice(win.startIdx, win.endIdx + 1) : rows;

  return (
    <div
      style={
        isVirtualized
          ? { paddingTop: win.topSpacer, paddingBottom: win.bottomSpacer }
          : undefined
      }
      className="space-y-3.5"
    >
      {visibleRows.map((row) =>
        row.kind === 'chapter' ? (
          <div
            key={row.key}
            ref={(node) => measureRowRef(row.key, node)}
            className="flex items-center gap-2 px-1 pt-2.5"
          >
            <span
              className="h-2 w-2 rounded-full"
              style={{ backgroundColor: 'var(--accent-seal)' }}
            />
            <h2 className="text-[13px] font-semibold text-ink-secondary">
              {row.title}
            </h2>
            <span className="cure-tabular rounded-full bg-sunken px-1.5 py-0.2 text-[12px] text-ink-muted">
              {row.count}
            </span>
          </div>
        ) : (
          <div key={row.key} ref={(node) => measureRowRef(row.key, node)}>
            {renderCard(row.item)}
          </div>
        )
      )}
    </div>
  );
}
