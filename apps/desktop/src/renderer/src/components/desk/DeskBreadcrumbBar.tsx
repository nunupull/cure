import { useEffect, useMemo } from 'react';
import { ChevronRight, CornerLeftUp } from 'lucide-react';
import { resolveDeskBreadcrumbTrail } from '@cure/core';
import { useVaultStore } from '../../store/vaultStore';
import {
  ensureAllNonBenchDesksLoaded,
  jumpToBreadcrumbDesk,
  useSubDeskNavStore
} from './subDeskActions';

export function DeskBreadcrumbBar({ deskId }: { deskId: string }) {
  const navigationTrail = useSubDeskNavStore((s) => s.trail);
  const desks = useVaultStore((s) => s.desks);
  const placements = useVaultStore((s) => s.placements);
  const leaves = useVaultStore((s) => s.leaves);

  useEffect(() => {
    if (desks.size > 1) {
      void ensureAllNonBenchDesksLoaded();
    }
  }, [deskId, desks.size]);

  const trail = useMemo(
    () =>
      resolveDeskBreadcrumbTrail({
        activeDeskId: deskId,
        navigationTrail,
        desksById: desks,
        placements: placements.values(),
        leavesById: leaves
      }),
    [deskId, navigationTrail, desks, placements, leaves]
  );

  if (trail.length <= 1) return null;

  const parentDesk = trail[trail.length - 2]!;

  return (
    <nav
      aria-label="子白板层级导航"
      data-testid="cure-desk-breadcrumbs"
      className="cure-elevated cure-focus-fade cure-no-print absolute top-3 left-3.5 flex max-w-[min(560px,calc(100%-24px))] items-center gap-1 rounded-[var(--radius-md)] px-2 py-1 text-[12.5px]"
      style={{ zIndex: 'var(--z-rail)' }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        title={`返回上级白板：${parentDesk.title}`}
        aria-label={`返回上级白板：${parentDesk.title}`}
        onClick={() => jumpToBreadcrumbDesk(parentDesk.id)}
        className="cure-wash inline-flex h-6 items-center gap-1 rounded-[var(--radius-xs)] px-1.5 text-[12px] font-medium text-[var(--accent-indigo)]"
      >
        <CornerLeftUp size={13} strokeWidth={1.75} />
        <span>上级</span>
      </button>

      <div className="mx-0.5 h-3.5 w-px shrink-0 bg-[var(--hairline-strong)]" />

      <ol className="flex min-w-0 items-center gap-0.5 overflow-x-auto">
        {trail.map((desk, idx) => {
          const isCurrent = idx === trail.length - 1;
          return (
            <li key={desk.id} className="flex min-w-0 shrink-0 items-center gap-0.5">
              {idx > 0 && (
                <ChevronRight
                  size={12.5}
                  aria-hidden="true"
                  className="shrink-0 text-ink-faint"
                />
              )}
              {isCurrent ? (
                <span
                  aria-current="page"
                  className="max-w-[180px] truncate rounded-[var(--radius-xs)] px-1.5 py-0.5 font-semibold text-ink"
                >
                  {desk.title || '未命名白板'}
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => jumpToBreadcrumbDesk(desk.id)}
                  className="cure-wash max-w-[150px] truncate rounded-[var(--radius-xs)] px-1.5 py-0.5 text-ink-secondary hover:text-ink"
                >
                  {desk.title || '未命名白板'}
                </button>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
