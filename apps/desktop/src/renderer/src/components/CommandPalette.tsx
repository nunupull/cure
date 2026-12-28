import { useEffect, useMemo, useRef, useState } from 'react';
import { Command } from 'cmdk';
import { toast } from 'sonner';
import {
  BookMarked,
  BookOpen,
  BookmarkPlus,
  FileText,
  Gauge,
  Layers,
  LayoutDashboard,
  LayoutTemplate,
  Moon,
  Plus,
  Search,
  Share2,
  Sun
} from 'lucide-react';
import {
  STARTER_DESK_TEMPLATES,
  type Leaf,
  type SearchHit
} from '@cure/core';
import type { SourceSearchHit } from '../../../shared/ipc';
import { useDialogFocusTrap } from '../hooks/useDialogFocusTrap';
import { desktopApi } from '../store/api';
import { useUiStore } from '../store/uiStore';
import {
  applyDeskTemplateToVault,
  loadSavedUserDeskTemplates,
  saveCurrentDeskAsUserTemplate
} from '../store/vault/bundleBenchmarkActions';
import { getSyncedVaultRelationIndex } from '../store/vault/vaultRuntime';
import { useVaultStore } from '../store/vaultStore';
import {
  filterPaletteSearchResults,
  parseSearchQueryFacets,
  tokenizeHighlightedSnippet
} from './desk/commandSearchUtils';
import { createSubDeskAndPlacePortal } from './desk/subDeskActions';
import {
  buildAllPaletteCommands,
  buildAppearancePaletteActions,
  type PaletteAppearanceAction
} from './ui/commandPaletteAppearanceActions';

function HighlightedSnippet({ snippet, fallbackQuery }: { snippet: string; fallbackQuery: string }) {
  const segs = tokenizeHighlightedSnippet(snippet, fallbackQuery);
  return (
    <div className="truncate text-[12px] text-ink-muted">
      {segs.map((seg, idx) =>
        seg.highlighted ? (
          <mark key={idx} className="rounded-[4px] bg-[var(--hl-amber)]/40 px-0.5 font-medium text-ink">
            {seg.text}
          </mark>
        ) : (
          <span key={idx}>{seg.text}</span>
        )
      )}
    </div>
  );
}

/**
 * Outer gate holds zero `useVaultStore` subscriptions while closed (`0 ms` idle typing cost).
 */
export function CommandPalette() {
  const open = useUiStore((s) => s.commandPaletteOpen);
  if (!open) return null;
  return <OpenCommandPalette />;
}

