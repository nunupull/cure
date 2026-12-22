import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Search, X } from 'lucide-react';
import { useMobileStore, type MobileSearchHit } from '../store/mobileStore';

export function SearchSheet() {
  const open = useMobileStore((s) => s.searchOpen);
  const setOpen = useMobileStore((s) => s.setSearchOpen);
  const searchVault = useMobileStore((s) => s.searchVault);
  const placements = useMobileStore((s) => s.placements);
  const jumpToPlacement = useMobileStore((s) => s.jumpToPlacement);
  const setEditingLeafId = useMobileStore((s) => s.setEditingLeafId);

  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<MobileSearchHit[]>([]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setHits([]);
      return;
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const t = window.setTimeout(() => {
      void searchVault(query).then(setHits);
    }, 120);
    return () => window.clearTimeout(t);
  }, [query, open, searchVault]);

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
            <div className="flex flex-1 items-center gap-2 rounded-full bg-sunken px-3.5 py-2 ring-1 ring-[var(--hairline)]">
              <Search size={15} className="shrink-0 text-ink-muted" />
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索所有白板与卡片…"
                className="min-w-0 flex-1 bg-transparent text-[15px] text-ink placeholder:text-ink-faint focus:outline-none"
              />
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="px-2 text-[14px] font-medium text-ink-secondary"
            >
              取消
            </button>
          </div>

          <div className="cure-no-scrollbar flex-1 space-y-2 overflow-y-auto px-4 py-3">
            {query.trim() && hits.length === 0 && (
              <div className="py-12 text-center text-[13.5px] text-ink-muted">未找到相关卡片</div>
            )}
            {hits.map((h) => (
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
              </button>
            ))}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
