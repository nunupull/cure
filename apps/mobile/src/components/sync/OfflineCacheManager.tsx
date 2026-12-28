import { useCallback, useEffect, useMemo, useState } from 'react';
import { Download, HardDrive, ShieldCheck, Trash2 } from 'lucide-react';
import { formatFileSize } from '@cure/core';
import { collectVaultReferencedBlobs } from '../../sync/cloudSyncEngine';
import {
  offlineVaultCache,
  type DetailedOfflineBlobCacheStats
} from '../../sync/offlineVaultCache';
import { useMobileStore } from '../../store/mobileStore';
import { haptic } from '../../utils/haptic';

export function OfflineCacheManager({
  activeTargetKey
}: {
  activeTargetKey?: string | null;
}) {
  const leaves = useMobileStore((s) => s.leaves);
  const sources = useMobileStore((s) => s.sources);
  const annotations = useMobileStore((s) => s.annotations);
  const blobs = useMobileStore((s) => s.blobs);
  const offlineBlobStats = useMobileStore((s) => s.offlineBlobStats);
  const cacheAllVaultBlobsOffline = useMobileStore((s) => s.cacheAllVaultBlobsOffline);
  const refreshOfflineBlobStats = useMobileStore((s) => s.refreshOfflineBlobStats);
  const showBanner = useMobileStore((s) => s.showBanner);

  const [details, setDetails] = useState<DetailedOfflineBlobCacheStats | null>(null);
  const [caching, setCaching] = useState(false);
  const [pruning, setPruning] = useState(false);

  const referencedIds = useMemo(() => {
    const map = collectVaultReferencedBlobs({ leaves, sources, annotations, blobs });
    return new Set(map.keys());
  }, [leaves, sources, annotations, blobs]);

  const reloadDetails = useCallback(async () => {
    const next = await offlineVaultCache.getDetailedBlobStats({
      referencedBlobIds: referencedIds,
      activeTargetKey
    });
    setDetails(next);
  }, [referencedIds, activeTargetKey]);

  useEffect(() => {
    void reloadDetails();
  }, [reloadDetails, offlineBlobStats.count, offlineBlobStats.totalBytes]);

  const handleCacheAll = async () => {
    setCaching(true);
    haptic(8);
    try {
      const res = await cacheAllVaultBlobsOffline();
      await reloadDetails();
      showBanner({
        message:
          res.failed > 0
            ? `已离线缓存 ${res.cached} 个附件，${res.failed} 个待重试`
            : `已校验缓存 ${res.cached} 个 PDF、图片与语音附件`
      });
    } finally {
      setCaching(false);
    }
  };

  const handlePrune = async (mode: 'orphans-only' | 'all-synced') => {
    setPruning(true);
    haptic(10);
    try {
      const res = await offlineVaultCache.pruneBlobs({
        referencedBlobIds: referencedIds,
        activeTargetKey,
        mode
      });
      await refreshOfflineBlobStats();
      await reloadDetails();
      showBanner({
        message:
          res.evictedCount > 0
            ? `已释放 ${formatFileSize(res.freedBytes)} 缓存（${res.protectedUnuploadedCount} 个待上传附件已受保护）`
            : '当前没有可清理的已同步缓存'
      });
    } finally {
      setPruning(false);
    }
  };

  const totalBytes = details?.totalBytes ?? offlineBlobStats.totalBytes;
  const totalCount = details?.totalCount ?? offlineBlobStats.count;

  return (
    <div
      style={{ backgroundColor: 'var(--surface-paper)' }}
      className="space-y-2.5 rounded-[16px] border border-[var(--hairline)] p-3.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[13.5px] font-semibold text-ink">
          <HardDrive size={14.5} style={{ color: 'var(--accent-seal)' }} />
          <span>离线附件存储管理</span>
        </div>
        <span className="cure-tabular text-[12.5px] font-semibold text-ink-secondary">
          {totalCount} 个 · {formatFileSize(totalBytes)}
        </span>
      </div>

      {details && details.totalCount > 0 && (
        <div className="cure-tabular flex flex-wrap gap-x-3 gap-y-1 text-[12px] text-ink-muted">
          {details.pdfBytes > 0 && <span>PDF {formatFileSize(details.pdfBytes)}</span>}
          {details.imageBytes > 0 && <span>图片 {formatFileSize(details.imageBytes)}</span>}
          {details.audioBytes > 0 && <span>语音 {formatFileSize(details.audioBytes)}</span>}
          {details.otherBytes > 0 && <span>其他 {formatFileSize(details.otherBytes)}</span>}
        </div>
      )}

      {details && details.protectedUnuploadedCount > 0 && (
        <div
          className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] font-medium"
          style={{
            backgroundColor: 'var(--accent-indigo-soft)',
            color: 'var(--accent-indigo)'
          }}
        >
          <ShieldCheck size={12.5} />
          <span className="cure-tabular">
            {details.protectedUnuploadedCount} 个本地未上传附件已锁定保护
          </span>
        </div>
      )}

      <div className="grid grid-cols-2 gap-2 pt-0.5">
        <button
          type="button"
          disabled={caching}
          onClick={() => void handleCacheAll()}
          className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-[12px] border border-[var(--hairline-strong)] bg-sunken/70 px-2.5 text-[12.5px] font-medium text-ink active:bg-sunken disabled:opacity-45"
        >
          <Download size={13.5} />
          <span>{caching ? '缓存中…' : '离线缓存全部'}</span>
        </button>

        <button
          type="button"
          disabled={pruning || !details || details.evictableSyncedCount === 0}
          onClick={() =>
            void handlePrune(
              details && details.evictableOrphanCount > 0 ? 'orphans-only' : 'all-synced'
            )
          }
          className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-[12px] border border-[var(--hairline-strong)] bg-sunken/70 px-2.5 text-[12.5px] font-medium text-ink-secondary active:bg-sunken disabled:opacity-40"
        >
          <Trash2 size={13.5} />
          <span>
            {pruning
              ? '清理中…'
              : details && details.evictableOrphanCount > 0
                ? `清理无引用 (${details.evictableOrphanCount})`
                : '释放已同步缓存'}
          </span>
        </button>
      </div>
    </div>
  );
}
