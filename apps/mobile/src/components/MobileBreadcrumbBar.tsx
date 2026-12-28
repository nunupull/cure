import { useMemo } from 'react';
import { ChevronRight, CornerLeftUp } from 'lucide-react';
import { resolveDeskBreadcrumbTrail } from '@cure/core';
import { useMobileStore } from '../store/mobileStore';
import { haptic } from '../utils/haptic';

export function MobileBreadcrumbBar() {
  const desks = useMobileStore((s) => s.desks);
  const placements = useMobileStore((s) => s.placements);
  const leaves = useMobileStore((s) => s.leaves);
  const activeDeskId = useMobileStore((s) => s.activeDeskId);
  const deskTrailIds = useMobileStore((s) => s.deskTrailIds);
  const navigateBreadcrumbDesk = useMobileStore((s) => s.navigateBreadcrumbDesk);

  const desksById = useMemo(() => new Map(desks.map((d) => [d.id, d])), [desks]);
  const leavesById = useMemo(() => new Map(leaves.map((l) => [l.id, l])), [leaves]);

  const trail = useMemo(() => {
    if (!activeDeskId) return [];
    return resolveDeskBreadcrumbTrail({
      activeDeskId,
      navigationTrail: deskTrailIds,
      desksById,
      placements,
      leavesById
    });
  }, [activeDeskId, deskTrailIds, desksById, placements, leavesById]);

  if (trail.length <= 1) return null;
  const parentDesk = trail[trail.length - 2]!;

  return (
    <nav
      aria-label="白板层级路径"
      style={{ backgroundColor: 'var(--surface-shell)' }}
      className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline)] px-3.5 py-1.5"
    >
      <div className="cure-no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto text-[12.5px]">
        {trail.map((item, idx) => {
          const isCurrent = idx === trail.length - 1;
          return (
            <div key={item.id} className="flex shrink-0 items-center gap-1">
              {idx > 0 && <ChevronRight size={12} className="text-ink-faint" />}
              {isCurrent ? (
                <span className="max-w-[140px] truncate font-semibold text-ink">
                  {item.title}
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    haptic(8);
                    navigateBreadcrumbDesk(item.id);
                  }}
                  className="min-h-[32px] max-w-[120px] truncate rounded px-1.5 py-0.5 font-medium text-ink-secondary active:bg-sunken"
                >
                  {item.title}
                </button>
              )}
            </div>
          );
        })}
      </div>

      <button
        type="button"
        onClick={() => {
          haptic(8);
          navigateBreadcrumbDesk(parentDesk.id);
        }}
        className="inline-flex min-h-[34px] shrink-0 items-center gap-1 rounded-full bg-sunken px-2.5 text-[12px] font-medium text-ink-secondary ring-1 ring-[var(--hairline)] active:bg-paper"
      >
        <CornerLeftUp size={12.5} />
        <span>上级</span>
      </button>
    </nav>
  );
}
