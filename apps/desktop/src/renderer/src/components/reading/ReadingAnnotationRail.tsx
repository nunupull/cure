import { useRef, useState } from 'react';
import { ArrowUpRight, Highlighter, PanelRightClose, Send, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import {
  HIGHLIGHT_COLOR_LIST,
  type Annotation,
  type HighlightColor,
  type Leaf,
  type SourceKind
} from '@cure/core';
import { parsePdfAreaSnipQuote } from './pdfAreaSnip';

const HL_VAR: Record<HighlightColor, string> = {
  amber: 'var(--hl-amber)',
  rose: 'var(--hl-rose)',
  moss: 'var(--hl-moss)',
  lake: 'var(--hl-lake)',
  plum: 'var(--hl-plum)'
};

export interface ReadingAnnotationRailProps {
  sourceKind: SourceKind;
  annotations: Annotation[];
  activeAnnotationId: string | null;
  leavesById: ReadonlyMap<string, Leaf>;
  leafByAnnotationId: ReadonlyMap<string, Leaf>;
  onCloseRail: () => void;
  onSelectAnnotation: (ann: Annotation) => void;
  onUpdateAnnotation: (id: string, patch: { color?: HighlightColor; note?: string }) => void;
  onDeleteAnnotation: (id: string) => void;
  onRestoreAnnotation?: (snapshot: Annotation) => void;
  onSendToDesk: (ann: Annotation, role: 'aside' | 'body') => void;
  onJumpToLeaf: (leafId: string) => void;
}

export function ReadingAnnotationRail({
  sourceKind,
  annotations,
  activeAnnotationId,
  leavesById,
  leafByAnnotationId,
  onCloseRail,
  onSelectAnnotation,
  onUpdateAnnotation,
  onDeleteAnnotation,
  onRestoreAnnotation,
  onSendToDesk,
  onJumpToLeaf
}: ReadingAnnotationRailProps) {
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const canceledEditRef = useRef(false);

  const startEditingNote = (ann: Annotation): void => {
    canceledEditRef.current = false;
    setNoteDraft(ann.note);
    setEditingNoteId(ann.id);
  };

  const handleDeleteWithUndo = (ann: Annotation): void => {
    const snapshot: Annotation = { ...ann, rects: [...ann.rects] };
    onDeleteAnnotation(ann.id);
    toast('已删除批注', {
      ...(onRestoreAnnotation
        ? {
            action: {
              label: '撤销',
              onClick: () => onRestoreAnnotation(snapshot)
            }
          }
        : {})
    });
  };

  return (
    <aside className="flex w-56 shrink-0 flex-col border-l border-[var(--hairline)] bg-shell/60 text-[12.5px] xl:w-68">
      <div className="flex items-center justify-between border-b border-[var(--hairline)] px-3.5 py-2.5">
        <span className="flex items-center gap-1.5 font-semibold text-ink">
          <Highlighter size={14} strokeWidth={1.65} style={{ color: 'var(--accent-seal)' }} />
          高亮与摘录
        </span>
        <div className="flex items-center gap-1.5">
          <span className="cure-tabular text-[12px] text-ink-secondary">{annotations.length}</span>
          <button
            type="button"
            aria-label="收起高亮与摘录"
            title="收起高亮与摘录"
            onClick={onCloseRail}
            className="cure-wash rounded-[var(--radius-xs)] p-0.5 text-ink-secondary"
          >
            <PanelRightClose size={14} strokeWidth={1.65} />
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-2.5">
        {annotations.length === 0 ? (
          <p className="px-2 py-10 text-center text-[12px] text-ink-secondary">
            在左侧正文中选中文字{sourceKind === 'pdf' ? '或切换「框选」' : ''}即可添加高亮。
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {annotations.map((ann) => {
              const isActive = ann.id === activeAnnotationId;
              const hlColor = HL_VAR[ann.color] ?? 'var(--hl-amber)';
              const linkedLeaf =
                (ann.leafId ? leavesById.get(ann.leafId) : undefined) ??
                leafByAnnotationId.get(ann.id);
              const validLeaf = linkedLeaf && linkedLeaf.deletedAtHlc === null ? linkedLeaf : null;

              return (
                <div
                  key={ann.id}
                  onClick={() => onSelectAnnotation(ann)}
                  className="cursor-pointer rounded-[var(--radius-md)] border-l-[3px] bg-paper p-2.5 transition-shadow"
                  style={{
                    borderLeftColor: hlColor,
                    boxShadow: isActive ? '0 0 0 1.5px var(--accent-seal)' : 'var(--shadow-leaf)'
                  }}
                >
                  <div className="mb-1 flex items-center justify-between text-[12px] text-ink-secondary">
                    <span className="cure-tabular">
                      {ann.page > 0 ? `第 ${ann.page} 页` : '正文'}
                      {ann.kind === 'pdf_area' ? ' · 区域' : ''}
                    </span>
                    <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                      {HIGHLIGHT_COLOR_LIST.map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          aria-label={c.label}
                          onClick={() => onUpdateAnnotation(ann.id, { color: c.id })}
                          className="h-2.5 w-2.5 rounded-full"
                          style={{
                            backgroundColor: `var(${c.cssVar})`,
                            outline: ann.color === c.id ? '1.5px solid var(--ink-primary)' : undefined
                          }}
                        />
                      ))}
                      <button
                        type="button"
                        aria-label="删除批注"
                        title="删除批注"
                        onClick={() => handleDeleteWithUndo(ann)}
                        className="ml-1 text-ink-secondary hover:text-[var(--sem-danger)]"
                      >
                        <Trash2 size={11.5} strokeWidth={1.65} />
                      </button>
                    </div>
                  </div>

                  {(() => {
                    const snip = ann.kind === 'pdf_area' ? parsePdfAreaSnipQuote(ann.quote) : null;
                    if (snip?.imageUrl) {
                      return (
                        <div className="mt-1 flex flex-col gap-1.5">
                          <div className="overflow-hidden rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-white p-1.5">
                            <img
                              src={snip.imageUrl}
                              alt={snip.alt || `第 ${ann.page} 页图表摘录`}
                              loading="lazy"
                              className="max-h-40 w-full object-contain"
                            />
                          </div>
                          {snip.caption && (
                            <p className="line-clamp-3 text-[12px] leading-relaxed text-ink-secondary">
                              {snip.caption}
                            </p>
                          )}
                        </div>
                      );
                    }
                    return (
                      <p className="line-clamp-5 text-[12px] leading-relaxed text-ink">
                        {ann.quote || `（第 ${ann.page} 页区域框选）`}
                      </p>
                    );
                  })()}

                  {validLeaf && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onJumpToLeaf(validLeaf.id);
                      }}
                      className="cure-wash mt-1.5 flex w-full items-center justify-between gap-1.5 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-sunken/70 px-2 py-1 text-left text-[12px] text-[var(--accent-indigo)]"
                    >
                      <span className="min-w-0 flex-1 truncate font-medium">
                        白板卡片：{validLeaf.title || '未命名卡片'}
                      </span>
                      <ArrowUpRight size={12} strokeWidth={1.65} className="shrink-0" />
                    </button>
                  )}

                  {editingNoteId === ann.id ? (
                    <textarea
                      autoFocus
                      rows={2}
                      value={noteDraft}
                      placeholder="写一句批注（Ctrl+Enter 保存，Esc 取消）…"
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => setNoteDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.preventDefault();
                          e.stopPropagation();
                          canceledEditRef.current = true;
                          setEditingNoteId(null);
                        } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                          e.preventDefault();
                          e.stopPropagation();
                          canceledEditRef.current = true;
                          onUpdateAnnotation(ann.id, { note: noteDraft });
                          setEditingNoteId(null);
                        }
                      }}
                      onBlur={() => {
                        if (!canceledEditRef.current) {
                          onUpdateAnnotation(ann.id, { note: noteDraft });
                        }
                        canceledEditRef.current = false;
                        setEditingNoteId(null);
                      }}
                      className="mt-2 w-full resize-none rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-sunken/60 p-1.5 text-[12px] text-ink"
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        startEditingNote(ann);
                      }}
                      className="mt-1.5 block w-full text-left text-[12px] text-ink-secondary hover:text-ink"
                    >
                      {ann.note || '+ 添加批注'}
                    </button>
                  )}

                  <div
                    className="mt-2 flex items-center gap-1 border-t border-[var(--hairline)] pt-1.5 text-[12px]"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      onClick={() => onSendToDesk(ann, 'aside')}
                      className="cure-wash inline-flex flex-1 items-center justify-center gap-1 rounded-[var(--radius-xs)] bg-[var(--accent-seal-soft)] px-1.5 py-1 font-medium text-[var(--accent-seal)]"
                    >
                      <Send size={10.5} strokeWidth={1.65} />
                      加为旁注
                    </button>
                    <button
                      type="button"
                      onClick={() => onSendToDesk(ann, 'body')}
                      className="cure-wash inline-flex flex-1 items-center justify-center gap-1 rounded-[var(--radius-xs)] bg-sunken px-1.5 py-1 font-medium text-ink-secondary"
                    >
                      <Send size={10.5} strokeWidth={1.65} />
                      加为正文
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </aside>
  );
}
