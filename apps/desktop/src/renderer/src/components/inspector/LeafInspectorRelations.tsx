import { ArrowLeft, ArrowRight, Link2, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import type {
  BacklinkEntry,
  Leaf,
  OutgoingLinkEntry,
  UnlinkedMentionEntry,
  buildBacklinksIndex
} from '@cure/core';

type TransclusionEntry = NonNullable<
  ReturnType<ReturnType<typeof buildBacklinksIndex>['incomingTransclusions']['get']>
>[number];

export interface LeafInspectorRelationsProps {
  leaf: Leaf;
  incomingTransclusions: readonly TransclusionEntry[];
  incoming: readonly BacklinkEntry[];
  unlinkedMentions: readonly UnlinkedMentionEntry[];
  outgoing: readonly OutgoingLinkEntry[];
  onJumpToLeaf: (targetLeafId: string) => void;
  onLinkMention: (mention: UnlinkedMentionEntry, allOccurrences?: boolean) => Promise<void>;
  onCreateStandaloneTarget: (title: string) => Leaf;
}

export function LeafInspectorRelations({
  leaf,
  incomingTransclusions,
  incoming,
  unlinkedMentions,
  outgoing,
  onJumpToLeaf,
  onLinkMention,
  onCreateStandaloneTarget
}: LeafInspectorRelationsProps) {
  const emptyRelationLabels: string[] = [];
  if (incoming.length === 0) emptyRelationLabels.push('反向链接 0');
  if (unlinkedMentions.length === 0) emptyRelationLabels.push('潜在提及 0');
  if (outgoing.length === 0) emptyRelationLabels.push('正向链接 0');

  return (
    <>
      {incomingTransclusions.length > 0 && (
        <section className="mt-4 border-t border-[var(--hairline)] pt-3.5">
          <h3 className="cure-tabular mb-1.5 flex items-center gap-1 text-[12px] font-semibold tracking-wider text-ink-secondary uppercase">
            <Link2 size={11.5} strokeWidth={1.65} />嵌入引用（{incomingTransclusions.length}）
          </h3>
          <div className="flex flex-col gap-1.5">
            {incomingTransclusions.map((tr, idx) => (
              <button
                key={`tr-${tr.sourceLeafId}-${idx}`}
                type="button"
                onClick={() => onJumpToLeaf(tr.sourceLeafId)}
                className="cure-wash rounded-[8px] border border-[var(--hairline)] bg-paper/75 px-2.5 py-2 text-left"
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="truncate font-medium text-ink">{tr.sourceTitle}</span>
                  {tr.section && (
                    <span className="shrink-0 rounded-[4px] bg-[var(--accent-seal-soft)] px-1.5 py-0.5 text-[12px] text-[var(--accent-seal)]">
                      #{tr.section}
                    </span>
                  )}
                </div>
                <p className="mt-0.5 line-clamp-2 text-[12px] text-ink-secondary">{tr.snippet}</p>
              </button>
            ))}
          </div>
        </section>
      )}

      {incoming.length > 0 && (
        <section className="mt-4 border-t border-[var(--hairline)] pt-3.5">
          <h3 className="cure-tabular mb-1.5 flex items-center gap-1 text-[12px] font-semibold tracking-wider text-ink-secondary uppercase">
            <ArrowLeft size={11.5} strokeWidth={1.65} />反向链接（{incoming.length}）
          </h3>
          <div className="flex flex-col gap-1.5">
            {incoming.map((b, idx) => (
              <button
                key={`${b.sourceLeafId}-${idx}`}
                type="button"
                onClick={() => onJumpToLeaf(b.sourceLeafId)}
                className="cure-wash rounded-[8px] border border-[var(--hairline)] bg-paper/75 px-2.5 py-2 text-left"
              >
                <div className="truncate font-medium text-ink">{b.sourceTitle}</div>
                <p className="mt-0.5 line-clamp-2 text-[12px] text-ink-secondary">{b.snippet}</p>
              </button>
            ))}
          </div>
        </section>
      )}

      {unlinkedMentions.length > 0 && (
        <section className="mt-4 border-t border-[var(--hairline)] pt-3.5">
          <h3 className="cure-tabular mb-1.5 flex items-center gap-1 text-[12px] font-semibold tracking-wider text-ink-secondary uppercase">
            <Sparkles size={11.5} strokeWidth={1.65} />潜在提及（{unlinkedMentions.length}）
          </h3>
          <div className="flex flex-col gap-1.5">
            {unlinkedMentions.map((m) => (
              <div
                key={m.sourceLeafId}
                className="rounded-[8px] border border-[var(--hairline)] bg-paper/75 p-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <button
                    type="button"
                    onClick={() => onJumpToLeaf(m.sourceLeafId)}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left font-medium text-ink hover:text-[var(--accent-indigo)]"
                  >
                    <span className="truncate">{m.sourceTitle}</span>
                    <span className="cure-tabular shrink-0 rounded-[4px] bg-sunken px-1.5 py-0.5 text-[12px] text-ink-secondary">
                      {m.occurrenceCount} 处
                    </span>
                  </button>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      title={`将首处提及转为 [[${leaf.title.trim()}]] 双链`}
                      onClick={() => void onLinkMention(m, false)}
                      className="cure-wash inline-flex items-center gap-0.5 rounded-[4px] border border-[var(--hairline-strong)] bg-paper px-1.5 py-0.5 text-[12px] font-medium text-[var(--accent-seal)]"
                    >
                      <Link2 size={11.5} strokeWidth={1.65} />
                      <span>关联</span>
                    </button>
                    {m.occurrenceCount > 1 && (
                      <button
                        type="button"
                        title={`将全部 ${m.occurrenceCount} 处提及转为 [[${leaf.title.trim()}]] 双链`}
                        onClick={() => void onLinkMention(m, true)}
                        className="cure-wash rounded-[4px] bg-[var(--accent-seal-soft)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--accent-seal)]"
                      >
                        全部关联
                      </button>
                    )}
                  </div>
                </div>
                <p className="mt-1 line-clamp-2 text-[12px] text-ink-secondary">{m.snippet}</p>
              </div>
            ))}
          </div>
        </section>
      )}

      {outgoing.length > 0 && (
        <section className="mt-4 border-t border-[var(--hairline)] pt-3.5">
          <h3 className="cure-tabular mb-1.5 flex items-center gap-1 text-[12px] font-semibold tracking-wider text-ink-secondary uppercase">
            <ArrowRight size={11.5} strokeWidth={1.65} />正向链接（{outgoing.length}）
          </h3>
          <div className="flex flex-col gap-1">
            {outgoing.map((o) =>
              o.resolvedLeafId ? (
                <button
                  key={o.target}
                  type="button"
                  onClick={() => onJumpToLeaf(o.resolvedLeafId!)}
                  className="cure-wash flex items-center justify-between gap-2 rounded-[4px] px-2 py-1 text-left text-[var(--accent-indigo)]"
                >
                  <span className="truncate">[[{o.alias ?? o.target}]]</span>
                  <ArrowRight size={11.5} strokeWidth={1.65} className="shrink-0" />
                </button>
              ) : (
                <button
                  key={o.target}
                  type="button"
                  onClick={() => {
                    const created = onCreateStandaloneTarget(o.target);
                    toast.success(`已创建卡片「${created.title}」`);
                  }}
                  className="cure-wash flex items-center justify-between gap-2 rounded-[4px] border border-dashed border-[var(--hairline-strong)] px-2 py-1 text-left text-ink-secondary"
                >
                  <span className="truncate">[[{o.target}]]</span>
                  <span className="shrink-0 text-[12px] text-[var(--accent-seal)]">+ 创建</span>
                </button>
              )
            )}
          </div>
        </section>
      )}

      {emptyRelationLabels.length > 0 && (
        <div
          data-testid="inspector-empty-relations"
          className="cure-tabular mt-4 border-t border-[var(--hairline)] pt-3 text-[12px] text-ink-muted"
        >
          {emptyRelationLabels.join(' · ')}
        </div>
      )}
    </>
  );
}
