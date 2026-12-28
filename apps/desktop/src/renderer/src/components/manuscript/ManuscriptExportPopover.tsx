import { useEffect, useRef, useState } from 'react';
import { BookOpen, ChevronDown, Download, FileText, Globe, Loader2, Printer } from 'lucide-react';
import { toast } from 'sonner';
import type { Annotation, CitationStyle, Leaf, ManuscriptProjection, Source } from '@cure/core';
import { isNativeImeComposing, isReactImeComposing } from '../../editor/imeGuard';
import { runManuscriptExport, type ManuscriptExportFormat } from './manuscriptClientExport';

interface ExportOption {
  format: ManuscriptExportFormat;
  label: string;
  extLabel: string;
  icon: typeof FileText;
}

const EXPORT_OPTIONS: readonly ExportOption[] = [
  { format: 'pdf', label: 'PDF 文稿', extLabel: '.pdf', icon: Printer },
  { format: 'docx', label: 'Word 文稿', extLabel: '.docx', icon: FileText },
  { format: 'html', label: '单文件网页', extLabel: '.html', icon: Globe },
  { format: 'zip', label: 'Markdown 图文包', extLabel: '.zip', icon: Download },
  { format: 'md', label: '纯文本 Markdown', extLabel: '.md', icon: FileText },
  { format: 'bib', label: 'BibTeX 题录', extLabel: '.bib', icon: BookOpen }
];

const CITATION_STYLES: ReadonlyArray<{ id: CitationStyle; label: string }> = [
  { id: 'gbt7714', label: 'GB/T 7714' },
  { id: 'apa7', label: 'APA 7' }
];

export interface ManuscriptExportPopoverProps {
  projection: ManuscriptProjection;
  title: string;
  sources: ReadonlyMap<string, Source>;
  annotations: ReadonlyMap<string, Annotation>;
  leaves?: ReadonlyMap<string, Leaf>;
  citationStyle: CitationStyle;
  onCitationStyleChange: (next: CitationStyle) => void;
}

export function ManuscriptExportPopover({
  projection,
  title,
  sources,
  annotations,
  leaves,
  citationStyle,
  onCitationStyleChange
}: ManuscriptExportPopoverProps) {
  const [open, setOpen] = useState(false);
  const [busyFormat, setBusyFormat] = useState<ManuscriptExportFormat | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerBtnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const closeAndRestoreFocus = (): void => {
    setOpen(false);
    requestAnimationFrame(() => triggerBtnRef.current?.focus({ preventScroll: true }));
  };

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => {
      const firstAction = menuRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitem"]:not(:disabled)'
      );
      firstAction?.focus({ preventScroll: true });
    });
    const onPointerDown = (e: PointerEvent): void => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (isNativeImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeAndRestoreFocus();
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (isReactImeComposing(e)) return;
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(
        '[role="menuitemradio"]:not(:disabled), [role="menuitem"]:not(:disabled)'
      ) ?? []
    );
    if (items.length === 0) return;
    e.preventDefault();
    const curIdx = items.indexOf(document.activeElement as HTMLButtonElement);
    let nextIdx = 0;
    if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = items.length - 1;
    else if (e.key === 'ArrowDown') nextIdx = curIdx < 0 ? 0 : (curIdx + 1) % items.length;
    else nextIdx = curIdx <= 0 ? items.length - 1 : curIdx - 1;
    items[nextIdx]?.focus({ preventScroll: true });
  };

  const handleExport = async (format: ManuscriptExportFormat, label: string): Promise<void> => {
    if (busyFormat) return;
    setBusyFormat(format);
    try {
      const res = await runManuscriptExport({
        format,
        projection,
        title,
        sources,
        annotations,
        leaves,
        citationStyle
      });
      closeAndRestoreFocus();
      if (res.saved) {
        toast.success(`已导出${label}（${res.filename}）`);
      }
    } catch (err) {
      toast.error(`导出失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyFormat(null);
    }
  };

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        ref={triggerBtnRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={busyFormat !== null}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (!open && e.key === 'ArrowDown') {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className="cure-wash inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] px-2 py-1 text-[12px] font-medium whitespace-nowrap text-ink-secondary disabled:opacity-55"
        style={{ backgroundColor: open ? 'var(--wash-hover)' : undefined }}
      >
        {busyFormat ? (
          <Loader2 size={13} strokeWidth={1.65} className="animate-spin text-[var(--accent-seal)]" />
        ) : (
          <Download size={13} strokeWidth={1.65} />
        )}
        <span>导出</span>
        <ChevronDown size={12} strokeWidth={1.65} />
      </button>

      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="导出笔记文稿"
          onKeyDown={handleMenuKeyDown}
          className="cure-elevated cure-pop-in absolute top-full right-0 mt-1.5 w-64 min-w-[256px] rounded-[var(--radius-md)] p-1.5"
          style={{ zIndex: 'var(--z-popover)' }}
        >
          <div className="mb-1 border-b border-[var(--hairline)] px-1.5 pb-1.5">
            <div className="mb-1 text-[12px] font-medium text-ink-muted">参考文献格式</div>
            <div
              role="group"
              aria-label="参考文献格式"
              className="grid grid-cols-2 gap-0.5 rounded-[8px] bg-sunken p-[3px]"
            >
              {CITATION_STYLES.map((st) => {
                const active = citationStyle === st.id;
                return (
                  <button
                    key={st.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    onClick={() => onCitationStyleChange(st.id)}
                    className="rounded-[5px] px-2 py-1 text-center text-[12px] font-medium whitespace-nowrap transition-colors"
                    style={{
                      backgroundColor: active ? 'var(--surface-paper)' : 'transparent',
                      color: active ? 'var(--ink-primary)' : 'var(--ink-muted)',
                      boxShadow: active ? 'var(--shadow-leaf)' : 'none'
                    }}
                  >
                    {st.label}
                  </button>
                );
              })}
            </div>
          </div>

          {EXPORT_OPTIONS.map((opt) => {
            const Icon = opt.icon;
            const isBusy = busyFormat === opt.format;
            return (
              <button
                key={opt.format}
                type="button"
                role="menuitem"
                disabled={busyFormat !== null}
                onClick={() => void handleExport(opt.format, opt.label)}
                className="cure-wash flex w-full items-center justify-between gap-3 rounded-[var(--radius-sm)] px-2 py-1.5 text-left text-[13px] whitespace-nowrap text-ink disabled:opacity-50"
              >
                <span className="inline-flex items-center gap-2 whitespace-nowrap">
                  {isBusy ? (
                    <Loader2 size={13.5} strokeWidth={1.65} className="shrink-0 animate-spin text-[var(--accent-seal)]" />
                  ) : (
                    <Icon size={13.5} strokeWidth={1.65} className="shrink-0 text-ink-muted" />
                  )}
                  <span>{opt.label}</span>
                </span>
                <span className="cure-tabular shrink-0 font-mono text-[12px] text-ink-muted tabular-nums">
                  {opt.extLabel}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