function OpenCommandPalette() {
  const scope = useUiStore((s) => s.commandPaletteScope);
  const close = useUiStore((s) => s.closeCommandPalette);
  const activeDeskId = useUiStore((s) => s.activeDeskId);
  const openDesk = useUiStore((s) => s.openDesk);
  const setPage = useUiStore((s) => s.setPage);
  const setViewMode = useUiStore((s) => s.setViewMode);
  const setTheme = useUiStore((s) => s.setTheme);
  const theme = useUiStore((s) => s.theme);
  const readingVoice = useUiStore((s) => s.readingVoice);
  const toggleReadingVoice = useUiStore((s) => s.toggleReadingVoice);
  const paperStock = useUiStore((s) => s.paperStock);
  const setPaperStock = useUiStore((s) => s.setPaperStock);
  const setReadingVoice = useUiStore((s) => s.setReadingVoice);
  const readingScale = useUiStore((s) => s.readingScale);
  const setReadingScale = useUiStore((s) => s.setReadingScale);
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

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useDialogFocusTrap({
    open: true,
    containerRef: dialogRef,
    onClose: close,
    initialFocusRef: inputRef
  });

  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [sourceHits, setSourceHits] = useState<SourceSearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  const facets = useMemo(() => parseSearchQueryFacets(query), [query]);

  useEffect(() => {
    void ensureAllLeavesLoaded();
  }, [ensureAllLeavesLoaded]);

  useEffect(() => {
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
        activeDeskId,
        relationIndex: getSyncedVaultRelationIndex(store.leaves)
      });
      setHits(filtered.leafHits);
      setSourceHits(filtered.sourceHits);
      setSearching(false);
    }, 85);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [facets, scope, activeDeskId, leaves, sources, placements, placementIdsByLeaf, ensureAllLeavesLoaded]);

  const savedTemplates = useMemo(() => loadSavedUserDeskTemplates(), [desks.size]);
  const liveDesks = useMemo(
    () =>
      [...desks.values()].filter(
        (d) => d.deletedAtHlc === null && !d.id.startsWith('bench-desk-')
      ),
    [desks]
  );

  const recentLeaves = useMemo<Leaf[]>(() => {
    const rel = getSyncedVaultRelationIndex(leaves);
    const top: Leaf[] = [];
    let minUpdatedAt = -Infinity;
    for (const l of leaves.values()) {
      if (l.deletedAtHlc !== null || l.id.startsWith('bench-leaf-') || rel.isPortalLeaf(l)) continue;
      if (top.length < 8) {
        top.push(l);
        if (top.length === 8) {
          top.sort((a, b) => b.updatedAt - a.updatedAt);
          minUpdatedAt = top[7]!.updatedAt;
        }
      } else if (l.updatedAt > minUpdatedAt) {
        top[7] = l;
        for (let i = 7; i > 0 && top[i]!.updatedAt > top[i - 1]!.updatedAt; i--) {
          const tmp = top[i - 1]!;
          top[i - 1] = top[i]!;
          top[i] = tmp;
        }
        minUpdatedAt = top[7]!.updatedAt;
      }
    }
    if (top.length > 1 && top.length < 8) {
      top.sort((a, b) => b.updatedAt - a.updatedAt);
    }
    return top;
  }, [leaves]);

  const appearanceActions = useMemo(
    () =>
      buildAppearancePaletteActions({
        paperStock,
        setPaperStock,
        readingVoice,
        setReadingVoice,
        toggleReadingVoice,
        readingScale,
        setReadingScale
      }),
    [paperStock, setPaperStock, readingVoice, setReadingVoice, toggleReadingVoice, readingScale, setReadingScale]
  );

  const allActions = useMemo<PaletteAppearanceAction[]>(
    () =>
      buildAllPaletteCommands({
        activeDeskId,
        savedTemplates,
        appearanceActions,
        openDesk,
        setViewMode,
        setPage,
        setDaybookDate,
        setAssistantOpen,
        toggleDotGrid,
        toggleMinimap,
        requestFitView,
        setSettingsOpen
      }),
    [activeDeskId, appearanceActions, openDesk, requestFitView, savedTemplates, setAssistantOpen, setDaybookDate, setPage, setSettingsOpen, setViewMode, toggleDotGrid, toggleMinimap]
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
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="全局搜索与命令"
        className="cure-elevated cure-pop-in w-full max-w-lg overflow-hidden rounded-[16px]"
        style={{ boxShadow: 'var(--shadow-modal)' }}
      >
        <Command shouldFilter={false} label="全局搜索与命令">
          <div className="flex items-center gap-2.5 border-b border-[var(--hairline)] px-4 py-3">
            <Search size={16} strokeWidth={1.65} className="text-ink-muted" />
            <Command.Input
              ref={inputRef}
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
            <kbd className="ui-protocol-badge text-ink-muted">ESC</kbd>
          </div>

          {facets.hasFacets && (
            <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--hairline)] bg-shell/45 px-4 py-1.5 text-[12px]">
              {facets.tagFilters.map((tf) => (
                <span key={tf} className="rounded-full bg-[var(--accent-seal-soft)] px-2 py-0.5 font-medium text-[var(--accent-seal)]">#{tf}</span>
              ))}
              {facets.onlyPdf && (
                <span className="rounded-full bg-[var(--accent-indigo-soft)] px-2 py-0.5 font-medium text-[var(--accent-indigo)]">仅 PDF 文献</span>
              )}
              {facets.onlyUnplaced && (
                <span className="rounded-full bg-sunken px-2 py-0.5 font-medium text-ink-secondary">仅未入板卡片</span>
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
                        <Icon size={14.5} strokeWidth={1.65} className="text-ink-muted" />
                        {a.label}
                      </span>
                      {a.hint && <span className="ui-protocol-badge text-ink-muted">{a.hint}</span>}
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
                      <FileText size={14.5} strokeWidth={1.65} className="mt-0.5 shrink-0 text-ink-muted" />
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
                    onSelect={() => { openSource(sh.sourceId, sh.page > 0 ? { page: sh.page } : undefined); close(); }}
                  >
                    <div className="flex min-w-0 items-start gap-2.5">
                      <BookMarked size={14.5} strokeWidth={1.65} className="mt-0.5 shrink-0 text-[var(--accent-indigo)]" />
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-ink">{sh.title}</span>
                          {sh.page > 0 && <span className="ui-protocol-badge text-ink-muted">P.{sh.page}</span>}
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
                          <FileText size={14} strokeWidth={1.65} className="shrink-0 text-ink-muted" />
                          <span className="truncate text-ink">{leaf.title || '未命名卡片'}</span>
                        </span>
                      </Command.Item>
                    ))}
                  </Command.Group>
                )}

                <Command.Group heading="白板">
                  {liveDesks.map((d) => (
                    <Command.Item key={d.id} value={d.id} onSelect={() => { openDesk(d.id); close(); }}>
                      <span className="flex items-center gap-2.5">
                        <LayoutDashboard size={14.5} strokeWidth={1.65} className="text-ink-muted" />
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
                        <LayoutTemplate size={14.5} strokeWidth={1.65} className="text-[var(--accent-seal)]" />
                        <span>从模板新建：{tpl.title}</span>
                      </span>
                    </Command.Item>
                  ))}
                </Command.Group>

                <Command.Group heading="快捷操作">
                  {activeDeskId && (
                    <>
                      <Command.Item value="new-leaf" onSelect={() => { createLeafOnDesk(activeDeskId, { focus: true }); close(); }}>
                        <span className="flex items-center gap-2.5"><Plus size={14.5} strokeWidth={1.65} className="text-ink-muted" />在当前白板新建卡片</span>
                        <span className="ui-protocol-badge text-ink-muted">N</span>
                      </Command.Item>
                      <Command.Item value="new-subdesk-portal" onSelect={() => { createSubDeskAndPlacePortal({ hostDeskId: activeDeskId }); close(); }}>
                        <span className="flex items-center gap-2.5"><Layers size={14.5} strokeWidth={1.65} className="text-[var(--accent-indigo)]" />在当前白板新建子白板</span>
                      </Command.Item>
                      <Command.Item
                        value="save-current-desk-template"
                        onSelect={() => {
                          const saved = saveCurrentDeskAsUserTemplate(activeDeskId);
                          if (saved) toast.success(`已保存白板模板「${saved.title}」`);
                          close();
                        }}
                      >
                        <span className="flex items-center gap-2.5"><BookmarkPlus size={14.5} strokeWidth={1.65} className="text-ink-muted" />保存当前白板为复用模板</span>
                      </Command.Item>
                    </>
                  )}
                  <Command.Item value="new-desk" onSelect={() => { const d = createDesk('未命名白板'); openDesk(d.id); close(); }}>
                    <span className="flex items-center gap-2.5"><Plus size={14.5} strokeWidth={1.65} className="text-ink-muted" />新建空白白板</span>
                  </Command.Item>
                  <Command.Item value="switch-desk-view" onSelect={() => { if (activeDeskId) openDesk(activeDeskId); setViewMode('desk'); close(); }}>
                    <span className="flex items-center gap-2.5"><LayoutDashboard size={14.5} strokeWidth={1.65} className="text-ink-muted" />切换白板视图</span>
                    <span className="ui-protocol-badge text-ink-muted">Ctrl+1</span>
                  </Command.Item>
                  <Command.Item value="switch-manuscript-view" onSelect={() => { if (activeDeskId) openDesk(activeDeskId); setViewMode('manuscript'); close(); }}>
                    <span className="flex items-center gap-2.5"><BookOpen size={14.5} strokeWidth={1.65} className="text-ink-muted" />切换笔记手稿视图</span>
                    <span className="ui-protocol-badge text-ink-muted">Ctrl+3</span>
                  </Command.Item>
                  <Command.Item value="switch-graph-view" onSelect={() => { if (activeDeskId) openDesk(activeDeskId); setViewMode('graph'); close(); }}>
                    <span className="flex items-center gap-2.5"><Share2 size={14.5} strokeWidth={1.65} className="text-ink-muted" />切换知识图谱视图</span>
                    <span className="ui-protocol-badge text-ink-muted">Ctrl+5</span>
                  </Command.Item>
                </Command.Group>

                <Command.Group heading="外观与排版">
                  <Command.Item value="toggle-theme" onSelect={() => { setTheme(theme === 'dark' ? 'light' : 'dark'); close(); }}>
                    <span className="flex items-center gap-2.5">
                      {theme === 'dark' ? <Sun size={14.5} strokeWidth={1.65} className="text-ink-muted" /> : <Moon size={14.5} strokeWidth={1.65} className="text-ink-muted" />}
                      切换为{theme === 'dark' ? '浅色' : '深色'}主题
                    </span>
                  </Command.Item>
                  {appearanceActions.slice(0, 10).map((a) => {
                    const Icon = a.icon;
                    return (
                      <Command.Item key={`quick-${a.id}`} value={`quick-${a.id}`} onSelect={() => { a.run(); close(); }}>
                        <span className="flex items-center gap-2.5">
                          <Icon size={14.5} strokeWidth={1.65} className={a.active ? 'text-[var(--accent-seal)]' : 'text-ink-muted'} />
                          <span>{a.label}</span>
                        </span>
                        {a.hint && <span className="ui-protocol-badge text-ink-muted">{a.hint}</span>}
                      </Command.Item>
                    );
                  })}
                </Command.Group>
              </>
            )}
          </Command.List>
        </Command>
      </div>
    </div>
  );
}
