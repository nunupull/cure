import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import {
  projectDeskToManuscript, type CitationStyle, type Folio,
  type ManuscriptAsideItem, type Placement, type Thread
} from '@cure/core';
import { useVaultStore } from '../../store/vaultStore';
import { useUiStore } from '../../store/uiStore';
import type { EditorInitialCaret } from '../../editor/CureEditor';
import { isReactImeComposing } from '../../editor/imeGuard';
import { ManuscriptAsideCard } from './ManuscriptAsideCard';
import { ManuscriptBodySection } from './ManuscriptBodySection';
import { ManuscriptOutlineRail } from './ManuscriptOutlineRail';
import { ManuscriptReferencesSection } from './ManuscriptReferencesSection';
import { ManuscriptTopBar } from './ManuscriptTopBar';
import { compileLiveManuscriptBibliography, computeManuscriptMetrics } from './manuscriptClientExport';
import {
  areMarginaliaLayoutsEqual, findNextEditableBodyIndex, roundHalfPx,
  useManuscriptMarginalia, type MarginaliaLayoutSnapshot
} from './manuscriptLayoutHelpers';

export { areMarginaliaLayoutsEqual, findNextEditableBodyIndex, roundHalfPx, type MarginaliaLayoutSnapshot };

export function ManuscriptView({ deskId }: { deskId: string }) {
  const desk = useVaultStore((s) => s.desks.get(deskId));
  const leaves = useVaultStore((s) => s.leaves);
  const placementIds = useVaultStore((s) => s.placementIdsByDesk.get(deskId));
  const folioIds = useVaultStore((s) => s.folioIdsByDesk.get(deskId));
  const threadIds = useVaultStore((s) => s.threadIdsByDesk.get(deskId));
  const allPlacements = useVaultStore((s) => s.placements);
  const allFolios = useVaultStore((s) => s.folios);
  const allThreads = useVaultStore((s) => s.threads);
  const sources = useVaultStore((s) => s.sources);
  const annotations = useVaultStore((s) => s.annotations);

  const renameDesk = useVaultStore((s) => s.renameDesk);
  const setDeskFlowMode = useVaultStore((s) => s.setDeskFlowMode);
  const reorderPlacementInManuscript = useVaultStore((s) => s.reorderPlacementInManuscript);
  const updatePlacement = useVaultStore((s) => s.updatePlacement);
  const createLeafOnDesk = useVaultStore((s) => s.createLeafOnDesk);
  const splitPlacementAfter = useVaultStore((s) => s.splitPlacementAfter);

  const outlineOpen = useUiStore((s) => s.outlineOpen);
  const toggleOutline = useUiStore((s) => s.toggleOutline);
  const setHoveredLeaf = useUiStore((s) => s.setHoveredLeaf);
  const requestScrollToPlacement = useUiStore((s) => s.requestScrollToPlacement);
  const setViewMode = useUiStore((s) => s.setViewMode);
  const setTypingFocus = useUiStore((s) => s.setTypingFocus);
  const setInspectorLeafId = useUiStore((s) => s.setInspectorLeafId);
  const openSource = useUiStore((s) => s.openSource);
  const readingVoice = useUiStore((s) => s.readingVoice);
  const readingScale = useUiStore((s) => s.readingScale);
  const scrollToPlacementRequest = useUiStore((s) => s.scrollToPlacementRequest);

  const [sourceLeafIds, setSourceLeafIds] = useState<Set<string>>(() => new Set());
  const [editingBridgeId, setEditingBridgeId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState(desk?.title ?? '');
  const [focusMode, setFocusMode] = useState(false);
  const [activePlacementId, setActivePlacementId] = useState<string | null>(null);
  const [activeAsidePlacementId, setActiveAsidePlacementId] = useState<string | null>(null);
  const [pendingCaretReq, setPendingCaretReq] = useState<{ targetId: string; caret: EditorInitialCaret } | null>(null);
  const [citationStyle, setCitationStyle] = useState<CitationStyle>('gbt7714');

  const rootRef = useRef<HTMLDivElement | null>(null);
  const streamRef = useRef<HTMLDivElement | null>(null);
  const gutterBodyRef = useRef<HTMLDivElement | null>(null);
  const titleRef = useRef<HTMLTextAreaElement | null>(null);
  const caretNonceRef = useRef(0);
  const lastScrollNonceRef = useRef(0);
  const bodyElMap = useRef<Map<string, HTMLElement>>(new Map());
  const asideElMap = useRef<Map<string, HTMLElement>>(new Map());

  useEffect(() => { setTitleDraft(desk?.title ?? ''); }, [desk?.id, desk?.title]);

  const resizeTitle = useCallback(() => {
    const el = titleRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, []);

  useEffect(() => { resizeTitle(); }, [titleDraft, resizeTitle, readingScale, readingVoice]);

  const projection = useMemo(() => {
    if (!desk) return null;
    const placements: Placement[] = [];
    for (const id of placementIds ?? []) { const p = allPlacements.get(id); if (p) placements.push(p); }
    const folios: Folio[] = [];
    for (const id of folioIds ?? []) { const f = allFolios.get(id); if (f) folios.push(f); }
    const threads: Thread[] = [];
    for (const id of threadIds ?? []) { const t = allThreads.get(id); if (t) threads.push(t); }
    return projectDeskToManuscript({ desk, placements, folios, threads, leavesById: leaves });
  }, [desk, placementIds, folioIds, threadIds, allPlacements, allFolios, allThreads, leaves]);

  useEffect(() => {
    if (!focusMode || !projection) return;
    const valid = activePlacementId === '__title__' || projection.flatBody.some((b) => b.placement.id === activePlacementId);
    if (!valid) setActivePlacementId(projection.flatBody[0]?.placement.id ?? '__title__');
  }, [focusMode, projection, activePlacementId]);

  const allAsides = useMemo(() => {
    if (!projection) return [] as Array<{ aside: ManuscriptAsideItem; anchorId: string }>;
    const list: Array<{ aside: ManuscriptAsideItem; anchorId: string }> = [];
    for (const bi of projection.flatBody) for (const a of bi.asides) list.push({ aside: a, anchorId: bi.placement.id });
    return list;
  }, [projection]);

  const metrics = useMemo(
    () => (projection ? computeManuscriptMetrics(projection, titleDraft) : null),
    [projection, titleDraft]
  );

  useEffect(() => {
    if (!projection || useVaultStore.getState().allLeavesLoaded) return;
    const needsFullVault = projection.flatBody.some(
      (bi) => bi.leaf.contentMd.includes('![[') || bi.asides.some((a) => a.leaf.contentMd.includes('![['))
    );
    if (needsFullVault) void useVaultStore.getState().ensureAllLeavesLoaded();
  }, [projection]);

  const compiledBibliography = useMemo(
    () => (projection ? compileLiveManuscriptBibliography(projection, leaves, sources, citationStyle) : null),
    [projection, leaves, sources, citationStyle]
  );

  const { isWideGutter, marginaliaLayout } = useManuscriptMarginalia({
    rootRef, streamRef, gutterBodyRef, bodyElMap, asideElMap, allAsides, resizeTitle,
    flatBodyCount: projection?.flatBody.length ?? 0,
    bibliographyCount: compiledBibliography?.entries.length ?? 0,
    readingScale, readingVoice
  });

  const registerBodyEl = useCallback((placementId: string, el: HTMLElement | null) => {
    if (el) bodyElMap.current.set(placementId, el);
    else bodyElMap.current.delete(placementId);
  }, []);

  const activateBodyEdit = useCallback((placementId: string, coords?: { clientX: number; clientY: number }) => {
    setActiveAsidePlacementId(null);
    setActivePlacementId(placementId);
    caretNonceRef.current += 1;
    setPendingCaretReq({
      targetId: placementId,
      caret: coords
        ? { kind: 'coords', clientX: coords.clientX, clientY: coords.clientY, nonce: caretNonceRef.current }
        : { kind: 'start', nonce: caretNonceRef.current }
    });
  }, []);

  const activateAsideEdit = useCallback(
    (asidePlacementId: string, anchorPlacementId: string, coords?: { clientX: number; clientY: number }) => {
      setActivePlacementId(anchorPlacementId);
      setActiveAsidePlacementId(asidePlacementId);
      caretNonceRef.current += 1;
      setPendingCaretReq({
        targetId: asidePlacementId,
        caret: coords
          ? { kind: 'coords', clientX: coords.clientX, clientY: coords.clientY, nonce: caretNonceRef.current }
          : { kind: 'start', nonce: caretNonceRef.current }
      });
    },
    []
  );

  const consumePendingCaret = useCallback(() => setPendingCaretReq(null), []);

  useEffect(() => {
    if (!scrollToPlacementRequest || !projection) return;
    if (scrollToPlacementRequest.nonce === lastScrollNonceRef.current) return;
    const targetP = allPlacements.get(scrollToPlacementRequest.placementId);
    if (!targetP || targetP.deskId !== deskId) return;
    lastScrollNonceRef.current = scrollToPlacementRequest.nonce;

    const bodyHit = projection.flatBody.find((b) => b.placement.id === targetP.id);
    if (bodyHit) {
      if (bodyHit.leaf.kind === 'note') activateBodyEdit(targetP.id);
      else setActivePlacementId(targetP.id);
      requestAnimationFrame(() => {
        bodyElMap.current.get(targetP.id)?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      });
      return;
    }

    const asideHit = allAsides.find((a) => a.aside.placement.id === targetP.id);
    if (asideHit) {
      if (asideHit.aside.leaf.kind === 'note') {
        activateAsideEdit(targetP.id, asideHit.anchorId);
      } else {
        setActivePlacementId(asideHit.anchorId);
      }
      requestAnimationFrame(() => {
        const el = asideElMap.current.get(targetP.id) ?? bodyElMap.current.get(asideHit.anchorId);
        el?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      });
      return;
    }

    if (useUiStore.getState().viewMode === 'manuscript') {
      setViewMode('split');
      requestAnimationFrame(() => requestScrollToPlacement(targetP.id));
    }
  }, [
    scrollToPlacementRequest,
    projection,
    allPlacements,
    deskId,
    allAsides,
    activateBodyEdit,
    activateAsideEdit,
    setViewMode,
    requestScrollToPlacement
  ]);

  const navigateAdjacentEditable = useCallback((fromIndex: number, direction: -1 | 1) => {
    if (!projection) return;
    const nextIdx = findNextEditableBodyIndex(projection.flatBody, fromIndex, direction);
    if (nextIdx === null) {
      if (direction === -1) titleRef.current?.focus();
      return;
    }
    const target = projection.flatBody[nextIdx]!;
    setActiveAsidePlacementId(null);
    setActivePlacementId(target.placement.id);
    caretNonceRef.current += 1;
    setPendingCaretReq({
      targetId: target.placement.id,
      caret: { kind: direction < 0 ? 'end' : 'start', nonce: caretNonceRef.current }
    });
    bodyElMap.current.get(target.placement.id)?.scrollIntoView?.({ block: 'nearest' });
  }, [projection]);

  const handleToggleBridgeEdit = useCallback((pid: string) => setEditingBridgeId((cur) => (cur === pid ? null : pid)), []);
  const handleUpdateBridgeNote = useCallback((pid: string, bridgeNote: string) => updatePlacement(pid, { bridgeNote }), [updatePlacement]);
  const handleCloseBridgeEdit = useCallback(() => setEditingBridgeId(null), []);
  const handleToggleSourceMode = useCallback((lid: string) => {
    setSourceLeafIds((prev) => {
      const next = new Set(prev);
      if (next.has(lid)) next.delete(lid); else next.add(lid);
      return next;
    });
  }, []);
  const handleLocateOnDesk = useCallback((pid: string) => {
    if (useUiStore.getState().viewMode === 'manuscript') setViewMode('split');
    requestScrollToPlacement(pid);
  }, [requestScrollToPlacement, setViewMode]);
  const handleEditorFocus = useCallback((pid: string) => {
    setActiveAsidePlacementId(null);
    setActivePlacementId(pid);
    setTypingFocus(true);
  }, [setTypingFocus]);
  const handleEditorBlur = useCallback(() => setTypingFocus(false), [setTypingFocus]);
  const handleSplitPlacement = useCallback((pid: string, before: string, after: string) => {
    const created = splitPlacementAfter(pid, before, after);
    if (created) {
      setActiveAsidePlacementId(null);
      setActivePlacementId(created.id);
      caretNonceRef.current += 1;
      setPendingCaretReq({ targetId: created.id, caret: { kind: 'start', nonce: caretNonceRef.current } });
    }
  }, [splitPlacementAfter]);

  if (!desk || !projection || !metrics) return null;

  const isCurated = desk.flowMode === 'curated';
  const showOutline = outlineOpen && !focusMode;

  return (
    <div ref={rootRef} className="@container relative flex h-full w-full flex-col bg-paper">
      <ManuscriptTopBar
        projection={projection}
        metrics={metrics}
        title={titleDraft}
        isCurated={isCurated}
        showOutline={showOutline}
        focusMode={focusMode}
        sources={sources}
        annotations={annotations}
        leaves={leaves}
        citationStyle={citationStyle}
        onCitationStyleChange={setCitationStyle}
        onToggleOutline={() => { if (focusMode) setFocusMode(false); toggleOutline(); }}
        onToggleFlowMode={() => setDeskFlowMode(desk.id, isCurated ? 'spatial' : 'curated', false)}
        onResetCuratedToSpatial={() => setDeskFlowMode(desk.id, 'curated', true)}
        onToggleFocusMode={() => setFocusMode((v) => !v)}
      />

      <div className="relative flex min-h-0 flex-1">
        {showOutline && (
          <ManuscriptOutlineRail
            deskId={desk.id}
            projection={projection}
            activePlacementId={activePlacementId}
            onSelectPlacement={(placementId) => {
              activateBodyEdit(placementId);
              bodyElMap.current.get(placementId)?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
              requestScrollToPlacement(placementId);
            }}
            onHoverLeaf={setHoveredLeaf}
            onReorderPlacement={reorderPlacementInManuscript}
          />
        )}

        <div className="cure-manuscript-scroll flex-1">
          <div
            className="mx-auto flex w-full justify-center gap-10 px-6 pt-10 pb-32 @[640px]:px-8 @[640px]:pt-12"
            style={{
              maxWidth:
                focusMode && allAsides.length === 0
                  ? 'calc(var(--measure, 640px) + 96px)'
                  : 'calc(var(--measure, 640px) + 392px)'
            }}
          >
            <article ref={streamRef} className="relative w-full min-w-0" style={{ maxWidth: 'var(--measure, 640px)' }}>
              <textarea
                ref={titleRef}
                rows={1}
                aria-label="笔记标题"
                value={titleDraft}
                onFocus={() => { setActiveAsidePlacementId(null); setActivePlacementId('__title__'); }}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => renameDesk(desk.id, titleDraft.trim() || '未命名白板')}
                onKeyDown={(e) => {
                  if (isReactImeComposing(e)) return;
                  if (e.key === 'Enter' || e.key === 'ArrowDown') {
                    e.preventDefault();
                    (e.target as HTMLTextAreaElement).blur();
                    navigateAdjacentEditable(-1, 1);
                  }
                }}
                placeholder="输入笔记标题…"
                className={`mb-7 block w-full resize-none overflow-hidden border-none bg-transparent text-[24px] leading-[1.3] font-semibold text-ink transition-opacity duration-200 placeholder:text-ink-faint focus-visible:shadow-none focus-visible:outline-none @[560px]:mb-8 @[560px]:text-[30px] @[560px]:leading-[1.25] ${
                  focusMode && activePlacementId && activePlacementId !== '__title__'
                    ? 'opacity-45 hover:opacity-85 focus:opacity-100'
                    : 'opacity-100'
                }`}
                style={{ fontFamily: 'var(--font-heading, var(--font-reading))' }}
              />

              {projection.chapters.length === 0 ? (
                <div className="rounded-[var(--radius-md)] border border-dashed border-[var(--hairline-strong)] px-6 py-12 text-center text-ink-muted">
                  <p className="text-[14.5px]">当前白板还没有设为「正文」的卡片。</p>
                  <button
                    type="button"
                    className="mt-4 inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-seal)] px-3.5 py-1.5 text-[13px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)]"
                    onClick={() => {
                      const created = createLeafOnDesk(desk.id, { flowRole: 'body', focus: false });
                      if (created?.placement) activateBodyEdit(created.placement.id);
                    }}
                  >
                    <Plus size={14} strokeWidth={1.65} />
                    新建第一节
                  </button>
                </div>
              ) : (
                projection.chapters.map((chapter) => (
                  <ManuscriptBodySection
                    key={chapter.id}
                    chapter={chapter}
                    focusMode={focusMode}
                    isWideGutter={isWideGutter}
                    activePlacementId={activePlacementId}
                    activeAsidePlacementId={activeAsidePlacementId}
                    pendingCaretTargetId={pendingCaretReq?.targetId ?? null}
                    pendingCaret={pendingCaretReq?.caret ?? null}
                    sourceLeafIds={sourceLeafIds}
                    editingBridgeId={editingBridgeId}
                    sources={sources}
                    registerBodyEl={registerBodyEl}
                    onActivateBodyEdit={activateBodyEdit}
                    onActivateAsideEdit={activateAsideEdit}
                    onConsumePendingCaret={consumePendingCaret}
                    onHoverLeaf={setHoveredLeaf}
                    onToggleBridgeEdit={handleToggleBridgeEdit}
                    onUpdateBridgeNote={handleUpdateBridgeNote}
                    onCloseBridgeEdit={handleCloseBridgeEdit}
                    onToggleSourceMode={handleToggleSourceMode}
                    onInspectLeaf={setInspectorLeafId}
                    onLocateOnDesk={handleLocateOnDesk}
                    onEditorFocus={handleEditorFocus}
                    onEditorBlur={handleEditorBlur}
                    onNavigateAdjacent={navigateAdjacentEditable}
                    onSplitPlacement={handleSplitPlacement}
                    onOpenSource={openSource}
                  />
                ))
              )}

              {compiledBibliography && compiledBibliography.entries.length > 0 && (
                <ManuscriptReferencesSection
                  entries={compiledBibliography.entries}
                  citationStyle={citationStyle}
                  onCitationStyleChange={setCitationStyle}
                  onOpenSource={(sid) => openSource(sid)}
                  dimmed={focusMode}
                />
              )}

              <div
                className={`cure-no-print mt-10 flex justify-center transition-opacity duration-200 ${
                  focusMode ? 'opacity-45 hover:opacity-100' : 'opacity-100'
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    const last = projection.flatBody[projection.flatBody.length - 1]?.placement;
                    const created = createLeafOnDesk(desk.id, {
                      x: last ? last.x : 120,
                      y: last ? last.y + (last.height > 0 ? last.height : 200) + 36 : 120,
                      folioId: last?.folioId ?? null,
                      flowRole: 'body',
                      focus: false
                    });
                    if (created?.placement) activateBodyEdit(created.placement.id);
                  }}
                  className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--hairline)] px-3.5 py-1.5 text-[13px] text-ink-secondary"
                >
                  <Plus size={14} strokeWidth={1.65} />
                  续写新的一节
                </button>
              </div>
            </article>

            {isWideGutter && allAsides.length > 0 && (
              <aside className="w-[248px] shrink-0">
                <div
                  className={`mb-2 text-[12px] font-medium tracking-wider text-ink-muted uppercase transition-opacity ${
                    focusMode ? 'opacity-40' : 'opacity-100'
                  }`}
                >
                  旁注
                </div>
                <div
                  ref={gutterBodyRef}
                  className="relative w-full"
                  style={{ minHeight: marginaliaLayout.bottom > 0 ? `${marginaliaLayout.bottom}px` : undefined }}
                >
                  {allAsides.map(({ aside, anchorId }) => {
                    const asideDimmed = focusMode && activePlacementId !== null && activePlacementId !== anchorId;
                    return (
                      <div
                        key={aside.placement.id}
                        ref={(el) => {
                          if (el) asideElMap.current.set(aside.placement.id, el);
                          else asideElMap.current.delete(aside.placement.id);
                        }}
                        className={`absolute right-0 left-0 transition-[top,opacity] duration-200 ease-out ${
                          asideDimmed ? 'opacity-25 hover:opacity-90 focus-within:opacity-100' : 'opacity-100'
                        }`}
                        style={{ top: marginaliaLayout.tops.get(aside.placement.id) ?? 0 }}
                        onMouseEnter={() => setHoveredLeaf(aside.leaf.id)}
                        onMouseLeave={() => setHoveredLeaf(null)}
                      >
                        <ManuscriptAsideCard
                          aside={aside}
                          isEditing={activeAsidePlacementId === aside.placement.id}
                          initialCaret={pendingCaretReq?.targetId === aside.placement.id ? pendingCaretReq.caret : null}
                          onInitialCaretConsumed={consumePendingCaret}
                          onActivate={(coords) => activateAsideEdit(aside.placement.id, anchorId, coords)}
                        />
                      </div>
                    );
                  })}
                </div>
              </aside>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
