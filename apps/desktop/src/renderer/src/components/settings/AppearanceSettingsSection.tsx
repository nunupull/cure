import { useEffect, useState } from 'react';
import { Palette, Search } from 'lucide-react';
import { toast } from 'sonner';
import {
  PAPER_STOCKS,
  type PaperPolarity,
  type PaperStockId,
  type ReadingScale,
  type ReadingVoice
} from '@cure/design-tokens/paper-stocks';
import type { EmbeddingIndexStatusPayload } from '../../../../shared/ipc';
import { desktopApi, isElectronEnv } from '../../store/api';
import { resolveThemePolarity, useUiStore } from '../../store/uiStore';

const STOCK_SWATCH_PREVIEW: Record<
  PaperStockId,
  Record<PaperPolarity, { shell: string; paper: string; ink: string; accent: string }>
> = {
  xuan: {
    light: { shell: '#F8F5EF', paper: '#FCFBF8', ink: '#25221E', accent: '#B83327' },
    dark: { shell: '#1D1B19', paper: '#242529', ink: '#ECE8DF', accent: '#E48977' }
  },
  linen: {
    light: { shell: '#F2F4ED', paper: '#F9FBF6', ink: '#14251B', accent: '#1E6641' },
    dark: { shell: '#161C17', paper: '#1D251F', ink: '#E7ECE2', accent: '#6ECC8C' }
  },
  porcelain: {
    light: { shell: '#F3F6F9', paper: '#FCFDFF', ink: '#131D2D', accent: '#245E99' },
    dark: { shell: '#151A20', paper: '#1E242E', ink: '#E7EBF2', accent: '#6CB1E8' }
  },
  travertine: {
    light: { shell: '#F4EEE6', paper: '#FAF5EE', ink: '#221E19', accent: '#B03824' },
    dark: { shell: '#171A21', paper: '#22242D', ink: '#EDE8DD', accent: '#E48C6F' }
  }
};

const VOICE_OPTIONS: ReadonlyArray<{ id: ReadingVoice; label: string }> = [
  { id: 'sans', label: '无衬线' },
  { id: 'serif', label: '衬线' },
  { id: 'mixed', label: '混排' }
];

const SCALE_OPTIONS: ReadonlyArray<{ id: ReadingScale; label: string }> = [
  { id: 'compact', label: '紧凑' },
  { id: 'standard', label: '标准' },
  { id: 'relaxed', label: '舒展' }
];

