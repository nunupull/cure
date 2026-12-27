import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { CustomScheme } from 'electron';
import { sanitizeFilename } from '@cure/core';
import { resolveSafeChild } from './config';

export const CURE_BLOB_SCHEME = 'cure-blob';
export const CURE_BLOB_PRIVILEGED_SCHEMES: CustomScheme[] = [
  {
    scheme: CURE_BLOB_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
  }
];

const STREAM_CHUNK_BYTES = 64 * 1024;
const SAFE_MIME_PREFIXES = [
  'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif', 'image/bmp',
  'image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon',
  'application/pdf', 'text/plain', 'audio/', 'video/'
];

export const BLOCKED_OPEN_EXTERNAL_EXTS = new Set([
  'exe', 'bat', 'cmd', 'com', 'msi', 'msp', 'msu',
  'ps1', 'psm1', 'psd1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'hta',
  'scr', 'pif', 'lnk', 'url', 'reg', 'cpl', 'jar', 'jnlp',
  'app', 'command', 'sh', 'bash', 'zsh', 'dll', 'sys', 'drv', 'inf', 'scf', 'chm',
  'apk', 'dmg', 'pkg', 'deb', 'rpm'
]);

export type CureBlobErrorReason =
  | 'ok' | 'invalid-blob-id' | 'missing-local' | 'not-found' | 'range-not-satisfiable' | 'method-not-allowed';

export interface BlobVaultLookupResult {
  registered: boolean;
  localPresent: boolean;
  mime?: string | null;
  filename?: string | null;
}

export interface CureBlobProtocolOptions {
  blobsDir: string;
  lookupBlob?: (blobId: string) => Promise<BlobVaultLookupResult | null>;
}

export function isValidSha256BlobId(id: string): boolean {
  return /^[0-9a-f]{64}$/i.test(id);
}

export function isValidVaultBlobId(id: string): boolean {
  return /^[0-9a-f]{32,128}$/i.test(id);
}

export function sanitizeBlobMime(raw: string | null | undefined): string {
  if (!raw) return 'application/octet-stream';
  const clean = raw.split(';')[0]!.trim().toLowerCase();
  if (SAFE_MIME_PREFIXES.some((p) => (p.endsWith('/') ? clean.startsWith(p) : clean === p))) {
    return clean;
  }
  return 'application/octet-stream';
}

export function parseCureBlobUrl(rawUrl: string): { blobId: string; requestedMime: string | null } | null {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol.toLowerCase() !== `${CURE_BLOB_SCHEME}:`) return null;

  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split('/').filter((seg) => seg.length > 0);
  let rawId: string;
  try {
    if (segments.length === 1 && (host === '' || host === 'vault' || host === 'blobs')) {
      rawId = decodeURIComponent(segments[0]!).trim();
    } else if (segments.length === 0 && host.length > 0 && host !== 'vault' && host !== 'blobs') {
      rawId = decodeURIComponent(host).trim();
    } else {
      return null;
    }
  } catch {
    return null;
  }
  if (!isValidSha256BlobId(rawId)) return null;

  const rawType = url.searchParams.get('type');
  return {
    blobId: rawId.toLowerCase(),
    requestedMime: rawType !== null ? sanitizeBlobMime(rawType) : null
  };
}

export function parseSingleByteRange(
  rangeHeader: string,
  totalSize: number
): { start: number; end: number; length: number } | 'unsatisfiable' {
  const trimmed = rangeHeader.trim();
  if (!/^bytes=/i.test(trimmed) || trimmed.includes(',') || totalSize <= 0) return 'unsatisfiable';
  const m = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!m || (!m[1] && !m[2])) return 'unsatisfiable';
  if (!m[1] && m[2]) {
    const suffixLen = Number.parseInt(m[2], 10);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return 'unsatisfiable';
    const start = Math.max(0, totalSize - suffixLen);
    return { start, end: totalSize - 1, length: totalSize - start };
  }
  const start = Number.parseInt(m[1]!, 10);
  if (!Number.isFinite(start) || start < 0 || start >= totalSize) return 'unsatisfiable';
  if (m[2]) {
    const rawEnd = Number.parseInt(m[2], 10);
    if (!Number.isFinite(rawEnd) || rawEnd < start) return 'unsatisfiable';
    const end = Math.min(totalSize - 1, rawEnd);
    return { start, end, length: end - start + 1 };
  }
  return { start, end: totalSize - 1, length: totalSize - start };
}

