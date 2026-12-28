import { useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Hash, Search, X } from 'lucide-react';
import {
  buildTagHierarchy,
  flattenTagHierarchy,
  getMergedLeafTags,
  matchesTagFilter
} from '@cure/core';
import { useMobileStore, type MobileSearchHit } from '../store/mobileStore';
import { haptic } from '../utils/haptic';

export function SearchSheet() {
  const open = useMobileStore((s) => s.searchOpen);
  const initialSearchTag = useMobileStore((s) => s.initialSearchTag);
  const setOpen = useMobileStore((s) => s.setSearchOpen);
  const searchVault = useMobileStore((s) => s.searchVault);
  const leaves = useMobileStore((s) => s.leaves);
  const placements = useMobileStore((s) => s.placements);
  const jumpToPlacement = useMobileStore((s) => s.jumpToPlacement);
  const setEditingLeafId = useMobileStore((s) => s.setEditingLeafId);

  const [query, setQuery] = useState('');
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [remoteHits, setRemoteHits] = useState<MobileSearchHit[]>([]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setActiveTag(null);
      setRemoteHits([]);
      return;
    }
    if (initialSearchTag) {
      setActiveTag(initialSearchTag);
    }
  }, [open, initialSearchTag]);

  const tagsByLeafId = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const l of leaves) {
      if (l.deletedAtHlc !== null) continue;
      map.set(l.id, getMergedLeafTags(l));
    }
    return map;
  }, [leaves]);

  const flatTagNodes = useMemo(() => {
    if (!open) return [];
    return flattenTagHierarchy(buildTagHierarchy(tagsByLeafId.values())).slice(0, 32);
  }, [open, tagsByLeafId]);

  useEffect(() => {
    if (!open || activeTag) return;
    if (!query.trim()) {
      setRemoteHits([]);
      return;
    }
    const t = window.setTimeout(() => {
      void searchVault(query).then(setRemoteHits);
    }, 110);
    return () => window.clearTimeout(t);
  }, [query, activeTag, open, searchVault]);

  const displayedHits: MobileSearchHit[] = useMemo(() => {
    if (!activeTag) return remoteHits;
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
      .slice(0, 48)
      .map((l) => ({
        leafId: l.id,
        title: l.title,
        snippet: l.plainText.slice(0, 110)
      }));
  }, [activeTag, query, leaves, tagsByLeafId, remoteHits]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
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
                placeholder={activeTag ? `在 #${activeTag} 中筛选…` : '搜索所有白板、卡片与标签…'}
                className="min-w-0 flex-1 bg-transparent text-[15px] text-ink placeholder:text-ink-faint focus:outline-none"
              />
              {query && (
                <button
                  type="button"
                  aria-label="清空关键词"
                  onClick={() => setQuery('')}
                  className="flex h-6 w-6 items-center justify-center rounded-full text-ink-muted"
                >
                  <X size={13} />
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
                  className="inline-flex min-h-[34px] shrink-0 items-center gap-1 rounded-full bg-sunken px-3 text-[12px] font-medium text-ink-secondary ring-1 ring-[var(--hairline)]"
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
                    onClick={() => {
                      haptic(6);
                      setActiveTag(selected ? null : node.tag);
                    }}
                    className="inline-flex min-h-[34px] shrink-0 items-center gap-1 rounded-full px-3 text-[12px] font-medium whitespace-nowrap transition-colors"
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

          <div className="cure-no-scrollbar flex-1 space-y-2 overflow-y-auto px-4 py-3">
            {(query.trim() || activeTag) && displayedHits.length === 0 && (
              <div className="py-12 text-center text-[13.5px] text-ink-muted">未找到相关卡片</div>
            )}
            {displayedHits.map((h) => {
              const cardTags = tagsByLeafId.get(h.leafId) ?? [];
              return (
                <button
                  key={h.leafId}
                  type="button"
                  onClick={() => {
                    const p = placements.find((x) => x.leafId === h.leafId);
                    if (p) {
                      jumpToPlacement(p.id);
                    } else {
                      setOpen(false);
                      setEditingLeafId(h.leafId);
                    }
                  }}
                  className="cure-paper-card block w-full rounded-[14px] px-4 py-3 text-left"
                >
                  <div className="truncate text-[14.5px] font-semibold text-ink">
                    {h.title || '未命名卡片'}
                  </div>
                  {h.snippet && (
                    <div className="mt-1 line-clamp-2 text-[12.5px] text-ink-muted">{h.snippet}</div>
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
