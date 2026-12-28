import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { BookOpen, FileText, Hash, Highlighter, Search, X } from 'lucide-react';
import { matchesTagFilter } from '@cure/core';
import { useMobileStore, type MobileSearchHit } from '../store/mobileStore';
import type { MobileSearchHitKind } from '../store/mobileTransport';
import { haptic } from '../utils/haptic';
import { sharedMobileRelationCache } from '../utils/mobileRelationIndex';

type SearchScopeFilter = 'all' | MobileSearchHitKind;

const SCOPE_OPTIONS: Array<{ id: SearchScopeFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'leaf', label: '卡片' },
  { id: 'source', label: '文献' },
  { id: 'annotation', label: '批注' }
];

export function renderSafeHighlightedText(text: string, rawQuery: string): ReactNode {
  const q = rawQuery.trim();
  if (!text || !q) return text;
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(${escaped})`, 'gi');
  const parts = text.split(re);
  if (parts.length <= 1) return text;
  return parts.map((part, idx) =>
    idx % 2 === 1 ? (
      <mark key={idx} className="rounded-[3px] bg-[var(--accent-seal-soft)] px-0.5 text-[var(--accent-seal)]">
        {part}
      </mark>
    ) : (
      <span key={idx}>{part}</span>
    )
  );
}

export function SearchSheet() {
  const open = useMobileStore((s) => s.searchOpen);
  const initialSearchTag = useMobileStore((s) => s.initialSearchTag);
  const setOpen = useMobileStore((s) => s.setSearchOpen);
  const searchVault = useMobileStore((s) => s.searchVault);
  const leaves = useMobileStore((s) => s.leaves);
  const placements = useMobileStore((s) => s.placements);
  const jumpToPlacement = useMobileStore((s) => s.jumpToPlacement);
  const setEditingLeafId = useMobileStore((s) => s.setEditingLeafId);
  const openSourceReader = useMobileStore((s) => s.openSourceReader);

  const [query, setQuery] = useState('');
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [scope, setScope] = useState<SearchScopeFilter>('all');
  const [remoteHits, setRemoteHits] = useState<MobileSearchHit[]>([]);
  const [visibleLimit, setVisibleLimit] = useState(40);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setActiveTag(null);
      setScope('all');
      setRemoteHits([]);
      setVisibleLimit(40);
      return;
    }
    if (initialSearchTag) setActiveTag(initialSearchTag);
  }, [open, initialSearchTag]);

  useEffect(() => {
    setVisibleLimit(40);
  }, [query, activeTag, scope]);

  const relationSnap = useMemo(
    () => (open ? sharedMobileRelationCache.sync(leaves) : null),
    [open, leaves]
  );
  const tagsByLeafId = relationSnap?.tagsByLeafId ?? new Map<string, string[]>();
  const flatTagNodes = useMemo(
    () => (relationSnap ? relationSnap.flatTagNodes.slice(0, 48) : []),
    [relationSnap]
  );

  useEffect(() => {
    if (!open || activeTag) return;
    if (!query.trim()) {
      setRemoteHits([]);
      return;
    }
    const t = window.setTimeout(() => {
      void searchVault(query).then(setRemoteHits);
    }, 100);
    return () => window.clearTimeout(t);
  }, [query, activeTag, open, searchVault]);

  const displayedHits: MobileSearchHit[] = useMemo(() => {
    if (activeTag) {
      const lower = query.trim().toLowerCase();
      return leaves
        .filter((l) => {
          if (l.deletedAtHlc !== null) return false;
          const lTags = tagsByLeafId.get(l.id) ?? [];
          if (!matchesTagFilter(lTags, activeTag)) return false;
          if (!lower) return true;
          return (
            l.title.toLowerCase().includes(lower) ||
            l.plainText.toLowerCase().includes(lower) ||
            lTags.some((t) => t.toLowerCase().includes(lower))
          );
        })
        .map((l) => ({
          id: `leaf:${l.id}`,
          kind: 'leaf' as const,
          leafId: l.id,
          title: l.title,
          snippet: l.plainText.slice(0, 110)
        }));
    }
    if (scope === 'all') return remoteHits;
    return remoteHits.filter((h) => (h.kind ?? 'leaf') === scope);
  }, [activeTag, scope, query, leaves, tagsByLeafId, remoteHits]);

  const windowedHits = useMemo(
    () => displayedHits.slice(0, visibleLimit),
    [displayedHits, visibleLimit]
  );

  const handleSelectHit = (h: MobileSearchHit) => {
    haptic(8);
    const kind = h.kind ?? 'leaf';
    if ((kind === 'source' || kind === 'annotation') && h.sourceId) {
      setOpen(false);
      openSourceReader(h.sourceId, h.page ?? null);
      return;
    }
    const p = h.leafId ? placements.find((x) => x.leafId === h.leafId) : null;
    if (p) {
      jumpToPlacement(p.id);
    } else if (h.leafId) {
      setOpen(false);
      setEditingLeafId(h.leafId);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          role="dialog"
          aria-modal="true"
          aria-label="全局搜索"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          style={{ backgroundColor: 'var(--surface-canvas)' }}
          className="cure-safe-top fixed inset-0 z-50 flex flex-col"
        >
          <div className="flex items-center gap-2 border-b border-[var(--hairline)] px-4 py-3">
            <div className="flex min-h-[44px] flex-1 items-center gap-2 rounded-full bg-sunken px-3.5 py-1.5 ring-1 ring-[var(--hairline)]">
              <Search size={15} className="shrink-0 text-ink-muted" />
              <input
                autoFocus={!initialSearchTag}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={
                  activeTag ? `在 #${activeTag} 中筛选…` : '搜索卡片、文献 (@citekey)、PDF 批注与标签…'
                }
                className="min-w-0 flex-1 bg-transparent text-[15px] text-ink placeholder:text-ink-faint focus:outline-none"
              />
              {query && (
                <button
                  type="button"
                  aria-label="清空关键词"
                  onClick={() => setQuery('')}
                  className="-mr-2 flex h-11 w-11 items-center justify-center rounded-full text-ink-muted"
                >
                  <X size={14} />
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="min-h-[44px] px-2 text-[14px] font-medium text-ink-secondary"
            >
              取消
            </button>
          </div>

          {/* Entity Type Filter Facets (`全部 | 卡片 | 文献 | 批注`) */}
          {!activeTag && (
            <div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--hairline)] px-4 py-2">
              {SCOPE_OPTIONS.map((opt) => {
                const active = scope === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      haptic(6);
                      setScope(opt.id);
                    }}
                    className="min-h-[44px] rounded-full px-3.5 text-[12px] font-semibold transition-colors"
                    style={{
                      backgroundColor: active ? 'var(--accent-seal)' : 'var(--surface-paper)',
                      color: active ? 'var(--ink-on-seal)' : 'var(--ink-secondary)',
                      boxShadow: active ? 'none' : 'inset 0 0 0 1px var(--hairline)'
                    }}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          )}

          {/* Hierarchical `#父标签/子标签` drill-down strip */}
          {flatTagNodes.length > 0 && (
            <div className="cure-no-scrollbar flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-[var(--hairline)] px-4 py-2">
              {activeTag && (
                <button
                  type="button"
                  onClick={() => {
                    haptic(6);
                    setActiveTag(null);
                  }}
                  className="inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-full bg-sunken px-3.5 text-[12px] font-medium text-ink-secondary ring-1 ring-[var(--hairline)]"
                >
                  <X size={12} />
                  <span>全部标签</span>
                </button>
              )}
              {flatTagNodes.map((node) => {
                const selected = activeTag === node.tag;
                return (
                  <button
                    key={node.tag}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => {
                      haptic(6);
                      setActiveTag(selected ? null : node.tag);
                    }}
                    className="inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-full px-3.5 text-[12px] font-medium whitespace-nowrap transition-colors"
                    style={{
                      backgroundColor: selected ? 'var(--accent-seal)' : 'var(--surface-paper)',
                      color: selected ? 'var(--ink-on-seal)' : 'var(--ink-secondary)',
                      boxShadow: selected ? 'none' : 'inset 0 0 0 1px var(--hairline)'
                    }}
                  >
                    <Hash size={11.5} />
                    <span>{node.tag}</span>
                    <span className="cure-tabular opacity-75">{node.totalCount}</span>
                  </button>
                );
              })}
            </div>
          )}

          <div
            onScroll={(e) => {
              const el = e.currentTarget;
              if (
                visibleLimit < displayedHits.length &&
                el.scrollTop + el.clientHeight >= el.scrollHeight - 220
              ) {
                setVisibleLimit((cur) => Math.min(displayedHits.length, cur + 40));
              }
            }}
            className="cure-no-scrollbar flex-1 space-y-2 overflow-y-auto px-4 py-3"
          >
            {(query.trim() || activeTag) && displayedHits.length === 0 && (
              <div className="py-12 text-center text-[13.5px] text-ink-muted">未找到相关结果</div>
            )}
            {windowedHits.map((h, idx) => {
              const kind = h.kind ?? 'leaf';
              const cardTags = kind === 'leaf' ? tagsByLeafId.get(h.leafId) ?? [] : [];
              const KindIcon =
                kind === 'source' ? BookOpen : kind === 'annotation' ? Highlighter : FileText;
              return (
                <button
                  key={h.id ?? `${kind}-${h.leafId}-${idx}`}
                  type="button"
                  onClick={() => handleSelectHit(h)}
                  className="cure-paper-card block w-full rounded-[14px] px-4 py-3 text-left"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <KindIcon
                        size={13.5}
                        className="shrink-0"
                        style={{
                          color: kind === 'leaf' ? 'var(--ink-muted)' : 'var(--accent-indigo)'
                        }}
                      />
                      <div className="truncate text-[14.5px] font-semibold text-ink">
                        {renderSafeHighlightedText(h.title || '未命名条目', query)}
                      </div>
                    </div>
                    {h.citekey && (
                      <span className="shrink-0 rounded-full bg-[var(--accent-indigo-soft)] px-2 py-0.5 text-[12px] font-medium text-[var(--accent-indigo)]">
                        @{h.citekey}
                      </span>
                    )}
                    {kind === 'annotation' && h.page && (
                      <span className="cure-tabular shrink-0 rounded-full bg-sunken px-2 py-0.5 text-[12px] font-medium text-ink-secondary">
                        第 {h.page} 页
                      </span>
                    )}
                  </div>

                  {h.snippet && (
                    <div className="mt-1 line-clamp-2 text-[12.5px] text-ink-muted">
                      {renderSafeHighlightedText(h.snippet, query)}
                    </div>
                  )}

                  {cardTags.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {cardTags.slice(0, 4).map((t) => (
                        <span
                          key={t}
                          className="rounded-full bg-sunken px-2 py-0.5 text-[12px] text-ink-muted"
                        >
                          #{t}
                        </span>
                      ))}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
