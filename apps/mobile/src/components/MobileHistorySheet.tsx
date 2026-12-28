import { useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { AlertTriangle, Clock, History, RotateCcw, X } from 'lucide-react';
import { diffRevisionLines } from '@cure/core';
import {
  offlineVaultCache,
  type MobileLeafRevisionRecord,
  type MobileLeafRevisionSource
} from '../sync/offlineVaultCache';
import { useMobileStore } from '../store/mobileStore';
import { getOrCreateDeviceId } from '../store/mobileTransport';
import { haptic } from '../utils/haptic';

const SOURCE_META: Record<
  MobileLeafRevisionSource,
  { label: string; bg: string; fg: string }
> = {
  edit: {
    label: '编辑快照',
    bg: 'var(--surface-sunken)',
    fg: 'var(--ink-secondary)'
  },
  'sync-conflict': {
    label: '同步冲突备份',
    bg: 'var(--sem-warning-soft)',
    fg: 'var(--sem-warning)'
  },
  'restore-backup': {
    label: '回滚前备份',
    bg: 'var(--accent-indigo-soft)',
    fg: 'var(--accent-indigo)'
  }
};

function formatRevisionTime(ts: number): string {
  try {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return '';
  }
}

export function MobileHistorySheet() {
  const historyLeafId = useMobileStore((s) => s.historyLeafId);
  const setHistoryLeafId = useMobileStore((s) => s.setHistoryLeafId);
  const leaves = useMobileStore((s) => s.leaves);
  const updateLeaf = useMobileStore((s) => s.updateLeaf);
  const showBanner = useMobileStore((s) => s.showBanner);

  const leaf = historyLeafId ? leaves.find((l) => l.id === historyLeafId) ?? null : null;
  const [revisions, setRevisions] = useState<MobileLeafRevisionRecord[]>([]);
  const [selectedRevId, setSelectedRevId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'diff' | 'full'>('diff');
  const [restoring, setRestoring] = useState(false);

  useEffect(() => {
    if (!historyLeafId) {
      setRevisions([]);
      setSelectedRevId(null);
      return;
    }
    let cancelled = false;
    void offlineVaultCache.listRevisions(historyLeafId, 'desc').then((list) => {
      if (cancelled) return;
      setRevisions(list);
      const conflictFirst = list.find((r) => r.source === 'sync-conflict');
      setSelectedRevId((conflictFirst ?? list[0])?.revId ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, [historyLeafId, leaf?.contentMd]);

  const selectedRev = useMemo(
    () => revisions.find((r) => r.revId === selectedRevId) ?? revisions[0] ?? null,
    [revisions, selectedRevId]
  );

  const diffLines = useMemo(() => {
    if (!selectedRev || !leaf) return [];
    return diffRevisionLines(leaf.contentMd, selectedRev.contentMd);
  }, [selectedRev, leaf]);

  const hasChangesFromCurrent = useMemo(
    () => diffLines.some((l) => l.type !== 'equal'),
    [diffLines]
  );

  const handleRestore = async (): Promise<void> => {
    if (!leaf || !selectedRev || restoring) return;
    setRestoring(true);
    haptic(12);
    try {
      await offlineVaultCache.recordRevision({
        leafId: leaf.id,
        title: leaf.title,
        contentMd: leaf.contentMd,
        source: 'restore-backup',
        deviceId: getOrCreateDeviceId()
      });
      await updateLeaf(leaf.id, selectedRev.contentMd);
      showBanner({ message: '已恢复至所选历史版本（原内容已自动留存备份）' });
      setHistoryLeafId(null);
    } finally {
      setRestoring(false);
    }
  };

  return (
    <AnimatePresence>
      {leaf && (
        <motion.div
          role="dialog"
          aria-modal="true"
          aria-label={`历史版本 · ${leaf.title || '未命名卡片'}`}
          initial={{ y: '100%' }}
          animate={{ y: 0 }}
          exit={{ y: '100%' }}
          transition={{ type: 'spring', stiffness: 360, damping: 34 }}
          style={{ backgroundColor: 'var(--surface-paper)' }}
          className="cure-safe-top cure-safe-bottom fixed inset-0 z-50 flex flex-col"
        >
          {/* Header */}
          <div className="flex shrink-0 items-center justify-between border-b border-[var(--hairline)] px-4 py-3">
            <div className="flex min-w-0 items-center gap-2">
              <History size={17} style={{ color: 'var(--accent-seal)' }} className="shrink-0" />
              <div className="min-w-0">
                <div className="truncate text-[14.5px] font-semibold text-ink">
                  历史版本 · {leaf.title || '未命名卡片'}
                </div>
                <div className="cure-tabular text-[12px] text-ink-muted">
                  已保存 {revisions.length} 个本地快照
                </div>
              </div>
            </div>
            <button
              type="button"
              aria-label="关闭历史版本"
              onClick={() => setHistoryLeafId(null)}
              className="flex h-11 w-11 items-center justify-center rounded-full bg-sunken text-ink-secondary"
            >
              <X size={17} />
            </button>
          </div>

          {revisions.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
              <Clock size={22} className="text-ink-faint" />
              <div className="text-[14.5px] font-medium text-ink-secondary">
                这张卡片还没有历史修改记录
              </div>
              <div className="text-[13px] text-ink-muted">
                编辑卡片内容或多端同步发生分歧时，会自动在此保留快照
              </div>
            </div>
          ) : (
            <>
              {/* Horizontal Revision Timeline Selector */}
              <div
                style={{ backgroundColor: 'var(--surface-shell)' }}
                className="cure-no-scrollbar flex shrink-0 gap-2 overflow-x-auto border-b border-[var(--hairline)] px-4 py-2.5"
              >
                {revisions.map((rev) => {
                  const active = rev.revId === selectedRev?.revId;
                  const meta = SOURCE_META[rev.source] ?? SOURCE_META.edit;
                  return (
                    <button
                      key={rev.revId}
                      type="button"
                      onClick={() => {
                        haptic(6);
                        setSelectedRevId(rev.revId);
                      }}
                      className="flex min-h-[52px] shrink-0 flex-col items-start justify-center rounded-[12px] px-3 py-1.5 text-left ring-1 transition-colors"
                      style={{
                        backgroundColor: active ? 'var(--surface-paper)' : 'var(--surface-sunken)',
                        borderColor: active ? 'var(--accent-seal)' : 'var(--hairline)',
                        boxShadow: active ? '0 0 0 1.5px var(--accent-seal)' : undefined
                      }}
                    >
                      <div className="flex items-center gap-1.5">
                        {rev.source === 'sync-conflict' && (
                          <AlertTriangle size={12} style={{ color: 'var(--sem-warning)' }} />
                        )}
                        <span
                          className="rounded-full px-2 py-0.5 text-[12px] font-semibold"
                          style={{ backgroundColor: meta.bg, color: meta.fg }}
                        >
                          {meta.label}
                        </span>
                      </div>
                      <span className="cure-tabular mt-1 text-[12px] text-ink-muted">
                        {formatRevisionTime(rev.createdAt)}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Diff / Full Content Switcher */}
              <div className="flex shrink-0 items-center justify-between border-b border-[var(--hairline)] px-4 py-2">
                <span className="text-[12.5px] font-medium text-ink-secondary">
                  {viewMode === 'diff' ? '与当前卡片差异（+ 将恢复 / - 当前多出）' : '该版本完整原文'}
                </span>
                <div className="flex rounded-full bg-sunken p-0.5 ring-1 ring-[var(--hairline)]">
                  <button
                    type="button"
                    aria-pressed={viewMode === 'diff'}
                    onClick={() => setViewMode('diff')}
                    className="min-h-[44px] rounded-full px-3.5 text-[12px] font-medium"
                    style={{
                      backgroundColor: viewMode === 'diff' ? 'var(--surface-paper)' : 'transparent',
                      color: viewMode === 'diff' ? 'var(--ink-primary)' : 'var(--ink-muted)'
                    }}
                  >
                    差异对比
                  </button>
                  <button
                    type="button"
                    aria-pressed={viewMode === 'full'}
                    onClick={() => setViewMode('full')}
                    className="min-h-[44px] rounded-full px-3.5 text-[12px] font-medium"
                    style={{
                      backgroundColor: viewMode === 'full' ? 'var(--surface-paper)' : 'transparent',
                      color: viewMode === 'full' ? 'var(--ink-primary)' : 'var(--ink-muted)'
                    }}
                  >
                    快照全文
                  </button>
                </div>
              </div>

              {/* Diff / Markdown Preview Body */}
              <div className="cure-no-scrollbar flex-1 overflow-y-auto px-4 py-3 text-[13.5px] leading-relaxed">
                {viewMode === 'full' ? (
                  <pre className="whitespace-pre-wrap break-words font-sans text-[14px] text-ink">
                    {selectedRev?.contentMd || ''}
                  </pre>
                ) : !hasChangesFromCurrent ? (
                  <div className="py-10 text-center font-sans text-[13.5px] text-ink-muted">
                    此快照与当前卡片内容一致
                  </div>
                ) : (
                  <div className="space-y-0.5">
                    {diffLines.map((line, idx) => (
                      <div
                        key={idx}
                        className="flex gap-2 rounded-[6px] px-2 py-0.5 whitespace-pre-wrap break-words"
                        style={{
                          backgroundColor:
                            line.type === 'add'
                              ? 'var(--sem-success-soft)'
                              : line.type === 'remove'
                                ? 'var(--accent-seal-soft)'
                                : 'transparent',
                          color:
                            line.type === 'add'
                              ? 'var(--sem-success)'
                              : line.type === 'remove'
                                ? 'var(--accent-seal)'
                                : 'var(--ink-secondary)'
                        }}
                      >
                        <span className="cure-tabular w-4 shrink-0 select-none font-bold">
                          {line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' '}
                        </span>
                        <span className="min-w-0 flex-1">{line.text || ' '}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Non-destructive Restore Action Footer */}
              <div
                style={{ backgroundColor: 'var(--surface-elevated)' }}
                className="shrink-0 border-t border-[var(--hairline)] px-4 py-3"
              >
                <button
                  type="button"
                  disabled={!selectedRev || !hasChangesFromCurrent || restoring}
                  onClick={() => void handleRestore()}
                  className="inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-[14px] bg-[var(--accent-seal)] px-4 text-[14px] font-semibold text-[var(--ink-on-seal)] active:scale-[0.99] disabled:opacity-40"
                >
                  <RotateCcw size={16} />
                  <span>{restoring ? '正在恢复…' : '恢复此版本'}</span>
                </button>
              </div>
            </>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
