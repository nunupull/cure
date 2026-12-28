import { lazy, memo, Suspense } from 'react';
import { BookOpen, Code2, Compass, Link2 } from 'lucide-react';
import type { ManuscriptBodyItem, ManuscriptChapter, Source } from '@cure/core';
import { useUiStore } from '../../store/uiStore';
import { CureEditor, type EditorInitialCaret } from '../../editor/CureEditor';
import { StaticLeafView } from '../../editor/StaticLeafView';
import { isReactImeComposing } from '../../editor/imeGuard';
import { InteractiveLeafSandbox } from '../widget/InteractiveLeafSandbox';
import { ManuscriptAsideCard } from './ManuscriptAsideCard';

const AssetCard = lazy(() =>
  import('../desk/AssetCard').then((m) => ({ default: m.AssetCard }))
);

export interface ManuscriptBodySectionProps {
  chapter: ManuscriptChapter;
  focusMode: boolean;
  isWideGutter: boolean;
  activePlacementId: string | null;
  activeAsidePlacementId: string | null;
  pendingCaretTargetId: string | null;
  pendingCaret: EditorInitialCaret | null;
  sourceLeafIds: ReadonlySet<string>;
  editingBridgeId: string | null;
  sources: ReadonlyMap<string, Source>;
  registerBodyEl: (placementId: string, el: HTMLElement | null) => void;
  onActivateBodyEdit: (
    placementId: string,
    coords?: { clientX: number; clientY: number }
  ) => void;
  onActivateAsideEdit: (
    asidePlacementId: string,
    anchorPlacementId: string,
    coords?: { clientX: number; clientY: number }
  ) => void;
  onConsumePendingCaret: () => void;
  onHoverLeaf: (leafId: string | null) => void;
  onToggleBridgeEdit: (placementId: string) => void;
  onUpdateBridgeNote: (placementId: string, bridgeNote: string) => void;
  onCloseBridgeEdit: () => void;
  onToggleSourceMode: (leafId: string) => void;
  onInspectLeaf: (leafId: string) => void;
  onLocateOnDesk: (placementId: string) => void;
  onEditorFocus: (placementId: string) => void;
  onEditorBlur: () => void;
  onNavigateAdjacent: (fromIndex: number, direction: -1 | 1) => void;
  onSplitPlacement: (placementId: string, beforeMd: string, afterMd: string) => void;
  onOpenSource: (sourceId: string, opts?: { page?: number; annotationId?: string }) => void;
}

interface ManuscriptSegmentCardProps {
  item: ManuscriptBodyItem;
  isDimmed: boolean;
  isEditingBody: boolean;
  isSource: boolean;
  isEditingBridge: boolean;
  isWideGutter: boolean;
  activeAsidePlacementId: string | null;
  pendingCaretTargetId: string | null;
  pendingCaret: EditorInitialCaret | null;
  linkedSourceTitle: string | null;
  registerBodyEl: (placementId: string, el: HTMLElement | null) => void;
  onActivateBodyEdit: (
    placementId: string,
    coords?: { clientX: number; clientY: number }
  ) => void;
  onActivateAsideEdit: (
    asidePlacementId: string,
    anchorPlacementId: string,
    coords?: { clientX: number; clientY: number }
  ) => void;
  onConsumePendingCaret: () => void;
  onHoverLeaf: (leafId: string | null) => void;
  onToggleBridgeEdit: (placementId: string) => void;
  onUpdateBridgeNote: (placementId: string, bridgeNote: string) => void;
  onCloseBridgeEdit: () => void;
  onToggleSourceMode: (leafId: string) => void;
  onInspectLeaf: (leafId: string) => void;
  onLocateOnDesk: (placementId: string) => void;
  onEditorFocus: (placementId: string) => void;
  onEditorBlur: () => void;
  onNavigateAdjacent: (fromIndex: number, direction: -1 | 1) => void;
  onSplitPlacement: (placementId: string, beforeMd: string, afterMd: string) => void;
  onOpenSource: (sourceId: string, opts?: { page?: number; annotationId?: string }) => void;
}

