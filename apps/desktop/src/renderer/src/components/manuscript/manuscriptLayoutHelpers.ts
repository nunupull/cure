import { useCallback, useEffect, useState } from 'react';
import {
  solveMarginaliaLayoutDetailed,
  type ManuscriptAsideItem,
  type ManuscriptBodyItem
} from '@cure/core';

export const MARGINALIA_SOLVE_GAP_PX = 12;
export const WIDE_GUTTER_MIN_PX = 960;

export interface MarginaliaLayoutSnapshot {
  tops: Map<string, number>;
  bottom: number;
}

export function roundHalfPx(val: number): number {
  return Math.round(val * 2) / 2;
}

export function areMarginaliaLayoutsEqual(
  a: MarginaliaLayoutSnapshot,
  b: MarginaliaLayoutSnapshot
): boolean {
  if (a.bottom !== b.bottom || a.tops.size !== b.tops.size) return false;
  for (const [k, v] of b.tops) {
    if (a.tops.get(k) !== v) return false;
  }
  return true;
}

export function findNextEditableBodyIndex(
  flatBody: readonly Pick<ManuscriptBodyItem, 'leaf'>[],
  fromIndex: number,
  direction: -1 | 1
): number | null {
  for (let idx = fromIndex + direction; idx >= 0 && idx < flatBody.length; idx += direction) {
    if (flatBody[idx]?.leaf.kind === 'note') return idx;
  }
  return null;
}

export interface UseManuscriptMarginaliaParams {
  rootRef: React.RefObject<HTMLDivElement | null>;
  streamRef: React.RefObject<HTMLDivElement | null>;
  gutterBodyRef: React.RefObject<HTMLDivElement | null>;
  bodyElMap: React.MutableRefObject<Map<string, HTMLElement>>;
  asideElMap: React.MutableRefObject<Map<string, HTMLElement>>;
  allAsides: ReadonlyArray<{ aside: ManuscriptAsideItem; anchorId: string }>;
  resizeTitle: () => void;
  flatBodyCount: number;
  bibliographyCount: number;
  readingScale: string;
  readingVoice: string;
}

export function useManuscriptMarginalia({
  rootRef,
  streamRef,
  gutterBodyRef,
  bodyElMap,
  asideElMap,
  allAsides,
  resizeTitle,
  flatBodyCount,
  bibliographyCount,
  readingScale,
  readingVoice
}: UseManuscriptMarginaliaParams): {
  isWideGutter: boolean;
  marginaliaLayout: MarginaliaLayoutSnapshot;
} {
  const [isWideGutter, setIsWideGutter] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= WIDE_GUTTER_MIN_PX : true
  );
  const [marginaliaLayout, setMarginaliaLayout] = useState<MarginaliaLayoutSnapshot>(() => ({
    tops: new Map(),
    bottom: 0
  }));

  const recomputeMarginalia = useCallback(() => {
    const rootEl = rootRef.current;
    if (rootEl && rootEl.clientWidth > 0) {
      const nextWide = rootEl.clientWidth >= WIDE_GUTTER_MIN_PX;
      setIsWideGutter((prev) => (prev === nextWide ? prev : nextWide));
    }
    const container = streamRef.current;
    if (!container || allAsides.length === 0) {
      setMarginaliaLayout((prev) =>
        prev.bottom === 0 && prev.tops.size === 0 ? prev : { tops: new Map(), bottom: 0 }
      );
      return;
    }
    const cRect = container.getBoundingClientRect();
    const gutterEl = gutterBodyRef.current;
    const gutterVisible = Boolean(gutterEl && gutterEl.offsetParent !== null);
    const originTop = gutterVisible && gutterEl ? gutterEl.getBoundingClientRect().top : cRect.top;
    const articleHeight = Math.max(
      0,
      gutterVisible ? cRect.bottom - originTop : container.offsetHeight
    );
    const inputs = allAsides.map(({ aside, anchorId }) => {
      const anchorEl = bodyElMap.current.get(anchorId);
      const asideEl = asideElMap.current.get(aside.placement.id);
      const anchorTop = anchorEl ? anchorEl.getBoundingClientRect().top - originTop : 0;
      const height = asideEl && asideEl.offsetHeight > 0 ? asideEl.offsetHeight : 100;
      return { id: aside.placement.id, anchorTop: Math.max(0, anchorTop), height };
    });
    const solved = solveMarginaliaLayoutDetailed(inputs, MARGINALIA_SOLVE_GAP_PX, {
      bottomLimit: articleHeight
    });
    const nextSnapshot: MarginaliaLayoutSnapshot = {
      tops: new Map(solved.items.map((s) => [s.id, roundHalfPx(s.top)])),
      bottom: roundHalfPx(solved.bottom)
    };
    setMarginaliaLayout((prev) =>
      areMarginaliaLayoutsEqual(prev, nextSnapshot) ? prev : nextSnapshot
    );
  }, [allAsides, asideElMap, bodyElMap, gutterBodyRef, rootRef, streamRef]);

  useEffect(() => {
    let rafId = requestAnimationFrame(() => {
      resizeTitle();
      recomputeMarginalia();
    });
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        resizeTitle();
        recomputeMarginalia();
      });
    });
    if (rootRef.current) ro.observe(rootRef.current);
    if (streamRef.current) ro.observe(streamRef.current);
    for (const el of asideElMap.current.values()) ro.observe(el);
    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [
    recomputeMarginalia,
    resizeTitle,
    isWideGutter,
    flatBodyCount,
    bibliographyCount,
    readingScale,
    readingVoice,
    rootRef,
    streamRef,
    asideElMap
  ]);

  return { isWideGutter, marginaliaLayout };
}
