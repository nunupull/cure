import * as pdfjsLib from 'pdfjs-dist';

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
  }
): () => void {
  let cancelled = false;
  let idleTimer: number | null = null;
  const sleepSlice = () =>
    new Promise<void>((resolve) => {
      idleTimer = window.setTimeout(resolve, 20);
    });

  void (async () => {
    try {
      const already = await api.getIndexedPdfPageCount(sourceId);
      if (cancelled || already >= pdfDoc.numPages) return;
      const batch: Array<{ page: number; text: string }> = [];
      for (let p = 1; p <= pdfDoc.numPages; p += 1) {
        if (cancelled) return;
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
        if (batch.length >= 10 || p === pdfDoc.numPages) {
          if (batch.length > 0 && !cancelled) {
            await api.indexPdfSourcePages({ sourceId, pages: batch.splice(0, batch.length) });
          }
          await sleepSlice();
        }
      }
    } catch {}
  })();

  return () => {
    cancelled = true;
    if (idleTimer !== null) window.clearTimeout(idleTimer);
  };
}
