import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Leaf } from '@cure/core';
import type { SequencedOp, SyncOpEnvelope } from '@cure/sync-protocol';
import {
  VIRTUAL_OVERSCAN_ROWS,
  computeVirtualWindowRange
} from '../../components/MobileVirtualStream';
import { detectInlineEditorTrigger } from '../../editor/MobileInlineAutocomplete';
import { safeSha256Hex } from '../../utils/ids';
import { MobileVaultRelationCache } from '../../utils/mobileRelationIndex';
import {
  MobileCloudSyncClient,
  buildBase64YjsUpdateFromMarkdown,
  createEmptyCachedVault,
  encodeFieldPayload,
  materializeSyncOps
} from '../cloudSyncEngine';
import {
  offlineVaultCache,
  type CloudSyncSession
} from '../offlineVaultCache';

function makeEnvelope(id: string, entityId: string, title: string): SyncOpEnvelope {
  return {
    clientOpId: id,
    hlc: `1700000000000-0001-mob`,
    entityType: 'leaf',
    entityId,
    kind: 'field',
    encryptionMode: 'none',
    keyId: null,
    nonce: null,
    payload: encodeFieldPayload('title', title)
  };
}

describe('Cure Mobile v0.9.0 (1.0 RC) Hardening Suite', () => {
  it('separates blob metadata from 50+ PDF payloads and protects unuploaded local captures during LRU eviction', async () => {
    await offlineVaultCache.clearBlobs();

    const voiceBytes = new TextEncoder().encode('local-offline-voice-memo-payload');
    const voiceId = await safeSha256Hex(voiceBytes);
    await offlineVaultCache.saveBlob({
      blobId: voiceId,
      bytes: voiceBytes,
      mime: 'audio/webm',
      filename: 'memo.webm',
      uploadedTargetKey: null
    });

    const syncedIds: string[] = [];
    for (let i = 0; i < 50; i++) {
      const pdfBytes = new Uint8Array(1024);
      pdfBytes.fill(i + 1);
      const pdfId = await safeSha256Hex(pdfBytes);
      syncedIds.push(pdfId);
      await offlineVaultCache.saveBlob({
        blobId: pdfId,
        bytes: pdfBytes,
        mime: 'application/pdf',
        filename: `paper-${i}.pdf`,
        uploadedTargetKey: 'http://sync.local|v1|u1',
        lastAccessedAt: undefined
      } as Parameters<typeof offlineVaultCache.saveBlob>[0]);
    }

    const statsBefore = await offlineVaultCache.getBlobStats();
    expect(statsBefore.count).toBe(51);

    const detailed = await offlineVaultCache.getDetailedBlobStats({
      referencedBlobIds: new Set([voiceId, ...syncedIds]),
      activeTargetKey: 'http://sync.local|v1|u1'
    });
    expect(detailed.protectedUnuploadedCount).toBe(1);
    expect(detailed.evictableSyncedCount).toBe(50);

    // Push budget tight (20 KiB): synced PDFs must evict, but unuploaded voice memo MUST survive!
    const extraPdf = new Uint8Array(2048);
    extraPdf.fill(222);
    const extraId = await safeSha256Hex(extraPdf);
    await offlineVaultCache.saveBlob({
      blobId: extraId,
      bytes: extraPdf,
      mime: 'application/pdf',
      filename: 'latest.pdf',
      uploadedTargetKey: 'http://sync.local|v1|u1',
      activeTargetKey: 'http://sync.local|v1|u1',
      maxCacheBytes: 20 * 1024
    });

    expect(await offlineVaultCache.hasBlob(voiceId)).toBe(true);
    expect(await offlineVaultCache.hasBlob(extraId)).toBe(true);
    const pendingMetas = await offlineVaultCache.listUnuploadedBlobMetas('http://sync.local|v1|u1');
    expect(pendingMetas.map((m) => m.blobId)).toEqual([voiceId]);
    expect('bytes' in (pendingMetas[0] ?? {})).toBe(false);
    const voiceMeta = await offlineVaultCache.getBlobMeta(voiceId);
    expect(voiceMeta?.size).toBe(voiceBytes.byteLength);
    expect('bytes' in (voiceMeta ?? {})).toBe(false);
    const statsAfter = await offlineVaultCache.getBlobStats();
    expect(statsAfter.totalBytes).toBeLessThanOrEqual(20 * 1024);
    await offlineVaultCache.clearBlobs();
  });

  it('atomically consumes only pushed clientOpIds so concurrent mid-sync user edits are never wiped', async () => {
    await offlineVaultCache.saveCloudOutbox([]);
    await offlineVaultCache.saveWebDavOutbox([]);
    await offlineVaultCache.saveS3Outbox([]);

    const op1 = makeEnvelope('op-1', 'leaf-1', 'First');
    const op2 = makeEnvelope('op-2', 'leaf-2', 'Second');
    const opMidFlight = makeEnvelope('op-3-concurrent', 'leaf-3', 'Typed While Pushing');

    await offlineVaultCache.appendCloudOutbox([op1, op2]);
    const snapshotBeforePush = await offlineVaultCache.loadCloudOutbox();
    const pushedIds = new Set(snapshotBeforePush.map((o) => o.clientOpId));

    // User saves a card while HTTP push of [op1, op2] is still in flight
    const [, remaining] = await Promise.all([
      offlineVaultCache.appendCloudOutbox([opMidFlight]),
      offlineVaultCache.consumeCloudOutbox(pushedIds)
    ]);

    const finalOutbox = await offlineVaultCache.loadCloudOutbox();
    expect(remaining.map((o) => o.clientOpId)).toEqual(['op-3-concurrent']);
    expect(finalOutbox.map((o) => o.clientOpId)).toEqual(['op-3-concurrent']);

    // Verify WebDAV and S3 atomic consume parity
    await offlineVaultCache.appendWebDavOutbox([op1, opMidFlight]);
    const remDav = await offlineVaultCache.consumeWebDavOutbox(new Set(['op-1']));
    expect(remDav.map((o) => o.clientOpId)).toEqual(['op-3-concurrent']);

    await offlineVaultCache.appendS3Outbox([op2, opMidFlight]);
    const remS3 = await offlineVaultCache.consumeS3Outbox(new Set(['op-2']));
    expect(remS3.map((o) => o.clientOpId)).toEqual(['op-3-concurrent']);

    await offlineVaultCache.saveCloudOutbox([]);
    await offlineVaultCache.saveWebDavOutbox([]);
    await offlineVaultCache.saveS3Outbox([]);
  });

  it('prevents zombie resurrection when late pre-deletion field or Yjs ops arrive in later paginated batches', () => {
    const base = createEmptyCachedVault('target-1');
    const tCreate = '0001700000001000:0001:devA';
    const tLateOfflineEdit = '0001700000005000:0001:devB';
    const tDelete = '0001700000010000:0001:devA';
    const tExplicitRestore = '0001700000020000:0001:devA';

    // Batch 1: entity created and deleted on devA
    const batch1: SequencedOp[] = [
      {
        seq: 1,
        clientOpId: 'c1',
        deviceId: 'devA',
        serverTime: 1000,
        hlc: tCreate,
        entityType: 'leaf',
        entityId: 'leaf-z',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: encodeFieldPayload('title', 'Temporary Note')
      },
      {
        seq: 2,
        clientOpId: 'c2',
        deviceId: 'devA',
        serverTime: 2000,
        hlc: tDelete,
        entityType: 'leaf',
        entityId: 'leaf-z',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: encodeFieldPayload('deletedAtHlc', tDelete)
      },
      {
        seq: 3,
        clientOpId: 'c3',
        deviceId: 'devA',
        serverTime: 2000,
        hlc: tDelete,
        entityType: 'desk',
        entityId: 'desk-z',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: encodeFieldPayload('deletedAtHlc', tDelete)
      }
    ];
    const afterBatch1 = materializeSyncOps(base, batch1);
    expect(afterBatch1.leaves).toHaveLength(0);
    expect(afterBatch1.desks).toHaveLength(0);

    // Batch 2: devB reconnects later and pushes its older T5 tags edit + Yjs update
    const batch2: SequencedOp[] = [
      {
        seq: 4,
        clientOpId: 'c4',
        deviceId: 'devB',
        serverTime: 3000,
        hlc: tLateOfflineEdit,
        entityType: 'leaf',
        entityId: 'leaf-z',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: encodeFieldPayload('tags', ['stale-offline-tag'])
      },
      {
        seq: 5,
        clientOpId: 'c5',
        deviceId: 'devB',
        serverTime: 3001,
        hlc: tLateOfflineEdit,
        entityType: 'leaf',
        entityId: 'leaf-z',
        kind: 'yjs_update',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: buildBase64YjsUpdateFromMarkdown('# Zombie Content That Must Not Resurrect')
      },
      {
        seq: 6,
        clientOpId: 'c6',
        deviceId: 'devB',
        serverTime: 3002,
        hlc: tLateOfflineEdit,
        entityType: 'desk',
        entityId: 'desk-z',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: encodeFieldPayload('title', 'Zombie Desk')
      }
    ];
    const afterBatch2 = materializeSyncOps(afterBatch1, batch2);
    expect(afterBatch2.leaves).toHaveLength(0);
    expect(afterBatch2.desks).toHaveLength(0);
    expect(afterBatch2.yjsByLeaf?.['leaf-z']).toBeUndefined();

    // Batch 3: explicit causal restore (`deletedAtHlc: null` at T20 > T10) cleanly restores
    const afterRestore = materializeSyncOps(afterBatch2, [
      {
        seq: 7,
        clientOpId: 'c7',
        deviceId: 'devA',
        serverTime: 4000,
        hlc: tExplicitRestore,
        entityType: 'leaf',
        entityId: 'leaf-z',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: encodeFieldPayload('deletedAtHlc', null)
      },
      {
        seq: 8,
        clientOpId: 'c8',
        deviceId: 'devA',
        serverTime: 4001,
        hlc: tExplicitRestore,
        entityType: 'leaf',
        entityId: 'leaf-z',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: encodeFieldPayload('title', 'Restored Intentionally')
      }
    ]);
    expect(afterRestore.leaves).toHaveLength(1);
    expect(afterRestore.leaves[0]?.title).toBe('Restored Intentionally');
  });

  it('auto-recovers from server op-log compaction history gaps (cursor < minRetainedSeq)', async () => {
    const requestedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('sinceSeq=120')) {
        return new Response(
          JSON.stringify({
            ops: [],
            latestSeq: 500,
            minRetainedSeq: 300,
            hasMore: false
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          ops: [
            {
              seq: 500,
              clientOpId: 'compacted-1',
              deviceId: 'srv',
              serverTime: 5000,
              hlc: '0001700000050000:0001:srv',
              entityType: 'leaf',
              entityId: 'leaf-500',
              kind: 'field',
              encryptionMode: 'none',
              keyId: null,
              nonce: null,
              payload: encodeFieldPayload('title', 'Compacted Baseline Card')
            }
          ],
          latestSeq: 500,
          minRetainedSeq: 300,
          hasMore: false
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const client = new MobileCloudSyncClient('mob-test', mockFetch);
    const session: CloudSyncSession = {
      serverUrl: 'http://sync.local',
      username: 'alice',
      userId: 'u1',
      vaultId: 'v1',
      deviceId: 'mob-test',
      accessToken: 'tok',
      refreshToken: 'ref',
      syncTargetKey: 'http://sync.local|v1|u1'
    };
    const staleVault = {
      ...createEmptyCachedVault(session.syncTargetKey),
      lastPulledSeq: 120
    };

    const res = await client.pullAllIncremental(session, staleVault);
    expect(requestedUrls).toHaveLength(2);
    expect(requestedUrls[0]).toContain('sinceSeq=120');
    expect(requestedUrls[1]).toContain('sinceSeq=0');
    expect(res.vault.lastPulledSeq).toBe(500);
    expect(res.vault.leaves[0]?.title).toBe('Compacted Baseline Card');
  });

  it('bounds virtual stream mounted rows at 2,000+ cards and caches per-leaf relations incrementally', () => {
    const count = 2050;
    const offsets = new Float64Array(count);
    const heights = new Float64Array(count);
    let y = 0;
    for (let i = 0; i < count; i++) {
      offsets[i] = y;
      heights[i] = 200;
      y += 214;
    }

    const win = computeVirtualWindowRange({
      offsets,
      heights,
      scrollTop: 180_000,
      viewportHeight: 780,
      overscan: VIRTUAL_OVERSCAN_ROWS
    });
    const mountedCount = win.endIdx - win.startIdx + 1;
    expect(mountedCount).toBeLessThanOrEqual(22);
    expect(win.topSpacer).toBeGreaterThan(170_000);
    expect(win.bottomSpacer).toBeGreaterThan(200_000);

    const leaves: Leaf[] = Array.from({ length: 2000 }, (_, i) => ({
      id: `l-${i}`,
      title: `Card ${i}`,
      plainText: `Body ${i}`,
      contentMd: `## Section ${i}\n\nLink to [[Card ${(i + 1) % 2000}]] #topic/sub`,
      tags: ['topic/sub'],
      status: 'note',
      sourceId: null,
      sourcePage: null,
      sourceAnnotationId: null,
      daybookDate: null,
      createdBy: 'user',
      kind: 'note',
      widgetCode: '',
      widgetData: {},
      createdAt: 1000,
      updatedAt: 1000,
      deletedAtHlc: null
    }));

    const cache = new MobileVaultRelationCache();
    const snap1 = cache.sync(leaves);
    expect(snap1.resolveTitle('card 42')?.id).toBe('l-42');
    expect(snap1.getHeadings(leaves[10]!)[0]?.text).toBe('Section 10');

    // Mutate 1 card out of 2,000
    const nextLeaves = [...leaves];
    nextLeaves[10] = {
      ...nextLeaves[10]!,
      contentMd: '## Updated Heading\n\n#fresh/tag',
      updatedAt: 2000
    };
    const snap2 = cache.sync(nextLeaves);
    expect(snap2.getHeadings(nextLeaves[10]!)[0]?.text).toBe('Updated Heading');
    expect(snap2.tagsByLeafId.get('l-10')).toContain('fresh/tag');
  });

  it('recognizes fullwidth Chinese Pinyin IME triggers and enforces role="dialog" across all 12 mobile sheets', () => {
    expect(detectInlineEditorTrigger('参考【【分布式系统', 9)).toMatchObject({
      kind: 'wikilink',
      embed: false,
      query: '分布式系统'
    });
    expect(detectInlineEditorTrigger('嵌入！【【论文精读＃方法', 12)).toMatchObject({
      kind: 'wikilink',
      embed: true,
      query: '论文精读＃方法'
    });
    expect(detectInlineEditorTrigger("文献【＠kleppmann'2019", 18)).toMatchObject({
      kind: 'citation',
      hasLeadingBracket: true,
      query: 'kleppmann2019'
    });
    expect(detectInlineEditorTrigger("记录 ＃研究/一轮'稿", 11)).toMatchObject({
      kind: 'tag',
      query: '研究/一轮稿'
    });

    const componentsDir = path.resolve(__dirname, '../../components');
    const dialogFiles = [
      'WalletDeck.tsx',
      'TearCaptureSheet.tsx',
      'CardEditorSheet.tsx',
      'JournalSheet.tsx',
      'MobileSyncSheet.tsx',
      'DocumentReaderSheet.tsx',
      'SearchSheet.tsx',
      'MarginAsideDrawer.tsx',
      'RefileFolioSheet.tsx',
      'MobileHistorySheet.tsx',
      'ImageLightbox.tsx',
      'MobileAppearancePopover.tsx'
    ];
    for (const file of dialogFiles) {
      const src = fs.readFileSync(path.join(componentsDir, file), 'utf8');
      expect(src, `${file} must declare role="dialog"`).toMatch(/role=\{?[^}]*['"]dialog['"]/);
      expect(src, `${file} must declare aria-modal`).toContain('aria-modal=');
    }
  });
});
