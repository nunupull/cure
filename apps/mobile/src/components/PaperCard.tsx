import { useEffect, useMemo, useState } from 'react';
import { motion } from 'motion/react';
import { useDrag } from '@use-gesture/react';
import { MessageSquarePlus, RotateCw } from 'lucide-react';
import {
  findUnlinkedMentions,
  getMergedLeafTags,
  resolveWikiLinkLeaf,
  type FlowRole,
  type Folio,
  type Leaf,
  type Placement
} from '@cure/core';
import { useMobileStore, type MobileSource } from '../store/mobileStore';
import { haptic } from '../utils/haptic';
import { registerMobileNestedBackHandler } from '../utils/useAndroidBackButton';
import { MarkdownBody } from './MarkdownBody';
import { PaperCardBackFace } from './PaperCardBackFace';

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

  useEffect(() => {
    if (!flipped) return;
    return registerMobileNestedBackHandler(() => {
      setFlipped(false);
      return true;
    });
  }, [flipped]);

  const mergedTags = useMemo(() => getMergedLeafTags(leaf), [leaf]);
  const unlinkedMentions = useMemo(
    () =>
      flipped
        ? findUnlinkedMentions(leaf, useMobileStore.getState().leaves).slice(0, 5)
        : [],
    [flipped, leaf]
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
      if (last) setTabPull(0);
    },
    { axis: 'x', filterTaps: true }
  );

  const [swipeHint, setSwipeHint] = useState(0);
  const bindCardSwipe = useDrag(
    ({ movement: [mx, my], last, tap }) => {
      if (tap || flipped || Math.abs(my) > Math.abs(mx)) {
        if (swipeHint !== 0) setSwipeHint(0);
        return;
      }
      if (mx < -10) setSwipeHint(Math.max(-64, mx));
      else setSwipeHint(0);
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
  const hasBookmarkTab = asides.length > 0 && !flipped;

  return (
    <div data-mobile-placement={placement.id} className="relative">
      {swipeHint < -16 && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 right-4 flex -translate-y-1/2 items-center gap-1 rounded-full bg-[var(--accent-seal-soft)] px-2.5 py-1 text-[12px] font-medium text-[var(--accent-seal)]"
        >
          <MessageSquarePlus size={12.5} strokeWidth={1.65} />
          <span>{asides.length > 0 ? '拉出旁注' : '挂旁注'}</span>
        </div>
      )}

      <div
        className={`cure-flip-scene relative ${hasBookmarkTab ? 'mr-6' : ''}`}
        {...bindCardSwipe()}
        style={{ touchAction: 'pan-y' }}
      >
        <motion.div
          animate={{
            rotateY: flipped ? 180 : 0,
            x: swipeHint * 0.45
          }}
          transition={{ type: 'spring', stiffness: 320, damping: 30 }}
          className="cure-flip-inner relative"
        >
          {/* FRONT FACE */}
          <div
            data-tint={placement.tint}
            className={`cure-flip-face cure-paper-card rounded-[16px] px-4 py-3.5 ${
              flipped
                ? 'pointer-events-none invisible absolute inset-0 overflow-hidden'
                : 'relative'
            }`}
            style={{
              boxShadow: highlighted
                ? '0 0 0 2px var(--accent-seal), 0 0 0 5px var(--accent-seal-ring)'
                : undefined
            }}
            onClick={() => {
              if (!flipped) onEdit();
            }}
          >
            <button
              type="button"
              aria-label="翻转卡片背面"
              title="翻看背面（历史版本、分享、出处与反链）"
              onClick={(e) => {
                e.stopPropagation();
                haptic(8);
                setFlipped(true);
              }}
              className="absolute top-1 right-1 flex min-h-[44px] min-w-[44px] items-center justify-end gap-1 rounded-full px-2.5 text-[12px] text-ink-faint transition-colors active:bg-sunken"
            >
              {evidenceCount > 0 && <span className="cure-tabular font-medium">{evidenceCount}</span>}
              <RotateCw size={13} strokeWidth={1.65} />
            </button>

            <div className="pr-8">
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
                    const resolved = resolveWikiLinkLeaf(useMobileStore.getState().leaves, targetTitle);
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

          {/* BACK FACE */}
          <PaperCardBackFace
            placement={placement}
            leaf={leaf}
            source={source}
            folios={folios}
            incomingLinks={incomingLinks}
            outgoingLinks={outgoingLinks}
            unlinkedMentions={unlinkedMentions}
            flipped={flipped}
            onFlipFront={() => setFlipped(false)}
            onAddAside={onAddAside}
            onJumpLeaf={onJumpLeaf}
            onUpdateRole={onUpdateRole}
            onMoveFolio={onMoveFolio}
            onDelete={onDelete}
          />
        </motion.div>

        {hasBookmarkTab && (
          <div
            {...bindTabDrag()}
            style={{ touchAction: 'none' }}
            className="absolute top-9 left-[calc(100%-1px)] z-10"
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
              className="flex min-h-[44px] min-w-[26px] flex-col items-center justify-center gap-1 rounded-r-[8px] border border-l-0 py-2.5 pr-1.5 pl-1.5"
              style={{
                backgroundColor: 'var(--tint-camellia-bg)',
                borderColor: 'color-mix(in oklch, var(--accent-seal) 48%, transparent)',
                boxShadow: 'var(--shadow-leaf)'
              }}
            >
              <span
                className="h-3.5 w-[2px] rounded-full"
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
    </div>
  );
}
