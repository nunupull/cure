import { useRef, useState } from 'react';
import { DeskCanvas } from '../desk/DeskCanvas';
import { ManuscriptView } from '../manuscript/ManuscriptView';

export function SplitWorkspace({ deskId }: { deskId: string }) {
  const [ratio, setRatio] = useState(0.54);
  const hostRef = useRef<HTMLDivElement | null>(null);

  const startResize = (e: React.PointerEvent): void => {
    e.preventDefault();
    const host = hostRef.current;
    if (!host) return;
    const onMove = (ev: PointerEvent): void => {
      const r = host.getBoundingClientRect();
      const next = (ev.clientX - r.left) / Math.max(1, r.width);
      setRatio(Math.max(0.3, Math.min(0.72, next)));
    };
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  return (
    <div ref={hostRef} className="flex h-full w-full min-w-0 overflow-hidden">
      <div className="h-full min-w-0" style={{ width: `${ratio * 100}%` }}>
        <DeskCanvas deskId={deskId} />
      </div>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="调整白板与笔记宽度"
        onPointerDown={startResize}
        className="cure-no-print group relative w-[5px] shrink-0 cursor-col-resize bg-[var(--hairline)] transition-colors hover:bg-[var(--accent-seal)]/55"
      />
      <div className="h-full min-w-0 flex-1">
        <ManuscriptView deskId={deskId} />
      </div>
    </div>
  );
}
