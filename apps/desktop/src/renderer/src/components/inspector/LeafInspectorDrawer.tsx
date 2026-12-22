import { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  LayoutDashboard,
  Link2,
  Plus,
  X
} from 'lucide-react';
import { toast } from 'sonner';
import {
  LEAF_STATUS_LIST,
  buildBacklinksIndex,
  getMergedLeafTags,
  getSourceKindBadge,
  type LeafStatus
} from '@cure/core';
import { desktopApi } from '../../store/api';
import { useVaultStore } from '../../store/vaultStore';
import { useUiStore } from '../../store/uiStore';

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
  const placements = useVaultStore((s) => s.placements);
  const placementIdsByLeaf = useVaultStore((s) => s.placementIdsByLeaf);
  const sources = useVaultStore((s) => s.sources);
  const updateLeafMeta = useVaultStore((s) => s.updateLeafMeta);
  const createStandaloneLeaf = useVaultStore((s) => s.createStandaloneLeaf);
  const placeExistingLeafOnDesk = useVaultStore((s) => s.placeExistingLeafOnDesk);
  const ensureDeskLoaded = useVaultStore((s) => s.ensureDeskLoaded);
  const jumpToLeafLocation = useVaultStore((s) => s.jumpToLeafLocation);

  const [tagDraft, setTagDraft] = useState('');

  useEffect(() => {
    if (!leafId) return;
    let cancelled = false;
    void desktopApi
      .findLeafDesks(leafId)
      .then((deskIds) => {
        if (cancelled) return;
        for (const did of deskIds) void ensureDeskLoaded(did);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [leafId, ensureDeskLoaded]);

  const graph = useMemo(() => buildBacklinksIndex(leaves.values()), [leaves]);

  if (!leafId) return null;
  const leaf = leaves.get(leafId);
  if (!leaf) return null;

  const incoming = graph.incoming.get(leaf.id) ?? [];
  const outgoing = graph.outgoing.get(leaf.id) ?? [];
  const mergedTags = getMergedLeafTags(leaf);
  const appearances = [...(placementIdsByLeaf.get(leaf.id) ?? [])]
    .map((pid) => placements.get(pid))
    .filter((p): p is NonNullable<typeof p> => Boolean(p));
  const source = leaf.sourceId ? sources.get(leaf.sourceId) : undefined;

  const jumpToLeaf = (targetLeafId: string): void => {
    setInspectorLeafId(targetLeafId);
    void jumpToLeafLocation(targetLeafId);
  };

  return (
    <aside
      role="complementary"
      aria-label="反向链接与来源面板"
      className="cure-no-print absolute top-0 right-0 bottom-0 flex w-72 max-w-[85vw] shrink-0 flex-col border-l border-[var(--hairline)] bg-shell text-[12.5px] shadow-xl xl:static xl:z-auto xl:shadow-none"
      style={{ zIndex: 'var(--z-chrome)' }}
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--hairline)] px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <Link2 size={14} style={{ color: 'var(--accent-seal)' }} className="shrink-0" />
          <span className="truncate font-semibold text-ink">反向链接与来源</span>
        </div>
        <button
          type="button"
          aria-label="关闭反向链接面板"
          onClick={() => setInspectorLeafId(null)}
          className="cure-wash rounded p-1 text-ink-muted"
        >
          <X size={14} />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-3.5 py-3">
        <h2 className="text-[14.5px] leading-snug font-semibold text-ink">
          {leaf.title || '未命名卡片'}
        </h2>
        <p className="cure-tabular mt-0.5 text-[11px] text-ink-faint">
          更新于 {new Date(leaf.updatedAt).toLocaleString('zh-CN')}
        </p>

        {/* Source provenance */}
        {source && (
          <section className="mt-4">
            <h3 className="mb-1.5 text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
              文献来源
            </h3>
            <button
              type="button"
              onClick={() =>
                openSource(source.id, {
                  page: leaf.sourcePage ?? undefined,
                  annotationId: leaf.sourceAnnotationId ?? undefined
                })
              }
              className="cure-wash flex w-full items-center gap-2 rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-paper px-2.5 py-2 text-left"
            >
              <BookOpen size={14} style={{ color: 'var(--accent-indigo)' }} className="shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium text-ink">{source.title}</div>
                <div className="text-[11px] text-[var(--accent-indigo)]">
                  {source.kind === 'pdf' && leaf.sourcePage
                    ? `跳到第 ${leaf.sourcePage} 页原文 →`
                    : source.kind === 'web'
                      ? '跳到离线网页原文 →'
                      : `在书摘打开 ${getSourceKindBadge(source.kind, source.title)} 原文 →`}
                </div>
              </div>
            </button>
          </section>
        )}

        {/* Status & tags */}
        <section className="mt-4 border-t border-[var(--hairline)] pt-3.5">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
              状态与标签
            </span>
            <select
              aria-label="卡片状态"
              value={leaf.status}
              onChange={(e) => updateLeafMeta(leaf.id, { status: e.target.value as LeafStatus })}
              className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-1.5 py-0.5 text-[11.5px] text-ink"
            >
              {LEAF_STATUS_LIST.map((st) => (
                <option key={st.id} value={st.id}>
                  {st.label}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {mergedTags.map((t) => (
              <span
                key={t}
                className="inline-flex items-center gap-0.5 rounded-full bg-sunken px-2 py-0.5 text-[11px] text-ink-secondary"
              >
                #{t}
                {leaf.tags.includes(t) && (
                  <button
                    type="button"
                    aria-label={`移除标签 ${t}`}
                    onClick={() => updateLeafMeta(leaf.id, { tags: leaf.tags.filter((x) => x !== t) })}
                    className="text-ink-faint hover:text-ink"
                  >
                    <X size={10} />
                  </button>
                )}
              </span>
            ))}
            <input
              value={tagDraft}
              onChange={(e) => setTagDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && tagDraft.trim()) {
                  updateLeafMeta(leaf.id, { tags: [...leaf.tags, tagDraft.trim()] });
                  setTagDraft('');
                }
              }}
              placeholder="+ 回车加标签"
              className="w-24 rounded-full border border-dashed border-[var(--hairline-strong)] bg-transparent px-2 py-0.5 text-[11px] text-ink placeholder:text-ink-faint"
            />
          </div>
        </section>

        {/* Appearances across desks */}
        <section className="mt-4 border-t border-[var(--hairline)] pt-3.5">
          <div className="mb-1.5 flex items-center justify-between">
            <h3 className="text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
              出现位置（{appearances.length}）
            </h3>
            {activeDeskId && (
              <button
                type="button"
                onClick={() => {
                  placeExistingLeafOnDesk(activeDeskId, leaf.id, 140, 140);
                  toast.success('已放入当前白板');
                }}
                className="cure-wash inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-ink-muted hover:text-ink"
              >
                <Plus size={11} />
                放入当前白板
              </button>
            )}
          </div>
          {appearances.length === 0 ? (
            <p className="text-[11.5px] text-ink-faint">尚未放入任何白板。</p>
          ) : (
            <div className="flex flex-col gap-1">
              {appearances.map((p) => {
                const desk = desks.get(p.deskId);
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      openDesk(p.deskId);
                      selectSinglePlacement(p.id);
                      requestScrollToPlacement(p.id);
                    }}
                    className="cure-wash flex items-center justify-between gap-2 rounded-[var(--radius-xs)] px-2 py-1.5 text-left"
                  >
                    <span className="flex min-w-0 items-center gap-1.5 text-ink-secondary">
                      <LayoutDashboard size={12.5} className="shrink-0 text-ink-muted" />
                      <span className="truncate">{desk?.title ?? '未命名白板'}</span>
                    </span>
                    <span className="shrink-0 rounded bg-sunken px-1.5 py-0.5 text-[10.5px] text-ink-muted">
                      {ROLE_LABELS[p.flowRole]}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* Incoming backlinks */}
        <section className="mt-4 border-t border-[var(--hairline)] pt-3.5">
          <h3 className="mb-1.5 flex items-center gap-1 text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
            <ArrowLeft size={11} />
            反向链接（{incoming.length}）
          </h3>
          {incoming.length === 0 ? (
            <p className="text-[11.5px] text-ink-faint">暂无其他卡片通过 [[{leaf.title}]] 引用此卡片。</p>
          ) : (
            <div className="flex flex-col gap-1.5">
              {incoming.map((b, idx) => (
                <button
                  key={`${b.sourceLeafId}-${idx}`}
                  type="button"
                  onClick={() => jumpToLeaf(b.sourceLeafId)}
                  className="cure-wash rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-paper/75 px-2.5 py-2 text-left"
                >
                  <div className="truncate font-medium text-ink">{b.sourceTitle}</div>
                  <p className="mt-0.5 line-clamp-2 text-[11.5px] text-ink-muted">{b.snippet}</p>
                </button>
              ))}
            </div>
          )}
        </section>

        {/* Outgoing wiki-links */}
        <section className="mt-4 border-t border-[var(--hairline)] pt-3.5">
          <h3 className="mb-1.5 flex items-center gap-1 text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
            <ArrowRight size={11} />
            正向链接（{outgoing.length}）
          </h3>
          {outgoing.length === 0 ? (
            <p className="text-[11.5px] text-ink-faint">在正文输入 [[卡片标题]] 即可建立双向链接。</p>
          ) : (
            <div className="flex flex-col gap-1">
              {outgoing.map((o) =>
                o.resolvedLeafId ? (
                  <button
                    key={o.target}
                    type="button"
                    onClick={() => jumpToLeaf(o.resolvedLeafId!)}
                    className="cure-wash flex items-center justify-between gap-2 rounded-[var(--radius-xs)] px-2 py-1 text-left text-[var(--accent-indigo)]"
                  >
                    <span className="truncate">[[{o.alias ?? o.target}]]</span>
                    <ArrowRight size={11} className="shrink-0" />
                  </button>
                ) : (
                  <button
                    key={o.target}
                    type="button"
                    onClick={() => {
                      const created = createStandaloneLeaf({ title: o.target });
                      toast.success(`已创建卡片「${created.title}」`);
                    }}
                    className="cure-wash flex items-center justify-between gap-2 rounded-[var(--radius-xs)] border border-dashed border-[var(--hairline-strong)] px-2 py-1 text-left text-ink-muted"
                  >
                    <span className="truncate">[[{o.target}]]</span>
                    <span className="shrink-0 text-[10.5px] text-[var(--accent-seal)]">+ 创建</span>
                  </button>
                )
              )}
            </div>
          )}
        </section>
      </div>
    </aside>
  );
}
