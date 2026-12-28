import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, FilePlus2, Hash, Layers } from 'lucide-react';
import { toast } from 'sonner';
import {
  computeSmartPlacementPosition,
  extractWikiLinkSectionPreview,
  resolveWikiLinkLeaf
} from '@cure/core';
import { useUiStore } from '../../store/uiStore';
import { getSyncedVaultRelationIndex } from '../../store/vault/vaultRuntime';
import { useVaultStore } from '../../store/vaultStore';
import { embedExistingSubDeskPortal, getActiveDeskViewportAnchor } from './subDeskActions';

interface PeekTriggerState {
  rawTarget: string;
  anchorRect: { left: number; top: number; right: number; bottom: number };
}

const HOVER_INTENT_MS = 450;
const CLOSE_GRACE_MS = 140;

/**
 * Outer listener shell holds zero `useVaultStore` subscriptions while `peek === null`,
 * preventing card-edit and placement-drag state updates from waking the popover at rest.
 */
export function WikiLinkPeekPopover() {
  const [peek, setPeek] = useState<PeekTriggerState | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const activeAnchorElRef = useRef<HTMLElement | null>(null);
  const pointerOriginRef = useRef<{ x: number; y: number } | null>(null);

  const clearHover = (): void => {
    if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = null;
  };
  const clearClose = (): void => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = null;
  };

  useEffect(() => {
    const dismissNow = (): void => {
      clearHover();
      clearClose();
      activeAnchorElRef.current = null;
      setPeek(null);
    };
    const openForElement = (el: HTMLElement): void => {
      const rawTarget = (el.getAttribute('data-wikilink') ?? '').trim();
      if (!rawTarget) return;
      clearClose();
      void useVaultStore.getState().ensureAllLeavesLoaded();
      const r = el.getBoundingClientRect();
      setPeek({ rawTarget, anchorRect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom } });
    };

    const onPointerMove = (e: PointerEvent): void => {
      if (e.buttons !== 0) return dismissNow();
      const target = e.target as HTMLElement | null;
      if (popoverRef.current && target && popoverRef.current.contains(target)) return clearClose();
      const linkEl = target?.closest<HTMLElement>('.cure-wikilink[data-wikilink]') ?? null;
      if (!linkEl) {
        clearHover();
        activeAnchorElRef.current = null;
        if (closeTimerRef.current === null) {
          closeTimerRef.current = window.setTimeout(() => {
            closeTimerRef.current = null;
            setPeek(null);
          }, CLOSE_GRACE_MS);
        }
        return;
      }
      clearClose();
      if (e.altKey) {
        clearHover();
        activeAnchorElRef.current = linkEl;
        return openForElement(linkEl);
      }
      if (activeAnchorElRef.current !== linkEl) {
        clearHover();
        activeAnchorElRef.current = linkEl;
        pointerOriginRef.current = { x: e.clientX, y: e.clientY };
        hoverTimerRef.current = window.setTimeout(() => {
          hoverTimerRef.current = null;
          if (activeAnchorElRef.current === linkEl) openForElement(linkEl);
        }, HOVER_INTENT_MS);
      } else if (hoverTimerRef.current !== null && pointerOriginRef.current) {
        if (Math.hypot(e.clientX - pointerOriginRef.current.x, e.clientY - pointerOriginRef.current.y) > 16) {
          pointerOriginRef.current = { x: e.clientX, y: e.clientY };
          clearHover();
          hoverTimerRef.current = window.setTimeout(() => {
            hoverTimerRef.current = null;
            if (activeAnchorElRef.current === linkEl) openForElement(linkEl);
          }, HOVER_INTENT_MS);
        }
      }
    };

    const onPointerDown = (e: PointerEvent): void => {
      if (!popoverRef.current?.contains(e.target as Node)) dismissNow();
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') dismissNow();
    };
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('wheel', dismissNow, { passive: true, capture: true });
    window.addEventListener('keydown', onKeyDown);
    return () => {
      clearHover();
      clearClose();
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('wheel', dismissNow, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  if (!peek) return null;
  return <OpenWikiLinkPeekCard peek={peek} popoverRef={popoverRef} onDismiss={() => setPeek(null)} />;
}

function OpenWikiLinkPeekCard({
  peek,
  popoverRef,
  onDismiss
}: {
  peek: PeekTriggerState;
  popoverRef: RefObject<HTMLDivElement | null>;
  onDismiss: () => void;
}) {
  const leaves = useVaultStore((s) => s.leaves);
  const placements = useVaultStore((s) => s.placements);
  const placementIdsByLeaf = useVaultStore((s) => s.placementIdsByLeaf);
  const placementIdsByDesk = useVaultStore((s) => s.placementIdsByDesk);
  const page = useUiStore((s) => s.page);
  const activeDeskId = useUiStore((s) => s.activeDeskId);

  const { resolved, tags, portalTarget } = useMemo(() => {
    const rel = getSyncedVaultRelationIndex(leaves);
    const hit = resolveWikiLinkLeaf(leaves.values(), peek.rawTarget, { relationIndex: rel });
    return {
      resolved: hit,
      tags: hit.leaf ? rel.getLeafTags(hit.leaf).slice(0, 3) : [],
      portalTarget: hit.leaf ? rel.getSubDeskTargetId(hit.leaf) : null
    };
  }, [peek.rawTarget, leaves]);

  const { leaf, parts, matchedHeading } = resolved;
  const preview = leaf ? extractWikiLinkSectionPreview(leaf, matchedHeading, 220) : '';
  const boardCount = leaf ? (placementIdsByLeaf.get(leaf.id)?.size ?? 0) : 0;
  const canPlaceOnDesk = Boolean(leaf && page === 'desk' && activeDeskId);

  const cardWidth = 312;
  const left = Math.max(12, Math.min(peek.anchorRect.left, (window.innerWidth || 1200) - cardWidth - 12));
  const top =
    (window.innerHeight || 800) - peek.anchorRect.bottom >= 210
      ? peek.anchorRect.bottom + 8
      : Math.max(12, peek.anchorRect.top - 196);

  const handlePlaceOnCurrentDesk = async (): Promise<void> => {
    if (!leaf || !activeDeskId) return;
    const vs = useVaultStore.getState();
    const ui = useUiStore.getState();
    const existingPlacements = [...(placementIdsByDesk.get(activeDeskId) ?? [])]
      .map((pid) => placements.get(pid))
      .filter((p): p is NonNullable<typeof p> => Boolean(p));
    const anchor = getActiveDeskViewportAnchor(activeDeskId);
    const pos = computeSmartPlacementPosition({ existingPlacements, anchorX: anchor.x, anchorY: anchor.y });
    const placed = portalTarget
      ? await embedExistingSubDeskPortal({ hostDeskId: activeDeskId, targetDeskId: portalTarget, x: pos.x, y: pos.y })
      : vs.placeExistingLeafOnDesk(activeDeskId, leaf.id, pos.x, pos.y);
    onDismiss();
    if (placed) {
      ui.selectSinglePlacement(placed.id);
      ui.requestScrollToPlacement(placed.id);
      if (!portalTarget) toast.success(`已将「${leaf.title}」放入当前白板`);
    }
  };

  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label="双链卡片预览"
      data-testid="wikilink-peek-popover"
      className="cure-elevated cure-pop-in cure-no-print fixed flex flex-col gap-2 rounded-[16px] border border-[var(--hairline-strong)] bg-paper p-3 text-[12.5px] text-ink shadow-xl"
      style={{ left, top, width: cardWidth, zIndex: 'var(--z-popover)' }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13.5px] font-semibold text-ink">
            {leaf?.title || parts.title || '未命名卡片'}
          </div>
          {parts.section && (
            <div className="mt-0.5 inline-flex max-w-full items-center gap-1 rounded-[4px] bg-[var(--accent-indigo-soft)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--accent-indigo)]">
              <Hash size={11.5} strokeWidth={1.65} className="shrink-0" />
              <span className="truncate">{matchedHeading?.text ?? parts.section}</span>
            </div>
          )}
        </div>
        {leaf && (
          <span className="cure-tabular shrink-0 rounded-[4px] bg-sunken px-1.5 py-0.5 text-[12px] text-ink-muted">
            {boardCount > 0 ? `${boardCount} 处入板` : '未入板'}
          </span>
        )}
      </div>

      {leaf ? (
        <>
          <p className="line-clamp-4 text-[12.5px] leading-relaxed text-ink-secondary">
            {preview || '（暂无正文内容）'}
          </p>
          {tags.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {tags.map((t) => (
                <span key={t} className="rounded-[4px] bg-sunken px-1.5 py-0.5 text-[12px] text-ink-muted">#{t}</span>
              ))}
            </div>
          )}
          <div className="mt-0.5 flex items-center gap-1.5 border-t border-[var(--hairline)] pt-2 text-[12px]">
            <button
              type="button"
              onClick={() => {
                const raw = peek.rawTarget;
                onDismiss();
                void useVaultStore.getState().jumpToWikiLink(raw);
              }}
              className="cure-wash inline-flex flex-1 items-center justify-center gap-1 rounded-[4px] bg-[var(--accent-seal-soft)] px-2 py-1 font-medium text-[var(--accent-seal)]"
            >
              <ArrowUpRight size={12.5} strokeWidth={1.65} />
              <span>{boardCount > 0 ? '跳至白板' : '查看详情'}</span>
            </button>
            {canPlaceOnDesk && (
              <button
                type="button"
                onClick={() => void handlePlaceOnCurrentDesk()}
                className="cure-wash inline-flex flex-1 items-center justify-center gap-1 rounded-[4px] border border-[var(--hairline-strong)] bg-paper px-2 py-1 font-medium text-ink"
              >
                <Layers size={12.5} strokeWidth={1.65} className="text-[var(--accent-indigo)]" />
                <span>放入当前白板</span>
              </button>
            )}
          </div>
        </>
      ) : (
        <div className="flex items-center justify-between gap-2 border-t border-[var(--hairline)] pt-2 text-[12px] text-ink-muted">
          <span>尚未创建该卡片</span>
          {activeDeskId && parts.title && (
            <button
              type="button"
              onClick={() => {
                onDismiss();
                const sectionStub = parts.section ? `### ${parts.section}\n\n` : '';
                const created = useVaultStore.getState().createLeafOnDesk(activeDeskId, {
                  title: parts.title,
                  initialMd: `## ${parts.title}\n\n${sectionStub}`,
                  focus: true
                });
                useUiStore.getState().selectSinglePlacement(created.placement.id);
                useUiStore.getState().requestScrollToPlacement(created.placement.id);
              }}
              className="cure-wash inline-flex items-center gap-1 rounded-[4px] bg-[var(--accent-seal-soft)] px-2 py-1 font-medium text-[var(--accent-seal)]"
            >
              <FilePlus2 size={12.5} strokeWidth={1.65} />
              <span>新建并跳转</span>
            </button>
          )}
        </div>
      )}
    </div>,
    document.body
  );
}
