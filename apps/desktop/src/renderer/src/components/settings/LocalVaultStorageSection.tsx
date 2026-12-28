import { useEffect, useState } from 'react';
import {
  ArchiveRestore, Database, Download, FolderOpen,
  HardDrive, RefreshCw, ShieldCheck, Trash2, Upload
} from 'lucide-react';
import { toast } from 'sonner';
import {
  assembleManuscriptMarkdown,
  exportDeskToJsonCanvas,
  formatFileSize,
  importJsonCanvasToDesk,
  importMarkdownToDesk,
  projectDeskToManuscript,
  type Folio,
  type Placement,
  type Thread
} from '@cure/core';
import type { OrphanBlobGcResultPayload, VaultMirrorStatusPayload } from '../../../../shared/ipc';
import { desktopApi, isElectronEnv } from '../../store/api';
import { syncController } from '../../store/syncClient';
import { useUiStore } from '../../store/uiStore';
import { useVaultStore } from '../../store/vaultStore';

interface LocalVaultStorageSectionProps {
  open: boolean;
  activeDeskId: string | null;
  vaultPath: string;
  onCloseModal: () => void;
}

export function LocalVaultStorageSection({
  open,
  activeDeskId,
  vaultPath,
  onCloseModal
}: LocalVaultStorageSectionProps) {
  const [mirrorStatus, setMirrorStatus] = useState<VaultMirrorStatusPayload | null>(null);
  const [mirrorBusy, setMirrorBusy] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  const [gcBusy, setGcBusy] = useState(false);
  const [gcPreview, setGcPreview] = useState<OrphanBlobGcResultPayload | null>(null);
  const [attSummary, setAttSummary] = useState({ totalRequired: 0, missingLocal: 0, pendingUpload: 0 });
  const outboxCount = useVaultStore((s) => s.outboxCount);

  useEffect(() => {
    if (!open) return;
    setGcPreview(null);
    void desktopApi.getMirrorStatus().then(setMirrorStatus).catch(() => {});
    void syncController.getAttachmentSummary().then(setAttSummary).catch(() => {});
  }, [open]);

  const getActiveBundle = () => {
    const s = useVaultStore.getState();
    const desk = activeDeskId ? s.desks.get(activeDeskId) : undefined;
    if (!desk) return null;
    const placements = [...(s.placementIdsByDesk.get(desk.id) ?? [])]
      .map((id) => s.placements.get(id))
      .filter((x): x is Placement => Boolean(x));
    const folios = [...(s.folioIdsByDesk.get(desk.id) ?? [])]
      .map((id) => s.folios.get(id))
      .filter((x): x is Folio => Boolean(x));
    const threads = [...(s.threadIdsByDesk.get(desk.id) ?? [])]
      .map((id) => s.threads.get(id))
      .filter((x): x is Thread => Boolean(x));
    return { desk, placements, folios, threads, leavesById: s.leaves };
  };

  const handleExportFullBackup = async (): Promise<void> => {
    setBackupBusy(true);
    try {
      const res = await desktopApi.exportVaultBackup();
      if (!res.saved) return;
      const c = res.counts;
      const sizeText = typeof res.archiveBytes === 'number' ? ` · ${formatFileSize(res.archiveBytes)}` : '';
      if (c && c.missingRemoteBlobs > 0) {
        toast.warning(
          `已导出整库备份（${c.leaves} 张卡片、${c.blobs} 份附件${sizeText}；另有 ${c.missingRemoteBlobs} 份云端未下载附件未包含）`
        );
      } else {
        toast.success(
          `已导出整库备份（${c?.desks ?? 0} 个白板、${c?.leaves ?? 0} 张卡片、${c?.blobs ?? 0} 份附件${sizeText}）`
        );
      }
    } catch (err) {
      toast.error(`导出备份失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBackupBusy(false);
    }
  };

  const handleRestoreFullBackup = async (): Promise<void> => {
    setBackupBusy(true);
    try {
      const res = await desktopApi.pickAndRestoreVaultBackup();
      if (!res.restored) return;
      syncController.resetLocalSyncRuntime();
      await useVaultStore.getState().bootstrap({ fullReset: true });
      onCloseModal();
      const c = res.counts;
      toast.success(
        `已恢复本地文库（${c?.desks ?? 0} 个白板、${c?.leaves ?? 0} 张卡片、${c?.blobs ?? 0} 份附件均已通过 SHA-256 校验）`
      );
    } catch (err) {
      toast.error(`恢复备份失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBackupBusy(false);
    }
  };

  const handleImportFile = async (): Promise<void> => {
    try {
      const picked = await desktopApi.pickAndImportTextFile({
        title: '导入 JSON Canvas 或 Markdown',
        filters: [
          { name: 'JSON Canvas / Markdown', extensions: ['canvas', 'json', 'md', 'markdown'] }
        ]
      });
      if (!picked) return;
      const lower = picked.filename.toLowerCase();
      const stem = picked.filename.replace(/\.(canvas|json|md|markdown)$/i, '').trim() || '导入的白板';
      const bundle =
        lower.endsWith('.canvas') || lower.endsWith('.json')
          ? importJsonCanvasToDesk(picked.content, stem)
          : importMarkdownToDesk(picked.filename, picked.content);
      const desk = useVaultStore.getState().importDeskBundle(bundle);
      onCloseModal();
      toast.success(`已导入白板「${desk.title}」（${bundle.leaves.length} 张卡片）`);
    } catch (err) {
      toast.error(`导入失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleImportMarkdownFolder = async (): Promise<void> => {
    setBackupBusy(true);
    try {
      const res = await desktopApi.pickAndImportMarkdownFolder();
      if (!res.imported) return;
      await useVaultStore.getState().bootstrap();
      if (res.rootDeskId) useUiStore.getState().openDesk(res.rootDeskId);
      onCloseModal();
      toast.success(
        `已导入文件夹「${res.deskTitle ?? '白板'}」（${res.leafCount ?? 0} 张卡片、${res.blobCount ?? 0} 份附件）`
      );
    } catch (err) {
      toast.error(`导入文件夹失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBackupBusy(false);
    }
  };

  const handleExportMd = async (): Promise<void> => {
    const b = getActiveBundle();
    if (!b) return;
    const proj = projectDeskToManuscript(b);
    const md = assembleManuscriptMarkdown(proj, { asideStyle: 'footnotes' });
    const res = await desktopApi.exportFile({
      suggestedName: b.desk.title,
      filters: [{ name: 'Markdown', extensions: ['md'] }],
      content: md
    });
    if (res.saved) toast.success('已导出笔记 Markdown');
  };

  const handleExportCanvas = async (): Promise<void> => {
    const b = getActiveBundle();
    if (!b) return;
    const canvas = exportDeskToJsonCanvas(b);
    const res = await desktopApi.exportFile({
      suggestedName: b.desk.title,
      filters: [{ name: 'JSON Canvas', extensions: ['canvas', 'json'] }],
      content: JSON.stringify(canvas, null, 2)
    });
    if (res.saved) toast.success('已导出 JSON Canvas');
  };

  const handleExportVaultJson = async (): Promise<void> => {
    try {
      const snap = await desktopApi.loadVault();
      const stamp = new Date().toISOString().slice(0, 10);
      const res = await desktopApi.exportFile({
        suggestedName: `cure-backup-${stamp}`,
        filters: [{ name: 'JSON Backup', extensions: ['json'] }],
        content: JSON.stringify(snap, null, 2)
      });
      if (res.saved) toast.success('已导出整库 JSON 备份');
    } catch (err) {
      toast.error(`备份失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleExportPdf = async (): Promise<void> => {
    const b = getActiveBundle();
    if (!b) return;
    try {
      const res = await desktopApi.exportManuscriptPdf({ deskId: b.desk.id, suggestedName: b.desk.title });
      if (res.saved) toast.success('已导出排版 PDF 文稿');
    } catch (err) {
      toast.error(`导出 PDF 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleScanOrphanBlobs = async (): Promise<void> => {
    setGcBusy(true);
    try {
      const res = await desktopApi.gcOrphanBlobs({ dryRun: true });
      setGcPreview(res);
      if (res.orphanCount === 0) toast.success('扫描完成：当前没有无引用的冗余附件');
    } catch (err) {
      toast.error(`扫描附件空间失败：${err instanceof Error ? err.message : String(err)}`);
    } finally { setGcBusy(false); }
  };

  const handleCleanOrphanBlobs = async (): Promise<void> => {
    setGcBusy(true);
    try {
      const res = await desktopApi.gcOrphanBlobs({ dryRun: false });
      setGcPreview(null);
      void syncController.getAttachmentSummary().then(setAttSummary).catch(() => {});
      toast.success(`已清理 ${res.deletedCount} 份无引用附件，释放 ${formatFileSize(res.reclaimedBytes)}`);
    } catch (err) {
      toast.error(`清理无引用附件失败：${err instanceof Error ? err.message : String(err)}`);
    } finally { setGcBusy(false); }
  };

  const handlePickMirror = async (): Promise<void> => {
    setMirrorBusy(true);
    try {
      const status = await desktopApi.pickAndEnableMirror();
      if (status) {
        setMirrorStatus(status);
        if (status.enabled) {
          toast.success(`已启用本地文件夹同步（${status.leafCount} 张卡片 / ${status.deskCount} 个白板）`);
        } else if (status.lastError) {
          toast.error(`启用文件夹同步失败：${status.lastError}`);
        }
      }
    } catch (err) {
      toast.error(`启用文件夹同步失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setMirrorBusy(false);
    }
  };

  const handleSyncMirrorNow = async (): Promise<void> => {
    setMirrorBusy(true);
    try {
      const status = await desktopApi.syncMirrorNow();
      setMirrorStatus(status);
      toast.success(`已完成本地文件夹同步（${status.leafCount} 张卡片 / ${status.deskCount} 个白板）`);
    } catch (err) {
      toast.error(`文件夹同步失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setMirrorBusy(false);
    }
  };

  const handleDisableMirror = async (): Promise<void> => {
    setMirrorBusy(true);
    try {
      const status = await desktopApi.disableMirror();
      setMirrorStatus(status);
      toast('已停止本地文件夹同步（不会删除目录内已有文件）');
    } catch (err) {
      toast.error(`停止文件夹同步失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setMirrorBusy(false);
    }
  };

  return (
    <section>
      <h3 className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold tracking-wider text-ink-muted uppercase">
        <HardDrive size={13.5} />
        本地存储与导入导出
      </h3>
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-xs)] bg-sunken/70 px-3 py-2 text-[12px]">
        <span className="min-w-0 flex-1 truncate font-mono text-ink-secondary" title={vaultPath}>
          {vaultPath}
        </span>
        <span className="cure-tabular shrink-0 rounded-full bg-paper px-2 py-0.5 text-ink-secondary">
          本机就绪附件 {attSummary.totalRequired - attSummary.missingLocal}/{attSummary.totalRequired} · 待发队列 {outboxCount}
        </span>
      </div>

      {attSummary.missingLocal > 0 && (
        <div className="mb-2.5 rounded-[var(--radius-xs)] bg-[var(--accent-seal-soft)] px-3 py-2 text-[12px] text-[var(--accent-seal)]">
          当前文库有 {attSummary.missingLocal} 份远端附件尚未下载到本机；导出 .curebak 整库备份前建议先点击上方「立即同步」拉取完整附件。
        </div>
      )}

      {isElectronEnv && (
        <div className="mb-2.5 flex flex-wrap gap-2">
          <button
            type="button"
            disabled={backupBusy}
            onClick={() => void handleExportFullBackup()}
            className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--accent-seal)]/45 bg-paper px-3 py-1.5 text-[12.5px] font-medium text-ink disabled:opacity-50"
          >
            <ShieldCheck size={13.5} className="text-[var(--accent-seal)]" />
            导出整库备份 (.curebak)
          </button>
          <button
            type="button"
            disabled={backupBusy}
            onClick={() => void handleRestoreFullBackup()}
            className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-3 py-1.5 text-[12.5px] font-medium text-ink disabled:opacity-50"
          >
            <ArchiveRestore size={13.5} />
            从备份恢复文库
          </button>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => void handleImportFile()}
          className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-3 py-1.5 text-[12.5px] font-medium text-ink"
        >
          <Upload size={13.5} className="text-[var(--accent-seal)]" />
          导入 .canvas / .md
        </button>
        {isElectronEnv && (
          <button
            type="button"
            disabled={backupBusy}
            onClick={() => void handleImportMarkdownFolder()}
            className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-3 py-1.5 text-[12.5px] font-medium text-ink disabled:opacity-50"
          >
            <FolderOpen size={13.5} className="text-[var(--accent-seal)]" />
            导入 Markdown 文件夹
          </button>
        )}
        <button
          type="button"
          onClick={() => void handleExportMd()}
          className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-3 py-1.5 text-[12.5px] text-ink"
        >
          <Download size={13.5} />
          导出笔记 Markdown
        </button>
        <button
          type="button"
          onClick={() => void handleExportCanvas()}
          className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-3 py-1.5 text-[12.5px] text-ink"
        >
          <Download size={13.5} />
          导出 JSON Canvas (.canvas)
        </button>
        <button
          type="button"
          onClick={() => void handleExportVaultJson()}
          className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-3 py-1.5 text-[12.5px] text-ink"
        >
          <Database size={13.5} />
          导出整库 JSON 备份
        </button>
        <button
          type="button"
          onClick={() => void handleExportPdf()}
          className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-3 py-1.5 text-[12.5px] text-ink"
        >
          <Download size={13.5} />
          打印 / 导出 PDF
        </button>
      </div>

      {isElectronEnv && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-md)] bg-sunken/70 px-3 py-2.5 text-[12px]">
          <div className="min-w-0 flex-1">
            <div className="font-medium text-ink">清理无引用附件（先预览可释放空间）</div>
            {gcPreview && (
              <div className="cure-tabular mt-0.5 text-ink-secondary">
                {gcPreview.orphanCount > 0
                  ? `已扫描 ${gcPreview.scannedBlobFiles} 份附件：可释放 ${gcPreview.orphanCount} 份（${formatFileSize(gcPreview.reclaimableBytes)}），历史与待同步引用已保护`
                  : `已扫描 ${gcPreview.scannedBlobFiles} 份附件：全部处于在用或历史保护状态`}
              </div>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button" disabled={gcBusy} onClick={() => void handleScanOrphanBlobs()}
              className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1 text-[12px] text-ink disabled:opacity-50"
            >
              <RefreshCw size={12} className={gcBusy ? 'animate-spin' : ''} />预览可释放空间
            </button>
            {gcPreview && gcPreview.orphanCount > 0 && (
              <button
                type="button" disabled={gcBusy} onClick={() => void handleCleanOrphanBlobs()}
                className="inline-flex items-center gap-1 rounded-[var(--radius-xs)] bg-[var(--accent-seal)] px-2.5 py-1 text-[12px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)] disabled:opacity-50"
              >
                <Trash2 size={12} />清理 {gcPreview.orphanCount} 份
              </button>
            )}
          </div>
        </div>
      )}

      <div className="mt-3 rounded-[var(--radius-md)] bg-sunken/70 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-[12px] font-medium text-ink">
              <FolderOpen size={13} className="text-ink-muted" />
              本地文件夹同步（可选）
            </div>
            {!isElectronEnv ? (
              <p className="mt-0.5 text-[12px] text-ink-muted">
                仅桌面端支持与本地文件夹的 Markdown / .canvas 双向同步。
              </p>
            ) : mirrorStatus?.enabled ? (
              <div className="mt-0.5 space-y-0.5">
                <div className="truncate font-mono text-[12px] text-ink-secondary" title={mirrorStatus.dir ?? ''}>
                  {mirrorStatus.dir}
                </div>
                <div className="cure-tabular text-[12px] text-ink-muted">
                  已同步 {mirrorStatus.leafCount} 张卡片 / {mirrorStatus.deskCount} 个白板
                  {mirrorStatus.lastSyncedAt
                    ? ` · ${new Date(mirrorStatus.lastSyncedAt).toLocaleTimeString()}`
                    : ''}
                </div>
              </div>
            ) : (
              <p className="mt-0.5 text-[12px] text-ink-muted">
                将卡片与白板实时同步为标准 .md 与 .canvas 文件；外部编辑会自动回写，且不改动目录中原有的其他文件。
              </p>
            )}
          </div>
          {isElectronEnv && (
            <div className="flex shrink-0 items-center gap-1.5">
              {mirrorStatus?.enabled ? (
                <>
                  <button
                    type="button"
                    disabled={mirrorBusy}
                    onClick={() => void handleSyncMirrorNow()}
                    className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1 text-[12px] text-ink disabled:opacity-50"
                  >
                    <RefreshCw size={12} className={mirrorBusy ? 'animate-spin' : ''} />
                    立即同步
                  </button>
                  <button
                    type="button"
                    disabled={mirrorBusy}
                    onClick={() => void handleDisableMirror()}
                    className="cure-wash rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1 text-[12px] text-ink-secondary hover:text-[var(--sem-danger)] disabled:opacity-50"
                  >
                    停止
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={mirrorBusy}
                  onClick={() => void handlePickMirror()}
                  className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1 text-[12px] text-ink disabled:opacity-50"
                >
                  <FolderOpen size={12} />
                  选择同步文件夹
                </button>
              )}
            </div>
          )}
        </div>
        {mirrorStatus?.lastError && (
          <div className="mt-1.5 rounded-[var(--radius-xs)] bg-[var(--sem-danger-soft)] px-2.5 py-1 text-[12px] text-[var(--sem-danger)]">
            {mirrorStatus.lastError}
          </div>
        )}
      </div>
    </section>
  );
}
