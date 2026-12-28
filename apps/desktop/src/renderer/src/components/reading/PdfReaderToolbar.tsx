import { useEffect, useState } from 'react';
import {
  ChevronLeft, ChevronRight, Highlighter, ListTree,
  Minus, Plus, RotateCw, SquareDashedMousePointer
} from 'lucide-react';
import { HIGHLIGHT_COLOR_LIST, type HighlightColor, type PageRotation } from '@cure/core';

export type PdfZoomPreset = 'manual' | 'fit-width' | 'fit-page';
export type PdfPageLayout = 'continuous' | 'single';

export interface PdfReaderToolbarProps {
  currentPage: number;
  numPages: number;
  scale: number;
  zoomPreset: PdfZoomPreset;
  pageLayout: PdfPageLayout;
  outlineOpen: boolean;
  mode: 'text' | 'area';
  activeColor: HighlightColor;
  onToggleOutline: () => void;
  onGoToPage: (page: number) => void;
  onSetMode: (mode: 'text' | 'area') => void;
  onSetActiveColor: (color: HighlightColor) => void;
  onTogglePageLayout: () => void;
  onSelectZoomPreset: (preset: PdfZoomPreset) => void;
  onStepScale: (delta: number) => void;
  onRotate: () => void;
  rotation?: PageRotation;
}

