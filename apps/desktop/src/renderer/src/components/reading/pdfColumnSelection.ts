/**
 * Geometric reading-order reconstructor for single-column and two-column academic PDF pages.
 * Orders full-width headers/captions and dual-column bands deterministically, repairs soft
 * word-wrap hyphens (`algo-\nrithm` -> `algorithm`), and preserves CJK spacing without gaps.
 */

import { unrotateNormalizedRect, type NormalizedRect, type PageRotation } from '@cure/core';

export interface PdfTextSpan {
  text: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

interface BoxLine {
  text: string;
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
  midY: number;
}

const CJK_CHAR_RE = /[\u2e80-\u9fff\uf900-\ufaff\ufe30-\ufe4f]/;
const CJK_OR_FW_PUNCT_RE = /[\u3000-\u303f\uff00-\uffef—…·]/;

function isCjkOrFullwidth(ch: string): boolean {
  return CJK_CHAR_RE.test(ch) || CJK_OR_FW_PUNCT_RE.test(ch);
}

function joinInlineFragments(leftText: string, rightText: string, gap: number, avgHeight: number): string {
  const a = leftText.replace(/\s+$/g, '');
  const b = rightText.replace(/^\s+/g, '');
  if (!a || !b) return a || b;
  const hadExplicitSpace = /\s$/.test(leftText) || /^\s/.test(rightText);
  const lastA = a[a.length - 1]!;
  const firstB = b[0]!;
  if (CJK_OR_FW_PUNCT_RE.test(lastA) || CJK_OR_FW_PUNCT_RE.test(firstB)) return `${a}${b}`;
  if (CJK_CHAR_RE.test(lastA) && CJK_CHAR_RE.test(firstB)) {
    return gap > avgHeight * 0.65 ? `${a} ${b}` : `${a}${b}`;
  }
  return hadExplicitSpace || gap > avgHeight * 0.14 ? `${a} ${b}` : `${a}${b}`;
}

export function joinWrappedPdfLines(prevLine: string, nextLine: string): string {
  const a = prevLine.trimEnd();
  const b = nextLine.trimStart();
  if (!a || !b) return a || b;
  if (/[A-Za-z]{2,}-$/.test(a) && /^[a-z]{2,}/.test(b)) return `${a.slice(0, -1)}${b}`;
  if (/[A-Za-z0-9]-$/.test(a) && /^[A-Z0-9]/.test(b)) return `${a}${b}`;
  const lastA = a[a.length - 1]!;
  const firstB = b[0]!;
  if (
    (isCjkOrFullwidth(lastA) && isCjkOrFullwidth(firstB)) ||
    CJK_OR_FW_PUNCT_RE.test(lastA) ||
    CJK_OR_FW_PUNCT_RE.test(firstB)
  ) {
    return `${a}${b}`;
  }
  return `${a} ${b}`;
}

function coalesceBaselineLines(spans: BoxLine[], pageWidth: number): BoxLine[] {
  const sorted = [...spans].sort((a, b) => (Math.abs(a.midY - b.midY) > 1.5 ? a.midY - b.midY : a.left - b.left));
  const rows: BoxLine[][] = [];
  for (const sp of sorted) {
    const lastRow = rows[rows.length - 1];
    if (!lastRow) { rows.push([sp]); continue; }
    const rowMidY = lastRow.reduce((acc, it) => acc + it.midY, 0) / lastRow.length;
    const rowHeight = lastRow.reduce((acc, it) => acc + it.height, 0) / lastRow.length;
    if (Math.abs(sp.midY - rowMidY) <= Math.min(rowHeight, sp.height) * 0.48) lastRow.push(sp);
    else rows.push([sp]);
  }

  const lines: BoxLine[] = [];
  for (const row of rows) {
    row.sort((a, b) => a.left - b.left);
    let cur: BoxLine | null = null;
    for (const sp of row) {
      if (!cur) { cur = { ...sp }; continue; }
      const avgH = (cur.height + sp.height) / 2;
      const gutterMinGap = Math.max(avgH * 1.15, pageWidth > 0 ? pageWidth * 0.022 : 16);
      const gap = sp.left - cur.right;
      if (gap < gutterMinGap) {
        cur.text = joinInlineFragments(cur.text, sp.text, gap, avgH);
        cur.left = Math.min(cur.left, sp.left);
        cur.right = Math.max(cur.right, sp.right);
        cur.top = Math.min(cur.top, sp.top);
        cur.bottom = Math.max(cur.bottom, sp.bottom);
        cur.width = cur.right - cur.left;
        cur.height = cur.bottom - cur.top;
        cur.midY = (cur.top + cur.bottom) / 2;
      } else {
        lines.push(cur);
        cur = { ...sp };
      }
    }
    if (cur) lines.push(cur);
  }
  return lines;
}

function detectTwoColumnGutter(lines: BoxLine[], pageWidth: number): number | null {
  if (pageWidth <= 0 || lines.length < 2) return null;
  const tol = Math.max(2, pageWidth * 0.012);
  let bestX: number | null = null;
  let bestScore = -Infinity;

  for (let ratio = 0.38; ratio <= 0.6201; ratio += 0.01) {
    const gx = pageWidth * ratio;
    let leftCnt = 0;
    let rightCnt = 0;
    let uncenteredCrossCnt = 0;
    for (const ln of lines) {
      if (ln.right <= gx + tol) leftCnt += 1;
      else if (ln.left >= gx - tol) rightCnt += 1;
      else {
        const isWide = ln.width >= pageWidth * 0.52 || (ln.left < pageWidth * 0.28 && ln.right > pageWidth * 0.72);
        const isCentered = Math.abs((ln.left + ln.right) / 2 - pageWidth / 2) <= pageWidth * 0.1;
        if (!isWide && !isCentered) uncenteredCrossCnt += 1;
      }
    }
    if (leftCnt === 0 || rightCnt === 0) continue;
    if (uncenteredCrossCnt > Math.floor((leftCnt + rightCnt) * 0.12)) continue;
    const score = leftCnt + rightCnt - uncenteredCrossCnt * 5 - Math.abs(ratio - 0.5) * 4;
    if (score > bestScore) { bestScore = score; bestX = gx; }
  }
  return bestX;
}

function assembleSectionLines(lines: BoxLine[]): string {
  if (lines.length === 0) return '';
  const ordered = [...lines].sort((a, b) => (Math.abs(a.midY - b.midY) > 1.5 ? a.midY - b.midY : a.left - b.left));
  let out = ordered[0]!.text.trim();
  for (let i = 1; i < ordered.length; i++) {
    const prev = ordered[i - 1]!;
    const cur = ordered[i]!;
    const avgH = (prev.height + cur.height) / 2;
    out = cur.top - prev.bottom > avgH * 0.88 ? `${out}\n${cur.text.trim()}` : joinWrappedPdfLines(out, cur.text);
  }
  return out;
}

export function reconstructPdfSelectionText(spans: ReadonlyArray<PdfTextSpan>, pageWidth: number): string {
  const normalized: BoxLine[] = [];
  for (const s of spans) {
    const cleanText = String(s.text ?? '').replace(/[\r\n\t]+/g, ' ');
    if (!cleanText.trim()) continue;
    const height = Number.isFinite(s.height) && s.height > 0 ? s.height : 12;
    const width = Number.isFinite(s.width) && s.width >= 0 ? s.width : cleanText.trim().length * height * 0.5;
    const left = Number.isFinite(s.left) ? s.left : 0;
    const top = Number.isFinite(s.top) ? s.top : 0;
    normalized.push({
      text: cleanText, left, right: left + width, top, bottom: top + height,
      width, height, midY: top + height / 2
    });
  }
  if (normalized.length === 0) return '';

  const effectiveWidth =
    Number.isFinite(pageWidth) && pageWidth > 0 ? pageWidth : Math.max(...normalized.map((n) => n.right));
  const lines = coalesceBaselineLines(normalized, effectiveWidth);
  const gutterX = detectTwoColumnGutter(lines, effectiveWidth);
  if (gutterX === null) return assembleSectionLines(lines);

  const tol = Math.max(2, effectiveWidth * 0.012);
  const blocks: string[] = [];
  let fullBand: BoxLine[] = [];
  let leftCol: BoxLine[] = [];
  let rightCol: BoxLine[] = [];

  const flushFull = (): void => {
    if (fullBand.length === 0) return;
    const text = assembleSectionLines(fullBand);
    if (text) blocks.push(text);
    fullBand = [];
  };
  const flushColumns = (): void => {
    if (leftCol.length === 0 && rightCol.length === 0) return;
    const leftText = assembleSectionLines(leftCol);
    const rightText = assembleSectionLines(rightCol);
    if (leftText && rightText) {
      blocks.push(/[.?!。？！:：]$/.test(leftText) ? `${leftText}\n${rightText}` : joinWrappedPdfLines(leftText, rightText));
    } else if (leftText || rightText) {
      blocks.push(leftText || rightText);
    }
    leftCol = [];
    rightCol = [];
  };

  for (const ln of [...lines].sort((a, b) => a.midY - b.midY)) {
    if (ln.right <= gutterX + tol) { flushFull(); leftCol.push(ln); }
    else if (ln.left >= gutterX - tol) { flushFull(); rightCol.push(ln); }
    else { flushColumns(); fullBand.push(ln); }
  }
  flushFull();
  flushColumns();
  return blocks.filter(Boolean).join('\n');
}

export function extractPdfSelectionFromDom(
  range: Range,
  pageEl: HTMLElement
): { quote: string; spanRects: Array<{ left: number; top: number; width: number; height: number }> } | null {
  const pageRect = pageEl.getBoundingClientRect();
  if (pageRect.width <= 0 || pageRect.height <= 0) return null;
  const candidates = pageEl.querySelectorAll<HTMLElement>('.textLayer span, .cure-ocr-layer span');
  if (candidates.length === 0) return null;

  const spans: PdfTextSpan[] = [];
  const spanRects: Array<{ left: number; top: number; width: number; height: number }> = [];
  for (const el of candidates) {
    if (el.children.length > 0 || !range.intersectsNode(el)) continue;
    const sub = document.createRange();
    sub.selectNodeContents(el);
    if (el.contains(range.startContainer)) sub.setStart(range.startContainer, range.startOffset);
    if (el.contains(range.endContainer)) sub.setEnd(range.endContainer, range.endOffset);
    const text = sub.toString();
    if (!text.trim()) continue;
    const r = sub.getBoundingClientRect();
    if (r.width <= 0.5 || r.height <= 0.5) continue;
    const box = { left: r.left - pageRect.left, top: r.top - pageRect.top, width: r.width, height: r.height };
    spans.push({ text, ...box });
    spanRects.push(box);
  }
  if (spans.length === 0) return null;
  const quote = reconstructPdfSelectionText(spans, pageRect.width);
  return quote ? { quote, spanRects } : null;
}

export function resolvePdfPageTextSelection(
  pageNum: number,
  pageEl: HTMLElement,
  rotation: PageRotation
): { page: number; quote: string; rects: NormalizedRect[]; x: number; y: number } | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  if (!pageEl.contains(range.commonAncestorContainer)) return null;
  const pRect = pageEl.getBoundingClientRect();
  if (pRect.width <= 0 || pRect.height <= 0) return null;

