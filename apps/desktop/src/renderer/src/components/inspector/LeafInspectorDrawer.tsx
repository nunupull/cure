import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft, ArrowRight, BookOpen, Check, Edit3, GripVertical,
  LayoutDashboard, Link2, Loader2, Plus, Sparkles, X
} from 'lucide-react';
import { toast } from 'sonner';
import {
  LEAF_STATUS_LIST, buildBacklinksIndex, computeSmartPlacementPosition,
  extractSubDeskTargetId, extractTitleFromMarkdown, findUnlinkedMentions,
  getLeafDeskAppearances, getMergedLeafTags, getSourceKindBadge,
  linkUnlinkedMentionInMarkdown, markdownToPlainText,
  type LeafStatus, type Placement, type UnlinkedMentionEntry
} from '@cure/core';
import { desktopApi } from '../../store/api';
import { useVaultStore } from '../../store/vaultStore';
import { useUiStore } from '../../store/uiStore';
import {
  embedExistingSubDeskPortal, ensureAllNonBenchDesksLoaded, getActiveDeskViewportAnchor
} from '../desk/subDeskActions';
import { CURE_DRAG_LEAF_MIME } from '../desk/useDeskMediaDrop';
import { syncWikilinkIntoYDocIfPresent } from '../ledger/wikilinkYjsSync';
import { LeafHistoryPanel } from './LeafHistoryPanel';

const LazyCureEditor = lazy(() =>
  import('../../editor/CureEditor').then((m) => ({ default: m.CureEditor }))
);

const ROLE_LABELS = { body: '正文', aside: '旁注', excluded: '不入笔记' } as const;

