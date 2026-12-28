/**
 * DOM Range -> `@cure/core` `reconstructPdfSelectionText` bridge for `MobilePdfViewer.tsx`:
 * Reconstructs two-column academic PDF reading order, repairs soft word-wrap hyphens,
 * and joins CJK wrapped lines cleanly without inserting spurious spaces.
 */

import { reconstructPdfSelectionText, type PdfTextSpan } from '@cure/core';

export type PdfSpanBox = PdfTextSpan;

export function reconstructMobilePdfSelection(
  rawSpans: ReadonlyArray<PdfSpanBox>,
  pageWidth: number
): string {
  return reconstructPdfSelectionText(rawSpans, pageWidth);
}

export function extractSmartPdfQuoteFromPage(pageEl: HTMLElement): string | null {
  const sel = typeof window !== 'undefined' ? window.getSelection() : null;
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  if (!pageEl.contains(range.commonAncestorContainer)) return null;

  const pageRect = pageEl.getBoundingClientRect();
  const spans = [...pageEl.querySelectorAll<HTMLElement>('.textLayer span')];
  const boxes: PdfSpanBox[] = [];

  for (const sp of spans) {
    if (!sel.containsNode(sp, true)) continue;
    const fullText = sp.textContent ?? '';
    if (!fullText.trim()) continue;
    let sliceText = fullText;
    if (sp === range.startContainer || sp.contains(range.startContainer)) {
      const startOff = range.startOffset;
      const endOff =
        sp === range.endContainer || sp.contains(range.endContainer)
          ? range.endOffset
          : fullText.length;
      sliceText = fullText.slice(startOff, endOff);
    } else if (sp === range.endContainer || sp.contains(range.endContainer)) {
      sliceText = fullText.slice(0, range.endOffset);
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

  if (boxes.length >= 2 && pageRect.width > 0) {
    const smart = reconstructPdfSelectionText(boxes, pageRect.width);
    if (smart.length >= 2) return smart;
  }

  const raw = sel.toString().replace(/\s+/g, ' ').trim();
  return raw.length >= 2 ? raw : null;
}