  const smart = extractPdfSelectionFromDom(range, pageEl);
  const quote = smart?.quote ?? sel.toString().replace(/\s+/g, ' ').trim();
  if (!quote) return null;

  let canonicalRects: NormalizedRect[];
  let firstClientLeft: number;
  let firstClientWidth: number;
  let firstClientTop: number;

  if (smart && smart.spanRects.length > 0) {
    canonicalRects = smart.spanRects.map((b) =>
      unrotateNormalizedRect(
        {
          x: b.left / pRect.width,
          y: b.top / pRect.height,
          width: b.width / pRect.width,
          height: b.height / pRect.height
        },
        rotation
      )
    );
    const f = smart.spanRects[0]!;
    firstClientLeft = pRect.left + f.left;
    firstClientWidth = f.width;
    firstClientTop = pRect.top + f.top;
  } else {
    const rawRects = [...range.getClientRects()].filter((r) => r.width > 1 && r.height > 1);
    if (rawRects.length === 0) return null;
    canonicalRects = rawRects.map((r) =>
      unrotateNormalizedRect(
        {
          x: (r.left - pRect.left) / pRect.width,
          y: (r.top - pRect.top) / pRect.height,
          width: r.width / pRect.width,
          height: r.height / pRect.height
        },
        rotation
      )
    );
    const f = rawRects[0]!;
    firstClientLeft = f.left;
    firstClientWidth = f.width;
    firstClientTop = f.top;
  }

  return {
    page: pageNum,
    quote,
    rects: canonicalRects,
    x: Math.max(120, Math.min(window.innerWidth - 120, firstClientLeft + firstClientWidth / 2)),
    y: Math.max(60, firstClientTop - 42)
  };
}
