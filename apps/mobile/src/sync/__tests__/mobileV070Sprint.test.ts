import { describe, expect, it, vi } from 'vitest';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { STARTER_CARD_TEMPLATES } from '@cure/core';
import {
  bytesToBase64,
  computeBlobLookupId,
  deriveVaultKeys,
  encryptPayload,
  generateSaltBase64,
  type SequencedOp
} from '@cure/sync-protocol';
import { MobileCloudSyncClient, encodeFieldPayload } from '../cloudSyncEngine';
import {
  buildMobileE2eeConfigWithRotation,
  deriveMobileSessionKeyring,
  extractJwtSubjectUserId
} from '../mobileKeyring';
import {
  MOBILE_YJS_COMPACT_THRESHOLD,
  buildBase64YjsUpdateFromMarkdown,
  compactBase64YjsUpdatesIfNeeded,
  reconcileBase64YjsToMarkdown
} from '../mobileYjsCodec';
import { parseMobilePairingInput } from '../pairingCodec';
import { createEmptyCachedVault, materializeSyncOps } from '../syncMaterializer';
import { computeAnnotationRotationDelta } from '../../components/MobilePdfPageSlot';
import { resolveMobilePdfOutline } from '../../components/MobilePdfOutlineDrawer';
import { registerPendingEditorFlush } from '../../utils/editorLifecycleFlush';
import { safeSha256Hex } from '../../utils/ids';
import {
  buildPdfAnnotationSortKey,
  normalizeAndCoalescePdfRects
} from '../../utils/mobilePdfSelection';
import {
  popTopMobileOverlay,
  registerMobileNestedBackHandler,
  type BackButtonClosableState
} from '../../utils/useAndroidBackButton';
import { computeMobileViewportProfile } from '../../utils/useViewportProfile';

function makeMockBackState(overrides: Partial<BackButtonClosableState> = {}): BackButtonClosableState {
  return {
    lightboxImage: null,
    setLightboxImage: vi.fn(),
    captureOpen: false,
    closeCapture: vi.fn(),
    editingLeafId: null,
    setEditingLeafId: vi.fn(),
    readingLeafId: null,
    setReadingLeafId: vi.fn(),
    syncSettingsOpen: false,
    setSyncSettingsOpen: vi.fn(),
    journalOpen: false,
    setJournalOpen: vi.fn(),
    searchOpen: false,
    setSearchOpen: vi.fn(),
    refilePlacementId: null,
    setRefilePlacementId: vi.fn(),
    asideDrawerPlacementId: null,
    setAsideDrawerPlacementId: vi.fn(),
    walletOpen: false,
    setWalletOpen: vi.fn(),
    viewDepth: 'stream',
    setViewDepth: vi.fn(),
    ...overrides
  };
}

