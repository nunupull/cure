import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AlertTriangle, Cloud, Database, HardDrive, Lock, RefreshCw, X } from 'lucide-react';
import { toast } from 'sonner';
import type {
  CureServerPairingProfile,
  S3PairingProfile,
  SyncPairingBundle,
  WebDavPairingProfile
} from '@cure/sync-protocol';
import { useDialogFocusTrap } from '../hooks/useDialogFocusTrap';
import { syncController } from '../store/syncClient';
import { useUiStore } from '../store/uiStore';
import { useVaultStore } from '../store/vaultStore';
import { AppearanceSettingsSection } from './settings/AppearanceSettingsSection';
import { CureServerSyncPanel } from './settings/CureServerSyncPanel';
import { LocalVaultStorageSection } from './settings/LocalVaultStorageSection';
import { S3SyncPanel } from './settings/S3SyncPanel';
import { ImportPairingCodeBar, LanMobileBridgeSection } from './settings/SyncPairingAndLanSection';
import { WebDavSyncPanel } from './settings/WebDavSyncPanel';

export function SyncSettingsModal() {
  const open = useUiStore((s) => s.settingsOpen);
  const setOpen = useUiStore((s) => s.setSettingsOpen);
  const activeDeskId = useUiStore((s) => s.activeDeskId);

  const meta = useVaultStore((s) => s.meta);
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const outboxCount = useVaultStore((s) => s.outboxCount);

  const syncState = useSyncExternalStore(syncController.subscribe, syncController.getState);
  const session = useSyncExternalStore(syncController.subscribe, syncController.getSession);
  const webdavSession = useSyncExternalStore(syncController.subscribe, syncController.getWebDavSession);
  const s3Session = useSyncExternalStore(syncController.subscribe, syncController.getS3Session);
  const activeBackend = syncController.getActiveBackend();
  const activeE2ee = syncController.getActiveE2ee();

  const [syncTab, setSyncTab] = useState<'cure-server' | 'webdav' | 's3'>('cure-server');
  const [serverPrefill, setServerPrefill] = useState<CureServerPairingProfile | null>(null);
  const [webdavPrefill, setWebdavPrefill] = useState<WebDavPairingProfile | null>(null);
  const [s3Prefill, setS3Prefill] = useState<S3PairingProfile | null>(null);
  const [attSummary, setAttSummary] = useState({ totalRequired: 0, missingLocal: 0, pendingUpload: 0 });
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useDialogFocusTrap({
    open,
    containerRef: dialogRef,
    onClose: () => setOpen(false)
  });

  useEffect(() => {
    if (!open) return;
    void useVaultStore.getState().refreshOutboxCount();
    void syncController.getAttachmentSummary().then(setAttSummary).catch(() => {});
    if (activeBackend === 's3') setSyncTab('s3');
    else if (activeBackend === 'webdav') setSyncTab('webdav');
    else if (activeBackend === 'cure-server') setSyncTab('cure-server');
  }, [open, activeBackend, syncState.lastSyncedAt]);

  if (!open) return null;

  const missingLocalBlobCount = attSummary.missingLocal;
  const pendingUploadBlobCount = attSummary.pendingUpload;

  const handleApplyPairingBundle = (bundle: SyncPairingBundle): void => {
    const p = bundle.profile;
    if (p.kind === 'cure-server') {
      setSyncTab('cure-server');
      setServerPrefill({ ...p });
    } else if (p.kind === 'webdav') {
      setSyncTab('webdav');
      setWebdavPrefill({ ...p });
    } else if (p.kind === 's3') {
      setSyncTab('s3');
      setS3Prefill({ ...p });
    } else {
      toast('该配对码为局域网手机直连码，请在手机端打开「局域网直连」粘贴连接');
    }
  };

  const statusLabel =
    activeBackend === 'none'
      ? '仅本机存储'
      : syncState.status === 'syncing'
        ? '正在同步'
        : syncState.status === 'warning'
          ? '附件校验告警'
          : syncState.status === 'offline'
            ? '离线待重连'
            : syncState.status === 'error'
              ? '同步异常'
              : '已同步';

  return (
    <div
      className="fixed inset-0 flex items-center justify-center bg-[var(--surface-scrim)] p-4"
      style={{ zIndex: 'var(--z-modal)' }}
      onPointerDown={(e) => { if (e.target === e.currentTarget) setOpen(false); }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="cure-settings-title"
        className="cure-elevated cure-pop-in w-full max-w-xl overflow-hidden rounded-[var(--radius-lg)]"
        style={{ boxShadow: 'var(--shadow-modal)' }}
      >
        <div className="flex items-center justify-between border-b border-[var(--hairline)] px-5 py-3.5">
          <h2 id="cure-settings-title" className="text-[15px] font-semibold text-ink">
            同步中心、偏好与本地备份
          </h2>
          <button
            type="button"
            aria-label="关闭设置"
            onClick={() => setOpen(false)}
            className="cure-wash rounded-[var(--radius-xs)] p-1 text-ink-muted"
          >
            <X size={16} strokeWidth={1.65} />
          </button>
        </div>

        <div className="flex max-h-[80vh] flex-col gap-5 overflow-y-auto px-5 py-4 text-[13px]">
          <section>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h3 className="flex items-center gap-1.5 text-[12px] font-semibold tracking-wider text-ink-muted uppercase">
                <Cloud size={13.5} strokeWidth={1.65} />
                多设备云同步（自建服务 / WebDAV / S3 对象存储）
              </h3>
              <div className="cure-tabular flex flex-wrap items-center gap-1.5 text-[12px]">
                <span
                  className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-medium"
                  style={{
                    backgroundColor:
                      syncState.status === 'warning' || syncState.status === 'error'
                        ? 'var(--sem-danger-soft)'
                        : activeBackend !== 'none'
                          ? 'var(--sem-success-soft)'
                          : 'var(--surface-sunken)',
                    color:
                      syncState.status === 'warning' || syncState.status === 'error'
                        ? 'var(--sem-danger)'
                        : activeBackend !== 'none'
                          ? 'var(--sem-success)'
                          : 'var(--ink-secondary)'
                  }}
                >
                  {activeE2ee?.enabled && <Lock size={11} strokeWidth={1.65} />}
                  {statusLabel}
                  {syncState.lastSyncedAt ? ` · ${new Date(syncState.lastSyncedAt).toLocaleTimeString()}` : ''}
                </span>
                <span className="rounded-full bg-sunken px-2.5 py-0.5 text-ink-secondary">
                  待同步队列：{outboxCount}
                  {pendingUploadBlobCount > 0 ? ` · 待传附件 ${pendingUploadBlobCount}` : ''}
                </span>
              </div>
            </div>

            <div className="flex flex-col gap-3 rounded-[var(--radius-md)] bg-sunken/70 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1 rounded-[var(--radius-xs)] bg-paper p-0.5 text-[12.5px]">
                  <button
                    type="button"
                    aria-pressed={syncTab === 'cure-server'}
                    onClick={() => setSyncTab('cure-server')}
                    className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1 font-medium"
                    style={{
                      backgroundColor: syncTab === 'cure-server' ? 'var(--accent-seal-soft)' : 'transparent',
                      color: syncTab === 'cure-server' ? 'var(--accent-seal)' : 'var(--ink-secondary)'
                    }}
                  >
                    <Cloud size={13} strokeWidth={1.65} />
                    自建同步服务
                    {activeBackend === 'cure-server' && <span className="h-1.5 w-1.5 rounded-full bg-[var(--sem-success)]" />}
                  </button>
                  <button
                    type="button"
                    aria-pressed={syncTab === 'webdav'}
                    onClick={() => setSyncTab('webdav')}
                    className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1 font-medium"
                    style={{
                      backgroundColor: syncTab === 'webdav' ? 'var(--accent-seal-soft)' : 'transparent',
                      color: syncTab === 'webdav' ? 'var(--accent-seal)' : 'var(--ink-secondary)'
                    }}
                  >
                    <HardDrive size={13} strokeWidth={1.65} />
                    WebDAV / NAS
                    {activeBackend === 'webdav' && <span className="h-1.5 w-1.5 rounded-full bg-[var(--sem-success)]" />}
                  </button>
                  <button
                    type="button"
                    aria-pressed={syncTab === 's3'}
                    onClick={() => setSyncTab('s3')}
                    className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1 font-medium"
                    style={{
                      backgroundColor: syncTab === 's3' ? 'var(--accent-seal-soft)' : 'transparent',
                      color: syncTab === 's3' ? 'var(--accent-seal)' : 'var(--ink-secondary)'
                    }}
                  >
                    <Database size={13} strokeWidth={1.65} />
                    S3 对象存储
                    {activeBackend === 's3' && <span className="h-1.5 w-1.5 rounded-full bg-[var(--sem-success)]" />}
                  </button>
                </div>

                <span className="text-[12px] text-ink-secondary">
                  加密：{activeE2ee?.enabled ? `端到端加密（${activeE2ee.keyId}）` : '默认明文'}
                </span>
              </div>

              {(syncState.lastError || missingLocalBlobCount > 0) && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-xs)] bg-[var(--sem-danger-soft)] px-3 py-2 text-[12px] text-[var(--sem-danger)]">
                  <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
                    <AlertTriangle size={13.5} strokeWidth={1.65} className="shrink-0" />
                    <span>
                      {syncState.lastError ?? `有 ${missingLocalBlobCount} 份同步附件尚未下载或未通过 SHA-256 校验`}
                    </span>
                  </span>
                  {activeBackend !== 'none' && (
                    <button
                      type="button"
                      disabled={syncState.status === 'syncing'}
                      onClick={() => void syncController.syncNow()}
                      className="cure-wash inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--sem-danger)]/40 bg-paper px-2.5 py-0.5 text-[12px] font-medium text-[var(--sem-danger)]"
                    >
                      <RefreshCw size={11.5} strokeWidth={1.65} className={syncState.status === 'syncing' ? 'animate-spin' : ''} />
                      重试同步附件
                    </button>
                  )}
                </div>
              )}

              {syncTab === 'cure-server' ? (
                <CureServerSyncPanel
                  session={session}
                  syncState={syncState}
                  deviceId={meta?.deviceId}
                  defaultServerUrl={meta?.serverUrl ?? 'http://127.0.0.1:8787'}
                  prefill={serverPrefill}
                />
              ) : syncTab === 'webdav' ? (
                <WebDavSyncPanel
                  webdavSession={webdavSession}
                  syncState={syncState}
                  prefill={webdavPrefill}
                />
              ) : (
                <S3SyncPanel
                  s3Session={s3Session}
                  syncState={syncState}
                  prefill={s3Prefill}
                />
              )}

              <ImportPairingCodeBar onApplyBundle={handleApplyPairingBundle} />
            </div>
          </section>

          <LanMobileBridgeSection open={open} />
          <AppearanceSettingsSection open={open} />
          <LocalVaultStorageSection
            open={open}
            activeDeskId={activeDeskId}
            vaultPath={vaultPath}
            onCloseModal={() => setOpen(false)}
          />
        </div>
      </div>
    </div>
  );
}
