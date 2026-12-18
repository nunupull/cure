import fs from 'node:fs';
import { Readable } from 'node:stream';
import { protocol } from 'electron';
import { resolveSafeChild } from './config';

const SAFE_MIME_PREFIXES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf', 'audio/', 'video/'];

function sanitizeMime(raw: string | null): string {
  if (!raw) return 'application/octet-stream';
  const clean = raw.split(';')[0]!.trim().toLowerCase();
  if (SAFE_MIME_PREFIXES.some((p) => (p.endsWith('/') ? clean.startsWith(p) : clean === p))) {
    return clean;
  }
  return 'application/octet-stream';
}

export function registerCureBlobProtocol(blobsDirOrGetter: string | (() => string)): void {
  protocol.handle('cure-blob', async (request) => {
    try {
      const blobsDir =
        typeof blobsDirOrGetter === 'function' ? blobsDirOrGetter() : blobsDirOrGetter;
      const url = new URL(request.url);
      const blobId = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
      const filePath = resolveSafeChild(blobsDir, blobId);
      if (!filePath || !fs.existsSync(filePath)) {
        return new Response('Not Found', { status: 404 });
      }
      const stat = fs.statSync(filePath);
      const total = stat.size;
      const mime = sanitizeMime(url.searchParams.get('type'));
      const baseHeaders: Record<string, string> = {
        'Content-Type': mime,
        'Accept-Ranges': 'bytes',
        'X-Content-Type-Options': 'nosniff',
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
        if (!m) {
          return new Response('Range Not Satisfiable', {
            status: 416,
            headers: { 'Content-Range': `bytes */${total}` }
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
            headers: { 'Content-Range': `bytes */${total}` }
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
      return new Response('Bad Request', { status: 400 });
    }
  });
}
