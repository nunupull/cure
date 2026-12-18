import { useState, useSyncExternalStore } from 'react';
import { Cloud, Download, HardDrive, LogOut, RefreshCw, X } from 'lucide-react';
import { toast } from 'sonner';
import {
  assembleManuscriptMarkdown,
  exportDeskToJsonCanvas,
  projectDeskToManuscript,
  type Folio,
  type Placement,
  type Thread
} from '@cure/core';
import { desktopApi } from '../store/api';
import { syncController } from '../store/syncClient';
import { useUiStore } from '../store/uiStore';
import { useVaultStore } from '../store/vaultStore';

export function SyncSettingsModal() {
  const open = useUiStore((s) => s.settingsOpen);
  const setOpen = useUiStore((s) => s.setSettingsOpen);
  const activeDeskId = useUiStore((s) => s.activeDeskId);
  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const readingVoice = useUiStore((s) => s.readingVoice);
  const toggleReadingVoice = useUiStore((s) => s.toggleReadingVoice);
  const smartGuides = useUiStore((s) => s.smartGuides);
  const toggleSmartGuides = useUiStore((s) => s.toggleSmartGuides);
  const gridSnap = useUiStore((s) => s.gridSnap);
  const toggleGridSnap = useUiStore((s) => s.toggleGridSnap);

  const meta = useVaultStore((s) => s.meta);
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const outboxCount = useVaultStore((s) => s.outboxCount);
  const syncState = useSyncExternalStore(syncController.subscribe, syncController.getState);
  const session = useSyncExternalStore(syncController.subscribe, syncController.getSession);

  const [serverUrl, setServerUrl] = useState(session?.serverUrl ?? meta?.serverUrl ?? 'http://127.0.0.1:8787');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [migrateLocalData, setMigrateLocalData] = useState(false);
  const [busy, setBusy] = useState(false);

  const syncStatusLabel: Record<typeof syncState.status, string> = {
    idle: '就绪',
    syncing: '同步中…',
    synced: '已同步',
    warning: '附件待同步 / 校验告警',
    offline: '离线',
    error: '错误'
  };

  if (!open) return null;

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
    if (res.saved) toast.success('已导出整卷 Markdown');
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
    if (res.saved) toast.success('已导出开放 JSON Canvas');
  };

  const handleExportPdf = async (): Promise<void> => {
    const b = getActiveBundle();
    if (!b) return;
    setOpen(false);
    setTimeout(async () => {
      const res = await desktopApi.exportPdf(b.desk.title);
      if (res.saved) toast.success('已导出 PDF');
    }, 120);
  };

  return (
    <div
      className="fixed inset-0 flex items-center justify-center bg-[var(--surface-scrim)] p-4"
      style={{ zIndex: 'var(--z-modal)' }}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="cure-settings-title"
        className="cure-elevated cure-pop-in w-full max-w-lg overflow-hidden rounded-[var(--radius-lg)]"
        style={{ boxShadow: 'var(--shadow-modal)' }}
      >
        <div className="flex items-center justify-between border-b border-[var(--hairline)] px-5 py-3.5">
          <h2 id="cure-settings-title" className="text-[15px] font-semibold text-ink">
            设置、导出与自托管同步
          </h2>
          <button
            type="button"
            aria-label="关闭设置"
            onClick={() => setOpen(false)}
            className="cure-wash rounded-[var(--radius-xs)] p-1 text-ink-muted"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex max-h-[75vh] flex-col gap-5 overflow-y-auto px-5 py-4 text-[13px]">
          {/* Appearance */}
          <section>
            <h3 className="mb-2 text-[11.5px] font-semibold tracking-wider text-ink-muted uppercase">
              视觉与排印
            </h3>
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-md)] bg-sunken/70 p-3">
              <div className="flex items-center gap-1">
                {(['system', 'light', 'dark'] as const).map((pref) => (
                  <button
                    key={pref}
                    type="button"
                    onClick={() => setTheme(pref)}
                    className="rounded-[var(--radius-xs)] px-2.5 py-1 text-[12.5px] font-medium"
                    style={{
                      backgroundColor: theme === pref ? 'var(--surface-paper)' : 'transparent',
                      color: theme === pref ? 'var(--ink-primary)' : 'var(--ink-muted)',
                      boxShadow: theme === pref ? 'var(--shadow-leaf)' : undefined
                    }}
                  >
                    {pref === 'system' ? '跟随系统' : pref === 'light' ? '宣纸浅色' : '松烟暗色'}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={toggleReadingVoice}
                className="cure-wash rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1 text-[12.5px] text-ink"
              >
                正文声部：{readingVoice === 'serif' ? '书卷衬线' : '温润无衬线'}
              </button>
            </div>
            <div className="mt-2 flex items-center gap-4 px-1 text-[12.5px] text-ink-secondary">
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={smartGuides}
                  onChange={toggleSmartGuides}
                  className="accent-[var(--accent-seal)]"
                />
                智能对齐与等距参考线
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={gridSnap}
                  onChange={toggleGridSnap}
                  className="accent-[var(--accent-seal)]"
                />
                20px 隐形网格吸附
              </label>
            </div>
          </section>

          {/* Self-hosted sync */}
          <section>
            <h3 className="mb-2 flex items-center gap-1.5 text-[11.5px] font-semibold tracking-wider text-ink-muted uppercase">
              <Cloud size={13.5} />
              自托管同步（默认明文）
            </h3>
            <div className="rounded-[var(--radius-md)] bg-sunken/70 p-3">
              <div className="mb-2 flex items-center justify-between text-[12px]">
                <span className="text-ink-secondary">
                  存储加密模式：<strong className="text-ink">明文（<code>none</code>）</strong>
                </span>
                <span className="cure-tabular rounded-full bg-paper px-2 py-0.5 text-[11px] text-ink-muted">
                  待同步队列：{outboxCount}
                </span>
              </div>
              {session ? (
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between rounded-[var(--radius-xs)] bg-paper px-3 py-2 text-[12.5px]">
                    <div className="min-w-0">
                      <div className="font-medium text-ink">
                        已连接：{session.username}
                      </div>
                      <div className="truncate font-mono text-[11px] text-ink-muted">
                        {session.serverUrl} · 状态：{syncStatusLabel[syncState.status] ?? syncState.status}
                        {syncState.lastSyncedAt
                          ? ` · ${new Date(syncState.lastSyncedAt).toLocaleTimeString()}`
                          : ''}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        disabled={syncState.status === 'syncing'}
                        onClick={() => void syncController.syncNow()}
                        className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] px-2.5 py-1 text-[12px] text-ink disabled:opacity-50"
                      >
                        <RefreshCw size={12.5} className={syncState.status === 'syncing' ? 'animate-spin' : ''} />
                        同步
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          await syncController.signOut();
                          toast('已断开同步服务器');
                        }}
                        className="cure-wash rounded-[var(--radius-xs)] p-1.5 text-ink-muted hover:text-[var(--sem-danger)]"
                        title="退出登录"
                      >
                        <LogOut size={13.5} />
                      </button>
                    </div>
                  </div>
                  {(syncState.attachments.total > 0 ||
                    syncState.attachments.pendingUploads > 0 ||
                    syncState.attachments.pendingDownloads > 0 ||
                    syncState.attachments.failed > 0) && (
                    <div className="flex items-center justify-between rounded-[var(--radius-xs)] bg-paper/80 px-2.5 py-1.5 text-[11.5px] text-ink-secondary">
                      <span className="cure-tabular">
                        附件进度：已完成 {syncState.attachments.completed} / {syncState.attachments.total}
                        {syncState.attachments.pendingUploads > 0
                          ? ` · 待上传 ${syncState.attachments.pendingUploads}`
                          : ''}
                        {syncState.attachments.pendingDownloads > 0
                          ? ` · 待下载 ${syncState.attachments.pendingDownloads}`
                          : ''}
                        {syncState.attachments.failed > 0
                          ? ` · 失败 ${syncState.attachments.failed}`
                          : ''}
                      </span>
                      {(syncState.status === 'warning' || syncState.attachments.failed > 0) && (
                        <button
                          type="button"
                          disabled={syncState.status === 'syncing'}
                          onClick={() => void syncController.syncNow()}
                          className="font-medium text-[var(--accent-seal)] hover:underline disabled:opacity-50"
                        >
                          重试附件同步
                        </button>
                      )}
                    </div>
                  )}
                  {syncState.lastError && (
                    <div className="rounded-[var(--radius-xs)] bg-[var(--sem-danger-soft)] px-2.5 py-1.5 text-[11.5px] text-[var(--sem-danger)]">
                      {syncState.lastError}
                    </div>
                  )}
                </div>
              ) : (
                <form
                  className="flex flex-col gap-2"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    setBusy(true);
                    try {
                      await syncController.authenticate({
                        mode: authMode,
                        serverUrl,
                        username,
                        password,
                        migrateLocalData
                      });
                      setPassword('');
                      setMigrateLocalData(false);
                      toast.success(authMode === 'register' ? '注册并连接成功' : '登录并连接成功');
                    } catch (err) {
                      toast.error(`连接失败：${err instanceof Error ? err.message : String(err)}`);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  <input
                    required
                    value={serverUrl}
                    onChange={(e) => setServerUrl(e.target.value)}
                    placeholder="https://sync.your-domain.com"
                    className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 text-[12.5px] text-ink"
                  />
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      required
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      placeholder="用户名"
                      className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 text-[12.5px] text-ink"
                    />
                    <input
                      required
                      type="password"
                      minLength={8}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="密码（至少 8 位）"
                      className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 text-[12.5px] text-ink"
                    />
                  </div>
                  <label className="flex cursor-pointer items-center gap-1.5 pt-0.5 text-[11.5px] text-ink-secondary">
                    <input
                      type="checkbox"
                      checked={migrateLocalData}
                      onChange={(e) => setMigrateLocalData(e.target.checked)}
                      className="accent-[var(--accent-seal)]"
                    />
                    将当前本地数据迁移至该账号（默认关闭，切换账号自动打开独立本地库）
                  </label>
                  <div className="flex items-center justify-between pt-0.5">
                    <button
                      type="button"
                      onClick={() => setAuthMode((m) => (m === 'login' ? 'register' : 'login'))}
                      className="text-[12px] text-[var(--accent-indigo)] hover:underline"
                    >
                      {authMode === 'login' ? '首次部署？注册账号' : '已有账号？切换登录'}
                    </button>
                    <button
                      type="submit"
                      disabled={busy}
                      className="rounded-[var(--radius-xs)] bg-[var(--accent-seal)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)] disabled:opacity-50"
                    >
                      {busy ? '连接中…' : authMode === 'login' ? '登录并同步' : '注册并同步'}
                    </button>
                  </div>
                </form>
              )}
              <p className="mt-2 text-[11.5px] leading-relaxed text-ink-muted">
                支持连接单 Docker 容器 <code>@cure/sync-server</code>（详见 <code>apps/sync-server/docker-compose.yml</code>）。本地变更经 Yjs CRDT + HLC 字段级 LWW 实时入队，离线编辑重连后自动无损合并。
              </p>
            </div>
          </section>

          {/* Local vault & open export */}
          <section>
            <h3 className="mb-2 flex items-center gap-1.5 text-[11.5px] font-semibold tracking-wider text-ink-muted uppercase">
              <HardDrive size={13.5} />
              本地书匣与开放导出
            </h3>
            <div className="mb-2.5 truncate rounded-[var(--radius-xs)] bg-sunken/70 px-3 py-2 font-mono text-[11.5px] text-ink-secondary">
              {vaultPath}
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={handleExportMd}
                className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-3 py-1.5 text-[12.5px] text-ink"
              >
                <Download size={13.5} />
                导出整卷 Markdown
              </button>
              <button
                type="button"
                onClick={handleExportCanvas}
                className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-3 py-1.5 text-[12.5px] text-ink"
              >
                <Download size={13.5} />
                导出 JSON Canvas (.canvas)
              </button>
              <button
                type="button"
                onClick={handleExportPdf}
                className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-3 py-1.5 text-[12.5px] text-ink"
              >
                <Download size={13.5} />
                打印 / 导出 PDF
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
