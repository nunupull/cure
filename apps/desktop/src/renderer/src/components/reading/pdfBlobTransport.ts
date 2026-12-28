import * as pdfjsLib from 'pdfjs-dist';
import type { Annotation, Leaf, PageRotation } from '@cure/core';

export interface PdfPageExcerptCardRef {
  leafId: string;
  title: string;
}

export interface PdfUnscaledPageSize {
  width: number;
  height: number;
}

export const DEFAULT_PDF_UNROTATED_PAGE_SIZE: PdfUnscaledPageSize = {
  width: 595,
  height: 842
};

export function computeScaledPdfPageSize(
  unrotated: PdfUnscaledPageSize | undefined,
  fallbackUnrotated: PdfUnscaledPageSize,
  scale: number,
  rotation: PageRotation
): { width: number; height: number } {
  const base = unrotated ?? fallbackUnrotated;
  const swapped = rotation === 90 || rotation === 270;
  const w = swapped ? base.height : base.width;
  const h = swapped ? base.width : base.height;
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale))
  };
}

export interface VirtualizedPdfWindow {
  startPage: number;
  endPage: number;
  pages: number[];
  topSpacerPx: number;
  bottomSpacerPx: number;
  pageSizesByNum: Map<number, { width: number; height: number }>;
  getPageScrollOffset: (targetPage: number, paddingTopPx?: number) => number;
  findPageAtScrollOffset: (scrollTopPx: number, paddingTopPx?: number) => number;
}

/**
 * Deterministic `currentPage +- radius` DOM windowing for `300+`-page PDFs:
 * - Computes exact scaled & rotated pixel boxes for all pages in O(N) arithmetic
 *   (preventing stale offscreen `useState` heights after zoom or rotation)
 * - Accounts for parent flex `gapPx` (`gap-5` = `20px`) on top/bottom spacers
 *   for 0.00px scroll drift as the active window slides.
 */
export function computeVirtualizedPdfWindow(params: {
  numPages: number;
  currentPage: number;
  pageLayout: 'single' | 'continuous';
  radius?: number;
  unrotatedSizes: ReadonlyMap<number, PdfUnscaledPageSize>;
  fallbackUnrotated?: PdfUnscaledPageSize;
  scale: number;
  rotation: PageRotation;
  gapPx?: number;
}): VirtualizedPdfWindow {
  const total = Math.max(0, Math.floor(params.numPages));
  const fallback = params.fallbackUnrotated ?? DEFAULT_PDF_UNROTATED_PAGE_SIZE;
  const gapPx = params.gapPx ?? 20;
  const radius = Math.max(2, Math.floor(params.radius ?? 12));
  const pageSizesByNum = new Map<number, { width: number; height: number }>();

  if (total === 0) {
    return {
      startPage: 1,
      endPage: 0,
      pages: [],
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      pageSizesByNum,
      getPageScrollOffset: () => 0,
      findPageAtScrollOffset: () => 1
    };
  }

  const clampedCurrent = Math.max(1, Math.min(total, Math.floor(params.currentPage || 1)));
  if (params.pageLayout === 'single') {
    const box = computeScaledPdfPageSize(
      params.unrotatedSizes.get(clampedCurrent),
      fallback,
      params.scale,
      params.rotation
    );
    pageSizesByNum.set(clampedCurrent, box);
    return {
      startPage: clampedCurrent,
      endPage: clampedCurrent,
      pages: [clampedCurrent],
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      pageSizesByNum,
      getPageScrollOffset: () => 0,
      findPageAtScrollOffset: () => clampedCurrent
    };
  }

  const heights = new Float64Array(total + 1);
  // prefixTop[p] = relative top offset of page p (1-indexed, excluding container paddingTop)
  const prefixTop = new Float64Array(total + 1);
  let runningTop = 0;
  for (let p = 1; p <= total; p++) {
    const box = computeScaledPdfPageSize(
      params.unrotatedSizes.get(p),
      fallback,
      params.scale,
      params.rotation
    );
    heights[p] = box.height;
    prefixTop[p] = runningTop;
    runningTop += box.height + gapPx;
    if (p >= clampedCurrent - radius && p <= clampedCurrent + radius) {
      pageSizesByNum.set(p, box);
    }
  }

  const startPage = Math.max(1, clampedCurrent - radius);
  const endPage = Math.min(total, clampedCurrent + radius);
  const pages: number[] = [];
  for (let p = startPage; p <= endPage; p++) pages.push(p);

  let topSpacerPx = 0;
  if (startPage > 1) {
    let sum = 0;
    for (let p = 1; p < startPage; p++) sum += heights[p]! + gapPx;
    topSpacerPx = Math.max(0, Math.round(sum - gapPx));
  }

  let bottomSpacerPx = 0;
  if (endPage < total) {
    let sum = 0;
    for (let p = endPage + 1; p <= total; p++) sum += heights[p]! + gapPx;
    bottomSpacerPx = Math.max(0, Math.round(sum - gapPx));
  }

  const getPageScrollOffset = (targetPage: number, paddingTopPx = 24): number => {
    const clamped = Math.max(1, Math.min(total, Math.floor(targetPage)));
    return Math.round(paddingTopPx + prefixTop[clamped]!);
  };

  const findPageAtScrollOffset = (scrollTopPx: number, paddingTopPx = 24): number => {
    const rel = Math.max(0, scrollTopPx - paddingTopPx);
    let lo = 1;
    let hi = total;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (prefixTop[mid]! <= rel) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };

  return {
    startPage,
    endPage,
    pages,
    topSpacerPx,
    bottomSpacerPx,
    pageSizesByNum,
    getPageScrollOffset,
    findPageAtScrollOffset
  };
}

