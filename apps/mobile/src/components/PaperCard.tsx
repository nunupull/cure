import { useMemo, useState } from 'react';
import { motion } from 'motion/react';
import { useDrag } from '@use-gesture/react';
import {
  BookOpen,
  EyeOff,
  FileText,
  FolderOpen,
  Link2,
  MessageSquarePlus,
  MessageSquareQuote,
  Plus,
  RotateCw,
  Trash2
} from 'lucide-react';
import {
  findUnlinkedMentions,
  getMergedLeafTags,
  linkUnlinkedMentionInMarkdown,
  resolveWikiLinkLeaf,
  type FlowRole,
  type Folio,
  type Leaf,
  type Placement
} from '@cure/core';
import { useMobileStore, type MobileSource } from '../store/mobileStore';
import { haptic } from '../utils/haptic';
import { MarkdownBody } from './MarkdownBody';

interface PaperCardProps {
  placement: Placement;
  leaf: Leaf;
  asides: Array<{ placement: Placement; leaf: Leaf }>;
  source: MobileSource | null;
  folios: Folio[];
  incomingLinks: Array<{ sourceLeafId: string; sourceTitle: string }>;
  outgoingLinks: Array<{ targetTitle: string; resolvedLeafId: string | null }>;
  highlighted: boolean;
  onEdit: () => void;
  onOpenAsideDrawer: () => void;
  onAddAside: () => void;
  onJumpLeaf: (leafId: string) => void;
  onUpdateRole: (role: FlowRole) => void;
  onMoveFolio: (folioId: string | null) => void;
  onToggleTask: (taskIndex: number) => void;
  onDelete: () => void;
}

const ROLE_OPTIONS: Array<{ id: FlowRole; label: string; icon: typeof FileText }> = [
  { id: 'body', label: '正文', icon: FileText },
  { id: 'aside', label: '旁注', icon: MessageSquareQuote },
  { id: 'excluded', label: '不入笔记', icon: EyeOff }
];

