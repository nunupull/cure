import { lazy, memo, Suspense } from 'react';
import { BookOpen } from 'lucide-react';
import type { ManuscriptAsideItem } from '@cure/core';
import { useVaultStore } from '../../store/vaultStore';
import { useUiStore } from '../../store/uiStore';
import { CureEditor, type EditorInitialCaret } from '../../editor/CureEditor';
import { StaticLeafView } from '../../editor/StaticLeafView';
import { InteractiveLeafSandbox } from '../widget/InteractiveLeafSandbox';

const AssetCard = lazy(() =>
  import('../desk/AssetCard').then((m) => ({ default: m.AssetCard }))
);

export interface ManuscriptAsideCardProps {
  aside: ManuscriptAsideItem;
  isEditing?: boolean;
  initialCaret?: EditorInitialCaret | null;
  onInitialCaretConsumed?: () => void;
  onActivate?: (coords?: { clientX: number; clientY: number }) => void;
}

export const ManuscriptAsideCard = memo(function ManuscriptAsideCard({
  aside,
  isEditing = false,
  initialCaret = null,
  onInitialCaretConsumed,
  onActivate
}: ManuscriptAsideCardProps) {
  const sourceTitle = useVaultStore((s) =>
    aside.leaf.sourceId ? s.sources.get(aside.leaf.sourceId)?.title ?? null : null
  );

  return (
    <div
      data-tint={aside.placement.tint}
      onFocusCapture={() => {
        if (!isEditing && aside.leaf.kind !== 'note') onActivate?.();
      }}
      className="rounded-[var(--radius-sm)] border-l-2 border-[var(--accent-seal)] px-3 py-2 text-[length:var(--type-aside,13px)] leading-[var(--leading-aside,1.6)]"
      style={{ backgroundColor: 'var(--leaf-bg)', boxShadow: 'var(--shadow-leaf)' }}
    >
      {aside.relationLabel && (
        <div className="mb-1 text-[12px] font-semibold tracking-wide text-[var(--accent-seal)]">
          {aside.relationLabel}
        </div>
      )}
      {aside.leaf.kind === 'widget' ? (
        <InteractiveLeafSandbox leaf={aside.leaf} />
      ) : aside.leaf.kind === 'asset' ? (
        <Suspense fallback={<div className="py-1 text-[12px] text-ink-faint">载入中…</div>}>
          <AssetCard leaf={aside.leaf} compact={false} />
        </Suspense>
      ) : isEditing ? (
        <CureEditor
          leafId={aside.leaf.id}
          variant="aside"
          initialCaret={initialCaret}
          onInitialCaretConsumed={onInitialCaretConsumed}
          placeholder="输入旁注内容…"
        />
      ) : (
        <StaticLeafView
          markdown={aside.leaf.contentMd}
          variant="aside"
          leafId={aside.leaf.id}
          interactive
          placeholder="输入旁注内容…"
          onActivateEdit={(coords) => onActivate?.(coords)}
        />
      )}
      {aside.leaf.kind !== 'asset' && aside.leaf.sourceId && sourceTitle && (
        <button
          type="button"
          onClick={() =>
            useUiStore.getState().openSource(aside.leaf.sourceId!, {
              page: aside.leaf.sourcePage ?? undefined,
              annotationId: aside.leaf.sourceAnnotationId ?? undefined
            })
          }
          className="cure-no-print cure-tabular mt-1.5 inline-flex max-w-full items-center gap-1 text-[12px] text-[var(--accent-indigo)] tabular-nums hover:underline"
        >
          <BookOpen size={12} strokeWidth={1.65} className="shrink-0" />
          <span className="truncate">
            {sourceTitle}
            {aside.leaf.sourcePage ? ` · P.${aside.leaf.sourcePage}` : ''}
          </span>
        </button>
      )}
    </div>
  );
});
