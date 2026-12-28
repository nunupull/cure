import { useMemo, useRef, useState } from 'react';
import { usePinch } from '@use-gesture/react';
import { Sparkles } from 'lucide-react';
import {
  buildBacklinksIndex,
  type FlowRole,
  type Folio,
  type Leaf,
  type ManuscriptProjection,
  type Placement,
  type Source
} from '@cure/core';
import type { ConnectionMode } from '../store/mobileTransport';
import { haptic } from '../utils/haptic';
import { toggleNthTaskCheckbox } from '../utils/taskCheckbox';
import {
  MobileVirtualStream,
  flattenProjectionToStreamRows
} from './MobileVirtualStream';
import { PaperCard } from './PaperCard';
import { SpineScrubber, type SpineTickItem } from './SpineScrubber';

export interface MobileStreamColumnProps {
  projection: ManuscriptProjection | null;
  spineItems: SpineTickItem[];
  deskFolios: Folio[];
  placements: Placement[];
  sourcesById: Map<string, Source>;
  backlinks: ReturnType<typeof buildBacklinksIndex>;
  connectionMode: ConnectionMode;
  focusPlacementId: string | null;
  wideLayout?: boolean;
  onPinchToSpatial: () => void;
  onOpenCapture: (attachPlacementId: string | null) => void;
  onEditLeaf: (leafId: string) => void;
  onOpenAsideDrawer: (placementId: string) => void;
  onJumpToPlacement: (placementId: string) => void;
  onUpdatePlacement: (
    placementId: string,
    patch: { flowRole?: FlowRole; folioId?: string | null; tint?: string }
  ) => Promise<void>;
  onUpdateLeaf: (leafId: string, contentMd: string) => Promise<void>;
  onDeletePlacement: (placementId: string) => Promise<void>;
}

