import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { configureMobileServiceWorker } from '../../main';
import { safeSha256Hex } from '../../utils/ids';
import {
  DB_NAME,
  STORE_BLOBS,
  STORE_BLOB_META,
  STORE_KV,
  STORE_REVISIONS,
  resetOfflineVaultDbCache
} from '../offlineVaultBlobStore';
import { offlineVaultCache } from '../offlineVaultCache';

/**
 * Spec-faithful in-memory IndexedDB v1 -> v4 upgrade harness exercising real
 * `onupgradeneeded`, `count()`, `getAllKeys()`, `openCursor()`, and `db.onclose` self-healing.
 */
function createMockIndexedDbHarness(initialVersion: number, seedFn: (stores: Map<string, Map<string, unknown>>) => void) {
  let currentVersion = initialVersion;
  const stores = new Map<string, Map<string, unknown>>();
  const keyPaths = new Map<string, string | null>();
  seedFn(stores);
  if (stores.has(STORE_KV)) keyPaths.set(STORE_KV, null);
  if (stores.has(STORE_BLOBS)) keyPaths.set(STORE_BLOBS, 'blobId');
  if (stores.has(STORE_BLOB_META)) keyPaths.set(STORE_BLOB_META, 'blobId');
  if (stores.has(STORE_REVISIONS)) keyPaths.set(STORE_REVISIONS, 'revId');

  const makeReq = <T>(compute: () => T) => {
    const req: {
      result?: T;
      onsuccess: (() => void) | null;
      onerror: (() => void) | null;
    } = { onsuccess: null, onerror: null };
    queueMicrotask(() => {
      req.result = compute();
      req.onsuccess?.();
    });
    return req;
  };

  const idb: Partial<IDBFactory> = {
    open(_name: string, targetVersion = 1) {
      const openReq: {
        result?: unknown;
        onupgradeneeded: (() => void) | null;
        onsuccess: (() => void) | null;
        onerror: (() => void) | null;
        onblocked: (() => void) | null;
      } = {
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null
      };

      const dbObj = {
        onversionchange: null as (() => void) | null,
        onclose: null as (() => void) | null,
        objectStoreNames: {
          contains: (s: string) => stores.has(s)
        },
        createObjectStore(s: string, opts?: { keyPath?: string }) {
          if (!stores.has(s)) stores.set(s, new Map());
          keyPaths.set(s, opts?.keyPath ?? null);
          return {
            createIndex: () => ({})
          };
        },
        close() {
          dbObj.onclose?.();
        },
        transaction(_names: string | string[], _mode?: string) {
          let pendingOps = 0;
          let completed = false;
          const tx = {
            oncomplete: null as (() => void) | null,
            onerror: null as (() => void) | null,
            objectStore(storeName: string) {
              const map = stores.get(storeName)!;
              const kp = keyPaths.get(storeName) ?? null;
              const wrapReq = <T>(fn: () => T) => {
                pendingOps += 1;
                const r = makeReq(() => {
                  const v = fn();
                  queueMicrotask(() => {
                    pendingOps -= 1;
                    if (pendingOps === 0 && !completed) {
                      completed = true;
                      tx.oncomplete?.();
                    }
                  });
                  return v;
                });
                return r;
              };
              return {
                indexNames: { contains: () => false },
                count: () => wrapReq(() => map.size),
                getAll: () => wrapReq(() => [...map.values()]),
                getAllKeys: () => wrapReq(() => [...map.keys()]),
                get: (k: string) => wrapReq(() => map.get(String(k))),
                put: (val: Record<string, unknown>, explicitKey?: string) =>
                  wrapReq(() => {
                    const k = kp ? String(val[kp]) : String(explicitKey);
                    map.set(k, val);
                    return k;
                  }),
                delete: (k: string) =>
                  wrapReq(() => {
                    map.delete(String(k));
                  }),
                clear: () =>
                  wrapReq(() => {
                    map.clear();
                  }),
                openCursor: () => {
                  pendingOps += 1;
                  const entries = [...map.entries()];
                  let idx = 0;
                  const cursorReq: {
                    result?: unknown;
                    onsuccess: (() => void) | null;
                  } = { onsuccess: null };
                  const step = () => {
                    queueMicrotask(() => {
                      if (idx >= entries.length) {
                        cursorReq.result = null;
                        cursorReq.onsuccess?.();
                        pendingOps -= 1;
                        if (pendingOps === 0 && !completed) {
                          completed = true;
                          tx.oncomplete?.();
                        }
                        return;
                      }
                      const [pk, value] = entries[idx]!;
                      cursorReq.result = {
                        primaryKey: pk,
                        value,
                        continue() {
                          idx += 1;
                          step();
                        }
                      };
                      cursorReq.onsuccess?.();
                    });
                  };
                  step();
                  return cursorReq;
                }
              };
            }
          };
          queueMicrotask(() => {
            if (pendingOps === 0 && !completed) {
              completed = true;
              tx.oncomplete?.();
            }
          });
          return tx;
        }
      };

      queueMicrotask(() => {
        openReq.result = dbObj;
        if (targetVersion > currentVersion) {
          currentVersion = targetVersion;
          openReq.onupgradeneeded?.();
        }
        openReq.onsuccess?.();
      });
      return openReq as unknown as IDBOpenDBRequest;
    }
  };

  return { idb: idb as IDBFactory, stores, getVersion: () => currentVersion };
}