describe('Cure Mobile v0.7.0 Sprint — Native Flush, PDF TOC/Annotations, Keyring, Yjs Compaction & Tablet Profile', () => {
  it('flushes pending <900ms editor drafts before closing CardEditorSheet/JournalSheet and pops nested PDF drawers first', () => {
    const order: string[] = [];
    const unregisterFlush = registerPendingEditorFlush(() => {
      order.push('flush-editor');
    });

    const editState = makeMockBackState({
      editingLeafId: 'leaf-1',
      setEditingLeafId: () => order.push('close-editor')
    });
    expect(popTopMobileOverlay(editState)).toBe(true);
    expect(order).toEqual(['flush-editor', 'close-editor']);
    unregisterFlush();

    // Nested PDF Outline / Annotations drawer pops before closing DocumentReaderSheet
    let nestedOpen = true;
    const unregisterNested = registerMobileNestedBackHandler(() => {
      if (!nestedOpen) return false;
      nestedOpen = false;
      return true;
    });
    const closeReader = vi.fn();
    const readerState = makeMockBackState({
      readingLeafId: 'leaf-pdf',
      closeDocumentReader: closeReader
    });
    expect(popTopMobileOverlay(readerState)).toBe(true);
    expect(nestedOpen).toBe(false);
    expect(closeReader).not.toHaveBeenCalled();

    // Second back press dismisses the reader itself
    expect(popTopMobileOverlay(readerState)).toBe(true);
    expect(closeReader).toHaveBeenCalledTimes(1);
    unregisterNested();
  });

  it('coalesces multi-word PDF line selection rects, resolves recursive PDF outline TOC, and computes rotation deltas', async () => {
    const coalesced = normalizeAndCoalescePdfRects(
      [
        { left: 50, top: 100, width: 80, height: 14 },
        { left: 134, top: 101, width: 120, height: 14 },
        { left: 50, top: 124, width: 200, height: 14 }
      ],
      500,
      1000
    );
    expect(coalesced).toHaveLength(2);
    expect(coalesced[0]).toEqual({ x: 0.1, y: 0.1, width: 0.408, height: 0.015 });
    expect(coalesced[1]).toEqual({ x: 0.1, y: 0.124, width: 0.4, height: 0.014 });
    expect(buildPdfAnnotationSortKey(12, coalesced[0])).toBe('000012:01000:01000');

    expect(computeAnnotationRotationDelta(90, 0)).toBe(90);
    expect(computeAnnotationRotationDelta(0, 90)).toBe(270);
    expect(computeAnnotationRotationDelta(180, 180)).toBe(0);

    const mockPdfDoc = {
      numPages: 42,
      getOutline: async () => [
        {
          title: '1. 引言与研究问题',
          dest: [{ num: 10, gen: 0 }, { name: 'XYZ' }],
          items: [{ title: '1.1 核心假设', dest: 'sec-1-1', items: [] }]
        },
        { title: '2. 实验评估', dest: [15] }
      ],
      getDestination: async (name: string) =>
        name === 'sec-1-1' ? [{ num: 20, gen: 0 }] : null,
      getPageIndex: async (ref: { num: number }) => (ref.num === 10 ? 0 : 4)
    } as unknown as PDFDocumentProxy;

    const toc = await resolveMobilePdfOutline(mockPdfDoc);
    expect(toc).toEqual([
      { id: 'toc-1-1', title: '1. 引言与研究问题', page: 1, depth: 0 },
      { id: 'toc-2-5', title: '1.1 核心假设', page: 5, depth: 1 },
      { id: 'toc-3-16', title: '2. 实验评估', page: 16, depth: 0 }
    ]);
  });

  it('rotates E2EE passphrases with multi-epoch keyring decryption (ops + CAS blobs), handles POST /v1/auth/password, and extracts JWT sub userId', async () => {
    const saltV1 = generateSaltBase64();
    const saltV2 = generateSaltBase64();
    const cfgV1 = await buildMobileE2eeConfigWithRotation({
      enabled: true,
      passphrase: 'old-passphrase-alpha',
      salt: saltV1
    });
    expect(cfgV1?.previousEpochs).toBeUndefined();

    const cfgV2 = await buildMobileE2eeConfigWithRotation(
      { enabled: true, passphrase: 'new-passphrase-bravo', salt: saltV2 },
      cfgV1
    );
    expect(cfgV2?.keyId).not.toBe(cfgV1?.keyId);
    expect(cfgV2?.previousEpochs).toHaveLength(1);
    expect(cfgV2?.previousEpochs?.[0]?.keyId).toBe(cfgV1?.keyId);

    const keyring = await deriveMobileSessionKeyring(cfgV2);
    expect(keyring?.allKeys).toHaveLength(2);

    // Encrypt an op and a blob under epoch V1, then pull & download using rotated session V2!
    const keysV1 = await deriveVaultKeys('old-passphrase-alpha', saltV1);
    const plainOpPayload = encodeFieldPayload('title', '跨代际加密论文卡片');
    const encOpV1 = await encryptPayload(
      keysV1.encKey,
      Uint8Array.from(atob(plainOpPayload), (c) => c.charCodeAt(0))
    );
    const historicalOp: SequencedOp = {
      seq: 7,
      serverTime: Date.now(),
      clientOpId: 'op-epoch-v1',
      hlc: '00001730000000000:0001:desk',
      entityType: 'leaf',
      entityId: 'leaf-rotated',
      kind: 'field',
      encryptionMode: 'e2ee',
      keyId: keysV1.keyId,
      nonce: encOpV1.nonce,
      payload: encOpV1.ciphertext
    };

    const rawPdfBytes = new TextEncoder().encode('%PDF-1.7 historical encrypted attachment');
    const plainBlobSha = await safeSha256Hex(rawPdfBytes);
    const v1LookupId = await computeBlobLookupId(keysV1.macKey, plainBlobSha);
    const encBlob = await encryptPayload(keysV1.encKey, rawPdfBytes);
    const nonceBytes = Uint8Array.from(atob(encBlob.nonce), (c) => c.charCodeAt(0));
    const ctBytes = Uint8Array.from(atob(encBlob.ciphertext), (c) => c.charCodeAt(0));
    const packedV1Blob = new Uint8Array(nonceBytes.length + ctBytes.length);
    packedV1Blob.set(nonceBytes, 0);
    packedV1Blob.set(ctBytes, nonceBytes.length);

    let passwordChangedBody: Record<string, unknown> | null = null;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/pull?')) {
        return new Response(
          JSON.stringify({ ops: [historicalOp], latestSeq: 7, hasMore: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes(`/blobs/${v1LookupId}`)) {
        return new Response(packedV1Blob, {
          status: 200,
          headers: { 'Content-Type': 'application/pdf' }
        });
      }
      if (url.includes('/blobs/')) {
        return new Response('not found under primary key', { status: 404 });
      }
      if (url.endsWith('/v1/auth/password')) {
        passwordChangedBody = JSON.parse(String(init?.body ?? '{}'));
        return new Response(
          JSON.stringify({
            ok: true,
            accessToken: 'rotated-access-jwt',
            refreshToken: 'rotated-refresh-token',
            user: { id: 'usr-uuid-42', username: 'researcher' },
            defaultVaultId: 'vlt-1'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const client = new MobileCloudSyncClient('mob-test', mockFetch);
    const session = {
      serverUrl: 'https://sync.example.com',
      username: 'researcher',
      userId: 'usr-uuid-42',
      vaultId: 'vlt-1',
      deviceId: 'mob-test',
      accessToken: 'initial-jwt',
      refreshToken: 'initial-refresh',
      syncTargetKey: 'https://sync.example.com|vlt-1|usr-uuid-42',
      e2ee: cfgV2
    };

    const pulled = await client.pullAllIncremental(
      session,
      createEmptyCachedVault(session.syncTargetKey)
    );
    expect(pulled.pulledOps).toBe(1);
    expect(pulled.vault.leaves.find((l) => l.id === 'leaf-rotated')?.title).toBe(
      '跨代际加密论文卡片'
    );

    const blobRes = await client.downloadBlobVerified(session, plainBlobSha);
    expect(new TextDecoder().decode(blobRes.bytes)).toBe(
      '%PDF-1.7 historical encrypted attachment'
    );

    const rotatedSession = await client.changePassword(session, 'oldPass123', 'newPass456');
    expect(passwordChangedBody).toEqual({
      currentPassword: 'oldPass123',
      newPassword: 'newPass456'
    });
    expect(rotatedSession.accessToken).toBe('rotated-access-jwt');
    expect(rotatedSession.refreshToken).toBe('rotated-refresh-token');

    // Verify JWT sub extraction and pairing previousEpochs preservation
    const fakePayload = bytesToBase64(
      new TextEncoder().encode(JSON.stringify({ sub: 'usr-real-uuid-99', did: 'dev-1' }))
    )
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    expect(extractJwtSubjectUserId(`eyJhbGciOiJIUzI1NiJ9.${fakePayload}.sig`)).toBe(
      'usr-real-uuid-99'
    );

    const bundleJson = JSON.stringify({
      v: 1,
      profile: {
        kind: 'cure-server',
        serverUrl: 'https://sync.example.com',
        username: 'alice',
        e2ee: {
          enabled: true,
          passphrase: 'new-passphrase-bravo',
          salt: saltV2,
          previousEpochs: [{ passphrase: 'old-passphrase-alpha', salt: saltV1, keyId: keysV1.keyId }]
        }
      }
    });
    const uri = `cure-sync://v1/${bytesToBase64(new TextEncoder().encode(bundleJson))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')}`;
    const parsed = parseMobilePairingInput(uri);
    expect(parsed.ok && parsed.profile === 'cure-server' && parsed.e2ee?.previousEpochs).toHaveLength(1);
  });

  it('auto-compacts >64 yjsByLeaf updates into 1 lossless snapshot preserving tables, math, callouts, and [@citekey]', () => {
    let history: string[] = [];
    for (let i = 1; i <= MOBILE_YJS_COMPACT_THRESHOLD + 5; i++) {
      const md = `## 迭代手稿 ${i}\n\n关键引用 [@vaswani2017, p. ${i}] 与公式 $E = mc^2$。\n\n| 轮次 | 准确率 |\n| --- | --- |\n| ${i} | 98.${i}% |`;
      const delta = buildBase64YjsUpdateFromMarkdown(history, md);
      history.push(delta);
    }
    expect(history.length).toBe(69);

    const compacted = compactBase64YjsUpdatesIfNeeded(history);
    expect(compacted).toHaveLength(1);
    const recovered = reconcileBase64YjsToMarkdown(compacted) ?? '';
    expect(recovered).toContain('迭代手稿 69');
    expect(recovered).toContain('[@vaswani2017, p. 69]');
    expect(recovered).toContain('$E = mc^2$');
    expect(recovered).toContain('98.69%');

    // Also verify materializeSyncOps auto-compacts inbound Yjs streams > 64 chunks
    const ops: SequencedOp[] = history.map((payload, idx) => ({
      seq: idx + 1,
      serverTime: 1700000000000 + idx,
      clientOpId: `yop-${idx}`,
      hlc: `00001700000000000:${String(idx + 1).padStart(4, '0')}:mob`,
      entityType: 'leaf',
      entityId: 'leaf-compacted',
      kind: 'yjs_update',
      encryptionMode: 'none',
      keyId: null,
      nonce: null,
      payload
    }));
    const vault = materializeSyncOps(createEmptyCachedVault('t'), ops);
    expect(vault.yjsByLeaf?.['leaf-compacted']).toHaveLength(1);
    expect(vault.leaves.find((l) => l.id === 'leaf-compacted')?.contentMd).toContain(
      '[@vaswani2017, p. 69]'
    );
  });

  it('computes responsive Tablet/Foldable split & compact landscape profiles and shares @cure/core STARTER_CARD_TEMPLATES', () => {
    expect(computeMobileViewportProfile(390, 844)).toEqual({
      width: 390,
      height: 844,
      isTabletSplit: false,
      isCompactLandscape: false
    });
    expect(computeMobileViewportProfile(844, 360)).toEqual({
      width: 844,
      height: 360,
      isTabletSplit: true,
      isCompactLandscape: true
    });
    expect(computeMobileViewportProfile(1024, 768)).toEqual({
      width: 1024,
      height: 768,
      isTabletSplit: true,
      isCompactLandscape: false
    });
    expect(STARTER_CARD_TEMPLATES.map((t) => t.title)).toEqual([
      '文献精读卡',
      '康奈尔笔记卡',
      '假设与证据卡',
      '实验记录卡'
    ]);
  });
});
