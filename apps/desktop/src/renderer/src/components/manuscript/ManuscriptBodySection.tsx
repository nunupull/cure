import { lazy, Suspense } from 'react';
import { BookOpen, Code2, Compass, Link2 } from 'lucide-react';
import type { ManuscriptChapter, Source } from '@cure/core';
import { useUiStore } from '../../store/uiStore';
import { CureEditor } from '../../editor/CureEditor';
import { InteractiveLeafSandbox } from '../widget/InteractiveLeafSandbox';
import { ManuscriptAsideCard } from './ManuscriptAsideCard';

const AssetCard = lazy(() =>
  import('../desk/AssetCard').then((m) => ({ default: m.AssetCard }))
);

export interface ManuscriptBodySectionProps {
  chapter: ManuscriptChapter;
  focusMode: boolean;
  activePlacementId: string | null;
  hoveredLeafId: string | null;
  sourceLeafIds: ReadonlySet<string>;
  editingBridgeId: string | null;
  sources: ReadonlyMap<string, Source>;
  registerBodyEl: (placementId: string, el: HTMLElement | null) => void;
  onActivatePlacement: (placementId: string) => void;
  onHoverLeaf: (leafId: string | null) => void;
  onToggleBridgeEdit: (placementId: string) => void;
  onUpdateBridgeNote: (placementId: string, bridgeNote: string) => void;
  onCloseBridgeEdit: () => void;
  onToggleSourceMode: (leafId: string) => void;
  onInspectLeaf: (leafId: string) => void;
  onLocateOnDesk: (placementId: string) => void;
  onEditorFocus: (placementId: string) => void;
  onEditorBlur: () => void;
  onFocusLeafByIndex: (index: number) => void;
  onSplitPlacement: (placementId: string, beforeMd: string, afterMd: string) => void;
  onOpenSource: (sourceId: string, opts?: { page?: number; annotationId?: string }) => void;
}

