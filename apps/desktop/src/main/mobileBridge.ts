/**
 * Cure LAN Mobile Bridge:
 * - Serves the built `@cure/mobile` PWA directly from Cure Desktop over local Wi-Fi LAN
 * - Exposes a token-authenticated REST + SSE live-sync API directly backed by Cure's SQLite WAL pool
 * - Generates scannable QR pairing codes so phones connect in 1 scan with zero server deployment
 * - Provides silent semantic auto-filing, topology mutations (aside attach / reorder), and blob streaming
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import QRCode from 'qrcode';
import type { SqlitePool } from './db/pool';
import { safeTokenEqual } from './localBridge';
import { buildMobileDocumentPreview, ensureMobileJournalLeaf } from './mobileBridgeExtras';
import { createMobileBridgeStore } from './mobileBridgeStore';

export interface MobileBridgeInfo {
  running: boolean;
  port?: number;
  url?: string;
  urls?: string[];
  qrSvg?: string;
  connectedClients: number;
  mobileDistReady: boolean;
}

export interface MobileBridgeHandle {
  getInfo: () => Promise<MobileBridgeInfo>;
  broadcastChange: () => void;
  rotateToken: () => Promise<MobileBridgeInfo>;
  close: () => Promise<void>;
}

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon'
};

function pipeFileWithRange(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  filePath: string,
  headers: Record<string, string | number>,
  corsHeaders: Record<string, string>
): void {
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const baseHeaders: Record<string, string | number> = {
    ...headers,
    'Accept-Ranges': 'bytes',
    ...corsHeaders
  };

  if (req.method === 'HEAD') {
    res.writeHead(200, { ...baseHeaders, 'Content-Length': total });
    res.end();
    return;
  }

  const rangeHeader = req.headers.range;
  let start = 0;
  let end = Math.max(0, total - 1);
  let statusCode = 200;

  if (typeof rangeHeader === 'string' && rangeHeader.trim()) {
    const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
    if (!m || (!m[1] && !m[2]) || total === 0) {
      res.writeHead(416, { ...corsHeaders, 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    start = m[1] ? Number.parseInt(m[1], 10) : 0;
    end = m[2] ? Number.parseInt(m[2], 10) : total - 1;
    if (!m[1] && m[2]) {
      start = Math.max(0, total - Number.parseInt(m[2], 10));
      end = total - 1;
    }
    if (start > end || start >= total) {
      res.writeHead(416, { ...corsHeaders, 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    end = Math.min(end, total - 1);
    statusCode = 206;
  }

  if (total === 0) {
    res.writeHead(200, { ...baseHeaders, 'Content-Length': 0 });
    res.end();
    return;
  }

  const stream = fs.createReadStream(filePath, { start, end });
  const cleanup = (): void => {
    if (!stream.destroyed) stream.destroy();
  };
  res.on('close', cleanup);
  stream.on('error', () => {
    cleanup();
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders });
      res.end(JSON.stringify({ ok: false, error: 'stream_read_error' }));
    } else {
      res.destroy();
    }
  });

  res.writeHead(statusCode, {
    ...baseHeaders,
    ...(statusCode === 206 ? { 'Content-Range': `bytes ${start}-${end}/${total}` } : {}),
    'Content-Length': end - start + 1
  });
  stream.pipe(res);
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 25 * 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function listLanIpv4Addresses(): string[] {
  const ifaces = os.networkInterfaces();
  const ranked: Array<{ ip: string; score: number }> = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!addrs) continue;
    const lower = name.toLowerCase();
    const isVirtual =
      /vethernet|wsl|hyper-v|docker|vmware|virtualbox|vbox|tailscale|zerotier|loopback|teredo/.test(lower);
    const isWifi = /wi-?fi|wlan|wireless|en0/.test(lower);
    for (const a of addrs) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (a.address.startsWith('169.254.')) continue;
      let score = 10;
      if (isWifi) score += 30;
      if (!isVirtual) score += 20;
      if (a.address.startsWith('192.168.')) score += 15;
      else if (a.address.startsWith('10.')) score += 8;
      ranked.push({ ip: a.address, score });
    }
  }
  ranked.sort((a, b) => b.score - a.score);
  const unique: string[] = [];
  for (const item of ranked) {
    if (!unique.includes(item.ip)) unique.push(item.ip);
  }
  if (unique.length === 0) unique.push('127.0.0.1');
  return unique;
}

function resolveMobileDistDir(): string {
  const candidates = [
    path.resolve(__dirname, '../../../mobile/dist'),
    path.resolve(__dirname, '../../../../apps/mobile/dist'),
    path.join(process.resourcesPath ?? '', 'mobile-dist')
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(path.join(c, 'index.html'))) return c;
  }
  return candidates[0]!;
}

export async function startMobileBridge(deps: {
  getPool: () => SqlitePool;
  blobsDir: string;
  tickHlc: () => Promise<string>;
  notifyExternalChange: () => void;
  preferredPort?: number;
}): Promise<MobileBridgeHandle> {
  let pairToken = crypto.randomBytes(20).toString('hex');
  const sseClients = new Set<http.ServerResponse>();

  const broadcastChange = (): void => {
    const payload = `event: vault-change\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`;
    for (const res of [...sseClients]) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  const notifyAll = (): void => {
    deps.notifyExternalChange();
    broadcastChange();
  };

  const store = createMobileBridgeStore({
    getPool: deps.getPool,
    blobsDir: deps.blobsDir,
    tickHlc: deps.tickHlc,
    notifyAll
  });

  const keepaliveTimer = setInterval(() => {
    for (const res of [...sseClients]) {
      try {
        res.write(': keepalive\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 20000);
  keepaliveTimer.unref?.();

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const origin = req.headers.origin;
    const corsHeaders: Record<string, string> = origin
      ? {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Headers': 'Authorization, Content-Type, Range',
          'Access-Control-Allow-Methods': 'GET, HEAD, POST, PATCH, DELETE, OPTIONS',
          'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Range, Content-Length, Content-Type'
        }
      : {};

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    const sendJson = (code: number, body: unknown): void => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders });
      res.end(JSON.stringify(body));
    };

    const extractToken = (): string => {
      const auth = req.headers.authorization ?? '';
      if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
      return reqUrl.searchParams.get('token')?.trim() ?? '';
    };

    const isAuthorized = (): boolean => {
      const presented = extractToken();
      return Boolean(presented && safeTokenEqual(pairToken, presented));
    };

    try {
      if (req.method === 'POST' && reqUrl.pathname === '/api/mobile/pair') {
        const body = await readJsonBody(req);
        const presented = String(body.token ?? '').trim();
        if (!presented || !safeTokenEqual(pairToken, presented)) {
          sendJson(401, { ok: false, error: '配对码无效或已过期，请重新扫码' });
          return;
        }
        sendJson(200, { ok: true, token: pairToken, service: 'cure-mobile-bridge' });
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/api/mobile/ping') {
        sendJson(200, { ok: true, service: 'cure-mobile-bridge', authenticated: isAuthorized() });
        return;
      }

      if (reqUrl.pathname.startsWith('/api/mobile/')) {
        if (!isAuthorized()) {
          sendJson(401, { ok: false, error: 'unauthorized' });
          return;
        }

        if (req.method === 'GET' && reqUrl.pathname === '/api/mobile/events') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            ...corsHeaders
          });
          res.write(`event: connected\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);
          sseClients.add(res);
          req.on('close', () => {
            sseClients.delete(res);
          });
          return;
        }

        if (req.method === 'GET' && reqUrl.pathname === '/api/mobile/snapshot') {
          sendJson(200, await store.loadSnapshot());
          return;
        }

        if (req.method === 'GET' && reqUrl.pathname === '/api/mobile/search') {
          const q = reqUrl.searchParams.get('q') ?? '';
          sendJson(200, { hits: await store.searchLeaves(q) });
          return;
        }

        const blobMatch = /^\/api\/mobile\/blobs\/([a-f0-9]{64})$/i.exec(reqUrl.pathname);
        if ((req.method === 'GET' || req.method === 'HEAD') && blobMatch) {
          const blobId = blobMatch[1]!.toLowerCase();
          const filePath = path.join(deps.blobsDir, blobId);
          if (!fs.existsSync(filePath)) {
            sendJson(404, { ok: false, error: 'blob_not_found' });
            return;
          }
          const mime = await store.lookupBlobMime(blobId);
          pipeFileWithRange(
            req,
            res,
            filePath,
            {
              'Content-Type': mime,
              'Cache-Control': 'private, max-age=86400'
            },
            corsHeaders
          );
          return;
        }

        if (req.method === 'POST' && reqUrl.pathname === '/api/mobile/desks') {
          const body = await readJsonBody(req);
          sendJson(200, await store.createDesk(body.title));
          return;
        }

        if (req.method === 'POST' && reqUrl.pathname === '/api/mobile/journal') {
          const body = await readJsonBody(req);
          const dateIso = typeof body.date === 'string' ? body.date : new Date().toISOString().slice(0, 10);
          const resJournal = await ensureMobileJournalLeaf({
            db: deps.getPool(),
            dateIso,
            tickHlc: deps.tickHlc,
            emitFieldOps: store.emitFieldOps,
            notifyAll
          });
          sendJson(200, { ok: true, ...resJournal });
          return;
        }

        if (req.method === 'GET' && reqUrl.pathname === '/api/mobile/preview') {
          const leafId = reqUrl.searchParams.get('leafId') ?? undefined;
          const sourceId = reqUrl.searchParams.get('sourceId') ?? undefined;
          const preview = await buildMobileDocumentPreview({
            db: deps.getPool(),
            blobsDir: deps.blobsDir,
            leafId,
            sourceId
          });
          sendJson(200, preview);
          return;
        }

        if (req.method === 'POST' && reqUrl.pathname === '/api/mobile/capture') {
          const body = await readJsonBody(req);
          const out = await store.captureCard(body);
          sendJson(out.status, out.payload);
          return;
        }

        if (req.method === 'POST' && reqUrl.pathname === '/api/mobile/upload') {
          const body = await readJsonBody(req);
          const out = await store.uploadBlobCard(body);
          sendJson(out.status, out.payload);
          return;
        }

        const leafPatchMatch = /^\/api\/mobile\/leaves\/([^/]+)$/.exec(reqUrl.pathname);
        if (req.method === 'PATCH' && leafPatchMatch) {
          const leafId = decodeURIComponent(leafPatchMatch[1]!);
          const body = await readJsonBody(req);
          const out = await store.patchLeaf(leafId, body);
          sendJson(out.status, out.payload);
          return;
        }

        const asideMatch = /^\/api\/mobile\/placements\/([^/]+)\/attach-aside$/.exec(reqUrl.pathname);
        if (req.method === 'POST' && asideMatch) {
          const placementId = decodeURIComponent(asideMatch[1]!);
          const body = await readJsonBody(req);
          const out = await store.attachAside(placementId, body.targetPlacementId);
          sendJson(out.status, out.payload);
          return;
        }

        const reorderMatch = /^\/api\/mobile\/placements\/([^/]+)\/reorder$/.exec(reqUrl.pathname);
        if (req.method === 'POST' && reorderMatch) {
          const placementId = decodeURIComponent(reorderMatch[1]!);
          const body = await readJsonBody(req);
          const out = await store.reorderPlacement(placementId, body);
          sendJson(out.status, out.payload);
          return;
        }

        const placeMatch = /^\/api\/mobile\/placements\/([^/]+)$/.exec(reqUrl.pathname);
        if (placeMatch) {
          const placementId = decodeURIComponent(placeMatch[1]!);
          if (req.method === 'DELETE') {
            const out = await store.deletePlacement(placementId);
            sendJson(out.status, out.payload);
            return;
          }
          if (req.method === 'PATCH') {
            const body = await readJsonBody(req);
            const out = await store.patchPlacement(placementId, body);
            sendJson(out.status, out.payload);
            return;
          }
        }

        sendJson(404, { ok: false, error: 'not_found' });
        return;
      }

      const distDir = resolveMobileDistDir();
      if (!fs.existsSync(path.join(distDir, 'index.html'))) {
        res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          '<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;padding:32px;background:#1d1b19;color:#eee"><h2>Cure 手机端尚未构建</h2><p>请先运行 <code>npm run build --workspace=@cure/mobile</code>。</p></body>'
        );
        return;
      }

      let relPath = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, '');
      if (!relPath) relPath = 'index.html';
      let absPath = path.resolve(distDir, relPath);
      const relCheck = path.relative(distDir, absPath);
      if (
        relCheck.startsWith('..') ||
        path.isAbsolute(relCheck) ||
        !fs.existsSync(absPath) ||
        fs.statSync(absPath).isDirectory()
      ) {
        absPath = path.join(distDir, 'index.html');
      }
      const ext = path.extname(absPath).toLowerCase();
      const mime = MIME_BY_EXT[ext] ?? 'application/octet-stream';
      pipeFileWithRange(
        req,
        res,
        absPath,
        {
          'Content-Type': mime,
          'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600'
        },
        corsHeaders
      );
    } catch (err) {
      sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  const listenOnPort = (portToTry: number): Promise<number> =>
    new Promise((resolve, reject) => {
      const onErr = (err: NodeJS.ErrnoException) => {
        if (portToTry !== 0 && err.code === 'EADDRINUSE') {
          server.removeListener('error', onErr);
          resolve(listenOnPort(0));
          return;
        }
        reject(err);
      };
      server.once('error', onErr);
      server.listen(portToTry, '0.0.0.0', () => {
        server.removeListener('error', onErr);
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('Failed to bind mobile bridge'));
          return;
        }
        resolve(addr.port);
      });
    });

  const port = await listenOnPort(deps.preferredPort ?? 47821);

  const buildInfo = async (): Promise<MobileBridgeInfo> => {
    const ips = listLanIpv4Addresses();
    const urls = ips.map((ip) => `http://${ip}:${port}/?pair=${pairToken}`);
    const primaryUrl = urls[0]!;
    const qrSvg = await QRCode.toString(primaryUrl, {
      type: 'svg',
      margin: 1,
      width: 220,
      color: { dark: '#1d1b19', light: '#ffffff' }
    });
    const distDir = resolveMobileDistDir();
    return {
      running: true,
      port,
      url: primaryUrl,
      urls,
      qrSvg,
      connectedClients: sseClients.size,
      mobileDistReady: fs.existsSync(path.join(distDir, 'index.html'))
    };
  };

  return {
    getInfo: buildInfo,
    broadcastChange,
    rotateToken: async () => {
      pairToken = crypto.randomBytes(20).toString('hex');
      for (const res of [...sseClients]) {
        try {
          res.end();
        } catch {
          // ignore
        }
        sseClients.delete(res);
      }
      return buildInfo();
    },
    close: async () => {
      clearInterval(keepaliveTimer);
      for (const res of [...sseClients]) {
        try {
          res.end();
        } catch {
          // ignore
        }
        sseClients.delete(res);
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
