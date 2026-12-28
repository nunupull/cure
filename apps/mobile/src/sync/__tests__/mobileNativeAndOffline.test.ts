import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { generateSaltBase64, encodeSyncPairingBundle } from '@cure/sync-protocol';
import { createSyncServer } from '../../../../sync-server/src/server.ts';
import { mobileProtocolWebDavRunner } from '../mobileWebDavRunner';
import {
  MobileCloudSyncClient,
  createEmptyCachedVault
} from '../cloudSyncEngine';
import {
  buildCaptureCardMutation,
  buildCreateDeskMutation
} from '../mobileMutations';
import {
  clearAllOfflineBlobs,
  getOfflineBlobCacheStats,
  getOfflineBlobRecord,
  saveOfflineBlobVerified
} from '../offlineVaultCache';
import {
  encodeMobilePairingBundle,
  parseMobilePairingInput
} from '../pairingCodec';
import {
  clampMobilePdfDpr,
  computeThreePageLruWindow
} from '../../components/MobilePdfViewer';
import {
  createMobileWebDavTransport,
  diagnoseMobileWebDavEndpoint,
  resolveLanEndpointUrl
} from '../../utils/mobileHttp';
import {
  popTopMobileOverlay,
  type BackButtonClosableState
} from '../../utils/useAndroidBackButton';
import {
  dispatchIncomingNativeIntent,
  formatSharedTextToMarkdown
} from '../../utils/nativeIntents';
import { safeSha256Hex } from '../../utils/ids';

function createInjectFetch(server: FastifyInstance): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    const method = (init?.method ?? 'GET').toUpperCase() as
      | 'GET'
      | 'POST'
      | 'PUT'
      | 'HEAD'
      | 'DELETE';
    const headers: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => {
        headers[k] = v;
      });
    }
    let payload: Buffer | string | undefined;
    if (typeof init?.body === 'string') payload = init.body;
    else if (init?.body instanceof Uint8Array) payload = Buffer.from(init.body);
    else if (init?.body instanceof ArrayBuffer) payload = Buffer.from(init.body);

    const injected = await server.inject({
      method,
      url: `${parsed.pathname}${parsed.search}`,
      headers,
      payload
    });
    const resHeaders = new Headers();
    for (const [k, v] of Object.entries(injected.headers)) {
      if (typeof v === 'string') resHeaders.set(k, v);
      else if (Array.isArray(v)) resHeaders.set(k, v.join(', '));
    }
    const bodyBytes =
      method === 'HEAD' || injected.statusCode === 204
        ? null
        : new Uint8Array(injected.rawPayload);
    return new Response(bodyBytes, { status: injected.statusCode, headers: resHeaders });
  }) as typeof fetch;
}

