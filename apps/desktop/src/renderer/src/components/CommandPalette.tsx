import { useEffect, useState } from 'react';
import { Command } from 'cmdk';
import { FileText, LayoutDashboard, Moon, Plus, Search, Sun } from 'lucide-react';
import type { SearchHit } from '@cure/core';
import { desktopApi } from '../store/api';
import { useUiStore } from '../store/uiStore';
import { useVaultStore } from '../store/vaultStore';

export function CommandPalette() {
  const open = useUiStore((s) => s.commandPaletteOpen);
  const scope = useUiStore((s) => s.commandPaletteScope);
  const close = useUiStore((s) => s.closeCommandPalette);
  const activeDeskId = useUiStore((s) => s.activeDeskId);
  const openDesk = useUiStore((s) => s.openDesk);
  const requestScrollToPlacement = useUiStore((s) => s.requestScrollToPlacement);
  const selectSinglePlacement = useUiStore((s) => s.selectSinglePlacement);
  const setTheme = useUiStore((s) => s.setTheme);
  const theme = useUiStore((s) => s.theme);

  const desks = useVaultStore((s) => s.desks);
  const placements = useVaultStore((s) => s.placements);
  const placementIdsByLeaf = useVaultStore((s) => s.placementIdsByLeaf);
  const createDesk = useVaultStore((s) => s.createDesk);
  const createLeafOnDesk = useVaultStore((s) => s.createLeafOnDesk);

  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setHits([]);
      setSearching(false);
      return;
    }
    if (!query.trim()) {
      setHits([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(async () => {
      const res = await desktopApi.searchLeaves(query, 24);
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
      } else {
        setHits(res);
      }
      setSearching(false);
    }, 90);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query, scope, activeDeskId, placementIdsByLeaf, placements]);

  if (!open) return null;

  const jumpToLeaf = (leafId: string): void => {
    const pIds = [...(placementIdsByLeaf.get(leafId) ?? [])];
    const inActive = pIds.find((pid) => placements.get(pid)?.deskId === activeDeskId);
    const targetPid = inActive ?? pIds[0];
    if (targetPid) {
      const p = placements.get(targetPid)!;
      openDesk(p.deskId);
      selectSinglePlacement(p.id);
      requestScrollToPlacement(p.id);
    }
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
        aria-label="全局检索与命令"
        className="cure-elevated cure-pop-in w-full max-w-lg overflow-hidden rounded-[var(--radius-lg)]"
        style={{ boxShadow: 'var(--shadow-modal)' }}
      >
        <Command shouldFilter={false} label="全局检索与命令">
          <div className="flex items-center gap-2.5 border-b border-[var(--hairline)] px-4 py-3">
            <Search size={16} className="text-ink-muted" />
            <Command.Input
              autoFocus
              value={query}
              onValueChange={setQuery}
              placeholder={scope === 'desk' ? '在当前案台检索卡片…' : '检索全部卡片、案台或执行命令…'}
              className="w-full border-none bg-transparent text-[14px] text-ink placeholder:text-ink-faint focus-visible:shadow-none focus-visible:outline-none"
            />
            <kbd className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[10.5px] text-ink-muted">
              ESC
            </kbd>
          </div>

          <Command.List className="max-h-80 overflow-y-auto py-1.5">
            {query.trim() && !searching && hits.length === 0 && <Command.Empty>未找到匹配的卡片</Command.Empty>}

            {hits.length > 0 && (
              <Command.Group heading={scope === 'desk' ? '当前案台命中' : '全文检索（CJK FTS5）'}>
                {hits.map((h) => (
                  <Command.Item key={h.leafId} value={h.leafId} onSelect={() => jumpToLeaf(h.leafId)}>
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

            {!query.trim() && (
              <>
                <Command.Group heading="案台">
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
                    <Command.Item
                      value="new-leaf"
                      onSelect={() => {
                        createLeafOnDesk(activeDeskId, { focus: true });
                        close();
                      }}
                    >
                      <span className="flex items-center gap-2.5">
                        <Plus size={14.5} className="text-ink-muted" />
                        在当前案台新建卡片
                      </span>
                      <span className="font-mono text-[11px] text-ink-faint">N</span>
                    </Command.Item>
                  )}
                  <Command.Item
                    value="new-desk"
                    onSelect={() => {
                      const d = createDesk('未命名案台');
                      openDesk(d.id);
                      close();
                    }}
                  >
                    <span className="flex items-center gap-2.5">
                      <Plus size={14.5} className="text-ink-muted" />
                      新建案台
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
                      切换{theme === 'dark' ? '宣纸浅色' : '松烟暗色'}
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