const CORS_AND_CORP_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, Content-Type, If-None-Match, If-Range',
  'Access-Control-Expose-Headers':
    'Accept-Ranges, Content-Range, Content-Length, Content-Type, ETag, X-Cure-Blob-Reason',
  'Cross-Origin-Resource-Policy': 'cross-origin'
};

function jsonErrorResponse(
  status: number,
  reason: CureBlobErrorReason,
  message: string,
  method: string,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(method === 'HEAD' ? null : JSON.stringify({ ok: false, status, reason, message }), {
    status,
    headers: {
      ...CORS_AND_CORP_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Cure-Blob-Reason': reason,
      ...extraHeaders
    }
  });
}

function createFileHandleRangeStream(
  fh: fs.promises.FileHandle,
  start: number,
  end: number,
  signal?: AbortSignal
): ReadableStream<Uint8Array> {
  let offset = start;
  let closed = false;
  let closePromise: Promise<void> | null = null;
  const onAbort = (): void => { void safeClose(); };
  const safeClose = (): Promise<void> => {
    if (!closePromise) {
      closed = true;
      signal?.removeEventListener('abort', onAbort);
      closePromise = fh.close().catch(() => {});
    }
    return closePromise;
  };
  if (signal) {
    if (signal.aborted) void safeClose();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (closed || signal?.aborted || offset > end) {
        await safeClose();
        try { controller.close(); } catch {}
        return;
      }
      const toRead = Math.min(STREAM_CHUNK_BYTES, end - offset + 1);
      const buf = Buffer.allocUnsafe(toRead);
      try {
        const { bytesRead } = await fh.read(buf, 0, toRead, offset);
        if (closed || signal?.aborted || bytesRead <= 0) {
          await safeClose();
          try { controller.close(); } catch {}
          return;
        }
        offset += bytesRead;
        controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, bytesRead));
        if (offset > end) {
          await safeClose();
          try { controller.close(); } catch {}
        }
      } catch {
        await safeClose();
        try { controller.close(); } catch {}
      }
    },
    async cancel() {
      await safeClose();
    }
  });
}

export function createCureBlobRequestHandler(
  options: CureBlobProtocolOptions
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const method = (request.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: { ...CORS_AND_CORP_HEADERS, 'Access-Control-Max-Age': '86400' }
      });
    }
    if (method !== 'GET' && method !== 'HEAD') {
      return jsonErrorResponse(405, 'method-not-allowed', '不支持的请求方法', method, {
        Allow: 'GET, HEAD, OPTIONS'
      });
    }

    const parsed = parseCureBlobUrl(request.url);
    if (!parsed) {
      return jsonErrorResponse(400, 'invalid-blob-id', '无效的附件 SHA-256 标识', method);
    }

    const filePath = resolveSafeChild(options.blobsDir, parsed.blobId);
    const stat = filePath ? await fs.promises.stat(filePath).catch(() => null) : null;
    if (!filePath || !stat || !stat.isFile()) {
      const lookup = await options.lookupBlob?.(parsed.blobId).catch(() => null);
      const missingLocal = Boolean(lookup?.registered);
      return jsonErrorResponse(
        404,
        missingLocal ? 'missing-local' : 'not-found',
        missingLocal ? '该附件已在文库中登记，但尚未下载到本机' : '本机未找到该附件文件',
        method
      );
    }

    const total = stat.size;
    const mime =
      parsed.requestedMime ??
      sanitizeBlobMime((await options.lookupBlob?.(parsed.blobId).catch(() => null))?.mime);
    const baseHeaders: Record<string, string> = {
      ...CORS_AND_CORP_HEADERS,
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      ETag: `"${parsed.blobId}"`,
      'X-Content-Type-Options': 'nosniff',
      'X-Cure-Blob-Reason': 'ok',
      'Content-Security-Policy':
        "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
      'Cache-Control': 'private, max-age=31536000, immutable'
    };

    const rangeHeader = request.headers.get('range');
    if (rangeHeader !== null && rangeHeader.trim().length > 0) {
      const range = parseSingleByteRange(rangeHeader, total);
      if (range === 'unsatisfiable') {
        return jsonErrorResponse(416, 'range-not-satisfiable', '分段范围超出边界', method, {
          'Content-Range': `bytes */${total}`
        });
      }
      const rangeHeaders = {
        ...baseHeaders,
        'Content-Range': `bytes ${range.start}-${range.end}/${total}`,
        'Content-Length': String(range.length)
      };
      if (method === 'HEAD') return new Response(null, { status: 206, headers: rangeHeaders });
      const fh = await fs.promises.open(filePath, 'r').catch(() => null);
      if (!fh) return jsonErrorResponse(404, 'not-found', '读取本机附件失败', method);
      return new Response(createFileHandleRangeStream(fh, range.start, range.end, request.signal), {
        status: 206,
        headers: rangeHeaders
      });
    }

    const fullHeaders = { ...baseHeaders, 'Content-Length': String(total) };
    if (method === 'HEAD') return new Response(null, { status: 200, headers: fullHeaders });
    if (total === 0) return new Response(new Uint8Array(0), { status: 200, headers: fullHeaders });
    const fh = await fs.promises.open(filePath, 'r').catch(() => null);
    if (!fh) return jsonErrorResponse(404, 'not-found', '读取本机附件失败', method);
    return new Response(createFileHandleRangeStream(fh, 0, total - 1, request.signal), {
      status: 200,
      headers: fullHeaders
    });
  };
}