const ManuscriptSegmentCard = memo(function ManuscriptSegmentCard({
  item,
  isDimmed,
  isEditingBody,
  isSource,
  isEditingBridge,
  isWideGutter,
  activeAsidePlacementId,
  pendingCaretTargetId,
  pendingCaret,
  linkedSourceTitle,
  registerBodyEl,
  onActivateBodyEdit,
  onActivateAsideEdit,
  onConsumePendingCaret,
  onHoverLeaf,
  onToggleBridgeEdit,
  onUpdateBridgeNote,
  onCloseBridgeEdit,
  onToggleSourceMode,
  onInspectLeaf,
  onLocateOnDesk,
  onEditorFocus,
  onEditorBlur,
  onNavigateAdjacent,
  onSplitPlacement,
  onOpenSource
}: ManuscriptSegmentCardProps) {
  // Per-card boolean selector: moving pointer across cards re-renders at most 2 cards instead of 200+
  const isResonating = useUiStore((s) => s.hoveredLeafId === item.leaf.id);
  const bodyInitialCaret =
    pendingCaretTargetId === item.placement.id ? pendingCaret : null;

  return (
    <div
      ref={(el) => registerBodyEl(item.placement.id, el)}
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
          aria-pressed={isEditingBridge}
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
            onClick={() => {
              onActivateBodyEdit(item.placement.id);
              onToggleSourceMode(item.leaf.id);
            }}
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

      {(item.placement.bridgeNote || isEditingBridge) && (
        <input
          aria-label="当前节过渡句"
          value={item.placement.bridgeNote}
          autoFocus={isEditingBridge}
          placeholder="写一句仅属于当前笔记的过渡句…"
          onChange={(e) => onUpdateBridgeNote(item.placement.id, e.target.value)}
          onKeyDown={(e) => {
            if (isReactImeComposing(e)) return;
            if (e.key === 'Escape' || e.key === 'Enter') {
              e.preventDefault();
              onCloseBridgeEdit();
            }
          }}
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
          onPointerDown={() => onActivateBodyEdit(item.placement.id)}
          className="rounded-[var(--radius-md)] border border-[var(--hairline)] bg-paper p-3.5"
          style={{ boxShadow: 'var(--shadow-leaf)' }}
        >
          <InteractiveLeafSandbox leaf={item.leaf} />
        </div>
      ) : item.leaf.kind === 'asset' ? (
        <div
          onPointerDown={() => onActivateBodyEdit(item.placement.id)}
          className="rounded-[var(--radius-md)] border border-[var(--hairline)] bg-paper p-3.5"
          style={{ boxShadow: 'var(--shadow-leaf)' }}
        >
          <Suspense
            fallback={<div className="py-2 text-[12px] text-ink-faint">正在载入附件…</div>}
          >
            <AssetCard leaf={item.leaf} compact={false} />
          </Suspense>
        </div>
      ) : isEditingBody || isSource ? (
        <CureEditor
          leafId={item.leaf.id}
          variant="manuscript"
          sourceMode={isSource}
          initialCaret={bodyInitialCaret}
          onInitialCaretConsumed={onConsumePendingCaret}
          placeholder="继续书写这一节（Ctrl+Shift+Enter 可在此拆为两张卡片）…"
          onFocus={() => onEditorFocus(item.placement.id)}
          onBlur={onEditorBlur}
          onNavigatePrev={() => onNavigateAdjacent(item.index, -1)}
          onNavigateNext={() => onNavigateAdjacent(item.index, 1)}
          onSplitAtCursor={(before, after) => onSplitPlacement(item.placement.id, before, after)}
        />
      ) : (
        <StaticLeafView
          markdown={item.leaf.contentMd}
          variant="manuscript"
          leafId={item.leaf.id}
          placeholder="继续书写这一节（点击或按回车开始编辑）…"
          onActivateEdit={(coords) => onActivateBodyEdit(item.placement.id, coords)}
        />
      )}

      {linkedSourceTitle && item.leaf.sourceId && (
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
            来源：{linkedSourceTitle}
            {item.leaf.sourcePage ? ` · 第 ${item.leaf.sourcePage} 页` : ''}
          </span>
        </button>
      )}

      {!isWideGutter && item.asides.length > 0 && (
        <div className="mt-3 flex flex-col gap-2">
          {item.asides.map((a) => (
            <ManuscriptAsideCard
              key={a.placement.id}
              aside={a}
              isEditing={activeAsidePlacementId === a.placement.id}
              initialCaret={pendingCaretTargetId === a.placement.id ? pendingCaret : null}
              onInitialCaretConsumed={onConsumePendingCaret}
              onActivate={(coords) =>
                onActivateAsideEdit(a.placement.id, item.placement.id, coords)
              }
            />
          ))}
        </div>
      )}
    </div>
  );
});

export const ManuscriptBodySection = memo(function ManuscriptBodySection({
  chapter,
  focusMode,
  isWideGutter,
  activePlacementId,
  activeAsidePlacementId,
  pendingCaretTargetId,
  pendingCaret,
  sourceLeafIds,
  editingBridgeId,
  sources,
  registerBodyEl,
  onActivateBodyEdit,
  onActivateAsideEdit,
  onConsumePendingCaret,
  onHoverLeaf,
  onToggleBridgeEdit,
  onUpdateBridgeNote,
  onCloseBridgeEdit,
  onToggleSourceMode,
  onInspectLeaf,
  onLocateOnDesk,
  onEditorFocus,
  onEditorBlur,
  onNavigateAdjacent,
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
          const isSource = sourceLeafIds.has(item.leaf.id);
          const isEditingBody =
            activePlacementId === item.placement.id && activeAsidePlacementId === null;
          const isDimmed =
            focusMode && activePlacementId !== null && activePlacementId !== item.placement.id;
          const linkedSourceTitle =
            item.leaf.kind !== 'asset' && item.leaf.sourceId
              ? (sources.get(item.leaf.sourceId)?.title ?? null)
              : null;

          return (
            <ManuscriptSegmentCard
              key={item.placement.id}
              item={item}
              isDimmed={isDimmed}
              isEditingBody={isEditingBody}
              isSource={isSource}
              isEditingBridge={editingBridgeId === item.placement.id}
              isWideGutter={isWideGutter}
              activeAsidePlacementId={activeAsidePlacementId}
              pendingCaretTargetId={pendingCaretTargetId}
              pendingCaret={pendingCaret}
              linkedSourceTitle={linkedSourceTitle}
              registerBodyEl={registerBodyEl}
              onActivateBodyEdit={onActivateBodyEdit}
              onActivateAsideEdit={onActivateAsideEdit}
              onConsumePendingCaret={onConsumePendingCaret}
              onHoverLeaf={onHoverLeaf}
              onToggleBridgeEdit={onToggleBridgeEdit}
              onUpdateBridgeNote={onUpdateBridgeNote}
              onCloseBridgeEdit={onCloseBridgeEdit}
              onToggleSourceMode={onToggleSourceMode}
              onInspectLeaf={onInspectLeaf}
              onLocateOnDesk={onLocateOnDesk}
              onEditorFocus={onEditorFocus}
              onEditorBlur={onEditorBlur}
              onNavigateAdjacent={onNavigateAdjacent}
              onSplitPlacement={onSplitPlacement}
              onOpenSource={onOpenSource}
            />
          );
        })}
      </div>
    </section>
  );
});
