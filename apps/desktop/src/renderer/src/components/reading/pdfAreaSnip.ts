import type { NormalizedRect } from '@cure/core';
import type { OcrWordBoxPayload } from '../../../../shared/ipc';

export interface CanvasCropPixels {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

export interface ParsedPdfAreaSnipQuote {
  imageUrl: string | null;
  blobId: string | null;
  alt: string;
  caption: string;
}

const AREA_IMAGE_PREFIX_RE =
  /^!\[([^\]]*)\]\((cure-blob:\/\/[^\s)]+)\)(?:[ \t]*\r?\n(?:[ \t]*\r?\n)?([\s\S]*))?$/;
const CURE_BLOB_HEX_RE = /cure-blob:\/\/(?:vault\/|blobs\/)?([0-9a-fA-F]{64})(?=[/?#)\s"']|$)/g;

export function computeCanvasCropPixels(
  canvasWidth: number,
  canvasHeight: number,
  viewportRect: NormalizedRect
): CanvasCropPixels | null {
  if (
    !Number.isFinite(canvasWidth) ||
    !Number.isFinite(canvasHeight) ||
    canvasWidth <= 0 ||
    canvasHeight <= 0 ||
    viewportRect.width <= 0 ||
    viewportRect.height <= 0
  ) {
    return null;
  }
  const x0 = Math.max(0, Math.min(1, viewportRect.x));
  const y0 = Math.max(0, Math.min(1, viewportRect.y));
  const x1 = Math.max(x0, Math.min(1, viewportRect.x + viewportRect.width));
  const y1 = Math.max(y0, Math.min(1, viewportRect.y + viewportRect.height));
  if (x1 <= x0 || y1 <= y0) return null;

  const sx = Math.max(0, Math.min(canvasWidth - 1, Math.floor(x0 * canvasWidth)));
  const sy = Math.max(0, Math.min(canvasHeight - 1, Math.floor(y0 * canvasHeight)));
  const ex = Math.max(sx + 1, Math.min(canvasWidth, Math.ceil(x1 * canvasWidth)));
  const ey = Math.max(sy + 1, Math.min(canvasHeight, Math.ceil(y1 * canvasHeight)));
  return { sx, sy, sw: ex - sx, sh: ey - sy };
}

function needsSpaceBetweenTokens(prev: string, next: string): boolean {
  if (!prev || !next) return false;
  const a = prev.slice(-1);
  const b = next[0] ?? '';
  return /[A-Za-z0-9.,;:%)}\]]/.test(a) && /[A-Za-z0-9({[$]/.test(b);
}

export function extractIntersectingOcrCaption(
  words: ReadonlyArray<OcrWordBoxPayload>,
  canonicalRect: NormalizedRect
): string {
  if (!words || words.length === 0 || canonicalRect.width <= 0 || canonicalRect.height <= 0) {
    return '';
  }
  const rx0 = canonicalRect.x - 0.003;
  const ry0 = canonicalRect.y - 0.003;
  const rx1 = canonicalRect.x + canonicalRect.width + 0.003;
  const ry1 = canonicalRect.y + canonicalRect.height + 0.003;

  const matched = words.filter((w) => {
    const text = String(w.text ?? '').trim();
    if (!text) return false;
    const ww = Math.max(0, w.width);
    const wh = Math.max(0, w.height);
    const cx = w.x + ww / 2;
    const cy = w.y + wh / 2;
    if (cx >= rx0 && cx <= rx1 && cy >= ry0 && cy <= ry1) return true;
    const ix = Math.max(0, Math.min(rx1, w.x + ww) - Math.max(rx0, w.x));
    const iy = Math.max(0, Math.min(ry1, w.y + wh) - Math.max(ry0, w.y));
    const wordArea = ww * wh;
    return wordArea > 0 && (ix * iy) / wordArea >= 0.35;
  });

  if (matched.length === 0) return '';

  const sorted = [...matched].sort((a, b) => {
    if (a.line !== b.line) return a.line - b.line;
    const yDiff = a.y - b.y;
    if (Math.abs(yDiff) > 0.012) return yDiff;
    return a.x - b.x;
  });

  let out = '';
  let prevToken = '';
  let prevLine: number | null = null;
  for (const w of sorted) {
    const token = w.text.trim();
    if (!token) continue;
    if (out.length > 0) {
      if (prevLine !== null && w.line !== prevLine) {
        if (needsSpaceBetweenTokens(prevToken, token)) out += ' ';
      } else if (needsSpaceBetweenTokens(prevToken, token)) {
        out += ' ';
      }
    }
    out += token;
    prevToken = token;
    prevLine = w.line;
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function formatPdfAreaSnipQuote(params: {
  pageNum: number;
  blobId: string;
  ocrCaption?: string;
}): string {
  const cleanId = params.blobId.trim().toLowerCase();
  const imgMd = `![第 ${params.pageNum} 页图表摘录](cure-blob://vault/${cleanId})`;
  const caption = (params.ocrCaption ?? '').replace(/\s+/g, ' ').trim();
  return caption ? `${imgMd}\n\n${caption}` : imgMd;
}

export function parsePdfAreaSnipQuote(quote: string): ParsedPdfAreaSnipQuote {
  const trimmed = String(quote ?? '').trim();
  const match = AREA_IMAGE_PREFIX_RE.exec(trimmed);
  if (!match) {
    return { imageUrl: null, blobId: null, alt: '', caption: trimmed };
  }
  const alt = (match[1] ?? '').trim();
  const imageUrl = (match[2] ?? '').trim();
  const caption = (match[3] ?? '').trim();
  CURE_BLOB_HEX_RE.lastIndex = 0;
  const idMatch = CURE_BLOB_HEX_RE.exec(imageUrl);
  return {
    imageUrl,
    blobId: idMatch?.[1] ? idMatch[1].toLowerCase() : null,
    alt,
    caption
  };
}

export function extractCureBlobIdsFromText(text: string): string[] {
  if (!text || !text.includes('cure-blob://')) return [];
  const ids = new Set<string>();
  CURE_BLOB_HEX_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CURE_BLOB_HEX_RE.exec(text)) !== null) {
    if (m[1]) ids.add(m[1].toLowerCase());
  }
  return [...ids];
}

function decodeDataUrlPng(dataUrl: string): Uint8Array | null {
  const comma = dataUrl.indexOf(',');
  if (comma === -1) return null;
  const bin = atob(dataUrl.slice(comma + 1));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export async function cropCanvasRegionToPngBytes(
  sourceCanvas: HTMLCanvasElement | null,
  viewportRect: NormalizedRect
): Promise<Uint8Array | null> {
  if (!sourceCanvas) return null;
  const crop = computeCanvasCropPixels(sourceCanvas.width, sourceCanvas.height, viewportRect);
  if (!crop) return null;

  const offscreen = document.createElement('canvas');
  offscreen.width = crop.sw;
  offscreen.height = crop.sh;
  try {
    const ctx = offscreen.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, crop.sw, crop.sh);
    ctx.drawImage(sourceCanvas, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, crop.sw, crop.sh);

    const blob = await new Promise<Blob | null>((resolve) => {
      if (typeof offscreen.toBlob === 'function') {
        offscreen.toBlob((b) => resolve(b), 'image/png');
      } else {
        resolve(null);
      }
    });
    if (blob) return new Uint8Array(await blob.arrayBuffer());
    return decodeDataUrlPng(offscreen.toDataURL('image/png'));
  } finally {
    offscreen.width = 0;
    offscreen.height = 0;
  }
}
