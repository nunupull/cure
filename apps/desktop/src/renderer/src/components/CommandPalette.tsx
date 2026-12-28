import { useEffect, useMemo, useState } from 'react';
import { Command } from 'cmdk';
import { toast } from 'sonner';
import {
  BookMarked,
  BookOpen,
  BookmarkPlus,
  CalendarDays,
  Columns2,
  FileText,
  Gauge,
  Grid2x2,
  Layers,
  LayoutDashboard,
  LayoutTemplate,
  Library,
  Map as MapIcon,
  Maximize,
  Moon,
  Network,
  Plus,
  Search,
  Settings,
  Share2,
  Sparkles,
  Sun,
  Table2,
  Type
} from 'lucide-react';
import {
  STARTER_DESK_TEMPLATES,
  formatDaybookDate,
  isSubDeskPortalLeaf,
  type Leaf,
  type SearchHit
} from '@cure/core';
import type { SourceSearchHit } from '../../../shared/ipc';
import { desktopApi } from '../store/api';
import { useUiStore } from '../store/uiStore';
import {
  applyDeskTemplateToVault,
  loadSavedUserDeskTemplates,
  saveCurrentDeskAsUserTemplate
} from '../store/vault/bundleBenchmarkActions';
import { useVaultStore } from '../store/vaultStore';
import {
  filterPaletteSearchResults,
  parseSearchQueryFacets,
  tokenizeHighlightedSnippet
} from './desk/commandSearchUtils';
import { createSubDeskAndPlacePortal, useSubDeskNavStore } from './desk/subDeskActions';

interface PaletteAction {
  id: string;
  label: string;
  keywords: string;
  hint?: string;
  icon: typeof Search;
  run: () => void;
}

function HighlightedSnippet({ snippet, fallbackQuery }: { snippet: string; fallbackQuery: string }) {
  const segs = tokenizeHighlightedSnippet(snippet, fallbackQuery);
  return (
    <div className="truncate text-[12px] text-ink-muted">
      {segs.map((seg, idx) =>
        seg.highlighted ? (
          <mark key={idx} className="rounded-[2px] bg-[var(--hl-amber)]/40 px-0.5 font-medium text-ink">
            {seg.text}
          </mark>
        ) : (
          <span key={idx}>{seg.text}</span>
        )
      )}
    </div>
  );
}

