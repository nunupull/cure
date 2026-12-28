import { useEffect, useState } from 'react';
import { offlineVaultCache } from '../sync/offlineVaultCache';
import { useMobileStore } from '../store/mobileStore';

/**
 * Resolves a local `blob:` Object URL from IndexedDB `offlineVaultCache` when
 * an image or media attachment is cached offline, and opportunistically downloads
 * & SHA-256-verifies uncached blobs in the background when connected.
 */
export function useOfflineBlobUrl(
  blobId: string,
  meta?: { mime?: string; filename?: string; enabled?: boolean }
): string | null {
  const ensureBlobCachedOffline = useMobileStore((s) => s.ensureBlobCachedOffline);
  const connectionMode = useMobileStore((s) => s.connectionMode);
  const [objectUrl, setObjectUrl] = useState<string | null>(null);

  useEffect(() => {
    const cleanId = blobId.trim().toLowerCase();
    if (!cleanId || meta?.enabled === false) {
      setObjectUrl(null);
      return;
    }
    let cancelled = false;
    let revocableUrl: string | null = null;

    (async () => {
      try {
        const local = await offlineVaultCache.getBlob(cleanId);
        if (local && !cancelled) {
          const copy = new Uint8Array(local.bytes.byteLength);
          copy.set(local.bytes);
          revocableUrl = URL.createObjectURL(
            new Blob([copy], { type: meta?.mime || local.mime })
          );
          setObjectUrl(revocableUrl);
          return;
        }
        if (
          connectionMode === 'lan' ||
          connectionMode === 'cloud' ||
          connectionMode === 'webdav' ||
          connectionMode === 's3'
        ) {
          const fetched = await ensureBlobCachedOffline(cleanId, meta);
          if (fetched && !cancelled) {
            const copy = new Uint8Array(fetched.bytes.byteLength);
            copy.set(fetched.bytes);
            revocableUrl = URL.createObjectURL(
              new Blob([copy], { type: meta?.mime || fetched.mime })
            );
            setObjectUrl(revocableUrl);
          }
        }
      } catch {
        // fallback to streaming URL when online
      }
    })();

    return () => {
      cancelled = true;
      if (revocableUrl) {
        URL.revokeObjectURL(revocableUrl);
      }
    };
  }, [blobId, connectionMode, meta?.enabled, meta?.mime, meta?.filename, ensureBlobCachedOffline]);

  return objectUrl;
}