export function PaperCard({
  placement,
  leaf,
  asides,
  source,
  folios,
  incomingLinks,
  outgoingLinks,
  highlighted,
  onEdit,
  onOpenAsideDrawer,
  onAddAside,
  onJumpLeaf,
  onUpdateRole,
  onMoveFolio,
  onToggleTask,
  onDelete
}: PaperCardProps) {
  const [flipped, setFlipped] = useState(false);
  const [tabPull, setTabPull] = useState(0);
  const openSearchWithTag = useMobileStore((s) => s.openSearchWithTag);
  const updateLeaf = useMobileStore((s) => s.updateLeaf);
  const showBanner = useMobileStore((s) => s.showBanner);
  const allLeaves = useMobileStore((s) => s.leaves);

  const mergedTags = useMemo(() => getMergedLeafTags(leaf), [leaf]);
  const unlinkedMentions = useMemo(
    () => (flipped ? findUnlinkedMentions(leaf, allLeaves).slice(0, 5) : []),
    [flipped, leaf, allLeaves]
  );

  // Pull right-edge physical bookmark tab inward with thumb to slide out marginalia drawer
  const bindTabDrag = useDrag(
    ({ movement: [mx], last, cancel }) => {
      if (mx > 12) {
        setTabPull(0);
        return;
      }
      const clamped = Math.max(-72, Math.min(0, mx));
      setTabPull(clamped);
      if (clamped <= -36) {
        haptic(10);
        setTabPull(0);
        cancel();
        onOpenAsideDrawer();
        return;
      }
      if (last) {
        setTabPull(0);
      }
    },
    { axis: 'x', filterTaps: true }
  );

  // Also allow subtle leftward swipe on the card itself when no aside exists to quickly add one
  const [swipeHint, setSwipeHint] = useState(0);
  const bindCardSwipe = useDrag(
    ({ movement: [mx, my], last, tap }) => {
      if (tap || flipped || Math.abs(my) > Math.abs(mx)) {
        if (swipeHint !== 0) setSwipeHint(0);
        return;
      }
      if (mx < -10) {
        setSwipeHint(Math.max(-64, mx));
      } else {
        setSwipeHint(0);
      }
      if (last) {
        if (mx <= -56) {
          haptic(10);
          if (asides.length > 0) onOpenAsideDrawer();
          else onAddAside();
        }
        setSwipeHint(0);
      }
    },
    { axis: 'x', filterTaps: true, threshold: 14 }
  );

  const evidenceCount = incomingLinks.length + outgoingLinks.length + (source ? 1 : 0);

  return (
    <div
      data-mobile-placement={placement.id}
      className="relative"
    >
      {/* Subtle behind-card swipe action indicator */}
      {swipeHint < -16 && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 right-4 flex -translate-y-1/2 items-center gap-1 rounded-full bg-[var(--accent-seal-soft)] px-2.5 py-1 text-[12px] font-medium text-[var(--accent-seal)]"
        >
          <MessageSquarePlus size={12.5} />
          <span>{asides.length > 0 ? '拉出旁注' : '挂旁注'}</span>
        </div>
      )}

      {/* 3D Double-Sided Physical Card */}
      <div className="cure-flip-scene relative mr-2.5" {...bindCardSwipe()} style={{ touchAction: 'pan-y' }}>
        <motion.div
          animate={{
            rotateY: flipped ? 180 : 0,
            x: swipeHint * 0.45
          }}
          transition={{ type: 'spring', stiffness: 320, damping: 30 }}
          className="cure-flip-inner relative"
        >
          {/* FRONT FACE: Pure, clean editorial card */}
          <div
            data-tint={placement.tint}
            className="cure-flip-face cure-paper-card relative rounded-[16px] px-4 py-3.5"
            style={{
              boxShadow: highlighted
                ? '0 0 0 2px var(--accent-seal), 0 0 0 5px var(--accent-seal-ring)'
                : undefined,
              pointerEvents: flipped ? 'none' : 'auto'
            }}
            onClick={() => {
              if (!flipped) onEdit();
            }}
          >
            {/* Subtle corner flip button (Z-axis evidence/backlinks) */}
            <button
              type="button"
              aria-label="翻转卡片背面"
              title="翻看背面（出处、反链与归组）"
              onClick={(e) => {
                e.stopPropagation();
                haptic(8);
                setFlipped(true);
              }}
              className="absolute top-2.5 right-2.5 flex h-7 items-center gap-1 rounded-full px-2 text-[12px] text-ink-faint transition-colors active:bg-sunken"
            >
              {evidenceCount > 0 && <span className="cure-tabular font-medium">{evidenceCount}</span>}
              <RotateCw size={12.5} />
            </button>

            <div className="pr-6">
              {leaf.contentMd.trim() || leaf.kind === 'asset' ? (
                <MarkdownBody
                  leaf={leaf}
                  onToggleTask={onToggleTask}
                  onWikilinkClick={(targetTitle) => {
                    const hit = outgoingLinks.find((o) => o.targetTitle === targetTitle && o.resolvedLeafId);
                    if (hit?.resolvedLeafId) {
                      onJumpLeaf(hit.resolvedLeafId);
                      return;
                    }
                    const resolved = resolveWikiLinkLeaf(allLeaves, targetTitle);
                    if (resolved?.leaf) onJumpLeaf(resolved.leaf.id);
                  }}
                />
              ) : (
                <div className="py-1 text-[14px] text-ink-faint">轻点开始书写…</div>
              )}
            </div>

            {mergedTags.length > 0 && (
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {mergedTags.map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      haptic(6);
                      openSearchWithTag(t);
                    }}
                    className="rounded-full bg-sunken/80 px-2.5 py-0.5 text-[12px] text-ink-muted ring-1 ring-[var(--hairline)] active:bg-sunken"
                  >
                    #{t}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* BACK FACE: Evidence chain, backlinks, role & folio controls */}
          <div
            data-tint={placement.tint}
            className="cure-flip-face cure-flip-back cure-paper-card absolute inset-0 flex flex-col justify-between overflow-y-auto rounded-[16px] p-4"
            style={{
              backgroundColor: 'var(--surface-paper)',
              pointerEvents: flipped ? 'auto' : 'none'
            }}
          >
            <div className="space-y-3">
              <div className="flex items-center justify-between border-b border-[var(--hairline)] pb-2">
                <span className="text-[12px] font-semibold tracking-wide text-ink-secondary">
                  卡片背面 · 出处与连接
                </span>
                <button
                  type="button"
                  onClick={() => {
                    haptic(8);
                    setFlipped(false);
                  }}
                  className="inline-flex items-center gap-1 rounded-full bg-sunken px-2.5 py-1 text-[12px] font-medium text-ink"
                >
                  <RotateCw size={11.5} />
                  翻回正面
                </button>
              </div>

              {/* Source Provenance */}
              {source && (
                <button
                  type="button"
                  onClick={() => {
                    setFlipped(false);
                    useMobileStore.getState().setReadingLeafId(leaf.id);
                  }}
                  className="flex w-full items-center gap-2 rounded-[10px] bg-[var(--accent-indigo-soft)] px-3 py-2 text-left text-[12px] text-[var(--accent-indigo)] active:scale-[0.99]"
                >
                  <BookOpen size={13.5} className="shrink-0" />
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {source.title}
                    {leaf.sourcePage ? ` · 第 ${leaf.sourcePage} 页` : ''}
                  </span>
                  <span className="shrink-0 text-[12px] opacity-80">阅读</span>
                </button>
              )}

              {/* Backlinks & Outgoing links */}
              {(incomingLinks.length > 0 || outgoingLinks.length > 0) && (
                <div className="space-y-1.5">
                  <div className="flex items-center gap-1 text-[12px] font-medium text-ink-muted">
                    <Link2 size={11.5} />
                    <span>双链关联</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {incomingLinks.map((b) => (
                      <button
                        key={`in-${b.sourceLeafId}`}
                        type="button"
                        onClick={() => {
                          setFlipped(false);
                          onJumpLeaf(b.sourceLeafId);
                        }}
                        className="rounded-full bg-sunken px-2.5 py-1 text-[12px] text-ink-secondary ring-1 ring-[var(--hairline)]"
                      >
                        ← {b.sourceTitle}
                      </button>
                    ))}
                    {outgoingLinks
                      .filter((o) => o.resolvedLeafId)
                      .map((o) => (
                        <button
                          key={`out-${o.resolvedLeafId}`}
                          type="button"
                          onClick={() => {
                            setFlipped(false);
                            onJumpLeaf(o.resolvedLeafId!);
                          }}
                          className="rounded-full bg-[var(--accent-indigo-soft)] px-2.5 py-1 text-[12px] text-[var(--accent-indigo)]"
                        >
                          → {o.targetTitle}
                        </button>
                      ))}
                  </div>
                </div>
              )}

              {/* Unlinked Mentions with 1-tap `[[标题]]` conversion */}
              {unlinkedMentions.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[12px] font-medium text-ink-muted">潜在提及</div>
                  <div className="space-y-1.5">
                    {unlinkedMentions.map((m) => (
                      <div
                        key={m.sourceLeafId}
                        className="flex items-center justify-between gap-2 rounded-[10px] bg-sunken/75 px-2.5 py-1.5 ring-1 ring-[var(--hairline)]"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setFlipped(false);
                            onJumpLeaf(m.sourceLeafId);
                          }}
                          className="min-w-0 flex-1 truncate text-left text-[12px] font-medium text-ink-secondary"
                        >
                          {m.sourceTitle}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            const srcLeaf = allLeaves.find((x) => x.id === m.sourceLeafId);
                            if (!srcLeaf) return;
                            const linked = linkUnlinkedMentionInMarkdown(
                              srcLeaf.contentMd,
                              leaf.title,
                              { allOccurrences: true }
                            );
                            if (linked.replacedCount > 0) {
                              haptic(8);
                              void updateLeaf(srcLeaf.id, linked.contentMd);
                              showBanner({ message: `已在「${m.sourceTitle}」中关联双链` });
                            }
                          }}
                          className="inline-flex min-h-[28px] shrink-0 items-center gap-0.5 rounded-full bg-[var(--accent-indigo-soft)] px-2.5 text-[12px] font-semibold text-[var(--accent-indigo)]"
                        >
                          <Plus size={11.5} />
                          <span>关联双链</span>
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Role selector */}
              <div className="space-y-1.5">
                <div className="text-[12px] font-medium text-ink-muted">笔记角色</div>
                <div className="grid grid-cols-3 gap-1.5">
                  {ROLE_OPTIONS.map((opt) => {
                    const Icon = opt.icon;
                    const active = placement.flowRole === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => {
                          onUpdateRole(opt.id);
                          setFlipped(false);
                        }}
                        className="flex items-center justify-center gap-1 rounded-[10px] py-1.5 text-[12px] font-medium ring-1 transition-colors"
                        style={{
                          backgroundColor: active ? 'var(--accent-seal-soft)' : 'var(--surface-sunken)',
                          color: active ? 'var(--accent-seal)' : 'var(--ink-secondary)',
                          borderColor: active ? 'var(--accent-seal)' : 'transparent'
                        }}
                      >
                        <Icon size={12} />
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Group mover */}
              {folios.length > 0 && (
                <div className="space-y-1.5">
                  <div className="flex items-center gap-1 text-[12px] font-medium text-ink-muted">
                    <FolderOpen size={11.5} />
                    <span>所属分组</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {folios.map((f) => {
                      const active = placement.folioId === f.id;
                      return (
                        <button
                          key={f.id}
                          type="button"
                          onClick={() => {
                            onMoveFolio(f.id);
                            setFlipped(false);
                          }}
                          className="max-w-full truncate rounded-full px-2.5 py-1 text-[12px] font-medium"
                          style={{
                            backgroundColor: active ? 'var(--accent-seal)' : 'var(--surface-sunken)',
                            color: active ? 'var(--ink-on-seal)' : 'var(--ink-secondary)'
                          }}
                        >
                          {f.title}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            <div className="mt-3 flex items-center justify-between border-t border-[var(--hairline)] pt-2">
              <button
                type="button"
                onClick={() => {
                  setFlipped(false);
                  onAddAside();
                }}
                className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--accent-indigo)]"
              >
                <MessageSquarePlus size={13} />
                挂一条旁注
              </button>
              <button
                type="button"
                onClick={onDelete}
                className="inline-flex items-center gap-1 text-[12px] text-[var(--sem-danger)]"
              >
                <Trash2 size={13} />
                移出白板
              </button>
            </div>
          </div>
        </motion.div>
      </div>

      {/* Physical Right-Edge Paper Bookmark Tab for Marginalia ("实体书签页边旁注") */}
      {asides.length > 0 && !flipped && (
        <div
          {...bindTabDrag()}
          style={{ touchAction: 'none' }}
          className="absolute top-10 -right-4 z-10"
        >
          <motion.button
            type="button"
            aria-label={`拉出 ${asides.length} 条旁注`}
            onClick={(e) => {
              e.stopPropagation();
              haptic(10);
              onOpenAsideDrawer();
            }}
            animate={{ x: tabPull }}
            transition={{ type: 'spring', stiffness: 420, damping: 32 }}
            className="flex flex-col items-center justify-center gap-1 rounded-l-[10px] border border-r-0 py-3 pr-2 pl-2 shadow-md"
            style={{
              backgroundColor: 'var(--tint-camellia-bg)',
              borderColor: 'color-mix(in oklch, var(--accent-seal) 52%, transparent)',
              boxShadow: '-3px 2px 12px oklch(0.06 0.004 72 / 0.22)'
            }}
          >
            <span
              className="h-4 w-[2.5px] rounded-full"
              style={{ backgroundColor: 'var(--accent-seal)' }}
            />
            <span
              className="cure-tabular text-[12px] leading-none font-bold"
              style={{ color: 'var(--accent-seal)' }}
            >
              {asides.length}
            </span>
          </motion.button>
        </div>
      )}
    </div>
  );
}
