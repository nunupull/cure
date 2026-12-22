import fs from 'node:fs';
import { Readable } from 'node:stream';
import { protocol } from 'electron';
import { resolveSafeChild } from './config';

const SAFE_MIME_PREFIXES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/bmp',
  'image/svg+xml',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'application/pdf',
  'text/plain',
  'audio/',
  'video/'
];

function sanitizeMime(raw: string | null): string {
  if (!raw) return 'application/octet-stream';
  const clean = raw.split(';')[0]!.trim().toLowerCase();
  if (SAFE_MIME_PREFIXES.some((p) => (p.endsWith('/') ? clean.startsWith(p) : clean === p))) {
    return clean;
  }
  return 'application/octet-stream';
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, Content-Type',
  'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Range, Content-Length, Content-Type'
};

export function registerCureBlobProtocol(blobsDir: string): void {
  protocol.handle('cure-blob', async (request) => {
    try {
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: { ...CORS_HEADERS, 'Access-Control-Max-Age': '86400' }
        });
      }

      const url = new URL(request.url);
      const blobId = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
      const filePath = resolveSafeChild(blobsDir, blobId);
      if (!filePath || !fs.existsSync(filePath)) {
        return new Response('Not Found', { status: 404, headers: CORS_HEADERS });
      }
      const stat = fs.statSync(filePath);
      const total = stat.size;
      const mime = sanitizeMime(url.searchParams.get('type'));
      const baseHeaders: Record<string, string> = {
        ...CORS_HEADERS,
        'Content-Type': mime,
        'Accept-Ranges': 'bytes',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
        'Cache-Control': 'private, max-age=31536000, immutable'
      };

      if (request.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { ...baseHeaders, 'Content-Length': String(total) }
        });
      }

      const rangeHeader = request.headers.get('range');
      if (rangeHeader) {
        const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
        if (!m || (!m[1] && !m[2]) || total === 0) {
          return new Response('Range Not Satisfiable', {
            status: 416,
            headers: { ...CORS_HEADERS, 'Content-Range': `bytes */${total}` }
          });
        }
        let start = m[1] ? Number.parseInt(m[1], 10) : 0;
        let end = m[2] ? Number.parseInt(m[2], 10) : total - 1;
        if (!m[1] && m[2]) {
          start = Math.max(0, total - Number.parseInt(m[2], 10));
          end = total - 1;
        }
        if (start > end || start >= total) {
          return new Response('Range Not Satisfiable', {
            status: 416,
            headers: { ...CORS_HEADERS, 'Content-Range': `bytes */${total}` }
          });
        }
        end = Math.min(end, total - 1);
        const stream = fs.createReadStream(filePath, { start, end });
        return new Response(Readable.toWeb(stream) as ReadableStream, {
          status: 206,
          headers: {
            ...baseHeaders,
            'Content-Range': `bytes ${start}-${end}/${total}`,
            'Content-Length': String(end - start + 1)
          }
        });
      }

      const stream = fs.createReadStream(filePath);
      return new Response(Readable.toWeb(stream) as ReadableStream, {
        status: 200,
        headers: { ...baseHeaders, 'Content-Length': String(total) }
      });
    } catch {
      return new Response('Bad Request', { status: 400, headers: CORS_HEADERS });
    }
  });
}
