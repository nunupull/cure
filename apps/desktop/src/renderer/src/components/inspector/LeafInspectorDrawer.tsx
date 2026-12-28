import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen, Check, Edit3, GripVertical,
  LayoutDashboard, Link2, Loader2, Plus, X
} from 'lucide-react';
import { toast } from 'sonner';
import {
  LEAF_STATUS_LIST, computeSmartPlacementPosition,
  extractTitleFromMarkdown, getLeafDeskAppearances, getSourceKindBadge,
  linkUnlinkedMentionInMarkdown, markdownToPlainText,
  type LeafStatus, type Placement, type UnlinkedMentionEntry
} from '@cure/core';
import { desktopApi } from '../../store/api';
import { useUiStore } from '../../store/uiStore';
import { getSyncedVaultRelationIndex } from '../../store/vault/vaultRuntime';
import { useVaultStore } from '../../store/vaultStore';
import {
  embedExistingSubDeskPortal, ensureAllNonBenchDesksLoaded, getActiveDeskViewportAnchor
} from '../desk/subDeskActions';
import { CURE_DRAG_LEAF_MIME } from '../desk/useDeskMediaDrop';
import { syncWikilinkIntoYDocIfPresent } from '../ledger/wikilinkYjsSync';
import { SectorStateRing } from '../ui/SectorStateRing';
import { LeafHistoryPanel } from './LeafHistoryPanel';
import { LeafInspectorRelations } from './LeafInspectorRelations';

const LazyCureEditor = lazy(() =>
  import('../../editor/CureEditor').then((m) => ({ default: m.CureEditor }))
);

const ROLE_LABELS = { body: '正文', aside: '旁注', excluded: '不入笔记' } as const;

export function LeafInspectorDrawer() {
  const leafId = useUiStore((s) => s.inspectorLeafId);
  if (!leafId) return null;
  return <OpenLeafInspectorDrawer leafId={leafId} />;
}

