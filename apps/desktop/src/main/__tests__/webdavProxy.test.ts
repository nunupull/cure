import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  WebDavVaultClient,
  computeSha256Hex,
  diagnoseWebDavEndpoint
} from '@cure/sync-protocol';
import {
  WebDavProxyError,
  createNodeWebDavTransport,
  isBlockedSsrfIpAddress,
  validateWebDavTargetUrl
} from '../webdavProxy';

const servers: http.Server[] = [];

async function listenLocal(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<number> {
  const srv = http.createServer(handler);
  servers.push(srv);
  return new Promise<number>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind port'));
        return;
      }
      resolve(addr.port);
    });
  });
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

describe('Desktop Node WebDAV Proxy (SSRF, credential safety, timeouts & payload limits)', () => {
  it('allows private LAN NAS & Tailscale IPs while blocking non-HTTP schemes, cloud metadata IPs, and IPv4-mapped IPv6 bypasses', () => {
    // Legitimate home/office NAS & Tailscale addresses MUST be allowed
    expect(isBlockedSsrfIpAddress('192.168.1.100')).toBe(false);
    expect(isBlockedSsrfIpAddress('10.0.10.25')).toBe(false);
    expect(isBlockedSsrfIpAddress('172.20.0.5')).toBe(false);
    expect(isBlockedSsrfIpAddress('100.88.42.10')).toBe(false);
    expect(isBlockedSsrfIpAddress('fd12:3456:789a::1')).toBe(false);
    expect(() => validateWebDavTargetUrl('http://192.168.31.200:5005/dav')).not.toThrow();
    expect(() => validateWebDavTargetUrl('https://nas.local:5006/home')).not.toThrow();

    // Non-HTTP protocols MUST be blocked
    for (const badUrl of [
      'file:///C:/Windows/System32/drivers/etc/hosts',
      'ftp://192.168.1.10/files',
      'gopher://127.0.0.1:70/_',
      'data:text/plain;base64,SGVsbG8=',
      'ws://127.0.0.1:8787/stream'
    ]) {
      expect(() => validateWebDavTargetUrl(badUrl)).toThrowError(WebDavProxyError);
    }

    // Cloud instance metadata, link-local, unspecified, multicast, and IPv6-mapped bypasses MUST be blocked
    for (const blockedIp of [
      '169.254.169.254',
      '169.254.170.2',
      '100.100.100.200',
      '0.0.0.0',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::ffff:169.254.169.254',
      '::ffff:a9fe:a9fe',
      '::ffff:0.0.0.0',
      'fd00:ec2::254',
      'fe80::1',
      'ff02::1'
    ]) {
      expect(isBlockedSsrfIpAddress(blockedIp)).toBe(true);
    }
    expect(() => validateWebDavTargetUrl('http://169.254.169.254/latest/meta-data/')).toThrowError(
      WebDavProxyError
    );
    expect(() =>
      validateWebDavTargetUrl('http://[::ffff:169.254.169.254]/latest/meta-data/')
    ).toThrowError(WebDavProxyError);
    expect(() =>
      validateWebDavTargetUrl('http://metadata.google.internal/computeMetadata/v1/')
    ).toThrowError(WebDavProxyError);

    // Embedded credentials in URL MUST be rejected
    expect(() => validateWebDavTargetUrl('http://admin:secret@192.168.1.50:5005/dav')).toThrowError(
      WebDavProxyError
    );

    // Internal Cure loopback MCP bridge port protection
    expect(() =>
      validateWebDavTargetUrl('http://127.0.0.1:49152/v1/operations', {
        blockedLoopbackPorts: [49152]
      })
    ).toThrowError(WebDavProxyError);
    expect(() =>
      validateWebDavTargetUrl('http://localhost:49152/v1/operations', {
        blockedLoopbackPorts: [49152]
      })
    ).toThrowError(WebDavProxyError);
  });

  it('executes full WebDAV vault bootstrap, ops push/pull, and SHA-256 CAS blob roundtrip over Node HTTP', async () => {
    const dirs = new Set<string>(['/', '/dav']);
    const files = new Map<string, Buffer>();

    const port = await listenLocal((req, res) => {
      const method = (req.method ?? 'GET').toUpperCase();
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      const p =
        '/' +
        u.pathname
          .split('/')
          .filter(Boolean)
          .map((s) => decodeURIComponent(s))
          .join('/');

      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        if (method === 'PROPFIND') {
          if (!dirs.has(p) && !files.has(p)) {
            res.writeHead(404);
            res.end();
            return;
          }
          const items: Array<{ path: string; isDir: boolean; len: number }> = [];
          if (dirs.has(p)) {
            items.push({ path: p, isDir: true, len: 0 });
            if ((req.headers.depth ?? '1') !== '0') {
              const prefix = p === '/' ? '/' : `${p}/`;
              for (const d of dirs) {
                if (d !== p && d.startsWith(prefix) && !d.slice(prefix.length).includes('/')) {
                  items.push({ path: d, isDir: true, len: 0 });
                }
              }
              for (const [fp, buf] of files) {
                if (fp.startsWith(prefix) && !fp.slice(prefix.length).includes('/')) {
                  items.push({ path: fp, isDir: false, len: buf.byteLength });
                }
              }
            }
          } else {
            items.push({ path: p, isDir: false, len: files.get(p)!.byteLength });
          }
          const xml = `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${items
            .map(
              (it) => `<d:response>
                <d:href>${it.path}${it.isDir && it.path !== '/' ? '/' : ''}</d:href>
                <d:propstat>
                  <d:prop>${it.isDir ? '<d:resourcetype><d:collection/></d:resourcetype>' : `<d:resourcetype/><d:getcontentlength>${it.len}</d:getcontentlength>`}</d:prop>
                  <d:status>HTTP/1.1 200 OK</d:status>
                </d:propstat>
              </d:response>`
            )
            .join('')}</d:multistatus>`;
          res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
          res.end(xml);
          return;
        }
        if (method === 'MKCOL') {
          dirs.add(p);
          res.writeHead(201);
          res.end();
          return;
        }
        if (method === 'PUT') {
          files.set(p, body);
          res.writeHead(201);
          res.end();
          return;
        }
        if (method === 'HEAD') {
          const hit = files.get(p);
          res.writeHead(hit ? 200 : 404, hit ? { 'Content-Length': String(hit.byteLength) } : {});
          res.end();
          return;
        }
        if (method === 'GET') {
          const hit = files.get(p);
          if (!hit) {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(200, { 'Content-Length': String(hit.byteLength) });
          res.end(hit);
          return;
        }
        res.writeHead(405);
        res.end();
      });
    });

    const transport = createNodeWebDavTransport();
    const baseUrl = `http://127.0.0.1:${port}/dav`;

    const diag = await diagnoseWebDavEndpoint(
      { url: baseUrl, remotePath: '/DesktopVault', username: 'u', password: 'p' },
      transport
    );
    expect(diag.ok).toBe(true);
    expect(diag.writable).toBe(true);

    const client = new WebDavVaultClient({
      url: baseUrl,
      remotePath: '/DesktopVault',
      username: 'u',
      password: 'p',
      transport
    });
    const pushRes = await client.pushOps('desktop-main', [
      {
        clientOpId: 'op-proxy-0001',
        hlc: '0001735300001000:0001:desktop',
        entityType: 'desk',
        entityId: 'desk-1',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: Buffer.from(JSON.stringify({ field: 'title', value: '局域网 NAS 白板' })).toString(
          'base64'
        )
      }
    ]);
    expect(pushRes.acceptedCount).toBe(1);

    const attachment = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const sha = await computeSha256Hex(attachment);
    await client.uploadBlob(sha, attachment);
    const downloaded = await client.downloadBlob(sha);
    expect(downloaded).toEqual(attachment);

    const pullRes = await client.pullOps(null);
    expect(pullRes.ops).toHaveLength(1);
    expect(pullRes.ops[0]!.clientOpId).toBe('op-proxy-0001');
  });

  it('strips Authorization credentials on cross-origin redirects and blocks redirects to SSRF metadata IPs', async () => {
    let targetSawAuth: string | undefined;
    const targetPort = await listenLocal((req, res) => {
      targetSawAuth = req.headers.authorization;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('redirected-ok');
    });

    const redirectorPort = await listenLocal((req, res) => {
      if (req.url === '/to-cross-origin') {
        res.writeHead(307, { Location: `http://127.0.0.1:${targetPort}/landed` });
        res.end();
        return;
      }
      if (req.url === '/to-metadata') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const transport = createNodeWebDavTransport();
    const res = await transport.request({
      method: 'GET',
      url: `http://127.0.0.1:${redirectorPort}/to-cross-origin`,
      headers: { Authorization: 'Basic c2VjcmV0OnRva2Vu' }
    });
    expect(res.status).toBe(200);
    // Cross-origin redirect MUST strip Authorization header!
    expect(targetSawAuth).toBeUndefined();

    // Redirect to SSRF metadata endpoint MUST be blocked!
    await expect(
      transport.request({
        method: 'GET',
        url: `http://127.0.0.1:${redirectorPort}/to-metadata`,
        headers: { Authorization: 'Basic c2VjcmV0OnRva2Vu' }
      })
    ).rejects.toMatchObject({ code: 'BLOCKED_IP' });
  });

  it('enforces maxRequestBodyBytes, streaming maxResponseBodyBytes, and hard deadline timeouts', async () => {
    const port = await listenLocal((req, res) => {
      if (req.url === '/giant-stream') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.write(Buffer.alloc(2048, 0x41));
        res.write(Buffer.alloc(2048, 0x42));
        res.end();
        return;
      }
      if (req.url === '/hang') {
        // Never finishes responding
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.write('partial');
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });

    const strictTransport = createNodeWebDavTransport({
      maxRequestBodyBytes: 512,
      maxResponseBodyBytes: 1024,
      timeoutMs: 200
    });

    await expect(
      strictTransport.request({
        method: 'PUT',
        url: `http://127.0.0.1:${port}/upload`,
        body: new Uint8Array(1024)
      })
    ).rejects.toMatchObject({ code: 'REQUEST_TOO_LARGE' });

    await expect(
      strictTransport.request({
        method: 'GET',
        url: `http://127.0.0.1:${port}/giant-stream`
      })
    ).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' });

    await expect(
      strictTransport.request({
        method: 'GET',
        url: `http://127.0.0.1:${port}/hang`
      })
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
});
