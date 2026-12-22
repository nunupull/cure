import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Cloud,
  Copy,
  Database,
  Download,
  FolderOpen,
  HardDrive,
  Laptop,
  Lock,
  LogOut,
  RefreshCw,
  Search,
  ShieldOff,
  Trash2,
  Upload,
  Wifi,
  X
} from 'lucide-react';
import { toast } from 'sonner';
import {
  assembleManuscriptMarkdown,
  exportDeskToJsonCanvas,
  importJsonCanvasToDesk,
  importMarkdownToDesk,
  projectDeskToManuscript,
  type Folio,
  type Placement,
  type Thread
} from '@cure/core';
import { generateSaltBase64 } from '@cure/sync-protocol';
import { desktopApi, isElectronEnv } from '../store/api';
import type { EmbeddingIndexStatusPayload, VaultMirrorStatusPayload } from '../../../shared/ipc';
import { syncController, type SyncDeviceInfo } from '../store/syncClient';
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
  const showDotGrid = useUiStore((s) => s.showDotGrid);
  const toggleDotGrid = useUiStore((s) => s.toggleDotGrid);
  const showMinimap = useUiStore((s) => s.showMinimap);
  const toggleMinimap = useUiStore((s) => s.toggleMinimap);
  const modules = useUiStore((s) => s.modules);
  const toggleModule = useUiStore((s) => s.toggleModule);

  const meta = useVaultStore((s) => s.meta);
  const vaultPath = useVaultStore((s) => s.vaultPath);
  const outboxCount = useVaultStore((s) => s.outboxCount);
  const syncState = useSyncExternalStore(syncController.subscribe, syncController.getState);
  const session = useSyncExternalStore(syncController.subscribe, syncController.getSession);

  const [serverUrl, setServerUrl] = useState(
    session?.serverUrl ?? meta?.serverUrl ?? 'http://127.0.0.1:8787'
  );
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [busy, setBusy] = useState(false);

  // Connection test state
  const [testingConn, setTestingConn] = useState(false);
  const [connResult, setConnResult] = useState<{ ok: boolean; latencyMs: number; error?: string } | null>(null);

  // Optional E2EE controls (plaintext `none` remains the default)
  const [e2eeEnabled, setE2eeEnabled] = useState(false);
  const [e2eePassphrase, setE2eePassphrase] = useState('');
  const [e2eeSalt, setE2eeSalt] = useState('');
  const [e2eePanelOpen, setE2eePanelOpen] = useState(false);
  const [savingE2ee, setSavingE2ee] = useState(false);

  // Connected device management
  const [devicesOpen, setDevicesOpen] = useState(false);
  const [devicesLoading, setDevicesLoading] = useState(false);
  const [devices, setDevices] = useState<SyncDeviceInfo[]>([]);

  // Optional local hybrid semantic search (E2EE-compatible)
  const [embeddingModel, setEmbeddingModel] = useState('');
  const [aiBaseUrl, setAiBaseUrl] = useState('http://127.0.0.1:11434/v1');
  const [embedStatus, setEmbedStatus] = useState<EmbeddingIndexStatusPayload | null>(null);
  const [embedBusy, setEmbedBusy] = useState(false);

  // Optional bidirectional live folder mirror
  const [mirrorStatus, setMirrorStatus] = useState<VaultMirrorStatusPayload | null>(null);
  const [mirrorBusy, setMirrorBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    void desktopApi.getEmbeddingStatus().then(setEmbedStatus).catch(() => {});
    void desktopApi.getMirrorStatus().then(setMirrorStatus).catch(() => {});
    void desktopApi
      .loadAiConfig()
      .then((cfg) => {
        setEmbeddingModel(cfg.embeddingModel ?? '');
        setAiBaseUrl(cfg.baseUrl || 'http://127.0.0.1:11434/v1');
      })
      .catch(() => {});
  }, [open]);

  useEffect(() => {
    if (!open) return;
    void useVaultStore.getState().refreshOutboxCount();
    setConnResult(null);
    if (session?.serverUrl) setServerUrl(session.serverUrl);
    else if (meta?.serverUrl) setServerUrl(meta.serverUrl);
    if (session?.e2ee?.enabled) {
      setE2eeEnabled(true);
      setE2eeSalt(session.e2ee.salt);
      setE2eePassphrase(session.e2ee.passphrase);
    } else {
      setE2eeEnabled(false);
      setE2eePassphrase('');
    }
  }, [open, session?.serverUrl, session?.e2ee?.enabled, session?.e2ee?.salt, session?.e2ee?.passphrase, meta?.serverUrl]);

  if (!open) return null;

  const isE2eeActive = Boolean(session?.e2ee?.enabled);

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
      setOpen(false);
      toast.success(`已导入白板「${desk.title}」（${bundle.leaves.length} 张卡片）`);
    } catch (err) {
      toast.error(`导入失败：${err instanceof Error ? err.message : String(err)}`);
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
    setOpen(false);
    setTimeout(async () => {
      const res = await desktopApi.exportPdf(b.desk.title);
      if (res.saved) toast.success('已导出 PDF');
    }, 120);
  };

  const handleTestConnection = async (): Promise<void> => {
    setTestingConn(true);
    setConnResult(null);
    const res = await syncController.testConnection(serverUrl);
    setConnResult(res);
    setTestingConn(false);
  };

  const loadDevices = async (): Promise<void> => {
    setDevicesLoading(true);
    try {
      setDevices(await syncController.listDevices());
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '无法加载设备列表');
    } finally {
      setDevicesLoading(false);
    }
  };

  const handleToggleDevices = (): void => {
    const next = !devicesOpen;
    setDevicesOpen(next);
    if (next) void loadDevices();
  };

  const handleRevokeDevice = async (device: SyncDeviceInfo): Promise<void> => {
    try {
      await syncController.revokeDevice(device.id);
      toast.success(`已踢出设备「${device.name}」`);
      if (device.id !== meta?.deviceId) {
        await loadDevices();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '踢出设备失败');
    }
  };

  const handleTogglePreLoginE2ee = (checked: boolean): void => {
    setE2eeEnabled(checked);
    if (checked && !e2eeSalt.trim()) {
      setE2eeSalt(generateSaltBase64());
    }
  };

  const handleSaveConnectedE2ee = async (enable: boolean): Promise<void> => {
    setSavingE2ee(true);
    try {
      const res = await syncController.configureE2ee({
        enabled: enable,
        passphrase: e2eePassphrase,
        salt: e2eeSalt
      });
      if (res.enabled) {
        setE2eeSalt(res.salt ?? '');
        toast.success(`已启用端到端加密（指纹 ${res.keyId}）`);
        void syncController.syncNow();
      } else {
        setE2eePassphrase('');
        toast('已切换回默认明文同步');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '更新加密配置失败');
    } finally {
      setSavingE2ee(false);
    }
  };

  const copySalt = async (): Promise<void> => {
    if (!e2eeSalt.trim()) return;
    try {
      await navigator.clipboard.writeText(e2eeSalt.trim());
      toast.success('已复制盐值');
    } catch {
      toast.error('复制失败，请手动选中复制');
    }
  };

  const handleSaveEmbeddingModel = async (): Promise<void> => {
    setEmbedBusy(true);
    try {
      const latest = await desktopApi.loadAiConfig();
      const nextModel = embeddingModel.trim();
      await desktopApi.saveAiConfig({ ...latest, embeddingModel: nextModel });
      if (!nextModel) {
        const status = await desktopApi.getEmbeddingStatus();
        setEmbedStatus(status);
        toast('已关闭本地语义搜索，当前使用关键词全文搜索');
        return;
      }
      const res = await desktopApi.rebuildEmbeddings();
      const status = await desktopApi.getEmbeddingStatus();
      setEmbedStatus(status);
      if (res.error) {
        toast.error(`向量索引未完成：${res.error}`);
      } else if (!status.enabled) {
        toast.error('请先在 AI 助手设置中填写 API Key（或使用本机 Ollama 地址）');
      } else {
        toast.success(`本地语义索引已更新（新增/更新 ${res.indexed}，跳过 ${res.skipped}）`);
      }
    } catch (err) {
      toast.error(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setEmbedBusy(false);
    }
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

        <div className="flex max-h-[76vh] flex-col gap-5 overflow-y-auto px-5 py-4 text-[13px]">
          {/* Appearance */}
          <section>
            <h3 className="mb-2 text-[11.5px] font-semibold tracking-wider text-ink-muted uppercase">
              外观与排版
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
                    {pref === 'system' ? '跟随系统' : pref === 'light' ? '浅色' : '深色'}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={toggleReadingVoice}
                className="cure-wash rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1 text-[12.5px] text-ink"
              >
                正文字体：{readingVoice === 'serif' ? '衬线体' : '无衬线体'}
              </button>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 px-1 text-[12.5px] text-ink-secondary">
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={smartGuides}
                  onChange={toggleSmartGuides}
                  className="accent-[var(--accent-seal)]"
                />
                智能对齐参考线
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={gridSnap}
                  onChange={toggleGridSnap}
                  className="accent-[var(--accent-seal)]"
                />
                20px 网格吸附
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={showDotGrid}
                  onChange={toggleDotGrid}
                  className="accent-[var(--accent-seal)]"
                />
                显示点阵背景
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={showMinimap}
                  onChange={toggleMinimap}
                  className="accent-[var(--accent-seal)]"
                />
                显示小地图
              </label>
            </div>
            <div className="mt-3 rounded-[var(--radius-md)] bg-sunken/70 p-3">
              <div className="mb-1.5 text-[11.5px] font-medium text-ink-secondary">
                界面入口（未勾选时仍可通过 Ctrl+K 或快捷键唤出）
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-[12px] text-ink-secondary">
                {(
                  [
                    { id: 'reading', label: '书摘（PDF / 文档 / 网页）' },
                    { id: 'mindmap', label: '脑图视图' },
                    { id: 'daybook', label: '日记' },
                    { id: 'ledger', label: '表格与看板' },
                    { id: 'widget', label: '交互卡片' },
                    { id: 'ink', label: '手绘画笔' }
                  ] as const
                ).map((m) => (
                  <label key={m.id} className="flex cursor-pointer items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={modules[m.id]}
                      onChange={() => toggleModule(m.id)}
                      className="accent-[var(--accent-seal)]"
                    />
                    {m.label}
                  </label>
                ))}
              </div>
            </div>
          </section>

          {/* Self-hosted sync */}
          <section>
            <h3 className="mb-2 flex items-center gap-1.5 text-[11.5px] font-semibold tracking-wider text-ink-muted uppercase">
              <Cloud size={13.5} />
              {isE2eeActive ? '自托管同步（端到端加密）' : '自托管同步（默认明文）'}
            </h3>
            <div className="rounded-[var(--radius-md)] bg-sunken/70 p-3">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[12px]">
                <span className="text-ink-secondary">
                  存储加密模式：
                  {isE2eeActive ? (
                    <strong className="inline-flex items-center gap-1 text-ink">
                      <Lock size={11.5} className="text-[var(--accent-seal)]" />
                      端到端加密（指纹 <code className="text-[11px]">{session?.e2ee?.keyId}</code>）
                    </strong>
                  ) : (
                    <strong className="text-ink">明文（默认）</strong>
                  )}
                </span>
                <span className="cure-tabular rounded-full bg-paper px-2 py-0.5 text-[11px] text-ink-muted">
                  待同步队列：{outboxCount}
                </span>
              </div>

              {session ? (
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2 rounded-[var(--radius-xs)] bg-paper px-3 py-2 text-[12.5px]">
                    <div className="min-w-0">
                      <div className="font-medium text-ink">已连接：{session.username}</div>
                      <div className="truncate font-mono text-[11px] text-ink-muted">
                        {session.serverUrl} · 状态：
                        {syncState.status === 'syncing'
                          ? '同步中'
                          : syncState.status === 'offline'
                            ? '离线'
                            : syncState.status === 'warning'
                              ? '部分附件待重试'
                              : syncState.status === 'error'
                                ? '出错'
                                : '已同步'}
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
                        <RefreshCw
                          size={12.5}
                          className={syncState.status === 'syncing' ? 'animate-spin' : ''}
                        />
                        同步
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          await syncController.signOut();
                          setDevicesOpen(false);
                          setDevices([]);
                          toast('已断开同步服务器');
                        }}
                        className="cure-wash rounded-[var(--radius-xs)] p-1.5 text-ink-muted hover:text-[var(--sem-danger)]"
                        title="退出登录"
                      >
                        <LogOut size={13.5} />
                      </button>
                    </div>
                  </div>

                  {syncState.lastError && (
                    <div className="rounded-[var(--radius-xs)] bg-[var(--sem-danger-soft)] px-2.5 py-1.5 text-[11.5px] text-[var(--sem-danger)]">
                      {syncState.lastError}
                    </div>
                  )}

                  {/* Connected E2EE config accordion */}
                  <div className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper/70">
                    <button
                      type="button"
                      onClick={() => {
                        setE2eePanelOpen((v) => !v);
                        if (!e2eeSalt.trim()) setE2eeSalt(session.e2ee?.salt || generateSaltBase64());
                      }}
                      className="flex w-full items-center justify-between px-3 py-1.5 text-[12px] text-ink-secondary hover:text-ink"
                    >
                      <span className="inline-flex items-center gap-1.5">
                        <Lock size={12} />
                        端到端加密设置
                      </span>
                      {e2eePanelOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    </button>
                    {e2eePanelOpen && (
                      <div className="flex flex-col gap-2 border-t border-[var(--hairline)] px-3 py-2.5 text-[12px]">
                        <input
                          type="password"
                          value={e2eePassphrase}
                          onChange={(e) => setE2eePassphrase(e.target.value)}
                          placeholder="加密口令（至少 8 位，仅存本机）"
                          className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1 text-[12px] text-ink"
                        />
                        <div className="flex items-center gap-1.5">
                          <input
                            value={e2eeSalt}
                            onChange={(e) => setE2eeSalt(e.target.value)}
                            placeholder="密钥盐值（多设备需一致）"
                            className="min-w-0 flex-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2 py-1 font-mono text-[11px] text-ink"
                          />
                          <button
                            type="button"
                            onClick={() => setE2eeSalt(generateSaltBase64())}
                            className="cure-wash shrink-0 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] px-2 py-1 text-[11px] text-ink"
                          >
                            重新生成
                          </button>
                          <button
                            type="button"
                            onClick={() => void copySalt()}
                            className="cure-wash shrink-0 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] p-1 text-ink-muted"
                            title="复制盐值"
                          >
                            <Copy size={12} />
                          </button>
                        </div>
                        <p className="text-[11px] leading-relaxed text-ink-muted">
                          密钥仅在本机生成，不会上传到服务器。多台设备同步时请填写相同的口令与盐值。
                        </p>
                        <div className="flex items-center justify-end gap-2">
                          {isE2eeActive && (
                            <button
                              type="button"
                              disabled={savingE2ee}
                              onClick={() => void handleSaveConnectedE2ee(false)}
                              className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] px-2.5 py-1 text-[11.5px] text-ink-secondary disabled:opacity-50"
                            >
                              <ShieldOff size={12} />
                              切回明文
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={savingE2ee}
                            onClick={() => void handleSaveConnectedE2ee(true)}
                            className="rounded-[var(--radius-xs)] bg-[var(--accent-seal)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)] disabled:opacity-50"
                          >
                            {savingE2ee ? '生成密钥中…' : isE2eeActive ? '更新口令' : '启用加密'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Connected devices accordion */}
                  <div className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper/70">
                    <button
                      type="button"
                      onClick={handleToggleDevices}
                      className="flex w-full items-center justify-between px-3 py-1.5 text-[12px] text-ink-secondary hover:text-ink"
                    >
                      <span className="inline-flex items-center gap-1.5">
                        <Laptop size={12} />
                        已登录设备
                      </span>
                      {devicesOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    </button>
                    {devicesOpen && (
                      <div className="flex flex-col gap-1.5 border-t border-[var(--hairline)] px-3 py-2 text-[11.5px]">
                        {devicesLoading ? (
                          <div className="py-1 text-ink-muted">正在读取设备列表…</div>
                        ) : devices.length === 0 ? (
                          <div className="py-1 text-ink-muted">暂无设备记录</div>
                        ) : (
                          devices.map((d) => {
                            const isSelf = d.id === meta?.deviceId;
                            const isRevoked = d.revoked_at !== null;
                            return (
                              <div
                                key={d.id}
                                className="flex items-center justify-between gap-2 rounded-[var(--radius-xs)] bg-sunken/60 px-2.5 py-1.5"
                              >
                                <div className="min-w-0">
                                  <div className="flex items-center gap-1.5 truncate font-medium text-ink">
                                    <span className="truncate">{d.name}</span>
                                    {isSelf && (
                                      <span className="shrink-0 rounded bg-paper px-1.5 py-0.2 text-[10px] text-[var(--accent-indigo)]">
                                        当前
                                      </span>
                                    )}
                                    {isRevoked && (
                                      <span className="shrink-0 rounded bg-[var(--sem-danger-soft)] px-1.5 py-0.2 text-[10px] text-[var(--sem-danger)]">
                                        已注销
                                      </span>
                                    )}
                                  </div>
                                  <div className="truncate font-mono text-[10.5px] text-ink-muted">
                                    最近活跃：{new Date(d.last_seen_at).toLocaleString()}
                                  </div>
                                </div>
                                {!isRevoked && (
                                  <button
                                    type="button"
                                    onClick={() => void handleRevokeDevice(d)}
                                    className="cure-wash inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] px-2 py-0.5 text-[11px] text-ink-secondary hover:text-[var(--sem-danger)]"
                                  >
                                    <Trash2 size={11} />
                                    踢出
                                  </button>
                                )}
                              </div>
                            );
                          })
                        )}
                      </div>
                    )}
                  </div>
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
                        ...(e2eeEnabled
                          ? { e2ee: { enabled: true, passphrase: e2eePassphrase, salt: e2eeSalt } }
                          : {})
                      });
                      setPassword('');
                      toast.success(authMode === 'register' ? '注册并连接成功' : '登录并连接成功');
                    } catch (err) {
                      toast.error(`连接失败：${err instanceof Error ? err.message : String(err)}`);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  <div className="flex items-center gap-1.5">
                    <input
                      required
                      value={serverUrl}
                      onChange={(e) => {
                        setServerUrl(e.target.value);
                        setConnResult(null);
                      }}
                      placeholder="https://sync.your-domain.com"
                      className="min-w-0 flex-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 text-[12.5px] text-ink"
                    />
                    <button
                      type="button"
                      disabled={testingConn || !serverUrl.trim()}
                      onClick={() => void handleTestConnection()}
                      className="cure-wash inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1.5 text-[12px] text-ink disabled:opacity-50"
                    >
                      <Wifi size={12.5} />
                      {testingConn ? '测试中…' : '测试连通性'}
                    </button>
                  </div>
                  {connResult && (
                    <div
                      className="rounded-[var(--radius-xs)] px-2.5 py-1 text-[11.5px]"
                      style={{
                        backgroundColor: connResult.ok
                          ? 'var(--sem-success-soft)'
                          : 'var(--sem-danger-soft)',
                        color: connResult.ok ? 'var(--sem-success)' : 'var(--sem-danger)'
                      }}
                    >
                      {connResult.ok
                        ? `服务可达（延迟 ${connResult.latencyMs} ms）`
                        : `测试失败：${connResult.error}`}
                    </div>
                  )}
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

                  {/* Optional E2EE opt-in (unchecked by default) */}
                  <div className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper/70 px-2.5 py-2">
                    <label className="flex cursor-pointer items-center gap-1.5 text-[12px] text-ink-secondary">
                      <input
                        type="checkbox"
                        checked={e2eeEnabled}
                        onChange={(e) => handleTogglePreLoginE2ee(e.target.checked)}
                        className="accent-[var(--accent-seal)]"
                      />
                      <Lock size={12} />
                      启用端到端加密（可选，默认明文）
                    </label>
                    {e2eeEnabled && (
                      <div className="mt-2 flex flex-col gap-1.5">
                        <input
                          required
                          type="password"
                          minLength={8}
                          value={e2eePassphrase}
                          onChange={(e) => setE2eePassphrase(e.target.value)}
                          placeholder="加密口令（至少 8 位，不上传服务器）"
                          className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1 text-[12px] text-ink"
                        />
                        <div className="flex items-center gap-1.5">
                          <input
                            required
                            value={e2eeSalt}
                            onChange={(e) => setE2eeSalt(e.target.value)}
                            placeholder="密钥盐值（多设备需一致）"
                            className="min-w-0 flex-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2 py-1 font-mono text-[11px] text-ink"
                          />
                          <button
                            type="button"
                            onClick={() => setE2eeSalt(generateSaltBase64())}
                            className="cure-wash shrink-0 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] px-2 py-1 text-[11px] text-ink"
                          >
                            生成
                          </button>
                          <button
                            type="button"
                            onClick={() => void copySalt()}
                            className="cure-wash shrink-0 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] p-1 text-ink-muted"
                            title="复制盐值"
                          >
                            <Copy size={12} />
                          </button>
                        </div>
                        <p className="text-[11px] leading-relaxed text-ink-muted">
                          口令与盐值仅保存在本机钥匙串，遗失后服务器无法代为恢复。
                        </p>
                      </div>
                    )}
                  </div>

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
                支持连接自建同步服务（单 Docker 容器即可部署，详见{' '}
                <code>apps/sync-server/docker-compose.yml</code>）。离线编辑会在联网后自动合并，附件按内容自动去重。
              </p>
            </div>
          </section>

          {/* Optional local hybrid semantic search (E2EE-compatible) */}
          <section>
            <h3 className="mb-2 flex items-center gap-1.5 text-[11.5px] font-semibold tracking-wider text-ink-muted uppercase">
              <Search size={13.5} />
              本地语义搜索（可选，兼容端到端加密）
            </h3>
            <div className="rounded-[var(--radius-md)] bg-sunken/70 p-3">
              <div className="flex items-center gap-1.5">
                <input
                  value={embeddingModel}
                  onChange={(e) => setEmbeddingModel(e.target.value)}
                  placeholder="如 nomic-embed-text 或 bge-m3，留空仅关键词搜索"
                  disabled={!isElectronEnv || embedBusy}
                  className="min-w-0 flex-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 text-[12px] text-ink disabled:opacity-60"
                />
                <button
                  type="button"
                  disabled={!isElectronEnv || embedBusy}
                  onClick={() => void handleSaveEmbeddingModel()}
                  className="cure-wash shrink-0 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1.5 text-[12px] text-ink disabled:opacity-50"
                >
                  {embedBusy ? '索引中…' : '保存并索引'}
                </button>
              </div>
              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-muted">
                <span className="min-w-0 flex-1 leading-relaxed">
                  复用 AI 助手接口设置（<code className="font-mono break-all">{aiBaseUrl}</code>），索引仅保存在本机。
                </span>
                {isElectronEnv && embedStatus && (
                  <span className="cure-tabular shrink-0 rounded-full bg-paper px-2 py-0.5 text-ink-secondary">
                    {embedStatus.enabled
                      ? `已索引 ${embedStatus.indexed} / ${embedStatus.total}${embedStatus.indexing ? ' · 更新中' : ''}`
                      : '未启用'}
                  </span>
                )}
              </div>
              {!isElectronEnv && (
                <p className="mt-1 text-[11px] text-ink-muted">仅桌面端支持本地语义搜索。</p>
              )}
              {embedStatus?.lastError && (
                <div className="mt-1.5 rounded-[var(--radius-xs)] bg-[var(--sem-danger-soft)] px-2.5 py-1 text-[11px] text-[var(--sem-danger)]">
                  {embedStatus.lastError}
                </div>
              )}
            </div>
          </section>

          {/* Local vault & bidirectional open export/import */}
          <section>
            <h3 className="mb-2 flex items-center gap-1.5 text-[11.5px] font-semibold tracking-wider text-ink-muted uppercase">
              <HardDrive size={13.5} />
              本地存储与导入导出
            </h3>
            <div className="mb-2.5 truncate rounded-[var(--radius-xs)] bg-sunken/70 px-3 py-2 font-mono text-[11.5px] text-ink-secondary">
              {vaultPath}
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void handleImportFile()}
                className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--accent-seal)]/40 bg-paper px-3 py-1.5 text-[12.5px] font-medium text-ink"
              >
                <Upload size={13.5} className="text-[var(--accent-seal)]" />
                导入 .canvas / .md
              </button>
              <button
                type="button"
                onClick={handleExportMd}
                className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-3 py-1.5 text-[12.5px] text-ink"
              >
                <Download size={13.5} />
                导出笔记 Markdown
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
                onClick={() => void handleExportVaultJson()}
                className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-3 py-1.5 text-[12.5px] text-ink"
              >
                <Database size={13.5} />
                导出整库 JSON 备份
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

            {/* Optional live bidirectional folder mirror */}
            <div className="mt-3 rounded-[var(--radius-md)] bg-sunken/70 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-[12px] font-medium text-ink">
                    <FolderOpen size={13} className="text-ink-muted" />
                    本地文件夹同步（可选）
                  </div>
                  {!isElectronEnv ? (
                    <p className="mt-0.5 text-[11px] text-ink-muted">
                      仅桌面端支持与本地文件夹的 Markdown / .canvas 双向同步。
                    </p>
                  ) : mirrorStatus?.enabled ? (
                    <div className="mt-0.5 space-y-0.5">
                      <div className="truncate font-mono text-[11px] text-ink-secondary" title={mirrorStatus.dir ?? ''}>
                        {mirrorStatus.dir}
                      </div>
                      <div className="cure-tabular text-[11px] text-ink-muted">
                        已同步 {mirrorStatus.leafCount} 张卡片 / {mirrorStatus.deskCount} 个白板
                        {mirrorStatus.lastSyncedAt
                          ? ` · ${new Date(mirrorStatus.lastSyncedAt).toLocaleTimeString()}`
                          : ''}
                      </div>
                    </div>
                  ) : (
                    <p className="mt-0.5 text-[11px] text-ink-muted">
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
                          className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1 text-[11.5px] text-ink disabled:opacity-50"
                        >
                          <RefreshCw size={11.5} className={mirrorBusy ? 'animate-spin' : ''} />
                          立即同步
                        </button>
                        <button
                          type="button"
                          disabled={mirrorBusy}
                          onClick={() => void handleDisableMirror()}
                          className="cure-wash rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1 text-[11.5px] text-ink-secondary hover:text-[var(--sem-danger)] disabled:opacity-50"
                        >
                          停止
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={mirrorBusy}
                        onClick={() => void handlePickMirror()}
                        className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1 text-[11.5px] text-ink disabled:opacity-50"
                      >
                        <FolderOpen size={11.5} />
                        选择同步文件夹
                      </button>
                    )}
                  </div>
                )}
              </div>
              {mirrorStatus?.lastError && (
                <div className="mt-1.5 rounded-[var(--radius-xs)] bg-[var(--sem-danger-soft)] px-2.5 py-1 text-[11px] text-[var(--sem-danger)]">
                  {mirrorStatus.lastError}
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