export function LeafInspectorDrawer() {
  const leafId = useUiStore((s) => s.inspectorLeafId);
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
    if (!leafId) return;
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

  const graph = useMemo(() => buildBacklinksIndex(leaves.values()), [leaves]);
  const leaf = leafId ? leaves.get(leafId) : undefined;

  const appearances = useMemo(
    () => (leafId ? getLeafDeskAppearances({ leafId, placements: placements.values(), desksById: desks, foliosById: folios }) : []),
    [leafId, placements, desks, folios]
  );

  const unlinkedMentions = useMemo(
    () => (leaf ? findUnlinkedMentions(leaf, leaves.values()) : []),
    [leaf, leaves]
  );

  if (!leafId || !leaf) return null;

  const incoming = graph.incoming.get(leaf.id) ?? [];
  const incomingTransclusions = graph.incomingTransclusions.get(leaf.id) ?? [];
  const outgoing = graph.outgoing.get(leaf.id) ?? [];
  const mergedTags = getMergedLeafTags(leaf);
  const source = leaf.sourceId ? sources.get(leaf.sourceId) : undefined;
  const activeDesk = activeDeskId ? desks.get(activeDeskId) : undefined;
  const canEditProse = leaf.kind === 'note' && !extractSubDeskTargetId(leaf);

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
    const portalTargetDeskId = extractSubDeskTargetId(leaf);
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
          <Link2 size={14} style={{ color: 'var(--accent-seal)' }} className="shrink-0" />
          <span className="truncate font-semibold text-ink">卡片详情与反向链接</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {canEditProse && (
            <button
              type="button"
              aria-pressed={editingBody}
              onClick={() => setEditingBody((v) => !v)}
              className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2 py-0.5 text-[12px] font-medium text-ink"
              style={{
                backgroundColor: editingBody ? 'var(--accent-seal-soft)' : undefined,
                color: editingBody ? 'var(--accent-seal)' : undefined
              }}
            >
              {editingBody ? <Check size={11.5} /> : <Edit3 size={11.5} />}
              <span>{editingBody ? '完成' : '编辑'}</span>
            </button>
          )}
          <button
            type="button"
            aria-label="关闭卡片详情面板"
            onClick={() => setInspectorLeafId(null)}
            className="cure-wash rounded p-1 text-ink-secondary"
          >
            <X size={14} />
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
          className="flex items-start gap-1.5 rounded-[var(--radius-sm)] border border-transparent px-1 py-0.5 hover:border-[var(--hairline)]"
        >
          <GripVertical size={14} className="mt-1 shrink-0 cursor-grab text-ink-secondary active:cursor-grabbing" />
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
          <section className="mt-3 rounded-[var(--radius-sm)] border border-[var(--hairline-strong)] bg-paper p-2.5 shadow-sm">
            <Suspense
              fallback={
                <div className="flex items-center justify-center gap-1.5 py-6 text-[12px] text-ink-secondary">
                  <Loader2 size={13} className="animate-spin" />正在加载编辑器…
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
              className="cure-wash flex w-full items-center gap-2 rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-paper px-2.5 py-2 text-left"
            >
              <BookOpen size={14} style={{ color: 'var(--accent-indigo)' }} className="shrink-0" />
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
            <select
              aria-label="卡片状态"
              value={leaf.status}
              onChange={(e) => updateLeafMeta(leaf.id, { status: e.target.value as LeafStatus })}
              className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-1.5 py-0.5 text-[12px] text-ink"
            >
              {LEAF_STATUS_LIST.map((st) => <option key={st.id} value={st.id}>{st.label}</option>)}
            </select>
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
                    <X size={10} />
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
                className="cure-wash inline-flex items-center gap-0.5 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2 py-0.5 text-[12px] font-medium text-ink hover:border-[var(--accent-seal)] hover:text-[var(--accent-seal)]"
              >
                <Plus size={11.5} /><span>放入当前白板</span>
              </button>
            )}
          </div>
          {appearances.length === 0 ? (
            <div className="flex items-center justify-between gap-2 rounded-[var(--radius-xs)] bg-sunken/60 px-2.5 py-2 text-[12px] text-ink-secondary">
              <span>当前未入板</span>
              {canEditProse && !editingBody && (
                <button
                  type="button"
                  onClick={() => setEditingBody(true)}
                  className="inline-flex items-center gap-1 font-medium text-[var(--accent-seal)] hover:underline"
                >
                  <Edit3 size={11.5} />直接编辑正文
                </button>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              {appearances.map((app) => (
                <button
                  key={app.placementId} type="button"
                  onClick={() => { openDesk(app.deskId); selectSinglePlacement(app.placementId); requestScrollToPlacement(app.placementId); }}
                  className="cure-wash flex items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-paper/80 px-2.5 py-1.5 text-left"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-ink">
                      <LayoutDashboard size={12.5} className="shrink-0 text-[var(--accent-indigo)]" />
                      <span className="truncate font-medium">{app.deskTitle}</span>
                    </div>
                    <div className="cure-tabular mt-0.5 truncate text-[12px] text-ink-secondary">
                      {app.folioTitle ? `${app.folioTitle} · ` : ''}({app.x}, {app.y})
                    </div>
                  </div>
                  <span className="shrink-0 rounded bg-sunken px-1.5 py-0.5 text-[12px] text-ink-secondary">
                    {ROLE_LABELS[app.flowRole]}
                  </span>
                </button>
              ))}
            </div>
          )}
        </section>

        {incomingTransclusions.length > 0 && (
          <section className="mt-4 border-t border-[var(--hairline)] pt-3.5">
            <h3 className="cure-tabular mb-1.5 flex items-center gap-1 text-[12px] font-semibold tracking-wider text-ink-secondary uppercase">
              <Link2 size={11} />嵌入引用（{incomingTransclusions.length}）
            </h3>
            <div className="flex flex-col gap-1.5">
              {incomingTransclusions.map((tr, idx) => (
                <button
                  key={`tr-${tr.sourceLeafId}-${idx}`} type="button" onClick={() => jumpToLeaf(tr.sourceLeafId)}
                  className="cure-wash rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-paper/75 px-2.5 py-2 text-left"
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="truncate font-medium text-ink">{tr.sourceTitle}</span>
                    {tr.section && (
                      <span className="shrink-0 rounded bg-[var(--accent-seal-soft)] px-1.5 py-0.2 text-[12px] text-[var(--accent-seal)]">#{tr.section}</span>
                    )}
                  </div>
                  <p className="mt-0.5 line-clamp-2 text-[12px] text-ink-secondary">{tr.snippet}</p>
                </button>
              ))}
            </div>
          </section>
        )}

        <section className="mt-4 border-t border-[var(--hairline)] pt-3.5">
          <h3 className="cure-tabular mb-1.5 flex items-center gap-1 text-[12px] font-semibold tracking-wider text-ink-secondary uppercase">
            <ArrowLeft size={11} />反向链接（{incoming.length}）
          </h3>
          {incoming.length === 0 ? (
            <p className="text-[12px] text-ink-secondary">暂无其他卡片通过 [[{leaf.title}]] 引用此卡片。</p>
          ) : (
            <div className="flex flex-col gap-1.5">
              {incoming.map((b, idx) => (
                <button
                  key={`${b.sourceLeafId}-${idx}`} type="button" onClick={() => jumpToLeaf(b.sourceLeafId)}
                  className="cure-wash rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-paper/75 px-2.5 py-2 text-left"
                >
                  <div className="truncate font-medium text-ink">{b.sourceTitle}</div>
                  <p className="mt-0.5 line-clamp-2 text-[12px] text-ink-secondary">{b.snippet}</p>
                </button>
              ))}
            </div>
          )}
        </section>

        <section className="mt-4 border-t border-[var(--hairline)] pt-3.5">
          <h3 className="cure-tabular mb-1.5 flex items-center gap-1 text-[12px] font-semibold tracking-wider text-ink-secondary uppercase">
            <Sparkles size={11} />潜在提及（{unlinkedMentions.length}）
          </h3>
          {unlinkedMentions.length === 0 ? (
            <p className="text-[12px] text-ink-secondary">暂无未关联双链的同名提及。</p>
          ) : (
            <div className="flex flex-col gap-1.5">
              {unlinkedMentions.map((m) => (
                <div key={m.sourceLeafId} className="rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-paper/75 px-2.5 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <button
                      type="button" onClick={() => jumpToLeaf(m.sourceLeafId)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left font-medium text-ink hover:text-[var(--accent-indigo)]"
                    >
                      <span className="truncate">{m.sourceTitle}</span>
                      <span className="cure-tabular shrink-0 rounded bg-sunken px-1.5 py-0.5 text-[12px] text-ink-secondary">
                        {m.occurrenceCount} 处
                      </span>
                    </button>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button" title={`将首处提及转为 [[${leaf.title.trim()}]] 双链`}
                        onClick={() => void handleLinkMention(m, false)}
                        className="cure-wash inline-flex items-center gap-0.5 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-1.5 py-0.5 text-[12px] font-medium text-[var(--accent-seal)]"
                      >
                        <Link2 size={11} /><span>关联</span>
                      </button>
                      {m.occurrenceCount > 1 && (
                        <button
                          type="button" title={`将全部 ${m.occurrenceCount} 处提及转为 [[${leaf.title.trim()}]] 双链`}
                          onClick={() => void handleLinkMention(m, true)}
                          className="cure-wash rounded-[var(--radius-xs)] bg-[var(--accent-seal-soft)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--accent-seal)]"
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
          )}
        </section>

        <section className="mt-4 border-t border-[var(--hairline)] pt-3.5">
          <h3 className="cure-tabular mb-1.5 flex items-center gap-1 text-[12px] font-semibold tracking-wider text-ink-secondary uppercase">
            <ArrowRight size={11} />正向链接（{outgoing.length}）
          </h3>
          {outgoing.length === 0 ? (
            <p className="text-[12px] text-ink-secondary">在正文输入 [[卡片标题]] 即可建立双向链接。</p>
          ) : (
            <div className="flex flex-col gap-1">
              {outgoing.map((o) =>
                o.resolvedLeafId ? (
                  <button
                    key={o.target} type="button" onClick={() => jumpToLeaf(o.resolvedLeafId!)}
                    className="cure-wash flex items-center justify-between gap-2 rounded-[var(--radius-xs)] px-2 py-1 text-left text-[var(--accent-indigo)]"
                  >
                    <span className="truncate">[[{o.alias ?? o.target}]]</span>
                    <ArrowRight size={11} className="shrink-0" />
                  </button>
                ) : (
                  <button
                    key={o.target} type="button"
                    onClick={() => { const created = createStandaloneLeaf({ title: o.target }); toast.success(`已创建卡片「${created.title}」`); }}
                    className="cure-wash flex items-center justify-between gap-2 rounded-[var(--radius-xs)] border border-dashed border-[var(--hairline-strong)] px-2 py-1 text-left text-ink-secondary"
                  >
                    <span className="truncate">[[{o.target}]]</span>
                    <span className="shrink-0 text-[12px] text-[var(--accent-seal)]">+ 创建</span>
                  </button>
                )
              )}
            </div>
          )}
        </section>

        <LeafHistoryPanel leaf={leaf} />
      </div>
    </aside>
  );
}
