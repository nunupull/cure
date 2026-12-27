import { useEffect, useMemo, useState } from 'react';
import { Command } from 'cmdk';
import { toast } from 'sonner';
import {
  BookMarked,
  CalendarDays,
  Columns2,
  FileText,
  Gauge,
  Grid2x2,
  Layers,
  LayoutDashboard,
  Library,
  Map as MapIcon,
  Maximize,
  Moon,
  Network,
  Plus,
  Search,
  Settings,
  Sparkles,
  Sun,
  Table2,
  Type
} from 'lucide-react';
import { formatDaybookDate, type SearchHit } from '@cure/core';
import type { SourceSearchHit } from '../../../shared/ipc';
import { desktopApi } from '../store/api';
import { useUiStore } from '../store/uiStore';
import { useVaultStore } from '../store/vaultStore';
import {
  createSubDeskAndPlacePortal,
  useSubDeskNavStore
} from './desk/subDeskActions';

interface PaletteAction {
  id: string;
  label: string;
  keywords: string;
  hint?: string;
  icon: typeof Search;
  run: () => void;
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

  const desks = useVaultStore((s) => s.desks);
  const placements = useVaultStore((s) => s.placements);
  const placementIdsByLeaf = useVaultStore((s) => s.placementIdsByLeaf);
  const createDesk = useVaultStore((s) => s.createDesk);
  const createLeafOnDesk = useVaultStore((s) => s.createLeafOnDesk);
  const jumpToLeafLocation = useVaultStore((s) => s.jumpToLeafLocation);
  const createBenchmarkDesk = useVaultStore((s) => s.createBenchmarkDesk);

  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [sourceHits, setSourceHits] = useState<SourceSearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setHits([]);
      setSourceHits([]);
      setSearching(false);
      return;
    }
    const trimmed = query.trim();
    if (!trimmed) {
      setHits([]);
      setSourceHits([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(async () => {
      const [res, srcRes] = await Promise.all([
        desktopApi.searchLeaves(trimmed, 24),
        scope === 'global' ? desktopApi.searchSources(trimmed, 8).catch(() => []) : Promise.resolve([])
      ]);
      if (cancelled) return;
      if (scope === 'desk' && activeDeskId) {
        const filtered = res.filter((h) => {
          const pIds = placementIdsByLeaf.get(h.leafId);
          if (!pIds) return false;
          for (const pid of pIds) {
            if (placements.get(pid)?.deskId === activeDeskId) return true;
          }
          return false;
        });
        setHits(filtered);
        setSourceHits([]);
      } else {
        setHits(res);
        setSourceHits(srcRes);
      }
      setSearching(false);
    }, 90);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query, scope, activeDeskId, placementIdsByLeaf, placements]);

  const allActions = useMemo<PaletteAction[]>(() => {
    const list: PaletteAction[] = [
      { id: 'reading', label: '打开书摘（PDF / 文档 / 网页）', keywords: 'pdf doc docx web 书摘 阅读 文献 文档 网页 剪藏 摘录', icon: BookMarked, run: () => setPage('reading') },
      { id: 'daybook', label: '打开日记', keywords: 'daybook journal diary daily 日记 日志 每日', hint: 'Ctrl+D', icon: CalendarDays, run: () => { setDaybookDate(formatDaybookDate(new Date())); setPage('daybook'); } },
      { id: 'ledger', label: '打开表格与看板', keywords: 'ledger table kanban 表格 看板 数据库 列表', hint: 'Ctrl+L', icon: Table2, run: () => setPage('ledger') },
      { id: 'library', label: '打开卡片库（全部卡片）', keywords: 'library all cards 卡片库 全部 卡片', icon: Library, run: () => setPage('library') },
      {
        id: 'unplaced-cards',
        label: '查看未入板卡片',
        keywords: 'unplaced inbox orphan 未入板 未放入 收集箱 游离 卡片库',
        icon: Library,
        run: () => {
          useSubDeskNavStore.getState().setLibraryFilterIntent('unplaced');
          setPage('library');
        }
      },
      ...(activeDeskId
        ? [
            {
              id: 'create-subdesk',
              label: '在当前白板新建子白板',
              keywords: 'subdesk portal nested board 子白板 嵌套 分层 子课题',
              icon: Layers,
              run: () => {
                createSubDeskAndPlacePortal({ hostDeskId: activeDeskId });
              }
            }
          ]
        : []),
      { id: 'split', label: '切换左右分屏对照', keywords: 'split 分屏 对照 双栏 白板 笔记 长文', hint: 'Ctrl+2', icon: Columns2, run: () => { if (activeDeskId) openDesk(activeDeskId); setViewMode('split'); } },
      { id: 'mindmap', label: '切换脑图视图', keywords: 'mindmap 脑图 思维导图 树图', hint: 'Ctrl+4', icon: Network, run: () => { if (activeDeskId) openDesk(activeDeskId); setViewMode('mindmap'); } },
      { id: 'ai', label: '打开 AI 助手', keywords: 'ai assistant 助手', hint: 'Ctrl+J', icon: Sparkles, run: () => setAssistantOpen(true) },
      { id: 'voice', label: '切换正文字体（衬线体 / 无衬线体）', keywords: 'font serif sans 字体 衬线 无衬线 排版', icon: Type, run: () => toggleReadingVoice() },
      { id: 'grid', label: '显示 / 隐藏点阵背景', keywords: 'grid dot 点阵 网格', icon: Grid2x2, run: () => toggleDotGrid() },
      { id: 'minimap', label: '显示 / 隐藏小地图', keywords: 'minimap 小地图 缩略图', icon: MapIcon, run: () => toggleMinimap() },
      { id: 'fit', label: '全局居中视野', keywords: 'fit zoom 居中 适配', hint: 'Shift+1', icon: Maximize, run: () => requestFitView() },
      { id: 'settings', label: '同步与设置', keywords: 'settings sync e2ee import export 设置 同步 导入 导出', icon: Settings, run: () => setSettingsOpen(true) }
    ];
    return list;
  }, [activeDeskId, openDesk, requestFitView, setAssistantOpen, setDaybookDate, setPage, setSettingsOpen, setViewMode, toggleDotGrid, toggleMinimap, toggleReadingVoice]);

  const trimmed = query.trim().toLowerCase();
  const matchedActions = useMemo(() => {
    if (!trimmed) return [];
    const base = allActions.filter(
      (a) => a.label.toLowerCase().includes(trimmed) || a.keywords.toLowerCase().includes(trimmed)
    );
    if (/bench|压测|10000/.test(trimmed)) {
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
  }, [allActions, trimmed, createBenchmarkDesk]);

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
              placeholder={scope === 'desk' ? '在当前白板搜索卡片…' : '搜索卡片、白板或输入命令…'}
              className="w-full border-none bg-transparent text-[14px] text-ink placeholder:text-ink-faint focus-visible:shadow-none focus-visible:outline-none"
            />
            <kbd className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[12px] text-ink-muted">
              ESC
            </kbd>
          </div>

          <Command.List className="max-h-80 overflow-y-auto py-1.5">
            {trimmed && !searching && hits.length === 0 && sourceHits.length === 0 && matchedActions.length === 0 && (
              <Command.Empty>未找到匹配的卡片、文献或命令</Command.Empty>
            )}

            {matchedActions.length > 0 && (
              <Command.Group heading="命令">
                {matchedActions.map((a) => {
                  const Icon = a.icon;
                  return (
                    <Command.Item
                      key={a.id}
                      value={a.id}
                      onSelect={() => {
                        a.run();
                        close();
                      }}
                    >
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
                        {h.snippet && (
                          <div className="truncate text-[12px] text-ink-muted">
                            {h.snippet.replaceAll('[[', '').replaceAll(']]', '')}
                          </div>
                        )}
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
                        {sh.snippet && (
                          <div className="truncate text-[12px] text-ink-muted">
                            {sh.snippet.replaceAll('[[', '').replaceAll(']]', '')}
                          </div>
                        )}
                      </div>
                    </div>
                  </Command.Item>
                ))}
              </Command.Group>
            )}

            {!trimmed && (
              <>
                <Command.Group heading="白板">
                  {[...desks.values()].map((d) => (
                    <Command.Item
                      key={d.id}
                      value={d.id}
                      onSelect={() => {
                        openDesk(d.id);
                        close();
                      }}
                    >
                      <span className="flex items-center gap-2.5">
                        <LayoutDashboard size={14.5} className="text-ink-muted" />
                        {d.title}
                      </span>
                    </Command.Item>
                  ))}
                </Command.Group>

                <Command.Group heading="快捷操作">
                  {activeDeskId && (
                    <>
                      <Command.Item
                        value="new-leaf"
                        onSelect={() => {
                          createLeafOnDesk(activeDeskId, { focus: true });
                          close();
                        }}
                      >
                        <span className="flex items-center gap-2.5">
                          <Plus size={14.5} className="text-ink-muted" />
                          在当前白板新建卡片
                        </span>
                        <span className="font-mono text-[12px] text-ink-faint">N</span>
                      </Command.Item>
                      <Command.Item
                        value="new-subdesk-portal"
                        onSelect={() => {
                          createSubDeskAndPlacePortal({ hostDeskId: activeDeskId });
                          close();
                        }}
                      >
                        <span className="flex items-center gap-2.5">
                          <Layers size={14.5} className="text-[var(--accent-indigo)]" />
                          在当前白板新建子白板
                        </span>
                      </Command.Item>
                    </>
                  )}
                  <Command.Item
                    value="new-desk"
                    onSelect={() => {
                      const d = createDesk('未命名白板');
                      openDesk(d.id);
                      close();
                    }}
                  >
                    <span className="flex items-center gap-2.5">
                      <Plus size={14.5} className="text-ink-muted" />
                      新建白板
                    </span>
                  </Command.Item>
                  <Command.Item
                    value="toggle-theme"
                    onSelect={() => {
                      setTheme(theme === 'dark' ? 'light' : 'dark');
                      close();
                    }}
                  >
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
