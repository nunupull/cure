import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { bytesToBase64, encodeSyncPairingBundle, generateSaltBase64 } from '@cure/sync-protocol';
import {
  MobileCloudSyncClient,
  collectVaultReferencedBlobs,
  createEmptyCachedVault
} from '../cloudSyncEngine';
import {
  buildBinaryAssetCardMutation,
  buildCaptureCardMutation,
  buildCreateDeskMutation
} from '../mobileMutations';
import { mobileProtocolS3Runner } from '../mobileS3Runner';
import {
  clearAllOfflineBlobs,
  listUnuploadedOfflineBlobsForTarget,
  markOfflineBlobUploadedForTarget,
  offlineVaultCache,
  saveOfflineBlobVerified
} from '../offlineVaultCache';
import { parseMobilePairingInput } from '../pairingCodec';
import { useMobileStore } from '../../store/mobileStore';
import { createMobileWebDavTransport } from '../../utils/mobileHttp';
import {
  ensureKatexLoaded,
  hasMathDelimiters,
  replaceMathWithKatexHtml
} from '../../utils/lazyKatex';
import { reconstructMobilePdfSelection } from '../../utils/mobilePdfSelection';
import { dispatchIncomingNativeIntent } from '../../utils/nativeIntents';
import { popTopMobileOverlay, type BackButtonClosableState } from '../../utils/useAndroidBackButton';
import { formatVoiceDuration } from '../../utils/useVoiceMemoRecorder';
import { safeSha256Hex } from '../../utils/ids';

