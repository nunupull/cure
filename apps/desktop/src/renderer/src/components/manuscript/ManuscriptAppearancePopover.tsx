import { useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { ThemePreference } from '@cure/core';
import {
  PAPER_STOCKS,
  PAPER_STOCK_CHROME_HEX,
  READING_VOICES,
  type PaperPolarity,
  type ReadingScale
} from '@cure/design-tokens/paper-stocks';
import { isNativeImeComposing } from '../../editor/imeGuard';
import { useUiStore } from '../../store/uiStore';

const SCALE_SEGMENTS: ReadonlyArray<{ id: ReadingScale; label: string }> = [
  { id: 'compact', label: '紧凑' },
  { id: 'standard', label: '标准' },
  { id: 'relaxed', label: '舒展' }
];

const POLARITY_SEGMENTS: ReadonlyArray<{ id: PaperPolarity; label: string }> = [
  { id: 'light', label: '浅色' },
  { id: 'dark', label: '深色' }
];

function resolveActivePolarity(theme: ThemePreference): PaperPolarity {
  if (theme === 'dark') return 'dark';
  if (theme === 'light') return 'light';
  if (typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark') {
    return 'dark';
  }
  return 'light';
}

export function ManuscriptAppearancePopover() {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerBtnRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const paperStock = useUiStore((s) => s.paperStock);
  const setPaperStock = useUiStore((s) => s.setPaperStock);
  const readingVoice = useUiStore((s) => s.readingVoice);
  const setReadingVoice = useUiStore((s) => s.setReadingVoice);
  const readingScale = useUiStore((s) => s.readingScale);
  const setReadingScale = useUiStore((s) => s.setReadingScale);

  const activePolarity = resolveActivePolarity(theme);

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => {
      const firstActive =
        dialogRef.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]') ??
        dialogRef.current?.querySelector<HTMLButtonElement>('button');
      firstActive?.focus({ preventScroll: true });
    });
    const onPointerDown = (e: PointerEvent): void => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (isNativeImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        requestAnimationFrame(() => triggerBtnRef.current?.focus({ preventScroll: true }));
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        ref={triggerBtnRef}
        type="button"
        aria-label="纸张与排版"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="cure-wash inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] px-2 py-1 text-[12px] font-medium whitespace-nowrap text-ink-secondary"
        style={{ backgroundColor: open ? 'var(--wash-hover)' : undefined }}
      >
        <span className="text-[13px] font-semibold" style={{ fontFamily: 'var(--font-serif)' }}>
          Aa
        </span>
        <ChevronDown size={12} strokeWidth={1.65} />
      </button>

      {open && (
        <div
          ref={dialogRef}
          role="dialog"
          aria-label="纸张与排版"
          className="cure-elevated cure-pop-in absolute top-full right-0 mt-1.5 flex w-72 min-w-[276px] flex-col gap-2 rounded-[var(--radius-md)] p-2.5"
          style={{ zIndex: 'var(--z-popover)' }}
        >
          <div
            role="group"
            aria-label="纸张"
            className="grid grid-cols-4 gap-0.5 rounded-[8px] bg-sunken p-[3px]"
          >
            {PAPER_STOCKS.map((stock) => {
              const active = paperStock === stock.id;
              return (
                <button
                  key={stock.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setPaperStock(stock.id)}
                  className="inline-flex items-center justify-center gap-1.5 rounded-[5px] px-1.5 py-1 text-[12px] font-medium whitespace-nowrap transition-colors"
                  style={{
                    backgroundColor: active ? 'var(--surface-paper)' : 'transparent',
                    color: active ? 'var(--ink-primary)' : 'var(--ink-muted)',
                    boxShadow: active ? 'var(--shadow-leaf)' : 'none'
                  }}
                >
                  <span
                    aria-hidden="true"
                    className="h-2 w-2 shrink-0 rounded-full border border-[var(--hairline-strong)]"
                    style={{ backgroundColor: PAPER_STOCK_CHROME_HEX[stock.id][activePolarity] }}
                  />
                  <span>{stock.label}</span>
                </button>
              );
            })}
          </div>

          <div
            role="group"
            aria-label="明暗"
            className="grid grid-cols-2 gap-0.5 rounded-[8px] bg-sunken p-[3px]"
          >
            {POLARITY_SEGMENTS.map((seg) => {
              const active = activePolarity === seg.id;
              return (
                <button
                  key={seg.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setTheme(seg.id)}
                  className="rounded-[5px] px-2 py-1 text-center text-[12px] font-medium whitespace-nowrap transition-colors"
                  style={{
                    backgroundColor: active ? 'var(--surface-paper)' : 'transparent',
                    color: active ? 'var(--ink-primary)' : 'var(--ink-muted)',
                    boxShadow: active ? 'var(--shadow-leaf)' : 'none'
                  }}
                >
                  {seg.label}
                </button>
              );
            })}
          </div>

          <div
            role="group"
            aria-label="字体"
            className="grid grid-cols-3 gap-0.5 rounded-[8px] bg-sunken p-[3px]"
          >
            {READING_VOICES.map((voice) => {
              const active = readingVoice === voice.id;
              return (
                <button
                  key={voice.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setReadingVoice(voice.id)}
                  className="rounded-[5px] px-2 py-1 text-center text-[12px] font-medium whitespace-nowrap transition-colors"
                  style={{
                    backgroundColor: active ? 'var(--surface-paper)' : 'transparent',
                    color: active ? 'var(--ink-primary)' : 'var(--ink-muted)',
                    boxShadow: active ? 'var(--shadow-leaf)' : 'none'
                  }}
                >
                  {voice.label}
                </button>
              );
            })}
          </div>

          <div
            role="group"
            aria-label="字号"
            className="grid grid-cols-3 gap-0.5 rounded-[8px] bg-sunken p-[3px]"
          >
            {SCALE_SEGMENTS.map((sc) => {
              const active = readingScale === sc.id;
              return (
                <button
                  key={sc.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setReadingScale(sc.id)}
                  className="rounded-[5px] px-2 py-1 text-center text-[12px] font-medium whitespace-nowrap transition-colors"
                  style={{
                    backgroundColor: active ? 'var(--surface-paper)' : 'transparent',
                    color: active ? 'var(--ink-primary)' : 'var(--ink-muted)',
                    boxShadow: active ? 'var(--shadow-leaf)' : 'none'
                  }}
                >
                  {sc.label}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