export function groupPdfAnnotationsAndExcerpts(
  annotations: ReadonlyArray<Annotation>,
  leaves: ReadonlyMap<string, Leaf>,
  sourceId: string
): {
  annsByPage: Map<number, Annotation[]>;
  excerptCardsByPage: Map<number, PdfPageExcerptCardRef[]>;
} {
  const annsByPage = new Map<number, Annotation[]>();
  const excerptCardsByPage = new Map<number, PdfPageExcerptCardRef[]>();
  const seenByPage = new Map<number, Set<string>>();

  const pushCard = (page: number, leafId: string): void => {
    if (page <= 0) return;
    const leaf = leaves.get(leafId);
    if (!leaf || leaf.deletedAtHlc !== null) return;
    let seen = seenByPage.get(page);
    if (!seen) {
      seen = new Set();
      seenByPage.set(page, seen);
    }
    if (seen.has(leafId)) return;
    seen.add(leafId);
    const arr = excerptCardsByPage.get(page) ?? [];
    arr.push({ leafId: leaf.id, title: leaf.title || '未命名卡片' });
    excerptCardsByPage.set(page, arr);
  };

  for (const a of annotations) {
    const arr = annsByPage.get(a.page) ?? [];
    arr.push(a);
    annsByPage.set(a.page, arr);
    if (a.leafId && a.page > 0) pushCard(a.page, a.leafId);
  }
  for (const leaf of leaves.values()) {
    if (leaf.deletedAtHlc === null && leaf.sourceId === sourceId && typeof leaf.sourcePage === 'number') {
      pushCard(leaf.sourcePage, leaf.id);
    }
  }
  return { annsByPage, excerptCardsByPage };
}

export async function encodeCanvasToPngPayload(
  canvas: HTMLCanvasElement
): Promise<{ pngBytes?: Uint8Array; pngBase64?: string }> {
  if (typeof canvas.toBlob === 'function') {
    const blob = await new Promise<Blob | null>((resolve) => {
      try {
        canvas.toBlob((b) => resolve(b), 'image/png');
      } catch {
        resolve(null);
      }
    });
    if (blob && blob.size > 0) {
      return { pngBytes: new Uint8Array(await blob.arrayBuffer()) };
    }
  }
  return { pngBase64: canvas.toDataURL('image/png') };
}

export type PdfMissingReason = 'missing-local' | 'not-found';

export class PdfBlobMissingError extends Error {
  readonly reason: PdfMissingReason;
  readonly blobId: string;

  constructor(reason: PdfMissingReason, blobId: string, message = '该 PDF 附件尚未下载到本机') {
    super(message);
    this.name = 'PdfBlobMissingError';
    this.reason = reason;
    this.blobId = blobId;
  }
}