export function AppearanceSettingsSection({ open }: { open: boolean }) {
  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const paperStock = useUiStore((s) => s.paperStock);
  const setPaperStock = useUiStore((s) => s.setPaperStock);
  const readingVoice = useUiStore((s) => s.readingVoice);
  const setReadingVoice = useUiStore((s) => s.setReadingVoice);
  const readingScale = useUiStore((s) => s.readingScale);
  const setReadingScale = useUiStore((s) => s.setReadingScale);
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

  const activePolarity = resolveThemePolarity(theme);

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
        <h3 className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold tracking-wider text-ink-muted uppercase">
          <Palette size={13.5} strokeWidth={1.65} />
          外观与排版
        </h3>

        <div className="flex flex-col gap-3 rounded-[var(--radius-md)] bg-sunken/70 p-3">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" role="radiogroup" aria-label="纸张与墨色">
            {PAPER_STOCKS.map((stock) => {
              const selected = paperStock === stock.id;
              const swatch = STOCK_SWATCH_PREVIEW[stock.id][activePolarity];
              return (
                <button
                  key={stock.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => setPaperStock(stock.id)}
                  className="cure-wash flex flex-col gap-1.5 rounded-[var(--radius-sm)] bg-paper p-2 text-left transition-shadow"
                  style={{
                    boxShadow: selected
                      ? '0 0 0 1.5px var(--accent-seal), 0 0 0 4px var(--accent-seal-ring)'
                      : 'inset 0 0 0 1px var(--hairline)'
                  }}
                >
                  <div
                    className="flex h-8 w-full items-center justify-between rounded-[5px] px-2.5"
                    style={{
                      backgroundColor: swatch.shell,
                      boxShadow: 'inset 0 0 0 1px rgba(128,128,128,0.18)'
                    }}
                  >
                    <span
                      className="shrink-0 whitespace-nowrap rounded-[3px] px-1.5 py-0.5 text-[12px] font-semibold"
                      style={{ backgroundColor: swatch.paper, color: swatch.ink }}
                    >
                      文 Aa
                    </span>
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: swatch.accent }}
                    />
                  </div>
                  <div className="flex items-center justify-between px-0.5">
                    <span className="shrink-0 whitespace-nowrap text-[12.5px] font-semibold text-ink">
                      {stock.label}
                    </span>
                    {selected && (
                      <span
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: 'var(--accent-seal)' }}
                        aria-hidden="true"
                      />
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div className="flex flex-col gap-1">
              <span className="whitespace-nowrap text-[12px] font-medium text-ink-secondary">明暗极性</span>
              <div className="flex items-center gap-0.5 rounded-[var(--radius-sm)] bg-paper p-[3px] text-[12px]">
                {(['light', 'dark', 'system'] as const).map((pref) => (
                  <button
                    key={pref}
                    type="button"
                    aria-pressed={theme === pref}
                    onClick={() => setTheme(pref)}
                    className="flex-1 whitespace-nowrap rounded-[5px] px-1 py-1 text-center font-medium transition-colors"
                    style={{
                      backgroundColor: theme === pref ? 'var(--accent-seal-soft)' : 'transparent',
                      color: theme === pref ? 'var(--accent-seal)' : 'var(--ink-secondary)'
                    }}
                  >
                    {pref === 'light' ? '浅色' : pref === 'dark' ? '深色' : '自动'}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <span className="whitespace-nowrap text-[12px] font-medium text-ink-secondary">正文字体</span>
              <div className="flex items-center gap-0.5 rounded-[var(--radius-sm)] bg-paper p-[3px] text-[12px]">
                {VOICE_OPTIONS.map((v) => (
                  <button
                    key={v.id}
                    type="button"
                    aria-pressed={readingVoice === v.id}
                    onClick={() => setReadingVoice(v.id)}
                    className="flex-1 whitespace-nowrap rounded-[5px] px-1 py-1 text-center font-medium transition-colors"
                    style={{
                      backgroundColor: readingVoice === v.id ? 'var(--accent-seal-soft)' : 'transparent',
                      color: readingVoice === v.id ? 'var(--accent-seal)' : 'var(--ink-secondary)'
                    }}
                  >
                    {v.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <span className="whitespace-nowrap text-[12px] font-medium text-ink-secondary">排版尺度</span>
              <div className="flex items-center gap-0.5 rounded-[var(--radius-sm)] bg-paper p-[3px] text-[12px]">
                {SCALE_OPTIONS.map((sc) => (
                  <button
                    key={sc.id}
                    type="button"
                    aria-pressed={readingScale === sc.id}
                    onClick={() => setReadingScale(sc.id)}
                    className="flex-1 whitespace-nowrap rounded-[5px] px-1 py-1 text-center font-medium transition-colors"
                    style={{
                      backgroundColor: readingScale === sc.id ? 'var(--accent-seal-soft)' : 'transparent',
                      color: readingScale === sc.id ? 'var(--accent-seal)' : 'var(--ink-secondary)'
                    }}
                  >
                    {sc.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 px-1 text-[12.5px] text-ink-secondary">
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
            顶栏与侧栏功能入口（关闭后仍可通过 Ctrl+K 唤起）
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-[12px] text-ink-secondary">
            {(
              [
                { id: 'reading', label: '书摘（PDF / 文档 / 网页）' },
                { id: 'mindmap', label: '脑图视图' },
                { id: 'graph', label: '知识图谱' },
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
          <Search size={13.5} strokeWidth={1.65} />
          本地语义搜索（可选，兼容端到端加密）
        </h3>
        <div className="rounded-[var(--radius-md)] bg-sunken/70 p-3">
          <div className="flex items-center gap-1.5">
            <input
              value={embeddingModel}
              onChange={(e) => setEmbeddingModel(e.target.value)}
              placeholder="如 qwen3-embedding:0.6b、bge-m3 或 text-embedding-3-small，留空仅关键词搜索"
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
