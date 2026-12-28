import { useMemo } from 'react';
import { ArrowRight, Layers } from 'lucide-react';
import { computeSubDeskConstellation } from '@cure/core';
import { useMobileStore } from '../store/mobileStore';
import { haptic } from '../utils/haptic';

export function MobileSubDeskCard({
  targetDeskId,
  fallbackTitle,
  caption
}: {
  targetDeskId: string;
  fallbackTitle: string;
  caption?: string;
}) {
  const desks = useMobileStore((s) => s.desks);
  const folios = useMobileStore((s) => s.folios);
  const placements = useMobileStore((s) => s.placements);
  const leaves = useMobileStore((s) => s.leaves);
  const enterSubDesk = useMobileStore((s) => s.enterSubDesk);

  const targetDesk = useMemo(
    () => desks.find((d) => d.id === targetDeskId && !d.deletedAtHlc) ?? null,
    [desks, targetDeskId]
  );
  const dFolios = useMemo(
    () => folios.filter((f) => f.deskId === targetDeskId && !f.deletedAtHlc),
    [folios, targetDeskId]
  );
  const dPlacements = useMemo(
    () => placements.filter((p) => p.deskId === targetDeskId && !p.deletedAtHlc),
    [placements, targetDeskId]
  );
  const leavesById = useMemo(() => new Map(leaves.map((l) => [l.id, l])), [leaves]);

  const constellation = useMemo(
    () =>
      computeSubDeskConstellation({
        folios: dFolios,
        placements: dPlacements,
        leavesById,
        viewWidth: 240,
        viewHeight: 68
      }),
    [dFolios, dPlacements, leavesById]
  );

  const title = targetDesk?.title || fallbackTitle || '子白板';

  return (
    <div
      onClick={(e) => {
        e.stopPropagation();
        if (!targetDesk) return;
        haptic(10);
        enterSubDesk(targetDesk.id);
      }}
      className="space-y-2.5 rounded-[12px] border border-[var(--hairline-strong)] bg-sunken/65 p-3 active:bg-sunken"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[9px]"
            style={{ backgroundColor: 'var(--accent-seal-soft)', color: 'var(--accent-seal)' }}
          >
            <Layers size={15} />
          </span>
          <div className="min-w-0">
            <div className="truncate text-[14.5px] font-semibold text-ink">{title}</div>
            <div className="cure-tabular text-[12px] text-ink-muted">
              {targetDesk
                ? `子白板 · ${constellation.cardCount} 张卡片 · ${constellation.sectionCount} 个分组`
                : '子白板尚未同步或已移除'}
            </div>
          </div>
        </div>
        {targetDesk && (
          <span className="inline-flex min-h-[36px] shrink-0 items-center gap-1 rounded-full bg-[var(--accent-seal-soft)] px-3 text-[12px] font-semibold text-[var(--accent-seal)]">
            进入
            <ArrowRight size={12.5} />
          </span>
        )}
      </div>

      {targetDesk && (
        <svg
          viewBox={`0 0 ${constellation.viewWidth} ${constellation.viewHeight}`}
          className="h-[58px] w-full rounded-[9px] bg-paper/85 p-1 ring-1 ring-[var(--hairline)]"
          aria-hidden="true"
        >
          {constellation.folios.map((f) => (
            <rect
              key={f.id}
              x={f.x}
              y={f.y}
              width={f.width}
              height={f.height}
              rx={4}
              fill="var(--wash-subtle)"
              stroke="var(--hairline-strong)"
              strokeWidth={1}
            />
          ))}
          {constellation.cards.map((c) => (
            <rect
              key={c.id}
              x={c.x}
              y={c.y}
              width={c.width}
              height={c.height}
              rx={2.5}
              fill={
                c.isSubDesk
                  ? 'var(--accent-indigo)'
                  : c.isAside
                    ? 'var(--accent-seal)'
                    : 'var(--surface-elevated)'
              }
              fillOpacity={c.isAside || c.isSubDesk ? 0.55 : 0.95}
              stroke="var(--hairline-strong)"
              strokeWidth={0.9}
            />
          ))}
        </svg>
      )}

      {caption && <div className="text-[12.5px] text-ink-secondary">{caption}</div>}
    </div>
  );
}