export function ManuscriptBodySection({
  chapter,
  focusMode,
  activePlacementId,
  hoveredLeafId,
  sourceLeafIds,
  editingBridgeId,
  sources,
  registerBodyEl,
  onActivatePlacement,
  onHoverLeaf,
  onToggleBridgeEdit,
  onUpdateBridgeNote,
  onCloseBridgeEdit,
  onToggleSourceMode,
  onInspectLeaf,
  onLocateOnDesk,
  onEditorFocus,
  onEditorBlur,
  onFocusLeafByIndex,
  onSplitPlacement,
  onOpenSource
}: ManuscriptBodySectionProps) {
  const chapterHasActive = chapter.items.some((it) => it.placement.id === activePlacementId);

  return (
    <section className="mb-10">
      {chapter.title && (
        <h2
          className={`mb-5 border-b border-[var(--hairline)] pb-2 text-[20px] font-semibold text-ink-secondary transition-opacity duration-200 ${
            focusMode && !chapterHasActive ? 'opacity-35' : 'opacity-100'
          }`}
          style={{ fontFamily: 'var(--font-heading, var(--font-reading))', textWrap: 'balance' }}
        >
          {chapter.title}
        </h2>
      )}

      <div className="flex flex-col gap-6">
        {chapter.items.map((item) => {
          const isResonating = hoveredLeafId === item.leaf.id;
          const isSource = sourceLeafIds.has(item.leaf.id);
          const isDimmed =
            focusMode && activePlacementId !== null && activePlacementId !== item.placement.id;
          const linkedSource =
            item.leaf.kind !== 'asset' && item.leaf.sourceId
              ? sources.get(item.leaf.sourceId)
              : undefined;

          return (
            <div
              key={item.placement.id}
              ref={(el) => registerBodyEl(item.placement.id, el)}
              onPointerDown={() => onActivatePlacement(item.placement.id)}
              onFocusCapture={() => onActivatePlacement(item.placement.id)}
              className={`group/seg relative -mx-3 rounded-[var(--radius-sm)] px-3 py-1.5 transition-[background-color,opacity] duration-200 ${
                isDimmed ? 'opacity-30 hover:opacity-75 focus-within:opacity-100' : 'opacity-100'
              }`}
              style={{
                backgroundColor: isResonating ? 'var(--wash-subtle)' : 'transparent',
                boxShadow: isResonating
                  ? 'inset 2.5px 0 0 var(--accent-seal)'
                  : 'inset 2.5px 0 0 transparent'
              }}
              onMouseEnter={() => onHoverLeaf(item.leaf.id)}
              onMouseLeave={() => {
                if (useUiStore.getState().hoveredLeafId === item.leaf.id) {
                  onHoverLeaf(null);
                }
              }}
            >
              <div className="cure-no-print pointer-events-none absolute -top-3.5 right-1.5 z-10 flex items-center gap-0.5 rounded-[8px] border border-[var(--hairline)] bg-paper/95 p-[3px] opacity-0 shadow-xs backdrop-blur-sm transition-opacity group-hover/seg:pointer-events-auto group-hover/seg:opacity-100 group-focus-within/seg:pointer-events-auto group-focus-within/seg:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100">
                <button
                  type="button"
                  aria-label="编辑当前节过渡句"
                  aria-pressed={editingBridgeId === item.placement.id}
                  title="添加当前笔记专属过渡句（不改原卡片）"
                  className="cure-wash rounded-[5px] px-1.5 py-0.5 text-[12px] text-ink-muted"
                  onClick={() => onToggleBridgeEdit(item.placement.id)}
                >
                  过渡句
                </button>
                {item.leaf.kind === 'note' && (
                  <button
                    type="button"
                    aria-label={isSource ? '切回富文本编辑' : '切换为 Markdown 源码编辑'}
                    aria-pressed={isSource}
                    title={isSource ? '切回富文本' : 'Markdown 源码'}
                    className="cure-wash rounded-[5px] p-1 text-ink-muted"
                    style={{ color: isSource ? 'var(--accent-seal)' : undefined }}
                    onClick={() => onToggleSourceMode(item.leaf.id)}
                  >
                    <Code2 size={12.5} strokeWidth={1.65} />
                  </button>
                )}
                <button
                  type="button"
                  aria-label="查看反向链接与来源"
                  title="查看反向链接与来源"
                  className="cure-wash rounded-[5px] p-1 text-ink-muted"
                  onClick={() => onInspectLeaf(item.leaf.id)}
                >
                  <Link2 size={12.5} strokeWidth={1.65} />
                </button>
                <button
                  type="button"
                  aria-label="在白板上定位此卡片"
                  title="在白板上定位此卡片"
                  className="cure-wash rounded-[5px] p-1 text-ink-muted"
                  onClick={() => onLocateOnDesk(item.placement.id)}
                >
                  <Compass size={12.5} strokeWidth={1.65} />
                </button>
              </div>

              {(item.placement.bridgeNote || editingBridgeId === item.placement.id) && (
                <input
                  aria-label="当前节过渡句"
                  value={item.placement.bridgeNote}
                  autoFocus={editingBridgeId === item.placement.id}
                  placeholder="写一句仅属于当前笔记的过渡句…"
                  onChange={(e) => onUpdateBridgeNote(item.placement.id, e.target.value)}
                  onBlur={onCloseBridgeEdit}
                  className="mb-2 w-full border-l-2 border-[var(--hairline-strong)] bg-transparent pl-3 text-[13.5px] italic text-ink-muted placeholder:text-ink-faint focus-visible:shadow-none focus-visible:outline-none"
                />
              )}

              {item.leaf.createdBy === 'ai' && (
                <span className="mb-1 inline-flex items-center rounded-[var(--radius-xs)] bg-[var(--accent-indigo-soft)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--accent-indigo)]">
                  AI 生成
                </span>
              )}

              {item.leaf.kind === 'widget' ? (
                <div
                  className="rounded-[var(--radius-md)] border border-[var(--hairline)] bg-paper p-3.5"
                  style={{ boxShadow: 'var(--shadow-leaf)' }}
                >
                  <InteractiveLeafSandbox leaf={item.leaf} />
                </div>
              ) : item.leaf.kind === 'asset' ? (
                <div
                  className="rounded-[var(--radius-md)] border border-[var(--hairline)] bg-paper p-3.5"
                  style={{ boxShadow: 'var(--shadow-leaf)' }}
                >
                  <Suspense
                    fallback={
                      <div className="py-2 text-[12px] text-ink-faint">正在载入附件…</div>
                    }
                  >
                    <AssetCard leaf={item.leaf} compact={false} />
                  </Suspense>
                </div>
              ) : (
                <CureEditor
                  leafId={item.leaf.id}
                  variant="manuscript"
                  sourceMode={isSource}
                  placeholder="继续书写这一节（Ctrl+Shift+Enter 可在此拆为两张卡片）…"
                  onFocus={() => onEditorFocus(item.placement.id)}
                  onBlur={onEditorBlur}
                  onNavigatePrev={() => onFocusLeafByIndex(item.index - 1)}
                  onNavigateNext={() => onFocusLeafByIndex(item.index + 1)}
                  onSplitAtCursor={(before, after) =>
                    onSplitPlacement(item.placement.id, before, after)
                  }
                />
              )}

              {linkedSource && (
                <button
                  type="button"
                  onClick={() =>
                    onOpenSource(item.leaf.sourceId!, {
                      page: item.leaf.sourcePage ?? undefined,
                      annotationId: item.leaf.sourceAnnotationId ?? undefined
                    })
                  }
                  className="cure-no-print cure-tabular mt-1.5 inline-flex max-w-full items-center gap-1 rounded-[var(--radius-xs)] bg-[var(--accent-indigo-soft)] px-2 py-0.5 text-[12px] text-[var(--accent-indigo)] tabular-nums hover:underline"
                >
                  <BookOpen size={12} strokeWidth={1.65} className="shrink-0" />
                  <span className="truncate">
                    来源：{linkedSource.title}
                    {item.leaf.sourcePage ? ` · 第 ${item.leaf.sourcePage} 页` : ''}
                  </span>
                </button>
              )}

              {item.asides.length > 0 && (
                <div className="mt-3 flex flex-col gap-2 @[960px]:hidden">
                  {item.asides.map((a) => (
                    <ManuscriptAsideCard
                      key={a.placement.id}
                      aside={a}
                      onActivate={() => onActivatePlacement(item.placement.id)}
                    />
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