export function classifyPdfLoadError(err: unknown): {
  isMissingBlob: boolean;
  missingReason?: PdfMissingReason;
  userMessage: string;
} {
  if (err instanceof PdfBlobMissingError) {
    return {
      isMissingBlob: true,
      missingReason: err.reason,
      userMessage: err.message
    };
  }
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const name = err instanceof Error ? err.name : '';
  if (
    name === 'MissingPDFException' ||
    /Unexpected server response \((0|404)\)/i.test(raw) ||
    /本地未找到此 PDF|尚未下载到本机|missing-local/i.test(raw)
  ) {
    return {
      isMissingBlob: true,
      missingReason: 'missing-local',
      userMessage: '该 PDF 附件尚未下载到本机'
    };
  }
  if (name === 'PasswordException' || /password/i.test(raw)) {
    return {
      isMissingBlob: false,
      userMessage: '该 PDF 文件受密码保护，请先解除密码后再导入阅读'
    };
  }
  if (name === 'InvalidPDFException' || /Invalid PDF structure/i.test(raw)) {
    return {
      isMissingBlob: false,
      userMessage: 'PDF 文件结构损坏或并非有效 PDF 文档'
    };
  }
  return {
    isMissingBlob: false,
    userMessage: raw || 'PDF 加载失败，请重试'
  };
}

const RANGE_CHUNK_SIZE = 65536;
const SMALL_PDF_DIRECT_THRESHOLD = 2 * RANGE_CHUNK_SIZE;

class CureBlobPdfRangeTransport extends pdfjsLib.PDFDataRangeTransport {
  private readonly url: string;
  private readonly controllers = new Set<AbortController>();
  private disposed = false;

  constructor(url: string, totalLength: number, initialData: Uint8Array) {
    super(totalLength, initialData, false);
    this.url = url;
  }

  override requestDataRange(begin: number, end: number): void {
    if (this.disposed || end <= begin) return;
    const inclusiveEnd = Math.max(begin, end - 1);
    const ctrl = new AbortController();
    this.controllers.add(ctrl);

    void (async () => {
      try {
        const res = await fetch(this.url, {
          method: 'GET',
          headers: { Range: `bytes=${begin}-${inclusiveEnd}` },
          signal: ctrl.signal
        });
        if (this.disposed || ctrl.signal.aborted) return;
        if (res.status !== 206 && res.status !== 200) {
          return;
        }
        const buf = await res.arrayBuffer();
        if (this.disposed || ctrl.signal.aborted) return;
        const bytes =
          res.status === 200 ? new Uint8Array(buf).subarray(begin, end) : new Uint8Array(buf);
        this.onDataRange(begin, bytes);
      } catch {
        // Aborted range reads on zoom/unmount are expected and safe
      } finally {
        this.controllers.delete(ctrl);
      }
    })();
  }

  override abort(): void {
    this.disposed = true;
    for (const ctrl of this.controllers) {
      ctrl.abort();
    }
    this.controllers.clear();
  }
}

export async function openPdfDocumentFromUrl(params: {
  blobId: string;
  url: string | null;
}): Promise<{ task: pdfjsLib.PDFDocumentLoadingTask; dispose: () => void }> {
  const { blobId, url } = params;
  if (!url) {
    throw new PdfBlobMissingError('missing-local', blobId);
  }

  if (url.startsWith('blob:') || url.startsWith('data:')) {
    const res = await fetch(url);
    if (!res.ok) {
      throw new PdfBlobMissingError('not-found', blobId);
    }
    const data = new Uint8Array(await res.arrayBuffer());
    const task = pdfjsLib.getDocument({ data });
    return { task, dispose: () => void task.destroy() };
  }

  let headRes: Response;
  try {
    headRes = await fetch(url, { method: 'HEAD', cache: 'no-store' });
  } catch {
    throw new PdfBlobMissingError('missing-local', blobId);
  }

  if (headRes.status === 404) {
    const reason = headRes.headers.get('x-cure-blob-reason');
    throw new PdfBlobMissingError(reason === 'not-found' ? 'not-found' : 'missing-local', blobId);
  }
  if (headRes.status === 400) {
    throw new Error('该 PDF 附件的 SHA-256 标识格式无效，请重新导入文件');
  }
  if (!headRes.ok) {
    throw new Error(`读取本机 PDF 附件失败（状态码 ${headRes.status}）`);
  }

  const totalBytes = Number.parseInt(headRes.headers.get('content-length') ?? '0', 10);
  const acceptRanges = (headRes.headers.get('accept-ranges') ?? '').toLowerCase() === 'bytes';
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
    throw new Error('PDF 附件内容为空（0 字节）');
  }

  if (!acceptRanges || totalBytes <= SMALL_PDF_DIRECT_THRESHOLD) {
    const fullRes = await fetch(url);
    if (fullRes.status === 404) {
      throw new PdfBlobMissingError('missing-local', blobId);
    }
    if (!fullRes.ok) {
      throw new Error(`读取本机 PDF 附件失败（状态码 ${fullRes.status}）`);
    }
    const data = new Uint8Array(await fullRes.arrayBuffer());
    const task = pdfjsLib.getDocument({ data });
    return { task, dispose: () => void task.destroy() };
  }

  const initEnd = Math.min(RANGE_CHUNK_SIZE - 1, totalBytes - 1);
  const initRes = await fetch(url, {
    method: 'GET',
    headers: { Range: `bytes=0-${initEnd}` }
  });
  if (initRes.status === 404) {
    throw new PdfBlobMissingError('missing-local', blobId);
  }
  if (initRes.status !== 206 && initRes.status !== 200) {
    throw new Error(`分段读取 PDF 附件失败（状态码 ${initRes.status}）`);
  }
  const initBytes = new Uint8Array(await initRes.arrayBuffer());
  if (initRes.status === 200) {
    const task = pdfjsLib.getDocument({ data: initBytes });
    return { task, dispose: () => void task.destroy() };
  }

  const transport = new CureBlobPdfRangeTransport(url, totalBytes, initBytes);
  const task = pdfjsLib.getDocument({
    range: transport,
    rangeChunkSize: RANGE_CHUNK_SIZE,
    disableAutoFetch: true,
    disableStream: false
  });
  return {
    task,
    dispose: () => {
      transport.abort();
      void task.destroy();
    }
  };
}