export function CommandPalette() {
  const open = useUiStore((s) => s.commandPaletteOpen);
  const scope = useUiStore((s) => s.commandPaletteScope);
  const close = useUiStore((s) => s.closeCommandPalette);
  const activeDeskId = useUiStore((s) => s.activeDeskId);
  const openDesk = useUiStore((s) => s.openDesk);
  const setPage = useUiStore((s) => s.setPage);
  const setViewMode = useUiStore((s) => s.setViewMode);
  const setTheme = useUiStore((s) => s.setTheme);
  const theme = useUiStore((s) => s.theme);
  const toggleReadingVoice = useUiStore((s) => s.toggleReadingVoice);
  const toggleDotGrid = useUiStore((s) => s.toggleDotGrid);
  const toggleMinimap = useUiStore((s) => s.toggleMinimap);
  const requestFitView = useUiStore((s) => s.requestFitView);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);
  const setAssistantOpen = useUiStore((s) => s.setAssistantOpen);
  const setDaybookDate = useUiStore((s) => s.setDaybookDate);
  const openSource = useUiStore((s) => s.openSource);

  const leaves = useVaultStore((s) => s.leaves);
  const sources = useVaultStore((s) => s.sources);
  const desks = useVaultStore((s) => s.desks);
  const placements = useVaultStore((s) => s.placements);
  const placementIdsByLeaf = useVaultStore((s) => s.placementIdsByLeaf);
  const ensureAllLeavesLoaded = useVaultStore((s) => s.ensureAllLeavesLoaded);
  const createDesk = useVaultStore((s) => s.createDesk);
  const createLeafOnDesk = useVaultStore((s) => s.createLeafOnDesk);
  const jumpToLeafLocation = useVaultStore((s) => s.jumpToLeafLocation);
  const createBenchmarkDesk = useVaultStore((s) => s.createBenchmarkDesk);

  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [sourceHits, setSourceHits] = useState<SourceSearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  const facets = useMemo(() => parseSearchQueryFacets(query), [query]);

  useEffect(() => {
    if (open) void ensureAllLeavesLoaded();
  }, [open, ensureAllLeavesLoaded]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setHits([]);
      setSourceHits([]);
      setSearching(false);
      return;
    }
    if (!facets.textQuery && !facets.hasFacets) {
      setHits([]);
      setSourceHits([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(async () => {
      if (facets.hasFacets) await ensureAllLeavesLoaded();
      const [res, srcRes] = facets.textQuery
        ? await Promise.all([
            desktopApi.searchLeaves(facets.textQuery, 36),
            scope === 'global'
              ? desktopApi.searchSources(facets.textQuery, 12).catch(() => [])
              : Promise.resolve([])
          ])
        : [[], []];
      if (cancelled) return;
      const store = useVaultStore.getState();
      const filtered = filterPaletteSearchResults({
        facets,
        ftsLeafHits: res,
        ftsSourceHits: srcRes,
        leaves: store.leaves,
        sources: store.sources,
        placements: store.placements,
        placementIdsByLeaf: store.placementIdsByLeaf,
        scope,
        activeDeskId
      });
      setHits(filtered.leafHits);
      setSourceHits(filtered.sourceHits);
      setSearching(false);
    }, 85);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, facets, scope, activeDeskId, leaves, sources, placements, placementIdsByLeaf, ensureAllLeavesLoaded]);

  const savedTemplates = useMemo(() => (open ? loadSavedUserDeskTemplates() : []), [open, desks.size]);

  const recentLeaves = useMemo<Leaf[]>(
    () =>
      [...leaves.values()]
        .filter((l) => l.deletedAtHlc === null && !l.id.startsWith('bench-leaf-') && !isSubDeskPortalLeaf(l))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 8),
    [leaves]
  );

  const allActions = useMemo<PaletteAction[]>(
    () => [
      { id: 'view-desk', label: '切换白板视图', keywords: 'desk canvas whiteboard 白板 画布 空间', hint: 'Ctrl+1', icon: LayoutDashboard, run: () => { if (activeDeskId) openDesk(activeDeskId); setViewMode('desk'); } },
      { id: 'split', label: '切换左右分屏对照', keywords: 'split 分屏 对照 双栏 白板 笔记 长文', hint: 'Ctrl+2', icon: Columns2, run: () => { if (activeDeskId) openDesk(activeDeskId); setViewMode('split'); } },
      { id: 'view-manuscript', label: '切换笔记手稿视图', keywords: 'manuscript note draft 笔记 手稿 长文 连续成稿', hint: 'Ctrl+3', icon: BookOpen, run: () => { if (activeDeskId) openDesk(activeDeskId); setViewMode('manuscript'); } },
      { id: 'mindmap', label: '切换脑图视图', keywords: 'mindmap 脑图 思维导图 树图', hint: 'Ctrl+4', icon: Network, run: () => { if (activeDeskId) openDesk(activeDeskId); setViewMode('mindmap'); } },
      { id: 'view-graph', label: '切换知识图谱视图', keywords: 'graph network relation 知识图谱 图谱 关系网 双链', hint: 'Ctrl+5', icon: Share2, run: () => { if (activeDeskId) openDesk(activeDeskId); setViewMode('graph'); } },
      { id: 'reading', label: '打开书摘（PDF / 文档 / 网页）', keywords: 'pdf doc docx web 书摘 阅读 文献 文档 网页 剪藏 摘录', icon: BookMarked, run: () => setPage('reading') },
      { id: 'daybook', label: '打开日记', keywords: 'daybook journal diary daily 日记 日志 每日', hint: 'Ctrl+D', icon: CalendarDays, run: () => { setDaybookDate(formatDaybookDate(new Date())); setPage('daybook'); } },
      { id: 'ledger', label: '打开表格与看板', keywords: 'ledger table kanban 表格 看板 数据库 列表', hint: 'Ctrl+L', icon: Table2, run: () => setPage('ledger') },
      { id: 'library', label: '打开卡片库（全部卡片）', keywords: 'library all cards 卡片库 全部 卡片', icon: Library, run: () => setPage('library') },
      { id: 'unplaced-cards', label: '查看未入板卡片', keywords: 'unplaced inbox orphan 未入板 未放入 收集箱 游离 卡片库', icon: Library, run: () => { useSubDeskNavStore.getState().setLibraryFilterIntent('unplaced'); setPage('library'); } },
      ...(activeDeskId
        ? [
            { id: 'create-subdesk', label: '在当前白板新建子白板', keywords: 'subdesk portal nested board 子白板 嵌套 分层 子课题', icon: Layers, run: () => { createSubDeskAndPlacePortal({ hostDeskId: activeDeskId }); } },
            {
              id: 'save-desk-template',
              label: '保存当前白板为复用模板',
              keywords: 'template save board 模板 保存 复用 白板结构',
              icon: BookmarkPlus,
              run: () => {
                const saved = saveCurrentDeskAsUserTemplate(activeDeskId);
                if (saved) toast.success(`已保存白板模板「${saved.title}」`);
              }
            }
          ]
        : []),
      ...STARTER_DESK_TEMPLATES.map((tpl) => ({
        id: `tpl:${tpl.id}`,
        label: `从模板新建白板：${tpl.title}`,
        keywords: `template 模板 ${tpl.title} ${tpl.keywords}`,
        icon: LayoutTemplate,
        run: () => {
          const d = applyDeskTemplateToVault(tpl);
          toast.success(`已新建模板白板「${d.title}」`);
        }
      })),
      ...savedTemplates.map((st) => ({
        id: `user-tpl:${st.id}`,
        label: `从自定义模板新建：${st.title}`,
        keywords: `template 自定义 模板 ${st.title}`,
        icon: LayoutTemplate,
        run: () => {
          const d = applyDeskTemplateToVault(st.bundle, { titleOverride: st.title });
          toast.success(`已新建白板「${d.title}」`);
        }
      })),
      { id: 'ai', label: '打开 AI 助手', keywords: 'ai assistant 助手', hint: 'Ctrl+J', icon: Sparkles, run: () => setAssistantOpen(true) },
      { id: 'voice', label: '切换正文字体（衬线体 / 无衬线体）', keywords: 'font serif sans 字体 衬线 无衬线 排版', icon: Type, run: () => toggleReadingVoice() },
      { id: 'grid', label: '显示 / 隐藏点阵背景', keywords: 'grid dot 点阵 网格', icon: Grid2x2, run: () => toggleDotGrid() },
      { id: 'minimap', label: '显示 / 隐藏小地图', keywords: 'minimap 小地图 缩略图', icon: MapIcon, run: () => toggleMinimap() },
      { id: 'fit', label: '全局居中视野', keywords: 'fit zoom 居中 适配', hint: 'Shift+1', icon: Maximize, run: () => requestFitView() },
      { id: 'settings', label: '同步与设置', keywords: 'settings sync e2ee import export 设置 同步 导入 导出', icon: Settings, run: () => setSettingsOpen(true) }
    ],
    [activeDeskId, openDesk, requestFitView, savedTemplates, setAssistantOpen, setDaybookDate, setPage, setSettingsOpen, setViewMode, toggleDotGrid, toggleMinimap, toggleReadingVoice]
  );

  const trimmed = query.trim().toLowerCase();
  const actionNeedle = facets.textQuery.toLowerCase();
  const matchedActions = useMemo(() => {
    if (!actionNeedle || facets.hasFacets) return [];
    const base = allActions.filter(
      (a) => a.label.toLowerCase().includes(actionNeedle) || a.keywords.toLowerCase().includes(actionNeedle)
    );
    if (/bench|压测|10000/.test(actionNeedle)) {
      base.unshift({
        id: 'bench-10k',
        label: '性能压测：生成 10,000 张卡片（临时内存白板）',
        keywords: 'bench 压测 10000',
        icon: Gauge,
        run: () => {
          const { buildMs } = createBenchmarkDesk(10000);
          toast.success(`已生成 10,000 张临时卡片（耗时 ${buildMs} ms，不写入数据库）`);
        }
      });
    }
    return base;
  }, [allActions, actionNeedle, facets.hasFacets, createBenchmarkDesk]);

  if (!open) return null;

  const jumpToLeaf = async (leafId: string): Promise<void> => {
    await jumpToLeafLocation(leafId);
    close();
  };

  return (
    <div
      className="fixed inset-0 flex items-start justify-center bg-[var(--surface-scrim)] pt-[14vh]"
      style={{ zIndex: 'var(--z-modal)' }}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="全局搜索与命令"
        className="cure-elevated cure-pop-in w-full max-w-lg overflow-hidden rounded-[var(--radius-lg)]"
        style={{ boxShadow: 'var(--shadow-modal)' }}
      >
        <Command shouldFilter={false} label="全局搜索与命令">
          <div className="flex items-center gap-2.5 border-b border-[var(--hairline)] px-4 py-3">
            <Search size={16} className="text-ink-muted" />
            <Command.Input
              autoFocus
              value={query}
              onValueChange={setQuery}
              placeholder={
                scope === 'desk'
                  ? '搜索当前白板卡片（支持 #父/子 标签筛选）…'
                  : '搜索卡片、PDF 全文或命令（支持 #标签 / is:pdf / is:unplaced）…'
              }
              className="w-full border-none bg-transparent text-[14px] text-ink placeholder:text-ink-faint focus-visible:shadow-none focus-visible:outline-none"
            />
            <kbd className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[12px] text-ink-muted">ESC</kbd>
          </div>

          {facets.hasFacets && (
            <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--hairline)] bg-shell/45 px-4 py-1.5 text-[12px]">
              {facets.tagFilters.map((tf) => (
                <span key={tf} className="rounded-full bg-[var(--accent-seal-soft)] px-2 py-0.5 font-medium text-[var(--accent-seal)]">
                  #{tf}
                </span>
              ))}
              {facets.onlyPdf && (
                <span className="rounded-full bg-[var(--accent-indigo-soft)] px-2 py-0.5 font-medium text-[var(--accent-indigo)]">
                  仅 PDF 文献
                </span>
              )}
              {facets.onlyUnplaced && (
                <span className="rounded-full bg-sunken px-2 py-0.5 font-medium text-ink-secondary">
                  仅未入板卡片
                </span>
              )}
            </div>
          )}

          <Command.List className="max-h-80 overflow-y-auto py-1.5">
            {trimmed && !searching && hits.length === 0 && sourceHits.length === 0 && matchedActions.length === 0 && (
              <Command.Empty>未找到匹配的卡片、文献或命令</Command.Empty>
            )}

            {matchedActions.length > 0 && (
              <Command.Group heading="命令">
                {matchedActions.map((a) => {
                  const Icon = a.icon;
                  return (
                    <Command.Item key={a.id} value={a.id} onSelect={() => { a.run(); close(); }}>
                      <span className="flex items-center gap-2.5">
                        <Icon size={14.5} className="text-ink-muted" />
                        {a.label}
                      </span>
                      {a.hint && <span className="font-mono text-[12px] text-ink-faint">{a.hint}</span>}
                    </Command.Item>
                  );
                })}
              </Command.Group>
            )}

            {hits.length > 0 && (
              <Command.Group heading={scope === 'desk' ? '当前白板命中' : '全文搜索'}>
                {hits.map((h) => (
                  <Command.Item key={h.leafId} value={h.leafId} onSelect={() => void jumpToLeaf(h.leafId)}>
                    <div className="flex min-w-0 items-start gap-2.5">
                      <FileText size={14.5} className="mt-0.5 shrink-0 text-ink-muted" />
                      <div className="min-w-0">
                        <div className="truncate font-medium text-ink">{h.title}</div>
                        {h.snippet && <HighlightedSnippet snippet={h.snippet} fallbackQuery={facets.textQuery} />}
                      </div>
                    </div>
                  </Command.Item>
                ))}
              </Command.Group>
            )}

            {sourceHits.length > 0 && (
              <Command.Group heading="文献与剪藏">
                {sourceHits.map((sh) => (
                  <Command.Item
                    key={`${sh.sourceId}:${sh.page}`}
                    value={`src:${sh.sourceId}:${sh.page}`}
                    onSelect={() => {
                      openSource(sh.sourceId, sh.page > 0 ? { page: sh.page } : undefined);
                      close();
                    }}
                  >
                    <div className="flex min-w-0 items-start gap-2.5">
                      <BookMarked size={14.5} className="mt-0.5 shrink-0 text-[var(--accent-indigo)]" />
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-ink">{sh.title}</span>
                          {sh.page > 0 && (
                            <span className="cure-tabular shrink-0 rounded bg-sunken px-1 py-0.2 text-[12px] text-ink-muted">
                              P.{sh.page}
                            </span>
                          )}
                        </div>
                        {sh.snippet && <HighlightedSnippet snippet={sh.snippet} fallbackQuery={facets.textQuery} />}
                      </div>
                    </div>
                  </Command.Item>
                ))}
              </Command.Group>
            )}

            {!trimmed && (
              <>
                {recentLeaves.length > 0 && (
                  <Command.Group heading="最近编辑卡片">
                    {recentLeaves.map((leaf) => (
                      <Command.Item key={`recent:${leaf.id}`} value={`recent:${leaf.id}`} onSelect={() => void jumpToLeaf(leaf.id)}>
                        <span className="flex min-w-0 items-center gap-2.5">
                          <FileText size={14} className="shrink-0 text-ink-muted" />
                          <span className="truncate text-ink">{leaf.title || '未命名卡片'}</span>
                        </span>
                      </Command.Item>
                    ))}
                  </Command.Group>
                )}

                <Command.Group heading="白板">
                  {[...desks.values()].map((d) => (
                    <Command.Item key={d.id} value={d.id} onSelect={() => { openDesk(d.id); close(); }}>
                      <span className="flex items-center gap-2.5">
                        <LayoutDashboard size={14.5} className="text-ink-muted" />
                        {d.title}
                      </span>
                    </Command.Item>
                  ))}
                </Command.Group>

                <Command.Group heading="研究模板">
                  {STARTER_DESK_TEMPLATES.map((tpl) => (
                    <Command.Item
                      key={`quick-tpl:${tpl.id}`}
                      value={`quick-tpl:${tpl.id}`}
                      onSelect={() => {
                        const d = applyDeskTemplateToVault(tpl);
                        toast.success(`已新建模板白板「${d.title}」`);
                        close();
                      }}
                    >
                      <span className="flex items-center gap-2.5">
                        <LayoutTemplate size={14.5} className="text-[var(--accent-seal)]" />
                        <span>从模板新建：{tpl.title}</span>
                      </span>
                    </Command.Item>
                  ))}
                </Command.Group>

                <Command.Group heading="快捷操作">
                  {activeDeskId && (
                    <>
                      <Command.Item value="new-leaf" onSelect={() => { createLeafOnDesk(activeDeskId, { focus: true }); close(); }}>
                        <span className="flex items-center gap-2.5">
                          <Plus size={14.5} className="text-ink-muted" />
                          在当前白板新建卡片
                        </span>
                        <span className="font-mono text-[12px] text-ink-faint">N</span>
                      </Command.Item>
                      <Command.Item value="new-subdesk-portal" onSelect={() => { createSubDeskAndPlacePortal({ hostDeskId: activeDeskId }); close(); }}>
                        <span className="flex items-center gap-2.5">
                          <Layers size={14.5} className="text-[var(--accent-indigo)]" />
                          在当前白板新建子白板
                        </span>
                      </Command.Item>
                      <Command.Item
                        value="save-current-desk-template"
                        onSelect={() => {
                          const saved = saveCurrentDeskAsUserTemplate(activeDeskId);
                          if (saved) toast.success(`已保存白板模板「${saved.title}」`);
                          close();
                        }}
                      >
                        <span className="flex items-center gap-2.5">
                          <BookmarkPlus size={14.5} className="text-ink-muted" />
                          保存当前白板为复用模板
                        </span>
                      </Command.Item>
                    </>
                  )}
                  <Command.Item value="new-desk" onSelect={() => { const d = createDesk('未命名白板'); openDesk(d.id); close(); }}>
                    <span className="flex items-center gap-2.5">
                      <Plus size={14.5} className="text-ink-muted" />
                      新建空白白板
                    </span>
                  </Command.Item>
                  <Command.Item value="switch-desk-view" onSelect={() => { if (activeDeskId) openDesk(activeDeskId); setViewMode('desk'); close(); }}>
                    <span className="flex items-center gap-2.5"><LayoutDashboard size={14.5} className="text-ink-muted" />切换白板视图</span>
                    <span className="font-mono text-[12px] text-ink-faint">Ctrl+1</span>
                  </Command.Item>
                  <Command.Item value="switch-manuscript-view" onSelect={() => { if (activeDeskId) openDesk(activeDeskId); setViewMode('manuscript'); close(); }}>
                    <span className="flex items-center gap-2.5"><BookOpen size={14.5} className="text-ink-muted" />切换笔记手稿视图</span>
                    <span className="font-mono text-[12px] text-ink-faint">Ctrl+3</span>
                  </Command.Item>
                  <Command.Item value="switch-graph-view" onSelect={() => { if (activeDeskId) openDesk(activeDeskId); setViewMode('graph'); close(); }}>
                    <span className="flex items-center gap-2.5"><Share2 size={14.5} className="text-ink-muted" />切换知识图谱视图</span>
                    <span className="font-mono text-[12px] text-ink-faint">Ctrl+5</span>
                  </Command.Item>
                  <Command.Item value="toggle-theme" onSelect={() => { setTheme(theme === 'dark' ? 'light' : 'dark'); close(); }}>
                    <span className="flex items-center gap-2.5">
                      {theme === 'dark' ? <Sun size={14.5} /> : <Moon size={14.5} />}
                      切换为{theme === 'dark' ? '浅色' : '深色'}主题
                    </span>
                  </Command.Item>
                </Command.Group>
              </>
            )}
          </Command.List>
        </Command>
      </div>
    </div>
  );
}
