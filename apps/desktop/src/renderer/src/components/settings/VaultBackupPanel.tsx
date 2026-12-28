import { useEffect, useState } from 'react';
import { ArchiveRestore, Clock, Lock, RefreshCw, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { formatFileSize } from '@cure/core';
import type { AutoBackupStatusPayload, RestoreVaultBackupResult } from '../../../../shared/ipc';
import { desktopApi } from '../../store/api';
import { syncController } from '../../store/syncClient';
import { useVaultStore } from '../../store/vaultStore';

export interface VaultBackupPanelProps {
  open: boolean;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onCloseModal: () => void;
}

export function VaultBackupPanel({ open, busy, setBusy, onCloseModal }: VaultBackupPanelProps) {
  const [encryptExport, setEncryptExport] = useState(false);
  const [exportPassphrase, setExportPassphrase] = useState('');
  const [pendingRestoreName, setPendingRestoreName] = useState<string | null>(null);
  const [restorePassphrase, setRestorePassphrase] = useState('');
  const [autoStatus, setAutoStatus] = useState<AutoBackupStatusPayload | null>(null);
  const [autoBusy, setAutoBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setPendingRestoreName(null);
    setRestorePassphrase('');
    void desktopApi.getAutoBackupStatus().then(setAutoStatus).catch(() => {});
  }, [open]);

  const finishRestoredVault = async (res: RestoreVaultBackupResult): Promise<void> => {
    syncController.resetLocalSyncRuntime();
    await useVaultStore.getState().bootstrap({ fullReset: true });
    setPendingRestoreName(null);
    setRestorePassphrase('');
    onCloseModal();
    const c = res.counts;
    toast.success(
      `已恢复本地文库（${c?.desks ?? 0} 个白板、${c?.leaves ?? 0} 张卡片、${c?.blobs ?? 0} 份附件均已通过完整性校验）`
    );
  };

  const handleExportFullBackup = async (): Promise<void> => {
    if (encryptExport && exportPassphrase.length < 8) {
      toast.error('备份加密口令至少需要 8 个字符');
      return;
    }
    setBusy(true);
    try {
      const res = await desktopApi.exportVaultBackup(
        encryptExport ? { passphrase: exportPassphrase } : undefined
      );
      if (!res.saved) return;
      const c = res.counts;
      const sizeText = typeof res.archiveBytes === 'number' ? ` · ${formatFileSize(res.archiveBytes)}` : '';
      const encLabel = res.encrypted ? '加密整库备份' : '整库备份';
      if (c && c.missingRemoteBlobs > 0) {
        toast.warning(
          `已导出${encLabel}（${c.leaves} 张卡片、${c.blobs} 份附件${sizeText}；另有 ${c.missingRemoteBlobs} 份云端未下载附件未包含）`
        );
      } else {
        toast.success(
          `已导出${encLabel}（${c?.desks ?? 0} 个白板、${c?.leaves ?? 0} 张卡片、${c?.blobs ?? 0} 份附件${sizeText}）`
        );
      }
      if (encryptExport) setExportPassphrase('');
    } catch (err) {
      toast.error(`导出备份失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handlePickRestore = async (): Promise<void> => {
    setBusy(true);
    try {
      const res = await desktopApi.pickAndRestoreVaultBackup();
      if (res.needsPassphrase) {
        setPendingRestoreName(res.archiveName ?? '加密备份归档');
        setRestorePassphrase('');
        return;
      }
      if (!res.restored) return;
      await finishRestoredVault(res);
    } catch (err) {
      toast.error(`恢复备份失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmEncryptedRestore = async (): Promise<void> => {
    if (!restorePassphrase) {
      toast.error('请输入备份解密口令');
      return;
    }
    setBusy(true);
    try {
      const res = await desktopApi.pickAndRestoreVaultBackup({
        passphrase: restorePassphrase,
        usePendingArchive: true
      });
      if (!res.restored) {
        if (!res.needsPassphrase) {
          setPendingRestoreName(null);
          setRestorePassphrase('');
        }
        return;
      }
      await finishRestoredVault(res);
    } catch (err) {
      toast.error(`解密恢复失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleToggleAutoBackup = async (enabled: boolean): Promise<void> => {
    setAutoBusy(true);
    try {
      const next = await desktopApi.setAutoBackupEnabled({
        enabled,
        keepLast: autoStatus?.keepLast ?? 7
      });
      setAutoStatus(next);
      toast.success(
        enabled
          ? `已开启自动每日备份（保留最近 ${next.keepLast} 份）`
          : '已关闭自动每日备份'
      );
    } catch (err) {
      toast.error(`更新自动备份设置失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setAutoBusy(false);
    }
  };

  const handleRunAutoBackupNow = async (): Promise<void> => {
    setAutoBusy(true);
    try {
      const next = await desktopApi.runAutoBackupNow();
      setAutoStatus(next);
      toast.success(
        `已完成今日自动备份（共保留 ${next.backupsCount}/${next.keepLast} 份）`
      );
    } catch (err) {
      toast.error(`执行自动备份失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setAutoBusy(false);
    }
  };

  return (
    <div className="mb-3 flex flex-col gap-2 rounded-[var(--radius-md)] bg-sunken/70 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleExportFullBackup()}
            className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--accent-seal)]/45 bg-paper px-3 py-1.5 text-[12.5px] font-medium text-ink disabled:opacity-50"
          >
            <ShieldCheck size={13.5} strokeWidth={1.65} className="text-[var(--accent-seal)]" />
            {encryptExport ? '导出加密备份 (.curebak)' : '导出整库备份 (.curebak)'}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handlePickRestore()}
            className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-3 py-1.5 text-[12.5px] font-medium text-ink disabled:opacity-50"
          >
            <ArchiveRestore size={13.5} strokeWidth={1.65} />
            从备份恢复文库
          </button>
        </div>

        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] text-ink-secondary">
          <input
            type="checkbox"
            checked={encryptExport}
            onChange={(e) => setEncryptExport(e.target.checked)}
            className="accent-[var(--accent-seal)]"
          />
          <Lock size={12} strokeWidth={1.65} />
          使用口令加密导出
        </label>
      </div>

      {encryptExport && (
        <div className="flex items-center gap-2">
          <input
            type="password"
            minLength={8}
            value={exportPassphrase}
            onChange={(e) => setExportPassphrase(e.target.value)}
            placeholder="设置备份口令（至少 8 位，恢复时须输入相同口令）"
            className="min-w-0 flex-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 text-[12px] text-ink"
          />
        </div>
      )}

      {pendingRestoreName && (
        <form
          className="flex flex-wrap items-center gap-2 rounded-[var(--radius-xs)] border border-[var(--accent-seal)]/40 bg-paper px-2.5 py-2 text-[12px]"
          onSubmit={(e) => {
            e.preventDefault();
            void handleConfirmEncryptedRestore();
          }}
        >
          <span className="inline-flex items-center gap-1 font-medium text-ink">
            <Lock size={12} strokeWidth={1.65} className="text-[var(--accent-seal)]" />
            解密「{pendingRestoreName}」：
          </span>
          <input
            autoFocus
            type="password"
            value={restorePassphrase}
            onChange={(e) => setRestorePassphrase(e.target.value)}
            placeholder="输入备份加密口令"
            className="min-w-[160px] flex-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1 text-[12px] text-ink"
          />
          <button
            type="submit"
            disabled={busy || !restorePassphrase}
            className="rounded-[var(--radius-xs)] bg-[var(--accent-seal)] px-2.5 py-1 text-[12px] font-medium text-[var(--ink-on-seal)] disabled:opacity-50"
          >
            解密并恢复
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setPendingRestoreName(null);
              setRestorePassphrase('');
            }}
            className="cure-wash rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] px-2 py-1 text-[12px] text-ink-secondary"
          >
            取消
          </button>
        </form>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline)] pt-2 text-[12px]">
        <label className="inline-flex cursor-pointer items-center gap-2 font-medium text-ink">
          <input
            type="checkbox"
            disabled={autoBusy}
            checked={Boolean(autoStatus?.enabled)}
            onChange={(e) => void handleToggleAutoBackup(e.target.checked)}
            className="accent-[var(--accent-seal)]"
          />
          <Clock size={12.5} strokeWidth={1.65} className="text-ink-secondary" />
          自动每日备份（保留最近 {autoStatus?.keepLast ?? 7} 份）
        </label>

        <div className="cure-tabular flex flex-wrap items-center gap-2 text-[12px] text-ink-secondary">
          <span>
            {autoStatus && autoStatus.backupsCount > 0
              ? `已存 ${autoStatus.backupsCount} 份${
                  autoStatus.lastBackupAt
                    ? ` · 最近 ${new Date(autoStatus.lastBackupAt).toLocaleString()}`
                    : ''
                }${
                  autoStatus.lastArchiveBytes > 0
                    ? ` (${formatFileSize(autoStatus.lastArchiveBytes)})`
                    : ''
                }`
              : '尚无自动备份归档'}
          </span>
          <button
            type="button"
            disabled={autoBusy || busy}
            onClick={() => void handleRunAutoBackupNow()}
            className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2 py-0.5 text-[12px] text-ink disabled:opacity-50"
          >
            <RefreshCw size={11.5} strokeWidth={1.65} className={autoBusy ? 'animate-spin' : ''} />
            立即生成今日备份
          </button>
        </div>
      </div>
    </div>
  );
}