describe('Cure Mobile v0.3.0: E2EE Sync, >400-Op Pagination, Offline PDF Cache, WebDAV & Android Back Stack', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    await clearAllOfflineBlobs();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('paginates >400 ops cleanly via ?sinceSeq without looping and round-trips E2EE ops + PDF blobs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-mobile-e2ee-'));
    const server = await createSyncServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: path.join(tmpDir, 'server-data'),
      jwtSecret: crypto.randomBytes(32).toString('hex'),
      allowSignup: true,
      corsOrigin: true,
      maxBlobBytes: 16 * 1024 * 1024
    });
    cleanups.push(async () => {
      await server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const fetchImpl = createInjectFetch(server);
    const origin = 'http://sync-e2ee.test';
    const sharedSalt = generateSaltBase64();
    const passphrase = 'xuan-paper-pine-soot-key';

    const writer = new MobileCloudSyncClient('android-writer', fetchImpl);
    const writerSession = await writer.authenticate({
      mode: 'register',
      serverUrl: origin,
      username: 'scholar',
      password: 'password-12345',
      deviceId: 'android-writer',
      e2ee: { enabled: true, passphrase, salt: sharedSalt }
    });

    // Generate >420 ops (1 desk + 25 cards * ~19 ops each = ~481 ops) to cross the 400-op page boundary
    const deskMut = buildCreateDeskMutation(writer, '离线学术研读白板');
    const allOps = [...deskMut.ops];
    for (let i = 1; i <= 25; i++) {
      const card = buildCaptureCardMutation(
        writer,
        { folios: [], placements: [], leaves: [] },
        { deskId: deskMut.desk.id, contentMd: `## 文献卡片 ${i}\n\n第 ${i} 条加密笔记` }
      );
      allOps.push(...card.ops);
    }
    expect(allOps.length).toBeGreaterThan(420);
    await writer.pushOps(writerSession, allOps);

    // Upload an E2EE-encrypted PDF binary attachment
    const pdfBytes = new Uint8Array(Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF'));
    const plainPdfSha = await safeSha256Hex(pdfBytes);
    const uploadedPdf = await writer.uploadBlob(writerSession, pdfBytes, 'application/pdf');
    expect(uploadedPdf.blobId).toBe(plainPdfSha);

    // Reader WITHOUT E2EE passphrase must halt with explicit error and NEVER advance lastPulledSeq
    const unkeyedReader = new MobileCloudSyncClient('android-unkeyed', fetchImpl);
    const unkeyedSession = await unkeyedReader.authenticate({
      mode: 'login',
      serverUrl: origin,
      username: 'scholar',
      password: 'password-12345',
      deviceId: 'android-unkeyed'
    });
    const baseVault = createEmptyCachedVault(unkeyedSession.syncTargetKey);
    await expect(
      unkeyedReader.pullAllIncremental(unkeyedSession, baseVault)
    ).rejects.toThrow(/加密/);
    expect(baseVault.lastPulledSeq).toBe(0);

    // Reader WITH matching passphrase & salt pulls across 2 pages (>400 ops) and decrypts PDF blob
    const keyedReader = new MobileCloudSyncClient('android-keyed', fetchImpl);
    const keyedSession = await keyedReader.authenticate({
      mode: 'login',
      serverUrl: origin,
      username: 'scholar',
      password: 'password-12345',
      deviceId: 'android-keyed',
      e2ee: { enabled: true, passphrase, salt: sharedSalt }
    });
    const pulled = await keyedReader.pullAllIncremental(
      keyedSession,
      createEmptyCachedVault(keyedSession.syncTargetKey)
    );
    expect(pulled.pulledOps).toBe(allOps.length);
    expect(pulled.vault.lastPulledSeq).toBe(allOps.length);
    expect(pulled.vault.desks[0]?.title).toBe('离线学术研读白板');
    expect(pulled.vault.leaves).toHaveLength(25);

    const downloadedPdf = await keyedReader.downloadBlobVerified(keyedSession, plainPdfSha);
    expect(Buffer.from(downloadedPdf.bytes).toString()).toContain('%PDF-1.7');
  }, 20_000);

  it('verifies SHA-256 on offline IndexedDB/memory blob save and evicts least-recently-used blobs', async () => {
    const b1 = new Uint8Array(Buffer.alloc(1200, 0x41));
    const b2 = new Uint8Array(Buffer.alloc(1200, 0x42));
    const b3 = new Uint8Array(Buffer.alloc(1200, 0x43));
    const sha1 = await safeSha256Hex(b1);
    const sha2 = await safeSha256Hex(b2);
    const sha3 = await safeSha256Hex(b3);

    // Tampered bytes must be rejected immediately
    await expect(
      saveOfflineBlobVerified({
        blobId: sha1,
        bytes: b2,
        mime: 'application/pdf'
      })
    ).rejects.toThrow(/SHA-256/);

    // Budget = 2600 bytes (fits 2 * 1200-byte blobs, 3rd triggers LRU eviction)
    await saveOfflineBlobVerified({ blobId: sha1, bytes: b1, mime: 'application/pdf', maxCacheBytes: 2600 });
    await new Promise((r) => setTimeout(r, 5));
    await saveOfflineBlobVerified({ blobId: sha2, bytes: b2, mime: 'application/pdf', maxCacheBytes: 2600 });
    await new Promise((r) => setTimeout(r, 5));
    // Touch sha1 so sha2 becomes the oldest LRU victim
    const touched1 = await getOfflineBlobRecord(sha1);
    expect(touched1?.size).toBe(1200);
    await new Promise((r) => setTimeout(r, 5));

    await saveOfflineBlobVerified({ blobId: sha3, bytes: b3, mime: 'application/pdf', maxCacheBytes: 2600 });

    const stats = await getOfflineBlobCacheStats();
    expect(stats.count).toBe(2);
    expect(stats.totalBytes).toBe(2400);
    expect(await getOfflineBlobRecord(sha1)).not.toBeNull();
    expect(await getOfflineBlobRecord(sha3)).not.toBeNull();
    expect(await getOfflineBlobRecord(sha2)).toBeNull();
  });

  it('caps 300-page PDF canvas LRU window to <= 3 pages and caps DPR at <= 2', () => {
    expect([...computeThreePageLruWindow(1, 300)]).toEqual([1, 2]);
    expect([...computeThreePageLruWindow(150, 300)]).toEqual([149, 150, 151]);
    expect([...computeThreePageLruWindow(300, 300)]).toEqual([299, 300]);
    expect(computeThreePageLruWindow(88, 300).size).toBe(3);

    expect(clampMobilePdfDpr(3.5)).toBe(2);
    expect(clampMobilePdfDpr(2.75)).toBe(2);
    expect(clampMobilePdfDpr(1.5)).toBe(1.5);
    expect(clampMobilePdfDpr(0)).toBe(1);
  });

  it('parses cure-sync://v1/ pairing codes + LAN QR links and diagnoses live WebDAV PROPFIND endpoints', async () => {
    const cloudBundle = encodeMobilePairingBundle({
      profile: 'cure-server',
      serverUrl: 'https://sync.research.org/',
      username: 'alice',
      e2ee: { enabled: true, passphrase: 'secret-passphrase', salt: 'c2FsdDEyMzQ1Ng==' }
    });
    const parsedCloud = parseMobilePairingInput(cloudBundle);
    expect(parsedCloud.ok && parsedCloud.profile === 'cure-server').toBe(true);
    if (parsedCloud.ok && parsedCloud.profile === 'cure-server') {
      expect(parsedCloud.serverUrl).toBe('https://sync.research.org');
      expect(parsedCloud.username).toBe('alice');
      expect(parsedCloud.e2ee?.enabled).toBe(true);
    }

    const lanQr = parseMobilePairingInput('http://192.168.31.42:47821/?pair=9f8e7d6c5b4a');
    expect(lanQr).toEqual({
      ok: true,
      profile: 'lan-bridge',
      serverUrl: 'http://192.168.31.42:47821',
      token: '9f8e7d6c5b4a'
    });

    expect(resolveLanEndpointUrl('http://192.168.31.42:47821/', '/api/mobile/snapshot')).toBe(
      'http://192.168.31.42:47821/api/mobile/snapshot'
    );

    // Spin up a real local WebDAV HTTP server to verify PROPFIND auth & missing-folder detection
    const davServer = http.createServer((req, res) => {
      if (req.headers.authorization !== 'Basic ZGF2dXNlcjpkYXZwYXNz') {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.method === 'PROPFIND' && req.url === '/dav/CureSync/') {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.method === 'PROPFIND' && req.url === '/dav/') {
        res.writeHead(207, { 'Content-Type': 'application/xml' });
        res.end('<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"></d:multistatus>');
        return;
      }
      res.writeHead(200);
      res.end();
    });
    await new Promise<void>((resolve) => davServer.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => davServer.close(() => resolve())));
    const addr = davServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const transport = createMobileWebDavTransport(fetch);

    const badAuth = await diagnoseMobileWebDavEndpoint(
      {
        serverUrl: `http://127.0.0.1:${port}/dav`,
        username: 'davuser',
        password: 'wrong',
        remotePath: '/CureSync'
      },
      transport
    );
    expect(badAuth.ok).toBe(false);
    expect(badAuth.humanMessage).toContain('401');

    const readyBootstrap = await diagnoseMobileWebDavEndpoint(
      {
        serverUrl: `http://127.0.0.1:${port}/dav`,
        username: 'davuser',
        password: 'davpass',
        remotePath: '/CureSync'
      },
      transport
    );
    expect(readyBootstrap.ok).toBe(true);
    expect(readyBootstrap.directoryExists).toBe(false);
  }, 20_000);

  it('pops Android hardware back button overlays one level at a time before minimizing', () => {
    const state: BackButtonClosableState = {
      lightboxImage: { src: 'blob:1', title: '图 1' },
      setLightboxImage: (v) => {
        state.lightboxImage = v;
      },
      captureOpen: true,
      closeCapture: () => {
        state.captureOpen = false;
      },
      editingLeafId: 'leaf-1',
      setEditingLeafId: (v) => {
        state.editingLeafId = v;
      },
      readingLeafId: 'leaf-pdf',
      setReadingLeafId: (v) => {
        state.readingLeafId = v;
      },
      syncSettingsOpen: true,
      setSyncSettingsOpen: (v) => {
        state.syncSettingsOpen = v;
      },
      journalOpen: true,
      setJournalOpen: (v) => {
        state.journalOpen = v;
      },
      searchOpen: true,
      setSearchOpen: (v) => {
        state.searchOpen = v;
      },
      refilePlacementId: 'place-1',
      setRefilePlacementId: (v) => {
        state.refilePlacementId = v;
      },
      asideDrawerPlacementId: 'place-2',
      setAsideDrawerPlacementId: (v) => {
        state.asideDrawerPlacementId = v;
      },
      walletOpen: true,
      setWalletOpen: (v) => {
        state.walletOpen = v;
      },
      viewDepth: 'spatial',
      setViewDepth: (v) => {
        state.viewDepth = v;
      }
    };

    // 11 nested states -> 11 handled back presses, 12th returns false at root stream view
    for (let step = 0; step < 11; step++) {
      expect(popTopMobileOverlay(state)).toBe(true);
    }
    expect(state.viewDepth).toBe('stream');
    expect(state.walletOpen).toBe(false);
    expect(popTopMobileOverlay(state)).toBe(false);
  });

  it('round-trips canonical @cure/sync-protocol encodeSyncPairingBundle URIs and syncs end-to-end via mobileProtocolWebDavRunner', async () => {
    const desktopLanBundle = encodeSyncPairingBundle(
      {
        kind: 'lan-bridge',
        url: 'http://192.168.50.10:47821/?pair=lan_secret_99',
        token: 'lan_secret_99'
      },
      { includeSecrets: true }
    );
    expect(parseMobilePairingInput(desktopLanBundle)).toEqual({
      ok: true,
      profile: 'lan-bridge',
      serverUrl: 'http://192.168.50.10:47821',
      token: 'lan_secret_99'
    });

    const desktopDavBundle = encodeSyncPairingBundle(
      {
        kind: 'webdav',
        url: 'https://dav.jianguoyun.com/dav/',
        remotePath: 'CureResearch',
        username: 'user@example.com',
        password: 'app-token-xyz',
        e2ee: { enabled: true, passphrase: 'eight-char-passphrase', salt: 'c2FsdDEyMzQ1Ng==' }
      },
      { includeSecrets: true }
    );
    const parsedDav = parseMobilePairingInput(desktopDavBundle);
    expect(parsedDav.ok && parsedDav.profile === 'webdav').toBe(true);
    if (parsedDav.ok && parsedDav.profile === 'webdav') {
      expect(parsedDav.remotePath).toBe('/CureResearch');
      expect(parsedDav.password).toBe('app-token-xyz');
      expect(parsedDav.e2ee?.passphrase).toBe('eight-char-passphrase');
    }

    // Spin up an in-memory WebDAV server supporting MKCOL, PROPFIND, PUT, GET, HEAD
    const cols = new Set<string>(['/dav', '/dav/']);
    const files = new Map<string, Uint8Array>();
    const normCol = (p: string) => p.replace(/\/+$/, '') || '/';
    const davHttp = http.createServer((req, res) => {
      const u = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
      if (req.method === 'MKCOL') {
        cols.add(normCol(u));
        res.writeHead(201);
        res.end();
        return;
      }
      if (req.method === 'PROPFIND') {
        const key = normCol(u);
        if (!cols.has(key) && !files.has(key)) {
          res.writeHead(404);
          res.end();
          return;
        }
        const prefix = key === '/' ? '/' : `${key}/`;
        const entries: string[] = [
          `<d:response><d:href>${encodeURI(prefix)}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
        ];
        for (const c of cols) {
          if (c.startsWith(prefix) && c !== key && !c.slice(prefix.length).includes('/')) {
            entries.push(
              `<d:response><d:href>${encodeURI(`${c}/`)}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
            );
          }
        }
        for (const [f, buf] of files) {
          if (f.startsWith(prefix) && !f.slice(prefix.length).includes('/')) {
            entries.push(
              `<d:response><d:href>${encodeURI(f)}</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${buf.byteLength}</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
            );
          }
        }
        res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
        res.end(`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${entries.join('')}</d:multistatus>`);
        return;
      }
      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          files.set(normCol(u), new Uint8Array(Buffer.concat(chunks)));
          res.writeHead(201);
          res.end();
        });
        return;
      }
      if (req.method === 'HEAD' || req.method === 'GET') {
        const hit = files.get(normCol(u));
        if (!hit) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Length': hit.byteLength });
        res.end(req.method === 'HEAD' ? undefined : Buffer.from(hit));
        return;
      }
      res.writeHead(405);
      res.end();
    });
    await new Promise<void>((r) => davHttp.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => davHttp.close(() => r())));
    const port = (davHttp.address() as { port: number }).port;

    const clientA = new MobileCloudSyncClient('mob-dav-a');
    const deskMut = buildCreateDeskMutation(clientA, 'WebDAV 跨端白板');
    const cardMut = buildCaptureCardMutation(
      clientA,
      { folios: [], placements: [], leaves: [] },
      { deskId: deskMut.desk.id, contentMd: '## WebDAV 笔记\n\n来自安卓端直连 NAS' }
    );
    const transport = createMobileWebDavTransport(fetch);
    const salt = generateSaltBase64();

    const pushedA = await mobileProtocolWebDavRunner.sync({
      session: {
        serverUrl: `http://127.0.0.1:${port}/dav`,
        username: 'nas',
        password: 'pw',
        remotePath: '/CureSync',
        deviceId: 'mob-dav-a',
        syncTargetKey: 'dav-target-1',
        e2ee: { enabled: true, passphrase: 'webdav-e2ee-secret', salt, keyId: 'k' }
      },
      outbox: [...deskMut.ops, ...cardMut.ops],
      currentVault: createEmptyCachedVault('dav-target-1'),
      transport
    });
    expect(pushedA.failedBlobs).toBe(0);

    const pulledB = await mobileProtocolWebDavRunner.sync({
      session: {
        serverUrl: `http://127.0.0.1:${port}/dav`,
        username: 'nas',
        password: 'pw',
        remotePath: '/CureSync',
        deviceId: 'mob-dav-b',
        syncTargetKey: 'dav-target-1',
        e2ee: { enabled: true, passphrase: 'webdav-e2ee-secret', salt, keyId: 'k' }
      },
      outbox: [],
      currentVault: createEmptyCachedVault('dav-target-1'),
      transport
    });
    expect(pulledB.vault.desks[0]?.title).toBe('WebDAV 跨端白板');
    expect(pulledB.vault.leaves[0]?.contentMd).toContain('来自安卓端直连 NAS');
  }, 20_000);

  it('dispatches Android ACTION_SEND text/plain, cure-sync:// deep links, and home-screen shortcuts with one-shot deduplication', async () => {
    expect(
      formatSharedTextToMarkdown({
        subject: '空间认知与写作综述',
        text: 'https://example.org/spatial-writing'
      })
    ).toBe('## 空间认知与写作综述\n\nhttps://example.org/spatial-writing');
    expect(
      formatSharedTextToMarkdown({
        subject: '重复标题',
        text: '## 重复标题\n\n正文段落'
      })
    ).toBe('## 重复标题\n\n正文段落');

    const captured: Array<{ attach: string | null | undefined; md: string | undefined }> = [];
    const appliedUris: string[] = [];
    const banners: string[] = [];
    let journalOpened = false;
    let syncSheetOpened = false;

    const actions = {
      openCapture: (attach?: string | null, md?: string) => {
        captured.push({ attach, md });
      },
      setJournalOpen: (open: boolean) => {
        journalOpened = open;
      },
      setSyncSettingsOpen: (open: boolean) => {
        syncSheetOpened = open;
      },
      applyPairingCode: async (uri: string) => {
        appliedUris.push(uri);
        return { ok: true, connected: false, tab: 'cloud' as const };
      },
      showBanner: (b: { message: string }) => {
        banners.push(b.message);
      }
    };
    const consumed = new Set<string>();

    // 1. ACTION_SEND text/plain -> opens TearCaptureSheet pre-filled with formatted Markdown
    const r1 = await dispatchIncomingNativeIntent(
      {
        intentId: 'intent-1',
        kind: 'share-text',
        subject: '外刊摘录',
        text: '一段需要收入白板的关键引文'
      },
      actions,
      consumed
    );
    expect(r1).toEqual({ handled: true, action: 'capture' });
    expect(captured).toHaveLength(1);
    expect(captured[0]?.md).toBe('## 外刊摘录\n\n一段需要收入白板的关键引文');

    // Duplicate delivery (e.g. screen rotation / activity resume) with same intentId must no-op
    const r1Dup = await dispatchIncomingNativeIntent(
      {
        intentId: 'intent-1',
        kind: 'share-text',
        subject: '外刊摘录',
        text: '一段需要收入白板的关键引文'
      },
      actions,
      consumed
    );
    expect(r1Dup.handled).toBe(false);
    expect(captured).toHaveLength(1);

    // 2. cure-sync://v1/... deep-link -> opens MobileSyncSheet & dispatches applyPairingCode
    const pairingUri = encodeSyncPairingBundle({
      kind: 'cure-server',
      serverUrl: 'https://sync.example.org',
      username: 'researcher'
    });
    const r2 = await dispatchIncomingNativeIntent(
      { intentId: 'intent-2', kind: 'sync-uri', uri: pairingUri },
      actions,
      consumed
    );
    expect(r2).toEqual({ handled: true, action: 'sync-uri' });
    expect(syncSheetOpened).toBe(true);
    expect(appliedUris).toEqual([pairingUri]);
    expect(banners.some((m) => m.includes('密码'))).toBe(true);

    // 3. Home-screen long-press static shortcuts: 新建纸卡 & 今日日记
    const r3 = await dispatchIncomingNativeIntent(
      { intentId: 'intent-3', kind: 'shortcut', uri: 'cure-app://shortcut/new-card', target: 'new-card' },
      actions,
      consumed
    );
    expect(r3).toEqual({ handled: true, action: 'capture' });
    expect(captured).toHaveLength(2);
    expect(captured[1]?.md).toBe('');

    const r4 = await dispatchIncomingNativeIntent(
      { intentId: 'intent-4', kind: 'shortcut', uri: 'cure-app://shortcut/daily-journal', target: 'daily-journal' },
      actions,
      consumed
    );
    expect(r4).toEqual({ handled: true, action: 'journal' });
    expect(journalOpened).toBe(true);
  });
});