describe('Cure Mobile v0.4.0: Unified CAS Blobs, Share Files, S3 Direct Sync, 2-Col PDF & Lazy KaTeX', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    await clearAllOfflineBlobs();
    await Promise.all([
      offlineVaultCache.saveCloudOutbox([]),
      offlineVaultCache.saveWebDavOutbox([]),
      offlineVaultCache.saveS3Outbox([]),
      offlineVaultCache.clearS3Session(),
      offlineVaultCache.clearWebDavSession(),
      offlineVaultCache.clearCloudSession()
    ]);
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('materializes PDF source + asset leaf offline, tracks inline cure-blob:// refs, and avoids re-uploading blobs per target', async () => {
    const client = new MobileCloudSyncClient('mob-cas-1');
    const deskMut = buildCreateDeskMutation(client, '田野资料白板');
    const pdfBytes = new Uint8Array(Buffer.from('%PDF-1.7\nmobile-imported-paper\n%%EOF'));
    const pdfSha = await safeSha256Hex(pdfBytes);

    await saveOfflineBlobVerified({
      blobId: pdfSha,
      bytes: pdfBytes,
      mime: 'application/pdf',
      filename: 'field-study-2026.pdf'
    });

    const pdfMut = buildBinaryAssetCardMutation(
      client,
      { folios: [], placements: [], leaves: [] },
      {
        deskId: deskMut.desk.id,
        blobId: pdfSha,
        filename: 'field-study-2026.pdf',
        mime: 'application/pdf',
        size: pdfBytes.byteLength,
        caption: '田野调查原始问卷汇编'
      }
    );

    expect(pdfMut.leaf.kind).toBe('asset');
    expect(pdfMut.leaf.widgetData.blobId).toBe(pdfSha);
    expect(pdfMut.source).not.toBeNull();
    expect(pdfMut.source?.kind).toBe('pdf');
    expect(pdfMut.source?.blobId).toBe(pdfSha);
    expect(pdfMut.leaf.sourceId).toBe(pdfMut.source?.id);

    // Inline Markdown `![alt](cure-blob://vault/<sha256>)` must also be discovered by collectVaultReferencedBlobs
    const inlineImgBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const inlineSha = await safeSha256Hex(inlineImgBytes);
    const noteWithInline = buildCaptureCardMutation(
      client,
      { folios: [], placements: [], leaves: [] },
      {
        deskId: deskMut.desk.id,
        contentMd: `## 图表摘录\n\n![实验走势图](cure-blob://vault/${inlineSha})`
      }
    );

    const refs = collectVaultReferencedBlobs({
      sources: pdfMut.source ? [pdfMut.source] : [],
      leaves: [pdfMut.leaf, noteWithInline.leaf],
      blobs: []
    });
    expect(refs.has(pdfSha)).toBe(true);
    expect(refs.has(inlineSha)).toBe(true);

    // Per-target uploadedTargets tracking eliminates redundant re-uploads on subsequent syncs
    expect((await listUnuploadedOfflineBlobsForTarget('s3|target-a')).map((b) => b.blobId)).toContain(
      pdfSha
    );
    await markOfflineBlobUploadedForTarget(pdfSha, 's3|target-a');
    expect((await listUnuploadedOfflineBlobsForTarget('s3|target-a')).map((b) => b.blobId)).not.toContain(
      pdfSha
    );
    // Different sync target must still see the blob as needing upload
    expect((await listUnuploadedOfflineBlobsForTarget('webdav|target-b')).map((b) => b.blobId)).toContain(
      pdfSha
    );
  });

  it('dispatches Android ACTION_SEND / ACTION_SEND_MULTIPLE share-files intents and guards 64 MB limit', async () => {
    const uploaded: Array<{ filename: string; mime: string; size: number; caption?: string }> = [];
    const banners: string[] = [];
    const pdfBytes = new Uint8Array(Buffer.from('%PDF-1.7 shared from Android reader'));
    const imgBytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const tempFiles = new Map<string, string>([
      ['shared-1.bin', bytesToBase64(pdfBytes)],
      ['shared-2.bin', bytesToBase64(imgBytes)]
    ]);

    const actions = {
      openCapture: () => {},
      setJournalOpen: () => {},
      setSyncSettingsOpen: () => {},
      applyPairingCode: async () => ({ ok: true }),
      showBanner: (b: { message: string }) => {
        banners.push(b.message);
      },
      uploadBinaryCard: async (p: {
        bytes: Uint8Array;
        filename: string;
        mime: string;
        caption?: string;
      }) => {
        uploaded.push({
          filename: p.filename,
          mime: p.mime,
          size: p.bytes.byteLength,
          caption: p.caption
        });
        return true;
      }
    };
    const consumed = new Set<string>();

    const res = await dispatchIncomingNativeIntent(
      {
        intentId: 'share-multi-1',
        kind: 'share-files',
        subject: '两篇关键参考附件',
        files: [
          { tempName: 'shared-1.bin', filename: 'paper.pdf', mime: 'application/pdf' },
          { tempName: 'shared-2.bin', filename: 'diagram.png', mime: 'image/png' },
          { filename: 'huge.pdf', mime: 'application/pdf', error: 'FILE_TOO_LARGE' }
        ]
      },
      actions,
      consumed,
      async (tempName) => ({
        base64: tempFiles.get(tempName) ?? '',
        size: 10
      })
    );

    expect(res).toEqual({ handled: true, action: 'share-files', importedCount: 2 });
    expect(uploaded).toHaveLength(2);
    expect(uploaded[0]?.filename).toBe('paper.pdf');
    expect(uploaded[0]?.caption).toBe('## 两篇关键参考附件');
    expect(uploaded[1]?.filename).toBe('diagram.png');
    expect(banners.some((m) => m.includes('64 MB'))).toBe(true);
    expect(formatVoiceDuration(65)).toBe('01:05');
  });

  it('parses kind: "s3" cure-sync://v1/ pairing bundles and syncs E2EE ops + CAS PDF blobs end-to-end over S3 SigV4', async () => {
    const s3BundleWithSecrets = encodeSyncPairingBundle(
      {
        kind: 's3',
        endpoint: 'https://acct123.r2.cloudflarestorage.com/',
        bucket: 'cure-vault',
        region: 'auto',
        accessKeyId: 'AKIA_TEST_01',
        secretAccessKey: 'SECRET_TEST_KEY_99',
        keyPrefix: 'research',
        e2ee: { enabled: true, passphrase: 's3-e2ee-passphrase', salt: 'c2FsdDEyMzQ1Ng==' }
      },
      { includeSecrets: true }
    );
    const parsedS3 = parseMobilePairingInput(s3BundleWithSecrets);
    expect(parsedS3.ok && parsedS3.profile === 's3').toBe(true);
    if (parsedS3.ok && parsedS3.profile === 's3') {
      expect(parsedS3.endpoint).toBe('https://acct123.r2.cloudflarestorage.com');
      expect(parsedS3.bucket).toBe('cure-vault');
      expect(parsedS3.keyPrefix).toBe('research');
      expect(parsedS3.secretAccessKey).toBe('SECRET_TEST_KEY_99');
      expect(parsedS3.e2ee?.passphrase).toBe('s3-e2ee-passphrase');
    }

    // Spin up an in-memory S3-compatible HTTP server verifying AWS4-HMAC-SHA256 headers & ListObjectsV2 start-after
    const objects = new Map<string, Uint8Array>();
    let blobPutCalls = 0;
    const xmlEscape = (s: string) =>
      s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

    const s3Http = http.createServer((req, res) => {
      const auth = String(req.headers.authorization ?? '');
      if (!auth.startsWith('AWS4-HMAC-SHA256 Credential=AKIA_MOBILE/')) {
        res.writeHead(403, { 'Content-Type': 'application/xml' });
        res.end('<Error><Code>SignatureDoesNotMatch</Code></Error>');
        return;
      }
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      const parts = u.pathname.replace(/^\/+/, '').split('/');
      const bucket = decodeURIComponent(parts[0] ?? '');
      if (bucket !== 'mobile-bucket') {
        res.writeHead(404);
        res.end();
        return;
      }
      const objectKey = parts.slice(1).map(decodeURIComponent).join('/');

      if (req.method === 'GET' && u.searchParams.get('list-type') === '2') {
        const prefix = u.searchParams.get('prefix') ?? '';
        const delimiter = u.searchParams.get('delimiter') ?? '';
        const startAfter = u.searchParams.get('start-after') ?? '';
        const sortedKeys = [...objects.keys()]
          .filter((k) => k.startsWith(prefix) && (!startAfter || k > startAfter))
          .sort();

        const contentsXml: string[] = [];
        const commonPrefixes = new Set<string>();
        for (const k of sortedKeys) {
          if (delimiter) {
            const rest = k.slice(prefix.length);
            const idx = rest.indexOf(delimiter);
            if (idx >= 0) {
              commonPrefixes.add(`${prefix}${rest.slice(0, idx + delimiter.length)}`);
              continue;
            }
          }
          const buf = objects.get(k)!;
          contentsXml.push(
            `<Contents><Key>${xmlEscape(k)}</Key><Size>${buf.byteLength}</Size><ETag>"etag"</ETag></Contents>`
          );
        }
        const cpXml = [...commonPrefixes].map(
          (cp) => `<CommonPrefixes><Prefix>${xmlEscape(cp)}</Prefix></CommonPrefixes>`
        );
        res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
        res.end(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contentsXml.join('')}${cpXml.join('')}</ListBucketResult>`
        );
        return;
      }

      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          if (req.headers['if-none-match'] === '*' && objects.has(objectKey)) {
            res.writeHead(412);
            res.end();
            return;
          }
          if (objectKey.includes('/blobs/')) blobPutCalls += 1;
          objects.set(objectKey, new Uint8Array(Buffer.concat(chunks)));
          res.writeHead(200, { ETag: '"ok"' });
          res.end();
        });
        return;
      }

      if (req.method === 'HEAD' || req.method === 'GET') {
        const hit = objects.get(objectKey);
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

    await new Promise<void>((r) => s3Http.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => s3Http.close(() => r())));
    const port = (s3Http.address() as { port: number }).port;
    const endpoint = `http://127.0.0.1:${port}`;
    const transport = createMobileWebDavTransport(fetch);
    const salt = generateSaltBase64();
    const targetKey = `s3|${endpoint}|mobile-bucket|/notes|AKIA_MOBILE`;

    // Writer creates a desk + offline PDF attachment card and syncs to S3 with E2EE
    const writerClient = new MobileCloudSyncClient('mob-s3-writer');
    const deskMut = buildCreateDeskMutation(writerClient, 'S3 直连学术白板');
    const pdfBytes = new Uint8Array(Buffer.from('%PDF-1.7\nS3-encrypted-paper-payload\n%%EOF'));
    const pdfSha = await safeSha256Hex(pdfBytes);
    await saveOfflineBlobVerified({
      blobId: pdfSha,
      bytes: pdfBytes,
      mime: 'application/pdf',
      filename: 's3-paper.pdf'
    });
    const pdfCard = buildBinaryAssetCardMutation(
      writerClient,
      { folios: [], placements: [], leaves: [] },
      {
        deskId: deskMut.desk.id,
        blobId: pdfSha,
        filename: 's3-paper.pdf',
        mime: 'application/pdf',
        size: pdfBytes.byteLength,
        caption: 'S3 加密论文'
      }
    );

    const writerSession = {
      endpoint,
      region: 'auto',
      bucket: 'mobile-bucket',
      prefix: 'notes',
      accessKeyId: 'AKIA_MOBILE',
      secretAccessKey: 'S3_SECRET_KEY',
      forcePathStyle: true,
      deviceId: 'mob-s3-writer',
      syncTargetKey: targetKey,
      e2ee: { enabled: true, passphrase: 's3-vault-passphrase', salt, keyId: 'k1' }
    };

    const sync1 = await mobileProtocolS3Runner.sync({
      session: writerSession,
      outbox: [...deskMut.ops, ...pdfCard.ops],
      currentVault: createEmptyCachedVault(targetKey),
      transport
    });
    expect(sync1.failedBlobs).toBe(0);
    expect(blobPutCalls).toBe(1);

    // Second sync on writer must NOT re-upload the blob (`uploadedTargets` short-circuit -> 0 extra PUTs)
    const sync2 = await mobileProtocolS3Runner.sync({
      session: { ...writerSession, cursor: sync1.nextCursor },
      outbox: [],
      currentVault: sync1.vault,
      transport
    });
    expect(sync2.failedBlobs).toBe(0);
    expect(blobPutCalls).toBe(1);

    // Clear local blob cache to simulate a second Android device pulling from S3
    await clearAllOfflineBlobs();
    const readerSync = await mobileProtocolS3Runner.sync({
      session: { ...writerSession, deviceId: 'mob-s3-reader', cursor: '' },
      outbox: [],
      currentVault: createEmptyCachedVault(targetKey),
      transport
    });
    expect(readerSync.failedBlobs).toBe(0);
    expect(readerSync.vault.desks[0]?.title).toBe('S3 直连学术白板');
    expect(readerSync.vault.sources[0]?.blobId).toBe(pdfSha);
    const pulledBlob = await offlineVaultCache.getBlob(pdfSha);
    expect(Buffer.from(pulledBlob!.bytes).toString()).toContain('S3-encrypted-paper-payload');
  }, 20_000);

  it('routes mobile topology mutations into S3 outbox when s3Session is active', async () => {
    useMobileStore.getState().enterDemoMode();
    const st = useMobileStore.getState();
    const p0 = st.placements[0]!;
    const p1 = st.placements[1]!;

    useMobileStore.setState({
      connectionMode: 's3',
      cloudSession: null,
      webdavSession: null,
      s3Session: {
        endpoint: 'http://127.0.0.1:1',
        region: 'auto',
        bucket: 'offline-test',
        prefix: '',
        accessKeyId: 'AKIA',
        secretAccessKey: 'SECRET',
        deviceId: 'mob-outbox-test',
        syncTargetKey: 's3|offline-test'
      }
    });

    await useMobileStore.getState().updatePlacement(p0.id, { flowRole: 'excluded' });
    await useMobileStore.getState().attachAside(p1.id, p0.id);

    const queued = await offlineVaultCache.loadS3Outbox();
    expect(queued.length).toBeGreaterThanOrEqual(4);
    expect(queued.some((op) => op.entityType === 'placement' && op.entityId === p0.id)).toBe(true);
    expect(queued.some((op) => op.entityType === 'thread')).toBe(true);
  });

  it('reconstructs 2-column academic PDF selections, renders lazy KaTeX without mangling $PATH, and pops sub-board back stack', async () => {
    // 1. Two-column PDF selection with full-width title, soft hyphenation, SHA-256, and CJK wrap
    const reconstructed = reconstructMobilePdfSelection(
      [
        { text: 'Abstract: Spatial Synthesis', left: 100, top: 20, width: 400, height: 14 },
        { text: 'Left column algo-', left: 40, top: 70, width: 190, height: 12 },
        { text: 'Right column空间白板与', left: 330, top: 70, width: 190, height: 12 },
        { text: 'rithm with SHA-', left: 40, top: 88, width: 190, height: 12 },
        { text: '连续长文双向同步。', left: 330, top: 88, width: 190, height: 12 },
        { text: '256 integrity.', left: 40, top: 106, width: 180, height: 12 }
      ],
      600
    );
    expect(reconstructed).toContain('Abstract: Spatial Synthesis');
    expect(reconstructed).toContain('Left column algorithm with SHA-256 integrity.');
    expect(reconstructed).toContain('Right column空间白板与连续长文双向同步。');
    expect(reconstructed.indexOf('Left column algorithm')).toBeLessThan(
      reconstructed.indexOf('Right column空间白板')
    );

    // 2. Lazy KaTeX math rendering with code-span protection
    expect(hasMathDelimiters('普通文本与 `export PATH=$PATH:/bin` 代码')).toBe(false);
    expect(hasMathDelimiters('能量公式 $E = mc^2$ 与代码 `$PATH`')).toBe(true);
    const katexMod = await ensureKatexLoaded();
    expect(katexMod).not.toBeNull();
    const renderedMath = replaceMathWithKatexHtml(
      '行内 $E = mc^2$，代码 `echo $HOME` 与块级：\n\n$$\\sum_{i=1}^{n} i$$',
      katexMod
    );
    expect(renderedMath).toContain('katex');
    expect(renderedMath).toContain('`echo $HOME`');

    // 3. Sub-board navigation trail pops cleanly on Android hardware back button
    const state: BackButtonClosableState = {
      lightboxImage: null,
      setLightboxImage: () => {},
      captureOpen: false,
      closeCapture: () => {},
      editingLeafId: null,
      setEditingLeafId: () => {},
      readingLeafId: null,
      setReadingLeafId: () => {},
      syncSettingsOpen: false,
      setSyncSettingsOpen: () => {},
      journalOpen: false,
      setJournalOpen: () => {},
      searchOpen: false,
      setSearchOpen: () => {},
      refilePlacementId: null,
      setRefilePlacementId: () => {},
      asideDrawerPlacementId: null,
      setAsideDrawerPlacementId: () => {},
      walletOpen: false,
      setWalletOpen: () => {},
      viewDepth: 'stream',
      setViewDepth: () => {},
      activeDeskId: 'desk-child',
      deskTrailIds: ['desk-root', 'desk-child'],
      navigateBreadcrumbDesk: (id) => {
        state.activeDeskId = id;
        state.deskTrailIds = [id];
      }
    };
    expect(popTopMobileOverlay(state)).toBe(true);
    expect(state.activeDeskId).toBe('desk-root');
    expect(popTopMobileOverlay(state)).toBe(false);
  }, 20_000);
});