function OpenLeafInspectorDrawer({ leafId }: { leafId: string }) {
  const setInspectorLeafId = useUiStore((s) => s.setInspectorLeafId);
  const activeDeskId = useUiStore((s) => s.activeDeskId);
  const openDesk = useUiStore((s) => s.openDesk);
  const selectSinglePlacement = useUiStore((s) => s.selectSinglePlacement);
  const requestScrollToPlacement = useUiStore((s) => s.requestScrollToPlacement);
  const openSource = useUiStore((s) => s.openSource);

  const leaves = useVaultStore((s) => s.leaves);
  const desks = useVaultStore((s) => s.desks);
  const folios = useVaultStore((s) => s.folios);
  const placements = useVaultStore((s) => s.placements);
  const placementIdsByDesk = useVaultStore((s) => s.placementIdsByDesk);
  const placementIdsByLeaf = useVaultStore((s) => s.placementIdsByLeaf);
  const sources = useVaultStore((s) => s.sources);
  const updateLeafMeta = useVaultStore((s) => s.updateLeafMeta);
  const updateLeafContentCache = useVaultStore((s) => s.updateLeafContentCache);
  const createStandaloneLeaf = useVaultStore((s) => s.createStandaloneLeaf);
  const placeExistingLeafOnDesk = useVaultStore((s) => s.placeExistingLeafOnDesk);
  const ensureDeskLoaded = useVaultStore((s) => s.ensureDeskLoaded);
  const jumpToLeafLocation = useVaultStore((s) => s.jumpToLeafLocation);

  const [tagDraft, setTagDraft] = useState('');
  const [editingBody, setEditingBody] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const titleCanceledRef = useRef(false);

  useEffect(() => {
    setEditingTitle(false);
    setEditingBody(false);
    let cancelled = false;
    void ensureAllNonBenchDesksLoaded();
    void desktopApi
      .findLeafDesks(leafId)
      .then((deskIds) => {
        if (cancelled) return;
        for (const did of deskIds) void ensureDeskLoaded(did);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [leafId, ensureDeskLoaded]);

  const leaf = leaves.get(leafId);
  const relationData = useMemo(() => {
    const rel = getSyncedVaultRelationIndex(leaves);
    return {
      backlinks: rel.getBacklinks(leafId),
      unlinkedMentions: leaf ? rel.findUnlinkedMentions(leaf) : [],
      mergedTags: leaf ? rel.getLeafTags(leaf) : [],
      portalTargetDeskId: leaf ? rel.getSubDeskTargetId(leaf) : null
    };
  }, [leaf, leafId, leaves]);

  const leafPlacementsSet = placementIdsByLeaf.get(leafId);
  const appearances = useMemo(() => {
    if (!leafPlacementsSet || leafPlacementsSet.size === 0) return [];
    const subset: Placement[] = [];
    for (const pid of leafPlacementsSet) {
      const p = placements.get(pid);
      if (p) subset.push(p);
    }
    return getLeafDeskAppearances({ leafId, placements: subset, desksById: desks, foliosById: folios });
  }, [leafId, leafPlacementsSet, placements, desks, folios]);

  if (!leaf) return null;

  const { incoming, incomingTransclusions, outgoing } = relationData.backlinks;
  const { unlinkedMentions, mergedTags, portalTargetDeskId } = relationData;
  const source = leaf.sourceId ? sources.get(leaf.sourceId) : undefined;
  const activeDesk = activeDeskId ? desks.get(activeDeskId) : undefined;
  const canEditProse = leaf.kind === 'note' && !portalTargetDeskId;

  const jumpToLeaf = (targetLeafId: string): void => {
    setInspectorLeafId(targetLeafId);
    void jumpToLeafLocation(targetLeafId);
  };

  const commitTitleEdit = (): void => {
    if (titleCanceledRef.current) { titleCanceledRef.current = false; setEditingTitle(false); return; }
    const clean = titleDraft.trim();
    if (clean && clean !== leaf.title) updateLeafMeta(leaf.id, { title: clean });
    setEditingTitle(false);
  };

  const handlePlaceOnCurrentDesk = (): void => {
    if (!activeDeskId) return;
    if (portalTargetDeskId) {
      void embedExistingSubDeskPortal({ hostDeskId: activeDeskId, targetDeskId: portalTargetDeskId }).then((placed) => {
        if (placed) { openDesk(activeDeskId); selectSinglePlacement(placed.id); requestScrollToPlacement(placed.id); }
      });
      return;
    }
    const existingOnActive: Placement[] = [];
    for (const pid of placementIdsByDesk.get(activeDeskId) ?? []) {
      const p = placements.get(pid);
      if (p) existingOnActive.push(p);
    }
    const anchor = getActiveDeskViewportAnchor(activeDeskId);
    const pos = computeSmartPlacementPosition({ existingPlacements: existingOnActive, anchorX: anchor.x, anchorY: anchor.y });
    const placed = placeExistingLeafOnDesk(activeDeskId, leaf.id, pos.x, pos.y);
    if (placed) {
      openDesk(activeDeskId); selectSinglePlacement(placed.id); requestScrollToPlacement(placed.id);
      toast.success(`已放入白板「${activeDesk?.title ?? '当前白板'}」`);
    }
  };

  const handleLinkMention = async (mention: UnlinkedMentionEntry, allOccurrences = false): Promise<void> => {
    const sourceLeaf = useVaultStore.getState().leaves.get(mention.sourceLeafId);
    if (!sourceLeaf) return;
    const { contentMd: nextMd, replacedCount } = linkUnlinkedMentionInMarkdown(
      sourceLeaf.contentMd, leaf.title, { allOccurrences }
    );
    if (replacedCount === 0) return;

    const nextPlain = markdownToPlainText(nextMd);
    const nextTitle = sourceLeaf.title || extractTitleFromMarkdown(nextMd);
    let yjsSnapshot: string | null = null;
    for (let i = 0; i < replacedCount; i++) {
      const snap = await syncWikilinkIntoYDocIfPresent(sourceLeaf.id, mention.matchedText, leaf.title).catch(() => null);
      if (snap) yjsSnapshot = snap;
      else break;
    }
    updateLeafMeta(sourceLeaf.id, { contentMd: nextMd, plainText: nextPlain });
    if (yjsSnapshot) updateLeafContentCache(sourceLeaf.id, nextMd, nextPlain, nextTitle, yjsSnapshot);
    toast.success(`已在「${sourceLeaf.title || '未命名卡片'}」关联 ${replacedCount} 处 [[${leaf.title.trim()}]]`);
  };

  return (
    <aside
      role="complementary"
      aria-label="卡片详情与所在白板面板"
      className={`cure-no-print absolute top-0 right-0 bottom-0 flex max-w-[90vw] shrink-0 flex-col border-l border-[var(--hairline)] bg-shell text-[12.5px] shadow-xl xl:static xl:z-auto xl:shadow-none ${
        editingBody ? 'w-88 xl:w-96' : 'w-76'
      }`}
      style={{ zIndex: 'var(--z-chrome)' }}
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--hairline)] px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <Link2 size={14} strokeWidth={1.65} style={{ color: 'var(--accent-seal)' }} className="shrink-0" />
          <span className="truncate font-semibold text-ink">卡片详情与反向链接</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {canEditProse && (
            <button
              type="button"
              aria-pressed={editingBody}
              onClick={() => setEditingBody((v) => !v)}
              className="cure-wash inline-flex items-center gap-1 rounded-[4px] border border-[var(--hairline-strong)] bg-paper px-2 py-0.5 text-[12px] font-medium text-ink"
              style={{
                backgroundColor: editingBody ? 'var(--accent-seal-soft)' : undefined,
                color: editingBody ? 'var(--accent-seal)' : undefined
              }}
            >
              {editingBody ? <Check size={11.5} strokeWidth={1.65} /> : <Edit3 size={11.5} strokeWidth={1.65} />}
              <span>{editingBody ? '完成' : '编辑'}</span>
            </button>
          )}
          <button
            type="button"
            aria-label="关闭卡片详情面板"
            onClick={() => setInspectorLeafId(null)}
            className="cure-wash rounded-[4px] p-1 text-ink-secondary"
          >
            <X size={14} strokeWidth={1.65} />
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-3.5 py-3">
        <div
          draggable={!editingTitle}
          title="可拖拽此卡片直接放入左侧白板，双击标题可重命名"
          onDragStart={(e) => {
            e.dataTransfer.setData(CURE_DRAG_LEAF_MIME, leaf.id);
            e.dataTransfer.setData('text/plain', leaf.title || '未命名卡片');
            e.dataTransfer.effectAllowed = 'copy';
          }}
          className="flex items-start gap-1.5 rounded-[8px] border border-transparent px-1 py-0.5 hover:border-[var(--hairline)]"
        >
          <GripVertical size={14} strokeWidth={1.65} className="mt-1 shrink-0 cursor-grab text-ink-secondary active:cursor-grabbing" />
          <div className="min-w-0 flex-1">
            {editingTitle ? (
              <input
                autoFocus
                aria-label="编辑卡片标题"
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') { e.preventDefault(); titleCanceledRef.current = true; setEditingTitle(false); }
                  else if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); commitTitleEdit(); }
                }}
                onBlur={commitTitleEdit}
                className="w-full rounded-[var(--radius-xs)] border border-[var(--accent-seal)] bg-paper px-2 py-0.5 text-[14px] font-semibold text-ink"
              />
            ) : (
              <button
                type="button"
                title="点击编辑卡片标题"
                onClick={() => { titleCanceledRef.current = false; setTitleDraft(leaf.title); setEditingTitle(true); }}
                className="w-full text-left text-[14.5px] leading-snug font-semibold text-ink hover:text-[var(--accent-seal)]"
              >
                {leaf.title || '未命名卡片'}
              </button>
            )}
            <p className="cure-tabular mt-0.5 text-[12px] text-ink-secondary">
              更新于 {new Date(leaf.updatedAt).toLocaleString('zh-CN')}
            </p>
          </div>
        </div>

        {canEditProse && editingBody && (
          <section className="mt-3 rounded-[8px] border border-[var(--hairline-strong)] bg-paper p-2.5 shadow-sm">
            <Suspense
              fallback={
                <div className="flex items-center justify-center gap-1.5 py-6 text-[12px] text-ink-secondary">
                  <Loader2 size={13} strokeWidth={1.65} className="animate-spin" />正在加载编辑器…
                </div>
              }
            >
              <LazyCureEditor key={leaf.id} leafId={leaf.id} variant="card" autoFocus />
            </Suspense>
          </section>
        )}

        {source && (
          <section className="mt-4">
            <h3 className="mb-1.5 text-[12px] font-semibold tracking-wider text-ink-secondary uppercase">文献来源</h3>
            <button
              type="button"
              onClick={() => openSource(source.id, { page: leaf.sourcePage ?? undefined, annotationId: leaf.sourceAnnotationId ?? undefined })}
              className="cure-wash flex w-full items-center gap-2 rounded-[8px] border border-[var(--hairline)] bg-paper px-2.5 py-2 text-left"
            >
              <BookOpen size={14} strokeWidth={1.65} style={{ color: 'var(--accent-indigo)' }} className="shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium text-ink">{source.title}</div>
                <div className="text-[12px] text-[var(--accent-indigo)]">
                  {source.kind === 'pdf' && leaf.sourcePage
                    ? `跳到第 ${leaf.sourcePage} 页原文 →`
                    : source.kind === 'web' ? '跳到离线网页原文 →' : `在书摘打开 ${getSourceKindBadge(source.kind, source.title)} 原文 →`}
                </div>
              </div>
            </button>
          </section>
        )}

        <section className="mt-4 border-t border-[var(--hairline)] pt-3.5">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[12px] font-semibold tracking-wider text-ink-secondary uppercase">状态与标签</span>
            <div className="inline-flex items-center gap-1.5">
              <SectorStateRing status={leaf.status} />
              <select
                aria-label="卡片状态"
                value={leaf.status}
                onChange={(e) => updateLeafMeta(leaf.id, { status: e.target.value as LeafStatus })}
                className="rounded-[4px] border border-[var(--hairline)] bg-paper px-1.5 py-0.5 text-[12px] text-ink"
              >
                {LEAF_STATUS_LIST.map((st) => <option key={st.id} value={st.id}>{st.label}</option>)}
              </select>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {mergedTags.map((t) => (
              <span key={t} className="inline-flex items-center gap-0.5 rounded-full bg-sunken px-2 py-0.5 text-[12px] text-ink-secondary">
                #{t}
                {leaf.tags.includes(t) && (
                  <button
                    type="button" aria-label={`移除标签 ${t}`}
                    onClick={() => updateLeafMeta(leaf.id, { tags: leaf.tags.filter((x) => x !== t) })}
                    className="text-ink-secondary hover:text-ink"
                  >
                    <X size={10} strokeWidth={1.65} />
                  </button>
                )}
              </span>
            ))}
            <input
              value={tagDraft} onChange={(e) => setTagDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && tagDraft.trim()) {
                  updateLeafMeta(leaf.id, { tags: [...leaf.tags, tagDraft.trim()] });
                  setTagDraft('');
                }
              }}
              placeholder="+ 回车加标签"
              className="w-24 rounded-full border border-dashed border-[var(--hairline-strong)] bg-transparent px-2 py-0.5 text-[12px] text-ink placeholder:text-ink-muted"
            />
          </div>
        </section>

        <section className="mt-4 border-t border-[var(--hairline)] pt-3.5">
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="cure-tabular text-[12px] font-semibold tracking-wider text-ink-secondary uppercase">
              所在白板（{appearances.length}）
            </h3>
            {activeDeskId && (
              <button
                type="button"
                title={`将此卡片放入「${activeDesk?.title ?? '当前白板'}」（共用同一卡片源，实时同步）`}
                onClick={handlePlaceOnCurrentDesk}
                className="cure-wash inline-flex items-center gap-0.5 rounded-[4px] border border-[var(--hairline-strong)] bg-paper px-2 py-0.5 text-[12px] font-medium text-ink hover:border-[var(--accent-seal)] hover:text-[var(--accent-seal)]"
              >
                <Plus size={11.5} strokeWidth={1.65} /><span>放入当前白板</span>
              </button>
            )}
          </div>
          {appearances.length === 0 ? (
            <div className="flex items-center justify-between gap-2 rounded-[4px] bg-sunken/60 px-2.5 py-2 text-[12px] text-ink-secondary">
              <span>当前未入板</span>
              {canEditProse && !editingBody && (
                <button
                  type="button"
                  onClick={() => setEditingBody(true)}
                  className="inline-flex items-center gap-1 font-medium text-[var(--accent-seal)] hover:underline"
                >
                  <Edit3 size={11.5} strokeWidth={1.65} />直接编辑正文
                </button>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              {appearances.map((app) => (
                <button
                  key={app.placementId} type="button"
                  onClick={() => { openDesk(app.deskId); selectSinglePlacement(app.placementId); requestScrollToPlacement(app.placementId); }}
                  className="cure-wash flex items-center justify-between gap-2 rounded-[8px] border border-[var(--hairline)] bg-paper/80 px-2.5 py-1.5 text-left"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-ink">
                      <LayoutDashboard size={12.5} strokeWidth={1.65} className="shrink-0 text-[var(--accent-indigo)]" />
                      <span className="truncate font-medium">{app.deskTitle}</span>
                    </div>
                    <div className="cure-tabular mt-0.5 truncate text-[12px] text-ink-secondary">
                      {app.folioTitle ? `${app.folioTitle} · ` : ''}({app.x}, {app.y})
                    </div>
                  </div>
                  <span className="shrink-0 rounded-[4px] bg-sunken px-1.5 py-0.5 text-[12px] text-ink-secondary">
                    {ROLE_LABELS[app.flowRole]}
                  </span>
                </button>
              ))}
            </div>
          )}
        </section>

        <LeafInspectorRelations
          leaf={leaf}
          incomingTransclusions={incomingTransclusions}
          incoming={incoming}
          unlinkedMentions={unlinkedMentions}
          outgoing={outgoing}
          onJumpToLeaf={jumpToLeaf}
          onLinkMention={handleLinkMention}
          onCreateStandaloneTarget={(title) => createStandaloneLeaf({ title })}
        />

        <LeafHistoryPanel leaf={leaf} />
      </div>
    </aside>
  );
}
