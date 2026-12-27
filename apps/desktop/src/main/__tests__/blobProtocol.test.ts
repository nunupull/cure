import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createCureBlobRequestHandler,
  ingestLocalFileToCasDir,
  parseCureBlobUrl,
  parseSingleByteRange,
  registerCureBlobProtocol
} from '../blobProtocol';

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('blobProtocol (cure-blob:// hardening & 206 Range streaming)', () => {
  let tmpDir = '';
  let blobsDir = '';

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-blob-proto-'));
    blobsDir = path.join(tmpDir, 'blobs');
    fs.mkdirSync(blobsDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses cure-blob:// URLs with query params, fragments, trailing slashes, and host variants', () => {
    const validHash = 'a'.repeat(64);
    const upperHash = 'A0B1C2D3'.repeat(8);

    expect(
      parseCureBlobUrl(`cure-blob://vault/${validHash}?type=application%2Fpdf`)
    ).toEqual({
      blobId: validHash,
      requestedMime: 'application/pdf'
    });

    expect(
      parseCureBlobUrl(`cure-blob://vault/${upperHash}/?type=video%2Fmp4#t=15`)
    ).toEqual({
      blobId: upperHash.toLowerCase(),
      requestedMime: 'video/mp4'
    });

    expect(
      parseCureBlobUrl(`cure-blob://${validHash}?type=image%2Fpng`)
    ).toEqual({
      blobId: validHash,
      requestedMime: 'image/png'
    });

    expect(
      parseCureBlobUrl(`cure-blob:///${validHash}`)
    ).toEqual({
      blobId: validHash,
      requestedMime: null
    });

    // Sanitize unsafe/script mimes to application/octet-stream
    expect(
      parseCureBlobUrl(`cure-blob://vault/${validHash}?type=text%2Fhtml`)
    ).toEqual({
      blobId: validHash,
      requestedMime: 'application/octet-stream'
    });
  });

  it('rejects invalid hashes, empty paths (EISDIR guard), path traversal, and wrong schemes', () => {
    const validHash = 'b'.repeat(64);
    expect(parseCureBlobUrl('cure-blob://vault/')).toBeNull();
    expect(parseCureBlobUrl('cure-blob://vault')).toBeNull();
    expect(parseCureBlobUrl('cure-blob://vault/not-a-sha256?type=application%2Fpdf')).toBeNull();
    expect(parseCureBlobUrl(`cure-blob://vault/${'f'.repeat(63)}`)).toBeNull();
    expect(parseCureBlobUrl(`cure-blob://vault/${'f'.repeat(65)}`)).toBeNull();
    expect(parseCureBlobUrl(`cure-blob://vault/${'g'.repeat(64)}`)).toBeNull();
    expect(parseCureBlobUrl('cure-blob://vault/..%2Fcure.db')).toBeNull();
    expect(parseCureBlobUrl(`cure-blob://vault/sub/${validHash}`)).toBeNull();
    expect(parseCureBlobUrl(`cure-blob://untrusted-host/${validHash}`)).toBeNull();
    expect(parseCureBlobUrl(`https://vault/${validHash}`)).toBeNull();
  });

  it('serves full GET, HEAD, and OPTIONS with CORS + CORP headers for PDF.js worker & media tags', async () => {
    const pdfBytes = Buffer.alloc(180_000);
    for (let i = 0; i < pdfBytes.length; i++) pdfBytes[i] = i % 251;
    pdfBytes.write('%PDF-1.7\n', 0, 'ascii');
    const blobId = sha256Hex(pdfBytes);
    fs.writeFileSync(path.join(blobsDir, blobId), pdfBytes);

    const handler = createCureBlobRequestHandler({ blobsDir });
    const url = `cure-blob://vault/${blobId}?type=application%2Fpdf`;

    // OPTIONS preflight
    const optRes = await handler(new Request(url, { method: 'OPTIONS' }));
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get('access-control-allow-origin')).toBe('*');
    expect(optRes.headers.get('cross-origin-resource-policy')).toBe('cross-origin');

    // HEAD probe
    const headRes = await handler(new Request(url, { method: 'HEAD' }));
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('content-type')).toBe('application/pdf');
    expect(headRes.headers.get('accept-ranges')).toBe('bytes');
    expect(headRes.headers.get('content-length')).toBe(String(pdfBytes.length));
    expect(headRes.headers.get('x-cure-blob-reason')).toBe('ok');
    expect(await headRes.arrayBuffer()).toHaveProperty('byteLength', 0);

    // Full GET across multiple 64 KiB stream chunks
    const getRes = await handler(new Request(url, { method: 'GET' }));
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('content-type')).toBe('application/pdf');
    expect(getRes.headers.get('content-length')).toBe(String(pdfBytes.length));
    const body = Buffer.from(await getRes.arrayBuffer());
    expect(body.equals(pdfBytes)).toBe(true);
  });

  it('supports RFC 7233 HTTP 206 Partial Content (explicit, open-ended, suffix) and 416 out-of-bounds', async () => {
    const mediaBytes = Buffer.alloc(200_000);
    for (let i = 0; i < mediaBytes.length; i++) mediaBytes[i] = (i * 7) & 0xff;
    const blobId = sha256Hex(mediaBytes);
    fs.writeFileSync(path.join(blobsDir, blobId), mediaBytes);

    const handler = createCureBlobRequestHandler({ blobsDir });
    const url = `cure-blob://vault/${blobId}/?type=application%2Fpdf#page=2`;

    // 1. Explicit 64 KiB PDF.js chunk
    const r1 = await handler(
      new Request(url, { method: 'GET', headers: { Range: 'bytes=65536-131071' } })
    );
    expect(r1.status).toBe(206);
    expect(r1.headers.get('content-range')).toBe(`bytes 65536-131071/${mediaBytes.length}`);
    expect(r1.headers.get('content-length')).toBe('65536');
    expect(Buffer.from(await r1.arrayBuffer()).equals(mediaBytes.subarray(65536, 131072))).toBe(true);

    // 2. Open-ended range used by <video>/<audio> scrubbing
    const r2 = await handler(
      new Request(url, { method: 'GET', headers: { Range: 'bytes=195000-' } })
    );
    expect(r2.status).toBe(206);
    expect(r2.headers.get('content-range')).toBe(`bytes 195000-199999/${mediaBytes.length}`);
    expect(r2.headers.get('content-length')).toBe('5000');
    expect(Buffer.from(await r2.arrayBuffer()).equals(mediaBytes.subarray(195000))).toBe(true);

    // 3. Suffix range (PDF xref trailer lookup at end of file)
    const r3 = await handler(
      new Request(url, { method: 'GET', headers: { Range: 'bytes=-4096' } })
    );
    expect(r3.status).toBe(206);
    expect(r3.headers.get('content-range')).toBe(`bytes 195904-199999/${mediaBytes.length}`);
    expect(Buffer.from(await r3.arrayBuffer()).equals(mediaBytes.subarray(195904))).toBe(true);

    // 4. Out-of-bounds & malformed range -> 416
    const r4 = await handler(
      new Request(url, { method: 'GET', headers: { Range: 'bytes=300000-350000' } })
    );
    expect(r4.status).toBe(416);
    expect(r4.headers.get('content-range')).toBe(`bytes */${mediaBytes.length}`);
    expect(r4.headers.get('x-cure-blob-reason')).toBe('range-not-satisfiable');

    expect(parseSingleByteRange('bytes=100-50', 1000)).toBe('unsatisfiable');
    expect(parseSingleByteRange('bytes=0-10, 20-30', 1000)).toBe('unsatisfiable');
  });

  it('handles aborted streams and reader.cancel() cleanly without unhandled errors or Windows file locks', async () => {
    const largePdf = crypto.randomBytes(512 * 1024);
    const blobId = sha256Hex(largePdf);
    const filePath = path.join(blobsDir, blobId);
    fs.writeFileSync(filePath, largePdf);

    const handler = createCureBlobRequestHandler({ blobsDir });
    const url = `cure-blob://vault/${blobId}?type=application%2Fpdf`;

    // Case A: PDF.js starts initial full GET, reads first chunk, and cancels reader to switch to Range
    const resA = await handler(new Request(url, { method: 'GET' }));
    expect(resA.status).toBe(200);
    const readerA = resA.body!.getReader();
    const firstChunk = await readerA.read();
    expect(firstChunk.done).toBe(false);
    expect(firstChunk.value?.byteLength).toBe(64 * 1024);
    await expect(readerA.cancel('Switching to range requests')).resolves.toBeUndefined();

    // Case B: AbortController aborts mid-stream (rapid page navigation / unmount)
    const ctrl = new AbortController();
    const resB = await handler(
      new Request(url, {
        method: 'GET',
        headers: { Range: 'bytes=0-262143' },
        signal: ctrl.signal
      })
    );
    expect(resB.status).toBe(206);
    const readerB = resB.body!.getReader();
    await readerB.read();
    ctrl.abort();
    const afterAbort = await readerB.read();
    expect(afterAbort.done).toBe(true);

    // Verify FileHandle was deterministically closed (can unlink/rename immediately on Windows NTFS!)
    expect(() => fs.unlinkSync(filePath)).not.toThrow();
  });

  it('distinguishes SQLite-registered un-downloaded blobs (missing-local) from unknown 404 and invalid 400', async () => {
    const syncedPendingHash = 'c'.repeat(64);
    const unknownHash = 'd'.repeat(64);

    const handler = createCureBlobRequestHandler({
      blobsDir,
      lookupBlob: async (id) => {
        if (id === syncedPendingHash) {
          return {
            registered: true,
            localPresent: false,
            mime: 'application/pdf',
            filename: 'paper.pdf'
          };
        }
        return { registered: false, localPresent: false };
      }
    });

    // Registered in SQLite with local_present = 0 -> 404 with X-Cure-Blob-Reason: missing-local & no-store
    const pendingRes = await handler(
      new Request(`cure-blob://vault/${syncedPendingHash}?type=application%2Fpdf`)
    );
    expect(pendingRes.status).toBe(404);
    expect(pendingRes.headers.get('x-cure-blob-reason')).toBe('missing-local');
    expect(pendingRes.headers.get('cache-control')).toBe('no-store');
    const pendingBody = (await pendingRes.json()) as { reason: string; message: string };
    expect(pendingBody.reason).toBe('missing-local');
    expect(pendingBody.message).toContain('尚未下载到本机');

    // Unknown valid SHA-256 -> 404 with X-Cure-Blob-Reason: not-found
    const unknownRes = await handler(
      new Request(`cure-blob://vault/${unknownHash}?type=application%2Fpdf`)
    );
    expect(unknownRes.status).toBe(404);
    expect(unknownRes.headers.get('x-cure-blob-reason')).toBe('not-found');

    // Invalid hash -> 400 with X-Cure-Blob-Reason: invalid-blob-id
    const badRes = await handler(new Request('cure-blob://vault/invalid-id?type=application%2Fpdf'));
    expect(badRes.status).toBe(400);
    expect(badRes.headers.get('x-cure-blob-reason')).toBe('invalid-blob-id');

    // Unsupported method -> 405
    const postRes = await handler(
      new Request(`cure-blob://vault/${unknownHash}`, { method: 'POST' })
    );
    expect(postRes.status).toBe(405);
  });

  it('registers cure-blob handler once and ingests CAS files by exact SHA-256', async () => {
    const srcFile = path.join(tmpDir, 'sample.pdf');
    const sampleBuf = Buffer.from('%PDF-1.4\nhello world\n%%EOF', 'utf8');
    fs.writeFileSync(srcFile, sampleBuf);

    const blobId = await ingestLocalFileToCasDir(srcFile, blobsDir);
    expect(blobId).toBe(sha256Hex(sampleBuf));
    expect(fs.existsSync(path.join(blobsDir, blobId))).toBe(true);

    let registeredScheme = '';
    let registeredFn: ((req: Request) => Promise<Response>) | null = null;
    registerCureBlobProtocol(
      {
        handle: (scheme, fn) => {
          registeredScheme = scheme;
          registeredFn = fn;
        }
      },
      { blobsDir }
    );
    expect(registeredScheme).toBe('cure-blob');
    const res = await registeredFn!(new Request(`cure-blob://vault/${blobId}?type=application%2Fpdf`));
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(sampleBuf)).toBe(true);
  });
});
