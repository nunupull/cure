import { useEffect, useMemo, useState } from 'react';
import { Plus, Search, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { useVaultStore } from '../../store/vaultStore';
import { useUiStore } from '../../store/uiStore';

export function LeafLibrary() {
  const leaves = useVaultStore((s) => s.leaves);
  const desks = useVaultStore((s) => s.desks);
  const placements = useVaultStore((s) => s.placements);
  const placementIdsByLeaf = useVaultStore((s) => s.placementIdsByLeaf);
  const placeExistingLeafOnDesk = useVaultStore((s) => s.placeExistingLeafOnDesk);
  const deleteLeafCompletely = useVaultStore((s) => s.deleteLeafCompletely);
  const ensureDeskLoaded = useVaultStore((s) => s.ensureDeskLoaded);
  const activeDeskId = useUiStore((s) => s.activeDeskId);
  const setPage = useUiStore((s) => s.setPage);
  const [query, setQuery] = useState('');

  useEffect(() => {
    const ids = [...desks.keys()].filter((id) => !id.startsWith('bench-desk-')).slice(0, 20);
    for (const id of ids) void ensureDeskLoaded(id);
  }, [desks, ensureDeskLoaded]);

  const list = useMemo(() => {
    const q = query.trim().toLowerCase();
    return [...leaves.values()]
      .filter((l) => !q || `${l.title}\n${l.plainText}`.toLowerCase().includes(q))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [leaves, query]);

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-paper">
      <div className="mx-auto flex w-full max-w-5xl items-center justify-between gap-4 border-b border-[var(--hairline)] px-8 py-5">
        <div>
          <h1 className="text-[20px] font-semibold text-ink">全部卡片</h1>
          <p className="text-[12.5px] text-ink-muted">
            共 {leaves.size} 张卡片 · 同一张卡片可同时放入多个白板，一处修改处处同步
          </p>
        </div>
        <div className="relative w-72">
          <Search size={14.5} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-muted" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="筛选卡片标题或正文…"
            className="w-full rounded-[var(--radius-sm)] bg-sunken py-1.5 pr-3 pl-8 text-[13px] text-ink placeholder:text-ink-faint"
          />
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-8 py-6">
        <div className="mx-auto grid max-w-5xl grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {list.map((leaf) => {
            const pIds = [...(placementIdsByLeaf.get(leaf.id) ?? [])];
            const deskNames = [
              ...new Set(
                pIds
                  .map((pid) => placements.get(pid)?.deskId)
                  .map((did) => (did ? desks.get(did)?.title : undefined))
                  .filter((x): x is string => Boolean(x))
              )
            ];
            return (
              <div
                key={leaf.id}
                className="group flex flex-col justify-between rounded-[var(--radius-md)] bg-paper p-4"
                style={{ boxShadow: 'var(--shadow-leaf)' }}
              >
                <div>
                  <h3 className="truncate text-[14.5px] font-semibold text-ink">
                    {leaf.title || '未命名卡片'}
                  </h3>
                  <p className="mt-1.5 line-clamp-4 text-[13px] leading-relaxed text-ink-secondary">
                    {leaf.plainText || '（空白卡片）'}
                  </p>
                </div>

                <div className="mt-4 flex items-center justify-between gap-2 border-t border-[var(--hairline)] pt-2.5 text-[11.5px] text-ink-muted">
                  <span className="truncate">
                    {deskNames.length > 0 ? `位于：${deskNames.join('、')}` : '未放入白板'}
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    {activeDeskId && (
                      <button
                        type="button"
                        title="放入当前白板"
                        className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] px-2 py-0.5 text-ink-secondary"
                        onClick={() => {
                          placeExistingLeafOnDesk(activeDeskId, leaf.id, 140, 140);
                          setPage('desk');
                          toast.success('已放入当前白板');
                        }}
                      >
                        <Plus size={12} />
                        放入
                      </button>
                    )}
                    <button
                      type="button"
                      title="彻底删除卡片"
                      className="cure-wash rounded-[var(--radius-xs)] p-1 text-ink-muted hover:text-[var(--sem-danger)]"
                      onClick={() => {
                        deleteLeafCompletely(leaf.id);
                        toast('已彻底删除卡片');
                      }}
                    >
                      <Trash2 size={12.5} />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
