import { useEffect, useState } from 'react';
import { Search } from 'lucide-react';
import { toast } from 'sonner';
import type { EmbeddingIndexStatusPayload } from '../../../../shared/ipc';
import { desktopApi, isElectronEnv } from '../../store/api';
import { useUiStore } from '../../store/uiStore';

export function AppearanceSettingsSection({ open }: { open: boolean }) {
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

  const [embeddingModel, setEmbeddingModel] = useState('');
  const [aiBaseUrl, setAiBaseUrl] = useState('http://127.0.0.1:11434/v1');
  const [embedStatus, setEmbedStatus] = useState<EmbeddingIndexStatusPayload | null>(null);
  const [embedBusy, setEmbedBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    void desktopApi.getEmbeddingStatus().then(setEmbedStatus).catch(() => {});
    void desktopApi
      .loadAiConfig()
      .then((cfg) => {
        setEmbeddingModel(cfg.embeddingModel ?? '');
        setAiBaseUrl(cfg.baseUrl || 'http://127.0.0.1:11434/v1');
      })
      .catch(() => {});
  }, [open]);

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

  return (
    <>
      <section>
        <h3 className="mb-2 text-[12px] font-semibold tracking-wider text-ink-muted uppercase">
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
          <div className="mb-1.5 text-[12px] font-medium text-ink-secondary">
            侧栏功能入口（关闭后仍可通过 Ctrl+K 唤起）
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

      <section>
        <h3 className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold tracking-wider text-ink-muted uppercase">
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
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[12px] text-ink-secondary">
            <span>
              本机向量检索接口：<code className="font-mono break-all">{aiBaseUrl}</code>
            </span>
            {isElectronEnv && embedStatus && (
              <span className="cure-tabular shrink-0 rounded-full bg-paper px-2 py-0.5 text-ink">
                {embedStatus.enabled
                  ? `已索引 ${embedStatus.indexed} / ${embedStatus.total}${embedStatus.indexing ? ' · 更新中' : ''}`
                  : '未启用'}
              </span>
            )}
          </div>
          {embedStatus?.lastError && (
            <div className="mt-1.5 rounded-[var(--radius-xs)] bg-[var(--sem-danger-soft)] px-2.5 py-1 text-[12px] text-[var(--sem-danger)]">
              {embedStatus.lastError}
            </div>
          )}
        </div>
      </section>
    </>
  );
}
