import { Eraser, PenTool, Trash2 } from 'lucide-react';
import { useUiStore } from '../../store/uiStore';
import { useVaultStore } from '../../store/vaultStore';
import { INK_COLORS, INK_SIZES } from './inkPalette';

export function InkFloatingBar({
  deskId,
  strokeCount
}: {
  deskId: string;
  strokeCount: number;
}) {
  const tool = useUiStore((s) => s.tool);
  const setTool = useUiStore((s) => s.setTool);
  const inkColor = useUiStore((s) => s.inkColor);
  const setInkColor = useUiStore((s) => s.setInkColor);
  const inkSize = useUiStore((s) => s.inkSize);
  const setInkSize = useUiStore((s) => s.setInkSize);
  const clearDeskInk = useVaultStore((s) => s.clearDeskInk);

  if (tool !== 'ink' && tool !== 'eraser') return null;

  return (
    <div
      className="cure-elevated cure-pop-in cure-no-print absolute top-3.5 left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-full px-3 py-1.5 text-[12px] text-ink-secondary"
      style={{ zIndex: 'var(--z-rail)' }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        aria-label="画笔"
        aria-pressed={tool === 'ink'}
        onClick={() => setTool('ink')}
        className="cure-wash rounded-full p-1"
        style={{ color: tool === 'ink' ? 'var(--accent-seal)' : undefined }}
      >
        <PenTool size={13.5} strokeWidth={1.65} />
      </button>
      <button
        type="button"
        aria-label="橡皮擦"
        aria-pressed={tool === 'eraser'}
        onClick={() => setTool('eraser')}
        className="cure-wash rounded-full p-1"
        style={{ color: tool === 'eraser' ? 'var(--accent-seal)' : undefined }}
      >
        <Eraser size={13.5} strokeWidth={1.65} />
      </button>
      <div className="h-3.5 w-px bg-[var(--hairline-strong)]" />
      <div className="flex items-center gap-1.5">
        {INK_COLORS.map((c) => (
          <button
            key={c.id}
            type="button"
            aria-label={c.label}
            aria-pressed={inkColor === c.value}
            onClick={() => {
              setInkColor(c.value);
              if (tool === 'eraser') setTool('ink');
            }}
            className="h-4 w-4 rounded-full"
            style={{
              backgroundColor: c.value,
              boxShadow:
                inkColor === c.value
                  ? '0 0 0 2px var(--surface-paper), 0 0 0 3.5px var(--accent-seal)'
                  : undefined
            }}
          />
        ))}
      </div>
      <div className="h-3.5 w-px bg-[var(--hairline-strong)]" />
      <div className="flex items-center gap-1">
        {INK_SIZES.map((s) => (
          <button
            key={s.id}
            type="button"
            aria-label={`笔触${s.label}`}
            aria-pressed={inkSize === s.value}
            onClick={() => setInkSize(s.value)}
            className="cure-wash rounded-full px-1.5 py-0.5 text-[12px]"
            style={{
              backgroundColor: inkSize === s.value ? 'var(--wash-hover)' : undefined,
              color: inkSize === s.value ? 'var(--ink-primary)' : undefined
            }}
          >
            {s.label}
          </button>
        ))}
      </div>
      {strokeCount > 0 && (
        <>
          <div className="h-3.5 w-px bg-[var(--hairline-strong)]" />
          <button
            type="button"
            title="清空当前白板手绘"
            aria-label="清空当前白板手绘"
            onClick={() => clearDeskInk(deskId)}
            className="cure-wash rounded-full p-1 text-ink-muted hover:text-[var(--sem-danger)]"
          >
            <Trash2 size={13} strokeWidth={1.65} />
          </button>
        </>
      )}
    </div>
  );
}
