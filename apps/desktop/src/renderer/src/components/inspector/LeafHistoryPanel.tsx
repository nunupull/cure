import { useCallback, useEffect, useState } from 'react';
import { BookmarkPlus, ChevronDown, ChevronRight, History, RotateCcw } from 'lucide-react';
import { toast } from 'sonner';
import type { Leaf } from '@cure/core';
import type {
  LeafRevisionPayload,
  LeafRevisionSource,
  RevisionDiffLinePayload
} from '../../../../shared/ipc';
import { desktopApi } from '../../store/api';
import { useVaultStore } from '../../store/vaultStore';
import { ydocHub } from '../../store/ydocHub';

const SOURCE_META: Record<
  LeafRevisionSource,
  { label: string; bg: string; color: string }
> = {
  'sync-conflict': {
    label: '同步覆盖快照',
    bg: 'var(--accent-seal-soft)',
    color: 'var(--accent-seal)'
  },
  'restore-backup': {
    label: '恢复前备份',
    bg: 'var(--surface-sunken)',
    color: 'var(--accent-indigo)'
  },
  edit: {
    label: '编辑快照',
    bg: 'var(--surface-sunken)',
    color: 'var(--ink-secondary)'
  }
};

export function LeafHistoryPanel({ leaf }: { leaf: Leaf }) {
  const [revisions, setRevisions] = useState<LeafRevisionPayload[]>([]);
  const [loading, setLoading] = useState(false);
  const [expandedRevId, setExpandedRevId] = useState<string | null>(null);
  const [diffLines, setDiffLines] = useState<RevisionDiffLinePayload[]>([]);
  const [diffLoading, setDiffLoading] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [savingSnap, setSavingSnap] = useState(false);

  const loadRevisions = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const list = await desktopApi.listLeafHistory(leaf.id);
      setRevisions(list);
    } catch {
      setRevisions([]);
    } finally {
      setLoading(false);
    }
  }, [leaf.id]);

  useEffect(() => {
    setExpandedRevId(null);
    setDiffLines([]);
    void loadRevisions();
  }, [leaf.id, leaf.updatedAt, loadRevisions]);

  const handleToggleDiff = async (rev: LeafRevisionPayload): Promise<void> => {
    if (expandedRevId === rev.revId) {
      setExpandedRevId(null);
      setDiffLines([]);
      return;
    }
    setExpandedRevId(rev.revId);
    setDiffLoading(true);
    try {
      const lines = await desktopApi.diffLeafHistory({
        oldMd: leaf.contentMd,
        newMd: rev.contentMd
      });
      setDiffLines(lines);
    } catch {
      setDiffLines([]);
    } finally {
      setDiffLoading(false);
    }
  };

  const handleManualSnapshot = async (): Promise<void> => {
    setSavingSnap(true);
    try {
      await desktopApi.recordLeafHistory({
        leafId: leaf.id,
        title: leaf.title,
        contentMd: leaf.contentMd,
        source: 'edit'
      });
      await loadRevisions();
      toast.success('已保存当前卡片快照');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存快照失败');
    } finally {
      setSavingSnap(false);
    }
  };

  const handleRestore = async (rev: LeafRevisionPayload): Promise<void> => {
    if (restoringId) return;
    setRestoringId(rev.revId);
    try {
      const res = await desktopApi.restoreLeafHistory({
        leafId: leaf.id,
        targetRevId: rev.revId
      });
      if (res.yjsUpdateBase64) {
        ydocHub.applyRemoteUpdate(leaf.id, res.yjsUpdateBase64);
      }
      useVaultStore.setState((cur) => {
        const prev = cur.leaves.get(leaf.id);
        if (!prev) return {};
        const nextLeaves = new Map(cur.leaves);
        nextLeaves.set(leaf.id, {
          ...prev,
          title: res.title,
          plainText: res.plainText,
          contentMd: res.contentMd,
          updatedAt: res.updatedAt
        });
        return { leaves: nextLeaves };
      });
      void useVaultStore.getState().refreshOutboxCount();
      await loadRevisions();
      setExpandedRevId(null);
      toast.success('已恢复到此版本（恢复前内容已自动备份）');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '恢复历史版本失败');
    } finally {
      setRestoringId(null);
    }
  };

  const conflictCount = revisions.filter((r) => r.source === 'sync-conflict').length;

  return (
    <section className="mt-4 border-t border-[var(--hairline)] pt-3.5">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="cure-tabular flex items-center gap-1 text-[12px] font-semibold tracking-wider text-ink-muted uppercase">
          <History size={12} />
          <span>版本历史（{revisions.length}）</span>
          {conflictCount > 0 && (
            <span className="rounded-full bg-[var(--accent-seal-soft)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--accent-seal)]">
              冲突 {conflictCount}
            </span>
          )}
        </h3>
        <button
          type="button"
          disabled={savingSnap}
          onClick={() => void handleManualSnapshot()}
          className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2 py-0.5 text-[12px] font-medium text-ink disabled:opacity-50"
        >
          <BookmarkPlus size={11.5} />
          存快照
        </button>
      </div>

      {loading && revisions.length === 0 ? (
        <p className="text-[12px] text-ink-secondary">正在读取历史版本…</p>
      ) : revisions.length === 0 ? (
        <p className="text-[12px] text-ink-secondary">
          编辑或同步覆盖卡片时会自动保留最近 50 个版本，也可点击右上角手动存快照。
        </p>
      ) : (
        <div className="flex max-h-72 flex-col gap-1.5 overflow-y-auto pr-0.5">
          {revisions.map((rev) => {
            const isExpanded = expandedRevId === rev.revId;
            const badge = SOURCE_META[rev.source] ?? SOURCE_META.edit;
            const changedLines = diffLines.filter((l) => l.type !== 'equal');

            return (
              <div
                key={rev.revId}
                className="rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-paper/85"
              >
                <div className="flex items-center justify-between gap-1.5 px-2.5 py-1.5">
                  <button
                    type="button"
                    onClick={() => void handleToggleDiff(rev)}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  >
                    {isExpanded ? (
                      <ChevronDown size={12.5} className="shrink-0 text-ink-muted" />
                    ) : (
                      <ChevronRight size={12.5} className="shrink-0 text-ink-muted" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className="rounded px-1.5 py-0.5 text-[12px] font-medium"
                          style={{ backgroundColor: badge.bg, color: badge.color }}
                        >
                          {badge.label}
                        </span>
                        <span className="cure-tabular text-[12px] text-ink-secondary">
                          {new Date(rev.createdAt).toLocaleString('zh-CN', {
                            month: '2-digit',
                            day: '2-digit',
                            hour: '2-digit',
                            minute: '2-digit',
                            second: '2-digit'
                          })}
                        </span>
                      </div>
                    </div>
                  </button>

                  <button
                    type="button"
                    disabled={restoringId !== null}
                    onClick={() => void handleRestore(rev)}
                    className="cure-wash inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2 py-0.5 text-[12px] font-medium text-[var(--accent-seal)] disabled:opacity-50"
                  >
                    <RotateCcw size={11} />
                    {restoringId === rev.revId ? '恢复中…' : '恢复此版本'}
                  </button>
                </div>

                {isExpanded && (
                  <div className="border-t border-[var(--hairline)] px-2.5 py-2 text-[12px]">
                    {diffLoading ? (
                      <div className="text-ink-secondary">正在计算行级差异…</div>
                    ) : changedLines.length === 0 ? (
                      <div className="text-ink-secondary">该版本正文与当前内容完全一致。</div>
                    ) : (
                      <div className="max-h-44 overflow-auto rounded-[var(--radius-xs)] bg-sunken/75 p-1.5 font-mono text-[12px]">
                        {diffLines.slice(0, 120).map((ln, idx) => {
                          if (ln.type === 'equal') {
                            return (
                              <div key={idx} className="truncate px-1 text-ink-secondary">
                                {'  '}
                                {ln.text || ' '}
                              </div>
                            );
                          }
                          const isAdd = ln.type === 'add';
                          return (
                            <div
                              key={idx}
                              className="px-1 break-all"
                              style={{
                                backgroundColor: isAdd
                                  ? 'var(--sem-success-soft)'
                                  : 'var(--sem-danger-soft)',
                                color: isAdd ? 'var(--sem-success)' : 'var(--sem-danger)'
                              }}
                            >
                              {isAdd ? '+ ' : '- '}
                              {ln.text || ' '}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