export function PdfReaderToolbar({
  currentPage,
  numPages,
  scale,
  zoomPreset,
  pageLayout,
  outlineOpen,
  mode,
  activeColor,
  onToggleOutline,
  onGoToPage,
  onSetMode,
  onSetActiveColor,
  onTogglePageLayout,
  onSelectZoomPreset,
  onStepScale,
  onRotate
}: PdfReaderToolbarProps) {
  const [pageDraft, setPageDraft] = useState(String(currentPage));

  useEffect(() => {
    setPageDraft(String(currentPage));
  }, [currentPage]);

  const commitPageDraft = (): void => {
    const parsed = Number.parseInt(pageDraft.trim(), 10);
    if (!Number.isFinite(parsed) || numPages <= 0) {
      setPageDraft(String(currentPage));
      return;
    }
    const target = Math.max(1, Math.min(numPages, parsed));
    setPageDraft(String(target));
    if (target !== currentPage) onGoToPage(target);
  };

  return (
    <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-x-2.5 gap-y-1.5 border-b border-[var(--hairline)] bg-paper/95 px-3 py-1.5 text-[12px] whitespace-nowrap text-ink-secondary">
      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          aria-pressed={outlineOpen}
          aria-label="切换章节目录"
          title="章节目录"
          onClick={onToggleOutline}
          className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] px-2 py-1"
          style={{
            backgroundColor: outlineOpen ? 'var(--accent-seal-soft)' : undefined,
            color: outlineOpen ? 'var(--accent-seal)' : undefined
          }}
        >
          <ListTree size={13.5} strokeWidth={1.65} />
          <span>目录</span>
        </button>
        <div className="mx-0.5 h-3.5 w-px bg-[var(--hairline-strong)]" />
        <button
          type="button"
          aria-label="上一页"
          disabled={currentPage <= 1}
          onClick={() => onGoToPage(currentPage - 1)}
          className="cure-wash shrink-0 rounded-[var(--radius-xs)] p-1 disabled:opacity-35"
        >
          <ChevronLeft size={14} strokeWidth={1.65} />
        </button>
        <form
          className="cure-tabular inline-flex items-center gap-1"
          onSubmit={(e) => {
            e.preventDefault();
            commitPageDraft();
          }}
        >
          <input
            type="text"
            inputMode="numeric"
            aria-label="当前页码（输入后按回车跳转）"
            value={pageDraft}
            onChange={(e) => setPageDraft(e.target.value)}
            onBlur={commitPageDraft}
            className="cure-tabular w-11 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-1.5 py-0.5 text-center text-[12px] text-ink"
          />
          <span>/ {numPages || '—'}</span>
        </form>
        <button
          type="button"
          aria-label="下一页"
          disabled={currentPage >= numPages}
          onClick={() => onGoToPage(currentPage + 1)}
          className="cure-wash shrink-0 rounded-[var(--radius-xs)] p-1 disabled:opacity-35"
        >
          <ChevronRight size={14} strokeWidth={1.65} />
        </button>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          aria-pressed={mode === 'text'}
          title="划词高亮模式"
          onClick={() => onSetMode('text')}
          className="cure-wash inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] px-2 py-1"
          style={{
            backgroundColor: mode === 'text' ? 'var(--accent-seal-soft)' : undefined,
            color: mode === 'text' ? 'var(--accent-seal)' : undefined
          }}
        >
          <Highlighter size={13} strokeWidth={1.65} />
          <span>划词</span>
        </button>
        <button
          type="button"
          aria-pressed={mode === 'area'}
          title="框选区域高亮模式"
          onClick={() => onSetMode('area')}
          className="cure-wash inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] px-2 py-1"
          style={{
            backgroundColor: mode === 'area' ? 'var(--accent-seal-soft)' : undefined,
            color: mode === 'area' ? 'var(--accent-seal)' : undefined
          }}
        >
          <SquareDashedMousePointer size={13} strokeWidth={1.65} />
          <span>框选</span>
        </button>
        <div className="mx-1 h-3.5 w-px shrink-0 bg-[var(--hairline-strong)]" />
        <div className="flex shrink-0 items-center gap-1.5" role="group" aria-label="默认高亮颜色">
          {HIGHLIGHT_COLOR_LIST.map((c) => (
            <button
              key={c.id}
              type="button"
              aria-label={c.label}
              aria-pressed={activeColor === c.id}
              onClick={() => onSetActiveColor(c.id)}
              className="h-4 w-4 shrink-0 rounded-full transition-transform"
              style={{
                backgroundColor: `var(${c.cssVar})`,
                boxShadow:
                  activeColor === c.id
                    ? '0 0 0 2px var(--ink-primary)'
                    : 'inset 0 0 0 1px var(--hairline-strong)'
              }}
            />
          ))}
        </div>
      </div>

      <div className="cure-tabular flex shrink-0 items-center gap-1">
        <button
          type="button"
          aria-pressed={zoomPreset === 'fit-width'}
          onClick={() => onSelectZoomPreset('fit-width')}
          className="cure-wash rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[12px]"
          style={{
            backgroundColor: zoomPreset === 'fit-width' ? 'var(--wash-hover)' : undefined,
            color: zoomPreset === 'fit-width' ? 'var(--ink-primary)' : undefined
          }}
        >
          适宽
        </button>
        <button
          type="button"
          aria-pressed={zoomPreset === 'fit-page'}
          onClick={() => onSelectZoomPreset('fit-page')}
          className="cure-wash rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[12px]"
          style={{
            backgroundColor: zoomPreset === 'fit-page' ? 'var(--wash-hover)' : undefined,
            color: zoomPreset === 'fit-page' ? 'var(--ink-primary)' : undefined
          }}
        >
          适页
        </button>
        <button
          type="button"
          aria-pressed={pageLayout === 'single'}
          title={pageLayout === 'single' ? '切换为连续滚动阅读' : '切换为单页翻阅'}
          onClick={onTogglePageLayout}
          className="cure-wash rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[12px]"
          style={{
            backgroundColor: pageLayout === 'single' ? 'var(--accent-seal-soft)' : undefined,
            color: pageLayout === 'single' ? 'var(--accent-seal)' : undefined
          }}
        >
          单页
        </button>
        <div className="mx-0.5 h-3.5 w-px bg-[var(--hairline-strong)]" />
        <button
          type="button"
          aria-label="顺时针旋转 90 度"
          onClick={onRotate}
          className="cure-wash rounded-[var(--radius-xs)] p-1"
        >
          <RotateCw size={13.5} strokeWidth={1.65} />
        </button>
        <button
          type="button"
          aria-label="缩小"
          onClick={() => onStepScale(-0.15)}
          className="cure-wash rounded-[var(--radius-xs)] p-1"
        >
          <Minus size={13.5} strokeWidth={1.65} />
        </button>
        <span className="cure-tabular min-w-[42px] text-center">{Math.round(scale * 100)}%</span>
        <button
          type="button"
          aria-label="放大"
          onClick={() => onStepScale(0.15)}
          className="cure-wash rounded-[var(--radius-xs)] p-1"
        >
          <Plus size={13.5} strokeWidth={1.65} />
        </button>
      </div>
    </div>
  );
}
