import { useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { haptic } from '../utils/haptic';

export interface SpineTickItem {
  placementId: string;
  title: string;
  isChapterStart: boolean;
}

export function SpineScrubber({
  items,
  activeId,
  onSelect
}: {
  items: SpineTickItem[];
  activeId: string | null;
  onSelect: (placementId: string) => void;
}) {
  const railRef = useRef<HTMLDivElement | null>(null);
  const [scrubbing, setScrubbing] = useState(false);
  const [previewIdx, setPreviewIdx] = useState<number | null>(null);
  const lastIdxRef = useRef<number>(-1);

  if (items.length < 3) return null;

  const pickAtClientY = (clientY: number): void => {
    const rect = railRef.current?.getBoundingClientRect();
    if (!rect || rect.height <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    const idx = Math.min(items.length - 1, Math.floor(ratio * items.length));
    if (idx !== lastIdxRef.current) {
      lastIdxRef.current = idx;
      setPreviewIdx(idx);
      haptic(6);
      const target = items[idx];
      if (target) onSelect(target.placementId);
    }
  };

  return (
    <>
      <div
        ref={railRef}
        aria-label="书脊刻度定位"
        style={{ touchAction: 'none' }}
        onPointerDown={(e) => {
          e.stopPropagation();
          e.currentTarget.setPointerCapture(e.pointerId);
          setScrubbing(true);
          pickAtClientY(e.clientY);
        }}
        onPointerMove={(e) => {
          if (!scrubbing) return;
          pickAtClientY(e.clientY);
        }}
        onPointerUp={() => {
          setScrubbing(false);
          setPreviewIdx(null);
          lastIdxRef.current = -1;
        }}
        onPointerCancel={() => {
          setScrubbing(false);
          setPreviewIdx(null);
          lastIdxRef.current = -1;
        }}
        className="absolute top-1/2 right-1 z-30 flex -translate-y-1/2 flex-col items-end justify-center gap-[5px] py-4 pr-1 pl-3"
      >
        {items.map((it, idx) => {
          const isActive =
            (scrubbing && previewIdx === idx) || (!scrubbing && it.placementId === activeId);
          return (
            <span
              key={it.placementId}
              className="block rounded-full transition-all duration-150"
              style={{
                width: isActive ? 14 : it.isChapterStart ? 9 : 5,
                height: isActive ? 3 : 2,
                marginTop: it.isChapterStart && idx > 0 ? 4 : 0,
                backgroundColor: isActive
                  ? 'var(--accent-seal)'
                  : it.isChapterStart
                    ? 'var(--ink-muted)'
                    : 'var(--hairline-strong)'
              }}
            />
          );
        })}
      </div>

      {/* Floating frosted title pill while scrubbing */}
      <AnimatePresence>
        {scrubbing && previewIdx !== null && items[previewIdx] && (
          <motion.div
            initial={{ opacity: 0, x: 12 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 12 }}
            className="cure-elevated pointer-events-none absolute top-1/2 right-6 z-40 max-w-[200px] -translate-y-1/2 truncate rounded-full px-3 py-1.5 text-[12.5px] font-medium text-ink"
          >
            {items[previewIdx]!.title || '未命名卡片'}
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}
