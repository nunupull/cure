import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  BookOpen,
  Code2,
  Compass,
  Eye,
  Link2,
  ListTree,
  Lock,
  Plus,
  RefreshCw,
  Unlock
} from 'lucide-react';
import {
  projectDeskToManuscript,
  solveMarginaliaLayout,
  type CitationStyle,
  type Folio,
  type ManuscriptAsideItem,
  type Placement,
  type Thread
} from '@cure/core';
import { useVaultStore } from '../../store/vaultStore';
import { useUiStore } from '../../store/uiStore';
import { CureEditor } from '../../editor/CureEditor';
import { InteractiveLeafSandbox } from '../widget/InteractiveLeafSandbox';
import { ManuscriptAsideCard } from './ManuscriptAsideCard';
import { ManuscriptExportPopover } from './ManuscriptExportPopover';
import { ManuscriptReferencesSection } from './ManuscriptReferencesSection';
import {
  compileLiveManuscriptBibliography,
  computeManuscriptMetrics
} from './manuscriptClientExport';

const AssetCard = lazy(() =>
  import('../desk/AssetCard').then((m) => ({ default: m.AssetCard }))
);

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

  const [sourceLeafIds, setSourceLeafIds] = useState<Set<string>>(() => new Set());
  const [editingBridgeId, setEditingBridgeId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState(desk?.title ?? '');
  const [marginaliaTops, setMarginaliaTops] = useState<Map<string, number>>(() => new Map());
  const [focusMode, setFocusMode] = useState(false);
  const [activePlacementId, setActivePlacementId] = useState<string | null>(null);
  const [citationStyle, setCitationStyle] = useState<CitationStyle>('gbt7714');

  const streamRef = useRef<HTMLDivElement | null>(null);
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
  }, [titleDraft, resizeTitle]);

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
      for (const a of bi.asides) {
        list.push({ aside: a, anchorId: bi.placement.id });
      }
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

  // 1D greedy collision-resolved positioning for right-gutter Tufte marginalia
  const recomputeMarginalia = useCallback(() => {
    const container = streamRef.current;
    if (!container || allAsides.length === 0) {
      setMarginaliaTops(new Map());
      return;
    }
    const cRect = container.getBoundingClientRect();
    const inputs = allAsides.map(({ aside, anchorId }) => {
      const anchorEl = bodyElMap.current.get(anchorId);
      const asideEl = asideElMap.current.get(aside.placement.id);
      const anchorTop = anchorEl ? anchorEl.getBoundingClientRect().top - cRect.top : 0;
      const height = asideEl ? asideEl.offsetHeight : 100;
      return { id: aside.placement.id, anchorTop: Math.max(0, anchorTop), height };
    });
    const solved = solveMarginaliaLayout(inputs);
    setMarginaliaTops(new Map(solved.map((s) => [s.id, s.top])));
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
    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [recomputeMarginalia, resizeTitle, projection?.flatBody.length]);

  const focusLeafByIndex = useCallback(
    (idx: number) => {
      if (!projection) return;
      const target = projection.flatBody[idx];
      if (!target) return;
      setActivePlacementId(target.placement.id);
      const el = bodyElMap.current.get(target.placement.id);
      const editable = el?.querySelector<HTMLElement>('.ProseMirror');
      editable?.focus();
    },
    [projection]
  );

  if (!desk || !projection || !metrics) return null;

  const isCurated = desk.flowMode === 'curated';
  const showOutline = outlineOpen && !focusMode;

  return (
    <div className="@container relative flex h-full w-full flex-col bg-paper">
      {/* Sticky status & publishing bar — kept visible when focusMode is active so exit control is never hidden */}
      <div
        className={`cure-no-print ${focusMode ? '' : 'cure-focus-fade'} relative z-20 flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline)] bg-paper/94 px-3 text-[12px] whitespace-nowrap text-ink-muted backdrop-blur-md`}
      >
        <div className="flex min-w-0 items-center gap-1.5 overflow-x-auto">
          <button
            type="button"
            onClick={() => {
              if (focusMode) setFocusMode(false);
              toggleOutline();
            }}
            aria-pressed={showOutline}
            className="cure-wash inline-flex shrink-0 items-center gap-1.5 rounded-[var(--radius-xs)] px-2 py-1 whitespace-nowrap text-ink-secondary"
            style={{ backgroundColor: showOutline ? 'var(--wash-hover)' : undefined }}
          >
            <ListTree size={14} strokeWidth={1.65} />
            <span>大纲</span>
          </button>

          <button
            type="button"
            title={
              isCurated
                ? '已锁定顺序：拖动白板卡片不会打乱当前笔记顺序（点击切回自动跟随）'
                : '自动跟随白板：按顺序连线、分组与从左到右排布实时生成顺序（点击锁定）'
            }
            onClick={() => setDeskFlowMode(desk.id, isCurated ? 'spatial' : 'curated', false)}
            className="cure-wash inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] px-2 py-1 font-medium whitespace-nowrap"
            style={{
              color: isCurated ? 'var(--accent-seal)' : 'var(--ink-secondary)',
              backgroundColor: isCurated ? 'var(--accent-seal-soft)' : 'var(--wash-subtle)'
            }}
          >
            {isCurated ? <Lock size={12.5} /> : <Unlock size={12.5} />}
            <span>{isCurated ? '顺序已锁定' : '跟随白板'}</span>
          </button>

          {isCurated && (
            <button
              type="button"
              title="按当前白板的位置与顺序连线重新排列"
              onClick={() => setDeskFlowMode(desk.id, 'curated', true)}
              className="cure-wash inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] px-2 py-1 whitespace-nowrap text-ink-muted"
            >
              <RefreshCw size={12} />
              <span>按白板重排</span>
            </button>
          )}

          <button
            type="button"
            aria-pressed={focusMode}
            title={focusMode ? '退出专注写作，恢复全篇完整对比度' : '弱化非当前段落与侧栏干扰，保持居中行宽专注写作'}
            onClick={() => setFocusMode((v) => !v)}
            className="cure-wash inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] px-2 py-1 font-medium whitespace-nowrap"
            style={{
              color: focusMode ? 'var(--accent-seal)' : 'var(--ink-secondary)',
              backgroundColor: focusMode ? 'var(--accent-seal-soft)' : undefined
            }}
          >
            <Eye size={13} strokeWidth={1.7} />
            <span>{focusMode ? '退出专注' : '专注写作'}</span>
          </button>

          {projection.hasSpineCycle && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] bg-[var(--sem-warning-soft)] px-2 py-0.5 text-[12px] whitespace-nowrap text-[var(--sem-warning)]">
              <AlertTriangle size={12} />
              顺序线存在环路，已按位置自动断环
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2.5">
          <div
            className="cure-tabular flex items-center gap-2 text-[12px] whitespace-nowrap"
            title={`汉字 ${metrics.cjkChars} · 英文词 ${metrics.latinWords} · 总非空字符 ${metrics.nonSpaceChars} · 共 ${metrics.sectionCount} 节${metrics.asideCount > 0 ? ` · ${metrics.asideCount} 条旁注` : ''}`}
          >
            <span>
              {metrics.cjkChars} 字
              {metrics.latinWords > 0 && (
                <span className="hidden @[500px]:inline"> · {metrics.latinWords} 词</span>
              )}
            </span>
            <span className="hidden @[420px]:inline">
              {metrics.estimatedMinutes > 0 ? `约 ${metrics.estimatedMinutes} 分钟` : '0 分钟'}
            </span>
            <span className="hidden @[560px]:inline">{metrics.sectionCount} 节</span>
            {metrics.asideCount > 0 && (
              <span className="hidden @[640px]:inline">{metrics.asideCount} 条旁注</span>
            )}
            {projection.excludedCount > 0 && (
              <span className="hidden @[720px]:inline">{projection.excludedCount} 张不入笔记</span>
            )}
          </div>

          <ManuscriptExportPopover
            projection={projection}
            title={titleDraft}
            sources={sources}
            annotations={annotations}
            leaves={leaves}
            citationStyle={citationStyle}
            onCitationStyleChange={setCitationStyle}
          />
        </div>
      </div>

      {/* Main area: optional outline + centered manuscript stream + Tufte marginalia gutter */}
      <div className="relative flex min-h-0 flex-1">
        {showOutline && (
          <aside className="cure-no-print w-56 shrink-0 overflow-y-auto border-r border-[var(--hairline)] bg-shell/60 px-2.5 py-3">
            <div className="mb-2 px-2 text-[12px] font-medium tracking-wider text-ink-muted uppercase">
              笔记大纲（可调序）
            </div>
            {projection.chapters.map((chap) => (
              <div key={chap.id} className="mb-3">
                {chap.title && (
                  <div className="mb-1 truncate px-2 text-[12px] font-semibold text-ink-secondary">
                    {chap.title}
                  </div>
                )}
                {chap.items.map((item) => (
                  <div
                    key={item.placement.id}
                    className="group/out cure-wash flex items-center justify-between gap-1 rounded-[var(--radius-xs)] px-2 py-1 text-[12.5px] text-ink"
                    onMouseEnter={() => setHoveredLeaf(item.leaf.id)}
                    onMouseLeave={() => setHoveredLeaf(null)}
                  >
                    <button
                      type="button"
                      className="min-w-0 flex-1 truncate text-left"
                      onClick={() => {
                        setActivePlacementId(item.placement.id);
                        bodyElMap.current
                          .get(item.placement.id)
                          ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        requestScrollToPlacement(item.placement.id);
                      }}
                    >
                      <span className="cure-tabular mr-1.5 text-[12px] text-ink-faint">
                        {item.index + 1}.
                      </span>
                      {item.leaf.title || '未命名卡片'}
                    </button>
                    <div className="flex shrink-0 items-center opacity-0 group-hover/out:opacity-100">
                      <button
                        type="button"
                        disabled={item.index === 0}
                        title="上移"
                        className="p-0.5 text-ink-muted disabled:opacity-25"
                        onClick={() =>
                          reorderPlacementInManuscript(desk.id, item.placement.id, item.index - 1)
                        }
                      >
                        <ArrowUp size={12} />
                      </button>
                      <button
                        type="button"
                        disabled={item.index === projection.flatBody.length - 1}
                        title="下移"
                        className="p-0.5 text-ink-muted disabled:opacity-25"
                        onClick={() =>
                          reorderPlacementInManuscript(desk.id, item.placement.id, item.index + 1)
                        }
                      >
                        <ArrowDown size={12} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ))}
          </aside>
        )}

        {/* Scrollable editorial sheet */}
        <div className="cure-manuscript-scroll flex-1">
          <div
            className={`mx-auto flex w-full ${focusMode && allAsides.length === 0 ? 'max-w-[760px]' : 'max-w-[1040px]'} justify-center gap-10 px-6 pt-10 pb-32 @[640px]:px-8 @[640px]:pt-12`}
          >
            {/* Primary 680px continuous manuscript column */}
            <article ref={streamRef} className="relative w-full max-w-[680px] min-w-0">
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
                className={`mb-7 block w-full resize-none overflow-hidden border-none bg-transparent text-[24px] leading-[1.3] font-semibold tracking-tight text-ink transition-opacity duration-200 placeholder:text-ink-faint focus-visible:shadow-none focus-visible:outline-none @[560px]:mb-8 @[560px]:text-[30px] @[560px]:leading-[1.25] ${
                  focusMode && activePlacementId && activePlacementId !== '__title__'
                    ? 'opacity-45 hover:opacity-85 focus:opacity-100'
                    : 'opacity-100'
                }`}
                style={{ fontFamily: 'var(--font-reading)' }}
              />

              {projection.chapters.length === 0 ? (
                <div className="rounded-[var(--radius-md)] border border-dashed border-[var(--hairline-strong)] px-6 py-12 text-center text-ink-muted">
                  <p className="text-[14.5px]">当前白板还没有设为「正文」的卡片。</p>
                  <button
                    type="button"
                    className="mt-4 inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-seal)] px-3.5 py-1.5 text-[13px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)]"
                    onClick={() => createLeafOnDesk(desk.id, { flowRole: 'body', focus: false })}
                  >
                    <Plus size={14} />
                    新建第一节
                  </button>
                </div>
              ) : (
                projection.chapters.map((chapter) => {
                  const chapterHasActive = chapter.items.some(
                    (it) => it.placement.id === activePlacementId
                  );
                  return (
                    <section key={chapter.id} className="mb-10">
                      {chapter.title && (
                        <h2
                          className={`mb-5 border-b border-[var(--hairline)] pb-2 text-[20px] font-semibold tracking-tight text-ink-secondary transition-opacity duration-200 ${
                            focusMode && !chapterHasActive ? 'opacity-35' : 'opacity-100'
                          }`}
                          style={{ fontFamily: 'var(--font-reading)' }}
                        >
                          {chapter.title}
                        </h2>
                      )}

                      <div className="flex flex-col gap-6">
                        {chapter.items.map((item) => {
                          const isResonating = hoveredLeafId === item.leaf.id;
                          const isSource = sourceLeafIds.has(item.leaf.id);
                          const isDimmed =
                            focusMode &&
                            activePlacementId !== null &&
                            activePlacementId !== item.placement.id;
                          return (
                            <div
                              key={item.placement.id}
                              ref={(el) => {
                                if (el) bodyElMap.current.set(item.placement.id, el);
                                else bodyElMap.current.delete(item.placement.id);
                              }}
                              onPointerDown={() => setActivePlacementId(item.placement.id)}
                              onFocusCapture={() => setActivePlacementId(item.placement.id)}
                              className={`group/seg relative -mx-3 rounded-[var(--radius-sm)] px-3 py-1.5 transition-[background-color,opacity] duration-200 ${
                                isDimmed
                                  ? 'opacity-30 hover:opacity-75 focus-within:opacity-100'
                                  : 'opacity-100'
                              }`}
                              style={{
                                backgroundColor: isResonating ? 'var(--wash-subtle)' : 'transparent',
                                boxShadow: isResonating
                                  ? 'inset 2.5px 0 0 var(--accent-seal)'
                                  : 'inset 2.5px 0 0 transparent'
                              }}
                              onMouseEnter={() => setHoveredLeaf(item.leaf.id)}
                              onMouseLeave={() => {
                                if (useUiStore.getState().hoveredLeafId === item.leaf.id) {
                                  setHoveredLeaf(null);
                                }
                              }}
                            >
                              <div className="cure-no-print pointer-events-none absolute -top-3.5 right-1.5 z-10 flex items-center gap-0.5 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper/95 px-1 py-0.5 opacity-0 shadow-xs backdrop-blur-sm transition-opacity group-hover/seg:pointer-events-auto group-hover/seg:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100">
                                <button
                                  type="button"
                                  title="添加当前笔记专属过渡句（不改原卡片）"
                                  className="cure-wash rounded px-1.5 py-0.5 text-[12px] text-ink-muted"
                                  onClick={() =>
                                    setEditingBridgeId(
                                      editingBridgeId === item.placement.id ? null : item.placement.id
                                    )
                                  }
                                >
                                  过渡句
                                </button>
                                {item.leaf.kind === 'note' && (
                                  <button
                                    type="button"
                                    title={isSource ? '切回富文本' : 'Markdown 源码'}
                                    className="cure-wash rounded p-1 text-ink-muted"
                                    style={{ color: isSource ? 'var(--accent-seal)' : undefined }}
                                    onClick={() =>
                                      setSourceLeafIds((prev) => {
                                        const next = new Set(prev);
                                        if (next.has(item.leaf.id)) next.delete(item.leaf.id);
                                        else next.add(item.leaf.id);
                                        return next;
                                      })
                                    }
                                  >
                                    <Code2 size={12.5} />
                                  </button>
                                )}
                                <button
                                  type="button"
                                  title="查看反向链接与来源"
                                  className="cure-wash rounded p-1 text-ink-muted"
                                  onClick={() => setInspectorLeafId(item.leaf.id)}
                                >
                                  <Link2 size={12.5} />
                                </button>
                                <button
                                  type="button"
                                  title="在白板上定位此卡片"
                                  className="cure-wash rounded p-1 text-ink-muted"
                                  onClick={() => {
                                    if (useUiStore.getState().viewMode === 'manuscript') {
                                      setViewMode('split');
                                    }
                                    requestScrollToPlacement(item.placement.id);
                                  }}
                                >
                                  <Compass size={12.5} />
                                </button>
                              </div>

                              {(item.placement.bridgeNote || editingBridgeId === item.placement.id) && (
                                <input
                                  value={item.placement.bridgeNote}
                                  autoFocus={editingBridgeId === item.placement.id}
                                  placeholder="写一句仅属于当前笔记的过渡句…"
                                  onChange={(e) =>
                                    updatePlacement(item.placement.id, { bridgeNote: e.target.value })
                                  }
                                  onBlur={() => setEditingBridgeId(null)}
                                  className="mb-2 w-full border-l-2 border-[var(--hairline-strong)] bg-transparent pl-3 text-[13.5px] italic text-ink-muted placeholder:text-ink-faint focus-visible:shadow-none focus-visible:outline-none"
                                />
                              )}

                              {item.leaf.createdBy === 'ai' && (
                                <span className="mb-1 inline-flex items-center rounded bg-[var(--accent-indigo-soft)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--accent-indigo)]">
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
                                  onFocus={() => {
                                    setActivePlacementId(item.placement.id);
                                    setTypingFocus(true);
                                  }}
                                  onBlur={() => setTypingFocus(false)}
                                  onNavigatePrev={() => focusLeafByIndex(item.index - 1)}
                                  onNavigateNext={() => focusLeafByIndex(item.index + 1)}
                                  onSplitAtCursor={(before, after) => {
                                    splitPlacementAfter(item.placement.id, before, after);
                                  }}
                                />
                              )}

                              {item.leaf.kind !== 'asset' &&
                                item.leaf.sourceId &&
                                sources.get(item.leaf.sourceId) && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      openSource(item.leaf.sourceId!, {
                                        page: item.leaf.sourcePage ?? undefined,
                                        annotationId: item.leaf.sourceAnnotationId ?? undefined
                                      })
                                    }
                                    className="cure-no-print mt-1.5 inline-flex max-w-full items-center gap-1 rounded bg-[var(--accent-indigo-soft)] px-2 py-0.5 text-[12px] text-[var(--accent-indigo)] hover:underline"
                                  >
                                    <BookOpen size={11} className="shrink-0" />
                                    <span className="truncate">
                                      来源：{sources.get(item.leaf.sourceId)!.title}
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
                                      onActivate={() => setActivePlacementId(item.placement.id)}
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
                })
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

              {/* Quick append new Leaf at end of manuscript */}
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
                  <Plus size={14} />
                  续写新的一节
                </button>
              </div>
            </article>

            {/* Right-gutter Tufte-style Marginalia (visible when manuscript pane >= 960px) */}
            {allAsides.length > 0 && (
              <aside className="relative hidden w-[248px] shrink-0 @[960px]:block">
                <div
                  className={`mb-3 text-[12px] font-medium tracking-wider text-ink-muted uppercase transition-opacity ${
                    focusMode ? 'opacity-40' : 'opacity-100'
                  }`}
                >
                  旁注
                </div>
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
                      style={{ top: marginaliaTops.get(aside.placement.id) ?? 0 }}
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
              </aside>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
