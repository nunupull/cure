import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import {
  projectDeskToManuscript,
  solveMarginaliaLayoutDetailed,
  type CitationStyle,
  type Folio,
  type ManuscriptAsideItem,
  type Placement,
  type Thread
} from '@cure/core';
import { useVaultStore } from '../../store/vaultStore';
import { useUiStore } from '../../store/uiStore';
import { ManuscriptAsideCard } from './ManuscriptAsideCard';
import { ManuscriptBodySection } from './ManuscriptBodySection';
import { ManuscriptOutlineRail } from './ManuscriptOutlineRail';
import { ManuscriptReferencesSection } from './ManuscriptReferencesSection';
import { ManuscriptTopBar } from './ManuscriptTopBar';
import {
  compileLiveManuscriptBibliography,
  computeManuscriptMetrics
} from './manuscriptClientExport';

const MARGINALIA_SOLVE_GAP_PX = 12;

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
  const hoveredLeafId = useUiStore((s) => s.hoveredLeafId);
  const setHoveredLeaf = useUiStore((s) => s.setHoveredLeaf);
  const requestScrollToPlacement = useUiStore((s) => s.requestScrollToPlacement);
  const setViewMode = useUiStore((s) => s.setViewMode);
  const setTypingFocus = useUiStore((s) => s.setTypingFocus);
  const setInspectorLeafId = useUiStore((s) => s.setInspectorLeafId);
  const openSource = useUiStore((s) => s.openSource);
  const readingVoice = useUiStore((s) => s.readingVoice);
  const readingScale = useUiStore((s) => s.readingScale);

  const [sourceLeafIds, setSourceLeafIds] = useState<Set<string>>(() => new Set());
  const [editingBridgeId, setEditingBridgeId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState(desk?.title ?? '');
  const [marginaliaLayout, setMarginaliaLayout] = useState<{
    tops: Map<string, number>;
    bottom: number;
  }>(() => ({ tops: new Map(), bottom: 0 }));
  const [focusMode, setFocusMode] = useState(false);
  const [activePlacementId, setActivePlacementId] = useState<string | null>(null);
  const [citationStyle, setCitationStyle] = useState<CitationStyle>('gbt7714');

  const streamRef = useRef<HTMLDivElement | null>(null);
  const gutterBodyRef = useRef<HTMLDivElement | null>(null);
  const titleRef = useRef<HTMLTextAreaElement | null>(null);
  const bodyElMap = useRef<Map<string, HTMLElement>>(new Map());
  const asideElMap = useRef<Map<string, HTMLElement>>(new Map());

  useEffect(() => {
    setTitleDraft(desk?.title ?? '');
  }, [desk?.id, desk?.title]);

  const resizeTitle = useCallback(() => {
    const el = titleRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, []);

  useEffect(() => {
    resizeTitle();
  }, [titleDraft, resizeTitle, readingScale, readingVoice]);

  const projection = useMemo(() => {
    if (!desk) return null;
    const placements: Placement[] = [];
    for (const id of placementIds ?? []) {
      const p = allPlacements.get(id);
      if (p) placements.push(p);
    }
    const folios: Folio[] = [];
    for (const id of folioIds ?? []) {
      const f = allFolios.get(id);
      if (f) folios.push(f);
    }
    const threads: Thread[] = [];
    for (const id of threadIds ?? []) {
      const t = allThreads.get(id);
      if (t) threads.push(t);
    }
    return projectDeskToManuscript({ desk, placements, folios, threads, leavesById: leaves });
  }, [desk, placementIds, folioIds, threadIds, allPlacements, allFolios, allThreads, leaves]);

  useEffect(() => {
    if (!focusMode || !projection) return;
    const valid =
      activePlacementId === '__title__' ||
      projection.flatBody.some((b) => b.placement.id === activePlacementId);
    if (!valid) {
      setActivePlacementId(projection.flatBody[0]?.placement.id ?? '__title__');
    }
  }, [focusMode, projection, activePlacementId]);

  const allAsides = useMemo(() => {
    if (!projection) return [] as Array<{ aside: ManuscriptAsideItem; anchorId: string }>;
    const list: Array<{ aside: ManuscriptAsideItem; anchorId: string }> = [];
    for (const bi of projection.flatBody) {
      for (const a of bi.asides) list.push({ aside: a, anchorId: bi.placement.id });
    }
    return list;
  }, [projection]);

  const metrics = useMemo(
    () => (projection ? computeManuscriptMetrics(projection, titleDraft) : null),
    [projection, titleDraft]
  );

  useEffect(() => {
    if (!projection || useVaultStore.getState().allLeavesLoaded) return;
    const needsFullVault = projection.flatBody.some(
      (bi) =>
        bi.leaf.contentMd.includes('![[') ||
        bi.asides.some((a) => a.leaf.contentMd.includes('![['))
    );
    if (needsFullVault) void useVaultStore.getState().ensureAllLeavesLoaded();
  }, [projection]);

  const compiledBibliography = useMemo(
    () =>
      projection
        ? compileLiveManuscriptBibliography(projection, leaves, sources, citationStyle)
        : null,
    [projection, leaves, sources, citationStyle]
  );

  // Two-pass Tufte marginalia solver: aligns to anchor paragraphs and pulls late stacks above article bottom
  const recomputeMarginalia = useCallback(() => {
    const container = streamRef.current;
    if (!container || allAsides.length === 0) {
      setMarginaliaLayout({ tops: new Map(), bottom: 0 });
      return;
    }
    const cRect = container.getBoundingClientRect();
    const gutterEl = gutterBodyRef.current;
    const gutterVisible = Boolean(gutterEl && gutterEl.offsetParent !== null);
    const originTop = gutterVisible && gutterEl ? gutterEl.getBoundingClientRect().top : cRect.top;
    const articleHeight = Math.max(
      0,
      gutterVisible ? cRect.bottom - originTop : container.offsetHeight
    );
    const inputs = allAsides.map(({ aside, anchorId }) => {
      const anchorEl = bodyElMap.current.get(anchorId);
      const asideEl = asideElMap.current.get(aside.placement.id);
      const anchorTop = anchorEl ? anchorEl.getBoundingClientRect().top - originTop : 0;
      const height = asideEl && asideEl.offsetHeight > 0 ? asideEl.offsetHeight : 100;
      return { id: aside.placement.id, anchorTop: Math.max(0, anchorTop), height };
    });
    const solved = solveMarginaliaLayoutDetailed(inputs, MARGINALIA_SOLVE_GAP_PX, {
      bottomLimit: articleHeight
    });
    setMarginaliaLayout({
      tops: new Map(solved.items.map((s) => [s.id, s.top])),
      bottom: solved.bottom
    });
  }, [allAsides]);

  useEffect(() => {
    let rafId = requestAnimationFrame(() => {
      resizeTitle();
      recomputeMarginalia();
    });
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        resizeTitle();
        recomputeMarginalia();
      });
    });
    if (streamRef.current) ro.observe(streamRef.current);
    for (const el of asideElMap.current.values()) ro.observe(el);
    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [
    recomputeMarginalia,
    resizeTitle,
    projection?.flatBody.length,
    compiledBibliography?.entries.length,
    readingScale,
    readingVoice
  ]);

  const registerBodyEl = useCallback((placementId: string, el: HTMLElement | null) => {
    if (el) bodyElMap.current.set(placementId, el);
    else bodyElMap.current.delete(placementId);
  }, []);

  const focusLeafByIndex = useCallback(
    (idx: number) => {
      if (!projection) return;
      const target = projection.flatBody[idx];
      if (!target) return;
      setActivePlacementId(target.placement.id);
      bodyElMap.current
        .get(target.placement.id)
        ?.querySelector<HTMLElement>('.ProseMirror')
        ?.focus();
    },
    [projection]
  );

  if (!desk || !projection || !metrics) return null;

  const isCurated = desk.flowMode === 'curated';
  const showOutline = outlineOpen && !focusMode;

  return (
    <div className="@container relative flex h-full w-full flex-col bg-paper">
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
        onToggleOutline={() => {
          if (focusMode) setFocusMode(false);
          toggleOutline();
        }}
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
              setActivePlacementId(placementId);
              bodyElMap.current
                .get(placementId)
                ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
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
            <article
              ref={streamRef}
              className="relative w-full min-w-0"
              style={{ maxWidth: 'var(--measure, 640px)' }}
            >
              <textarea
                ref={titleRef}
                rows={1}
                aria-label="笔记标题"
                value={titleDraft}
                onFocus={() => setActivePlacementId('__title__')}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => renameDesk(desk.id, titleDraft.trim() || '未命名白板')}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    (e.target as HTMLTextAreaElement).blur();
                    focusLeafByIndex(0);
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
                    onClick={() => createLeafOnDesk(desk.id, { flowRole: 'body', focus: false })}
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
                    activePlacementId={activePlacementId}
                    hoveredLeafId={hoveredLeafId}
                    sourceLeafIds={sourceLeafIds}
                    editingBridgeId={editingBridgeId}
                    sources={sources}
                    registerBodyEl={registerBodyEl}
                    onActivatePlacement={setActivePlacementId}
                    onHoverLeaf={setHoveredLeaf}
                    onToggleBridgeEdit={(pid) =>
                      setEditingBridgeId((cur) => (cur === pid ? null : pid))
                    }
                    onUpdateBridgeNote={(pid, bridgeNote) => updatePlacement(pid, { bridgeNote })}
                    onCloseBridgeEdit={() => setEditingBridgeId(null)}
                    onToggleSourceMode={(lid) =>
                      setSourceLeafIds((prev) => {
                        const next = new Set(prev);
                        if (next.has(lid)) next.delete(lid);
                        else next.add(lid);
                        return next;
                      })
                    }
                    onInspectLeaf={setInspectorLeafId}
                    onLocateOnDesk={(pid) => {
                      if (useUiStore.getState().viewMode === 'manuscript') setViewMode('split');
                      requestScrollToPlacement(pid);
                    }}
                    onEditorFocus={(pid) => {
                      setActivePlacementId(pid);
                      setTypingFocus(true);
                    }}
                    onEditorBlur={() => setTypingFocus(false)}
                    onFocusLeafByIndex={focusLeafByIndex}
                    onSplitPlacement={(pid, before, after) =>
                      splitPlacementAfter(pid, before, after)
                    }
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
                    createLeafOnDesk(desk.id, {
                      x: last ? last.x : 120,
                      y: last ? last.y + (last.height > 0 ? last.height : 200) + 36 : 120,
                      folioId: last?.folioId ?? null,
                      flowRole: 'body',
                      focus: false
                    });
                  }}
                  className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--hairline)] px-3.5 py-1.5 text-[13px] text-ink-secondary"
                >
                  <Plus size={14} strokeWidth={1.65} />
                  续写新的一节
                </button>
              </div>
            </article>

            {allAsides.length > 0 && (
              <aside className="hidden w-[248px] shrink-0 @[960px]:block">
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
                  style={{
                    minHeight:
                      marginaliaLayout.bottom > 0 ? `${marginaliaLayout.bottom}px` : undefined
                  }}
                >
                  {allAsides.map(({ aside, anchorId }) => {
                    const asideDimmed =
                      focusMode && activePlacementId !== null && activePlacementId !== anchorId;
                    return (
                      <div
                        key={aside.placement.id}
                        ref={(el) => {
                          if (el) asideElMap.current.set(aside.placement.id, el);
                          else asideElMap.current.delete(aside.placement.id);
                        }}
                        className={`absolute right-0 left-0 transition-[top,opacity] duration-200 ease-out ${
                          asideDimmed
                            ? 'opacity-25 hover:opacity-90 focus-within:opacity-100'
                            : 'opacity-100'
                        }`}
                        style={{ top: marginaliaLayout.tops.get(aside.placement.id) ?? 0 }}
                        onMouseEnter={() => setHoveredLeaf(aside.leaf.id)}
                        onMouseLeave={() => setHoveredLeaf(null)}
                      >
                        <ManuscriptAsideCard
                          aside={aside}
                          onActivate={() => setActivePlacementId(anchorId)}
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