export function MobileStreamColumn({
  projection,
  spineItems,
  deskFolios,
  placements,
  sourcesById,
  backlinks,
  connectionMode,
  focusPlacementId,
  wideLayout = false,
  onPinchToSpatial,
  onOpenCapture,
  onEditLeaf,
  onOpenAsideDrawer,
  onJumpToPlacement,
  onUpdatePlacement,
  onUpdateLeaf,
  onDeletePlacement
}: MobileStreamColumnProps) {
  const [pullOffset, setPullOffset] = useState(0);
  const [activeTickId, setActiveTickId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pullStartYRef = useRef<number | null>(null);
  const flatRows = useMemo(() => flattenProjectionToStreamRows(projection), [projection]);

  const bindPinch = usePinch(
    ({ offset: [s], last }) => {
      if (wideLayout) return;
      if (last && s < 0.78) {
        haptic(12);
        onPinchToSpatial();
      }
    },
    { scaleBounds: { min: 0.5, max: 1.2 }, rubberband: true }
  );

  const handleTouchStart = (e: React.TouchEvent): void => {
    if (!scrollRef.current) return;
    if (scrollRef.current.scrollTop <= 2 && e.touches.length === 1) {
      pullStartYRef.current = e.touches[0]!.clientY;
    } else {
      pullStartYRef.current = null;
    }
  };

  const handleTouchMove = (e: React.TouchEvent): void => {
    if (pullStartYRef.current === null || e.touches.length !== 1) return;
    const dy = e.touches[0]!.clientY - pullStartYRef.current;
    setPullOffset(dy > 6 ? Math.min(96, dy * 0.55) : 0);
  };

  const handleTouchEnd = (): void => {
    if (pullOffset >= 56) {
      haptic(12);
      onOpenCapture(null);
    }
    pullStartYRef.current = null;
    setPullOffset(0);
  };

  return (
    <div className="relative h-full w-full overflow-hidden">
      <div
        ref={scrollRef}
        {...bindPinch()}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        className={`cure-no-scrollbar h-full w-full overflow-y-auto pt-3 pb-28 ${
          wideLayout ? 'pl-4 pr-6' : 'px-4'
        }`}
        style={{ touchAction: 'pan-y' }}
      >
        {pullOffset > 4 && (
          <div
            style={{ height: pullOffset }}
            className="flex items-center justify-center overflow-hidden transition-[height] duration-75"
          >
            <div
              className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] font-medium"
              style={{
                backgroundColor:
                  pullOffset >= 56 ? 'var(--accent-seal-soft)' : 'var(--surface-sunken)',
                color: pullOffset >= 56 ? 'var(--accent-seal)' : 'var(--ink-muted)'
              }}
            >
              <Sparkles size={12.5} />
              <span>{pullOffset >= 56 ? '松手撕出一张新纸卡' : '继续下拉撕出新纸卡'}</span>
            </div>
          </div>
        )}

        <div className={wideLayout ? 'mx-auto max-w-[580px] space-y-6' : 'mx-auto max-w-[540px] space-y-6'}>
          {flatRows.length > 0 ? (
            <MobileVirtualStream
              deskKey={projection?.desk.id ?? 'empty'}
              rows={flatRows}
              scrollRef={scrollRef}
              renderCard={(item) => {
                const incoming = backlinks.incoming.get(item.leaf.id) ?? [];
                const outgoing = backlinks.outgoing.get(item.leaf.id) ?? [];
                const src = item.leaf.sourceId
                  ? sourcesById.get(item.leaf.sourceId) ?? null
                  : null;

                return (
                  <PaperCard
                    placement={item.placement}
                    leaf={item.leaf}
                    asides={item.asides.map((a) => ({
                      placement: a.placement,
                      leaf: a.leaf
                    }))}
                    source={src}
                    folios={deskFolios}
                    incomingLinks={incoming.map((b) => ({
                      sourceLeafId: b.sourceLeafId,
                      sourceTitle: b.sourceTitle
                    }))}
                    outgoingLinks={outgoing.map((o) => ({
                      targetTitle: o.target,
                      resolvedLeafId: o.resolvedLeafId
                    }))}
                    highlighted={focusPlacementId === item.placement.id}
                    onEdit={() => onEditLeaf(item.leaf.id)}
                    onOpenAsideDrawer={() => onOpenAsideDrawer(item.placement.id)}
                    onAddAside={() => onOpenCapture(item.placement.id)}
                    onJumpLeaf={(lid: Leaf['id']) => {
                      const p = placements.find((x) => x.leafId === lid);
                      if (p) onJumpToPlacement(p.id);
                      else onEditLeaf(lid);
                    }}
                    onUpdateRole={(role) =>
                      void onUpdatePlacement(item.placement.id, { flowRole: role })
                    }
                    onMoveFolio={(fid) =>
                      void onUpdatePlacement(item.placement.id, { folioId: fid })
                    }
                    onToggleTask={(idx) =>
                      void onUpdateLeaf(
                        item.leaf.id,
                        toggleNthTaskCheckbox(item.leaf.contentMd, idx)
                      )
                    }
                    onDelete={() => void onDeletePlacement(item.placement.id)}
                  />
                );
              }}
            />
          ) : connectionMode === 'connecting' ? (
            <div className="space-y-3.5 pt-4">
              {[160, 190, 140].map((h, i) => (
                <div
                  key={i}
                  style={{ height: h }}
                  className="animate-pulse rounded-[16px] bg-sunken/70 ring-1 ring-[var(--hairline)]"
                />
              ))}
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center py-24 text-center">
              <div className="text-[15px] font-medium text-ink-secondary">
                这张白板还是空的
              </div>
              <div className="mt-1.5 text-[13px] text-ink-muted">
                下拉屏幕或点右下角按钮，撕出第一张纸卡
              </div>
            </div>
          )}
        </div>
      </div>

      <SpineScrubber
        items={spineItems}
        activeId={activeTickId ?? focusPlacementId}
        onSelect={(pid) => {
          setActiveTickId(pid);
          window.dispatchEvent(
            new CustomEvent('cure:mobile:scroll-to-placement', {
              detail: { placementId: pid, behavior: 'auto' }
            })
          );
        }}
      />
    </div>
  );
}