describe('Cure Mobile v1.0.0 GA Readiness Suite', () => {
  it('migrates historical IDB v1/v2/v3 STORE_BLOBS (including partial backfills & legacy undefined uploadedTargets) into v4 STORE_BLOB_META cleanly', async () => {
    const prevIdb = globalThis.indexedDB;
    try {
      const legacyPdf1 = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]);
      const legacyPdf2 = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x32]);
      const unuploadedMemo = new Uint8Array([0x4f, 0x67, 0x67, 0x53]);
      const id1 = await safeSha256Hex(legacyPdf1);
      const id2 = await safeSha256Hex(legacyPdf2);
      const idMemo = await safeSha256Hex(unuploadedMemo);

      // Simulate upgrading from historical IDB v2 where:
      // - `id1` was saved in v0.4.0 without `uploadedTargets`
      // - `id2` was saved in v0.4.0 without `uploadedTargets` (and simulate partial pre-existing meta for id1 only!)
      // - `idMemo` was saved offline with `uploadedTargets: []`, `protectUntilUploaded: true`
      const harness = createMockIndexedDbHarness(2, (stores) => {
        const kv = new Map<string, unknown>();
        const blobs = new Map<string, unknown>();
        const partialMeta = new Map<string, unknown>();
        blobs.set(id1, {
          blobId: id1,
          mime: 'application/pdf',
          size: legacyPdf1.byteLength,
          bytes: legacyPdf1,
          sha256: id1,
          cachedAt: 1000,
          lastAccessedAt: 1000
        });
        blobs.set(id2, {
          blobId: id2,
          mime: 'application/pdf',
          size: legacyPdf2.byteLength,
          bytes: legacyPdf2,
          sha256: id2,
          cachedAt: 2000,
          lastAccessedAt: 2000
        });
        blobs.set(idMemo, {
          blobId: idMemo,
          mime: 'audio/ogg',
          size: unuploadedMemo.byteLength,
          bytes: unuploadedMemo,
          sha256: idMemo,
          uploadedTargets: [],
          protectUntilUploaded: true,
          cachedAt: 3000,
          lastAccessedAt: 3000
        });
        // Simulate interrupted prior backfill where only 1 of 3 metas existed
        partialMeta.set(id1, {
          blobId: id1,
          mime: 'application/pdf',
          size: legacyPdf1.byteLength,
          sha256: id1,
          uploadedTargets: ['legacy-cached'],
          cachedAt: 1000,
          lastAccessedAt: 1000
        });
        stores.set(STORE_KV, kv);
        stores.set(STORE_BLOBS, blobs);
        stores.set(STORE_BLOB_META, partialMeta);
      });

      globalThis.indexedDB = harness.idb;
      resetOfflineVaultDbCache();

      const stats = await offlineVaultCache.getBlobStats();
      expect(harness.getVersion()).toBe(4);
      expect(stats.count).toBe(3);
      expect(harness.stores.get(STORE_BLOB_META)?.size).toBe(3);
      expect(harness.stores.get(STORE_REVISIONS)).toBeDefined();

      // Legacy v0.4 PDFs without uploadedTargets must be prunable (not locked as protected unuploaded),
      // while the genuinely unuploaded local memo MUST remain protected!
      const detailed = await offlineVaultCache.getDetailedBlobStats({
        referencedBlobIds: new Set([id1]),
        activeTargetKey: 'https://sync.example|v1|u1'
      });
      expect(detailed.protectedUnuploadedCount).toBe(1);
      expect(detailed.evictableSyncedCount).toBe(2);
      expect(detailed.evictableOrphanCount).toBe(1);

      const pruned = await offlineVaultCache.pruneBlobs({
        referencedBlobIds: new Set([id1]),
        activeTargetKey: 'https://sync.example|v1|u1',
        mode: 'orphans-only'
      });
      expect(pruned.evictedCount).toBe(1);
      expect(await offlineVaultCache.hasBlob(id2)).toBe(false);
      expect(await offlineVaultCache.hasBlob(id1)).toBe(true);
      expect(await offlineVaultCache.hasBlob(idMemo)).toBe(true);
    } finally {
      globalThis.indexedDB = prevIdb;
      resetOfflineVaultDbCache();
    }
  });

  it('bypasses Service Worker registration and purges legacy caches inside native Capacitor APK while registering ./sw.js on PWA', async () => {
    let unregistered = 0;
    const deletedCaches: string[] = [];
    let registeredUrl = '';

    const nativeRes = await configureMobileServiceWorker({
      isNative: true,
      swContainer: {
        register: async (u) => {
          registeredUrl = String(u);
          return {} as ServiceWorkerRegistration;
        },
        getRegistrations: async () => [
          {
            unregister: async () => {
              unregistered += 1;
              return true;
            }
          } as unknown as ServiceWorkerRegistration
        ]
      },
      cacheStorage: {
        keys: async () => ['cure-mobile-shell-v2', 'other-cache'],
        delete: async (k) => {
          deletedCaches.push(k);
          return true;
        }
      }
    });
    expect(nativeRes).toBe('skipped-native-purged');
    expect(unregistered).toBe(1);
    expect(deletedCaches).toEqual(['cure-mobile-shell-v2']);
    expect(registeredUrl).toBe('');

    const pwaRes = await configureMobileServiceWorker({
      isNative: false,
      protocol: 'https:',
      hostname: 'nunupull.github.io',
      swContainer: {
        register: async (u) => {
          registeredUrl = String(u);
          return {} as ServiceWorkerRegistration;
        },
        getRegistrations: async () => []
      },
      cacheStorage: null
    });
    expect(pwaRes).toBe('registered-pwa');
    expect(registeredUrl).toBe('./sw.js');
  });

  it('verifies Android 8-15 adaptive icon resource hygiene, v1.0.1 Gradle version, relative PWA scope, and mobile CSP', () => {
    const mobileRoot = path.resolve(__dirname, '../../..');
    const resRoot = path.join(mobileRoot, 'android/app/src/main/res');

    // Stale drawable-v24 override must NOT exist
    expect(
      fs.existsSync(path.join(resRoot, 'drawable-v24/ic_launcher_foreground.xml'))
    ).toBe(false);
    const fgXml = fs.readFileSync(path.join(resRoot, 'drawable/ic_launcher_foreground.xml'), 'utf8');
    expect(fgXml).toContain('#D9483B');
    expect(fgXml).toContain('#F59E0B');

    const bgValuesXml = fs.readFileSync(
      path.join(resRoot, 'values/ic_launcher_background.xml'),
      'utf8'
    );
    expect(bgValuesXml).toContain('#F8F5EF');

    const gradle = fs.readFileSync(path.join(mobileRoot, 'android/app/build.gradle'), 'utf8');
    expect(gradle).toContain('versionCode 11');
    expect(gradle).toContain('versionName "1.0.1"');

    const indexHtml = fs.readFileSync(path.join(mobileRoot, 'index.html'), 'utf8');
    expect(indexHtml).toContain('http-equiv="Content-Security-Policy"');
    expect(indexHtml).toContain('href="./manifest.webmanifest"');
    expect(indexHtml).toContain('src="./bootstrap-appearance.js"');

    const manifest = JSON.parse(
      fs.readFileSync(path.join(mobileRoot, 'public/manifest.webmanifest'), 'utf8')
    ) as { start_url: string; background_color: string; icons: Array<{ src: string }> };
    expect(manifest.start_url).toBe('./');
    expect(manifest.background_color).toBe('#F8F5EF');
    expect(manifest.icons[0]?.src).toBe('./icon.svg');

    const swJs = fs.readFileSync(path.join(mobileRoot, 'public/sw.js'), 'utf8');
    expect(swJs).toContain('cure-mobile-shell-v1.0.1');
    expect(swJs).toContain('self.registration.scope');
    expect(DB_NAME).toBe('cure_mobile_vault_v1');
  });
});