export function registerCureBlobProtocol(
  electronProtocol: { handle: (scheme: string, handler: (request: Request) => Promise<Response>) => void },
  options: CureBlobProtocolOptions
): void {
  electronProtocol.handle(CURE_BLOB_SCHEME, createCureBlobRequestHandler(options));
}

export async function streamHashCopyToBlob(srcPath: string, tmpDest: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  const hasher = new Transform({
    transform(chunk, _enc, cb) { hash.update(chunk); cb(null, chunk); }
  });
  try {
    await pipeline(fs.createReadStream(srcPath), hasher, fs.createWriteStream(tmpDest));
    return hash.digest('hex');
  } catch (err) {
    try { fs.rmSync(tmpDest, { force: true }); } catch {}
    throw err;
  }
}

export async function ingestLocalFileToCasDir(srcPath: string, blobsDir: string): Promise<string> {
  const tmpDest = path.join(blobsDir, `tmp-${crypto.randomUUID()}`);
  const blobId = await streamHashCopyToBlob(srcPath, tmpDest);
  const finalDest = path.join(blobsDir, blobId);
  if (fs.existsSync(finalDest)) fs.rmSync(tmpDest, { force: true });
  else fs.renameSync(tmpDest, finalDest);
  return blobId;
}

export function stageBlobForExternalOpen(params: {
  blobsDir: string;
  blobId: string;
  filename: string;
}): { ok: true; destPath: string; blockedExt: string | null } | { ok: false; error: string } {
  const srcPath = resolveSafeChild(params.blobsDir, params.blobId);
  if (!srcPath || !fs.existsSync(srcPath)) return { ok: false, error: '本地未找到该附件文件' };
  const openDir = path.join(os.tmpdir(), 'cure-open');
  fs.mkdirSync(openDir, { recursive: true });
  const rawName = path.basename(String(params.filename || 'attachment'));
  const dotIdx = rawName.lastIndexOf('.');
  const ext = dotIdx > 0 ? rawName.slice(dotIdx + 1).replace(/[^A-Za-z0-9]/g, '') : '';
  const lowerExt = ext.toLowerCase();
  const base = dotIdx > 0 ? rawName.slice(0, dotIdx) : rawName;
  const safeName = ext
    ? sanitizeFilename(`${params.blobId.slice(0, 8)}-${base}`, ext)
    : `${params.blobId.slice(0, 8)}-${sanitizeFilename(base, 'bin').replace(/\.bin$/i, '')}`;
  const destPath = path.join(openDir, safeName);
  if (!fs.existsSync(destPath)) fs.copyFileSync(srcPath, destPath);
  const blockedExt = !lowerExt || BLOCKED_OPEN_EXTERNAL_EXTS.has(lowerExt) ? lowerExt || 'bin' : null;
  return { ok: true, destPath, blockedExt };
}