export function schedulePdfFullTextIndex(
  sourceId: string,
  pdfDoc: pdfjsLib.PDFDocumentProxy,
  api: {
    getIndexedPdfPageCount: (sourceId: string) => Promise<number>;
    indexPdfSourcePages: (params: {
      sourceId: string;
      pages: Array<{ page: number; text: string }>;
    }) => Promise<{ indexedPages: number }>;
  },
  opts?: {
    settleMs?: number;
    isUserBusy?: () => boolean;
  }
): () => void {
  let cancelled = false;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let idleCallbackId: number | null = null;
  const g = globalThis as typeof globalThis & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };

  const waitForCalmIdle = (): Promise<void> =>
    new Promise<void>((resolve) => {
      const step = (): void => {
        if (cancelled) {
          resolve();
          return;
        }
        if (opts?.isUserBusy?.()) {
          idleTimer = setTimeout(step, 240);
          return;
        }
        if (typeof g.requestIdleCallback === 'function') {
          idleCallbackId = g.requestIdleCallback(
            () => {
              idleCallbackId = null;
              resolve();
            },
            { timeout: 600 }
          );
        } else {
          idleTimer = setTimeout(() => {
            idleTimer = null;
            resolve();
          }, 60);
        }
      };
      step();
    });

  const settleMs = Math.max(0, opts?.settleMs ?? 1500);
  settleTimer = setTimeout(() => {
    settleTimer = null;
    void (async () => {
      try {
        await waitForCalmIdle();
        if (cancelled) return;
        const already = await api.getIndexedPdfPageCount(sourceId);
        if (cancelled || already >= pdfDoc.numPages) return;
        const batch: Array<{ page: number; text: string }> = [];
        for (let p = 1; p <= pdfDoc.numPages; p += 1) {
          if (cancelled) return;
          if (opts?.isUserBusy?.()) {
            await waitForCalmIdle();
            if (cancelled) return;
          }
          const page = await pdfDoc.getPage(p);
          try {
            const tc = await page.getTextContent();
            const text = tc.items
              .map((it) => ('str' in it ? String(it.str) : ''))
              .join(' ')
              .replace(/\s+/g, ' ')
              .trim();
            if (text) batch.push({ page: p, text });
          } finally {
            try { page.cleanup(); } catch {}
          }
          if (batch.length >= 8 || p === pdfDoc.numPages) {
            if (batch.length > 0 && !cancelled) {
              await api.indexPdfSourcePages({ sourceId, pages: batch.splice(0, batch.length) });
            }
            await waitForCalmIdle();
          }
        }
      } catch {}
    })();
  }, settleMs);

  return () => {
    cancelled = true;
    if (settleTimer !== null) clearTimeout(settleTimer);
    if (idleTimer !== null) clearTimeout(idleTimer);
    if (idleCallbackId !== null && typeof g.cancelIdleCallback === 'function') {
      g.cancelIdleCallback(idleCallbackId);
    }
  };
}
