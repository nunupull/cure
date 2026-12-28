/**
 * DOM Range -> `@cure/core` `reconstructPdfSelectionText` & normalized highlight rects bridge
 * for `MobilePdfViewer.tsx` (`v0.7.0`):
 * - Reconstructs two-column academic PDF reading order, repairs soft word-wrap hyphens,
 *   and joins CJK wrapped lines cleanly without inserting spurious spaces.
 * - Extracts normalized `[0..1]` line-coalesced `NormalizedRect[]`, `anchorPrefix`, `anchorSuffix`,
 *   and `sortKey` so Android can author cross-device `Annotation` (`pdf_text`) highlights.
 */

import {
  reconstructPdfSelectionText,
  type NormalizedRect,
  type PdfTextSpan
} from '@cure/core';

export type PdfSpanBox = PdfTextSpan;

export interface MobilePdfSelectionAnchor {
  text: string;
  rects: NormalizedRect[];
  anchorPrefix: string;
  anchorSuffix: string;
  sortKey: string;
}

export function reconstructMobilePdfSelection(
  rawSpans: ReadonlyArray<PdfSpanBox>,
  pageWidth: number
): string {
  return reconstructPdfSelectionText(rawSpans, pageWidth);
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, Math.round(v * 100000) / 100000));
}

export function normalizeAndCoalescePdfRects(
  rawBoxes: ReadonlyArray<{ left: number; top: number; width: number; height: number }>,
  pageWidth: number,
  pageHeight: number
): NormalizedRect[] {
  if (pageWidth <= 0 || pageHeight <= 0 || rawBoxes.length === 0) return [];
  const normalized: NormalizedRect[] = [];
  for (const b of rawBoxes) {
    const x = clamp01(b.left / pageWidth);
    const y = clamp01(b.top / pageHeight);
    const width = clamp01(Math.min(1 - x, b.width / pageWidth));
    const height = clamp01(Math.min(1 - y, b.height / pageHeight));
    if (width >= 0.002 && height >= 0.002) {
      normalized.push({ x, y, width, height });
    }
  }
  if (normalized.length <= 1) return normalized;

  normalized.sort((a, b) => (Math.abs(a.y - b.y) > 0.008 ? a.y - b.y : a.x - b.x));
  const merged: NormalizedRect[] = [];
  for (const cur of normalized) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      Math.abs(prev.y - cur.y) <= 0.01 &&
      Math.abs(prev.height - cur.height) <= 0.018 &&
      cur.x <= prev.x + prev.width + 0.025
    ) {
      const minX = Math.min(prev.x, cur.x);
      const minY = Math.min(prev.y, cur.y);
      const maxX = Math.max(prev.x + prev.width, cur.x + cur.width);
      const maxY = Math.max(prev.y + prev.height, cur.y + cur.height);
      merged[merged.length - 1] = {
        x: clamp01(minX),
        y: clamp01(minY),
        width: clamp01(maxX - minX),
        height: clamp01(maxY - minY)
      };
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

export function buildPdfAnnotationSortKey(pageNum: number, firstRect?: NormalizedRect): string {
  const safePage = Math.max(1, Math.floor(pageNum) || 1);
  const yScore = firstRect ? Math.round(firstRect.y * 10000) : 0;
  const xScore = firstRect ? Math.round(firstRect.x * 10000) : 0;
  return `${String(safePage).padStart(6, '0')}:${String(yScore).padStart(5, '0')}:${String(xScore).padStart(5, '0')}`;
}

export function extractPdfSelectionAnchorFromPage(
  pageEl: HTMLElement,
  pageNum = 1
): MobilePdfSelectionAnchor | null {
  const sel = typeof window !== 'undefined' ? window.getSelection() : null;
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  if (!pageEl.contains(range.commonAncestorContainer)) return null;

  const pageRect = pageEl.getBoundingClientRect();
  const spans = [...pageEl.querySelectorAll<HTMLElement>('.textLayer span')];
  const boxes: PdfSpanBox[] = [];
  let beforeText = '';
  let afterText = '';
  let seenSelected = false;

  for (const sp of spans) {
    const fullText = sp.textContent ?? '';
    if (!fullText) continue;
    if (!sel.containsNode(sp, true)) {
      if (!seenSelected) beforeText = `${beforeText} ${fullText}`.slice(-64);
      else if (afterText.length < 64) afterText = `${afterText} ${fullText}`.slice(0, 64);
      continue;
    }
    seenSelected = true;
    if (!fullText.trim()) continue;
    let sliceText = fullText;
    if (sp === range.startContainer || sp.contains(range.startContainer)) {
      const startOff = range.startOffset;
      if (startOff > 0) beforeText = `${beforeText}${fullText.slice(0, startOff)}`.slice(-64);
      const endOff =
        sp === range.endContainer || sp.contains(range.endContainer)
          ? range.endOffset
          : fullText.length;
      if (endOff < fullText.length) afterText = `${fullText.slice(endOff)}${afterText}`.slice(0, 64);
      sliceText = fullText.slice(startOff, endOff);
    } else if (sp === range.endContainer || sp.contains(range.endContainer)) {
      sliceText = fullText.slice(0, range.endOffset);
      if (range.endOffset < fullText.length) {
        afterText = `${fullText.slice(range.endOffset)}${afterText}`.slice(0, 64);
      }
    }
    if (!sliceText.trim()) continue;
    const r = sp.getBoundingClientRect();
    boxes.push({
      text: sliceText,
      left: r.left - pageRect.left,
      top: r.top - pageRect.top,
      width: r.width,
      height: r.height
    });
  }

  let text = sel.toString().replace(/\s+/g, ' ').trim();
  if (boxes.length >= 2 && pageRect.width > 0) {
    const smart = reconstructPdfSelectionText(boxes, pageRect.width);
    if (smart.length >= 2) text = smart;
  }
  if (text.length < 2) return null;

  const rawRectList: Array<{ left: number; top: number; width: number; height: number }> = [];
  if (typeof range.getClientRects === 'function') {
    for (const cr of Array.from(range.getClientRects())) {
      if (cr.width > 0 && cr.height > 0) {
        rawRectList.push({
          left: cr.left - pageRect.left,
          top: cr.top - pageRect.top,
          width: cr.width,
          height: cr.height
        });
      }
    }
  }
  const sourceBoxes = rawRectList.length > 0 ? rawRectList : boxes;
  const rects =
    pageRect.width > 0 && pageRect.height > 0
      ? normalizeAndCoalescePdfRects(sourceBoxes, pageRect.width, pageRect.height)
      : [];

  return {
    text: text.slice(0, 1200),
    rects,
    anchorPrefix: beforeText.replace(/\s+/g, ' ').trim().slice(-32),
    anchorSuffix: afterText.replace(/\s+/g, ' ').trim().slice(0, 32),
    sortKey: buildPdfAnnotationSortKey(pageNum, rects[0])
  };
}

export function extractSmartPdfQuoteFromPage(pageEl: HTMLElement): string | null {
  return extractPdfSelectionAnchorFromPage(pageEl, 1)?.text ?? null;
}
