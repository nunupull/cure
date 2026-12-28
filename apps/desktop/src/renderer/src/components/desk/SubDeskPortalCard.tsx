import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, Layers } from 'lucide-react';
import {
  buildSubDeskPortalMarkdown,
  buildSubDeskPortalPlainText,
  computeSubDeskConstellation,
  extractSubDeskTargetId,
  parseLeafAssetData,
  type Folio,
  type Leaf,
  type LeafTint,
  type Placement
} from '@cure/core';
import { useUiStore } from '../../store/uiStore';
import { useVaultStore } from '../../store/vaultStore';
import { openSubDeskFromPortal } from './subDeskActions';

const TINT_CARD_FILL: Record<LeafTint, string> = {
  default: 'var(--surface-paper)',
  ginkgo: 'var(--tint-ginkgo-bg)',
  camellia: 'var(--tint-camellia-bg)',
  bamboo: 'var(--tint-bamboo-bg)',
  celadon: 'var(--tint-celadon-bg)',
  wisteria: 'var(--tint-wisteria-bg)',
  walnut: 'var(--tint-walnut-bg)'
};

const TINT_CARD_BORDER: Record<LeafTint, string> = {
  default: 'var(--hairline-strong)',
  ginkgo: 'var(--tint-ginkgo-border)',
  camellia: 'var(--tint-camellia-border)',
  bamboo: 'var(--tint-bamboo-border)',
  celadon: 'var(--tint-celadon-border)',
  wisteria: 'var(--tint-wisteria-border)',
  walnut: 'var(--tint-walnut-border)'
};

export interface SubDeskPortalCardProps {
  leaf: Leaf;
  hostDeskId?: string | null;
  compact?: boolean;
}

export function SubDeskPortalCard({
  leaf,
  hostDeskId = null,
  compact = false
}: SubDeskPortalCardProps) {
  const asset = parseLeafAssetData(leaf.widgetData);
  const targetDeskId = extractSubDeskTargetId(leaf);
  const activeDeskId = useUiStore((s) => s.activeDeskId);
  const resolvedHostDeskId = hostDeskId ?? activeDeskId;

  const targetDesk = useVaultStore((s) => (targetDeskId ? (s.desks.get(targetDeskId) ?? null) : null));
  const placementIds = useVaultStore((s) => (targetDeskId ? s.placementIdsByDesk.get(targetDeskId) : undefined));
  const folioIds = useVaultStore((s) => (targetDeskId ? s.folioIdsByDesk.get(targetDeskId) : undefined));
  const allPlacements = useVaultStore((s) => s.placements);
  const allFolios = useVaultStore((s) => s.folios);
  const leaves = useVaultStore((s) => s.leaves);
  const ensureDeskLoaded = useVaultStore((s) => s.ensureDeskLoaded);
  const updateAssetLeaf = useVaultStore((s) => s.updateAssetLeaf);

  const [editingCaption, setEditingCaption] = useState(false);
  const [captionDraft, setCaptionDraft] = useState(asset?.caption ?? '');

  useEffect(() => {
    setCaptionDraft(asset?.caption ?? '');
  }, [asset?.caption]);

  useEffect(() => {
    if (targetDeskId && targetDesk) void ensureDeskLoaded(targetDeskId);
  }, [targetDeskId, targetDesk, ensureDeskLoaded]);

  useEffect(() => {
    if (!targetDesk || targetDesk.deletedAtHlc !== null) return;
    if (targetDesk.title && targetDesk.title !== leaf.title) {
      const cap = asset?.caption ?? '';
      updateAssetLeaf(leaf.id, {
        title: targetDesk.title,
        contentMd: buildSubDeskPortalMarkdown(targetDesk.title, cap),
        plainText: buildSubDeskPortalPlainText(targetDesk.title, cap)
      });
    }
  }, [targetDesk?.title, targetDesk?.deletedAtHlc, leaf.id, leaf.title, asset?.caption, updateAssetLeaf]);

  const constellation = useMemo(() => {
    const folios: Folio[] = [];
    for (const fid of folioIds ?? []) {
      const f = allFolios.get(fid);
      if (f) folios.push(f);
    }
    const placements: Placement[] = [];
    for (const pid of placementIds ?? []) {
      const p = allPlacements.get(pid);
      if (p) placements.push(p);
    }
    return computeSubDeskConstellation({ folios, placements, leavesById: leaves });
  }, [folioIds, placementIds, allFolios, allPlacements, leaves]);

  const displayTitle = targetDesk?.title || leaf.title || '未命名子白板';
  const isDeleted = !targetDesk || targetDesk.deletedAtHlc !== null;
  const statsLabel = `${constellation.cardCount} 张卡片${
    constellation.sectionCount > 0 ? ` · ${constellation.sectionCount} 个分组` : ''
  }`;

  const stopLeftPointer = (e: React.PointerEvent): void => {
    if (e.button === 0 && useUiStore.getState().tool !== 'grab') e.stopPropagation();
  };

  const handleOpen = (): void => {
    if (targetDeskId) openSubDeskFromPortal(resolvedHostDeskId, targetDeskId);
  };

  const commitCaption = (raw: string): void => {
    const nextCap = raw.trim();
    setEditingCaption(false);
    if (nextCap === (asset?.caption ?? '')) return;
    updateAssetLeaf(leaf.id, {
      widgetData: { caption: nextCap },
      contentMd: buildSubDeskPortalMarkdown(displayTitle, nextCap),
      plainText: buildSubDeskPortalPlainText(displayTitle, nextCap)
    });
  };

  if (compact) {
    return (
      <div
        className="flex h-full flex-col items-center justify-center gap-1.5 py-3 text-center"
        onDoubleClick={(e) => (e.stopPropagation(), handleOpen())}
      >
        <span className="inline-flex items-center gap-1 rounded-[4px] bg-[var(--accent-indigo-soft)] px-2 py-0.5 text-[12px] font-semibold text-[var(--accent-indigo)]">
          <Layers size={12} strokeWidth={1.65} />
          子白板
        </span>
        <span className="line-clamp-2 text-[14.5px] font-semibold text-ink">{displayTitle}</span>
        {!isDeleted && <span className="cure-tabular text-[12px] text-ink-muted">{statsLabel}</span>}
      </div>
    );
  }

  return (
    <div
      data-testid="cure-subdesk-portal"
      data-target-desk-id={targetDeskId ?? undefined}
      onDoubleClick={(e) => (e.stopPropagation(), handleOpen())}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="inline-flex shrink-0 items-center gap-1 rounded-[4px] bg-[var(--accent-indigo-soft)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--accent-indigo)]">
            <Layers size={12} strokeWidth={1.65} />
            <span>子白板</span>
          </span>
          {isDeleted ? (
            <span className="truncate text-[12px] text-[var(--sem-danger)]">已删除</span>
          ) : (
            <span className="cure-tabular truncate text-[12px] text-ink-muted">{statsLabel}</span>
          )}
        </div>

        {!isDeleted && (
          <button
            type="button"
            title={`进入子白板「${displayTitle}」`}
            onPointerDown={stopLeftPointer}
            onClick={(e) => (e.stopPropagation(), handleOpen())}
            className="cure-wash inline-flex shrink-0 items-center gap-0.5 rounded-[4px] border border-[var(--hairline-strong)] bg-paper px-2 py-0.5 text-[12px] font-medium text-ink-secondary hover:border-[var(--accent-indigo)] hover:text-[var(--accent-indigo)]"
          >
            <span>进入</span>
            <ArrowUpRight size={12} strokeWidth={1.65} />
          </button>
        )}
      </div>

      <div className="mt-2 line-clamp-2 text-[14.5px] leading-snug font-semibold text-ink">
        {displayTitle}
      </div>

      <div
        className="mt-2.5 overflow-hidden rounded-[8px] border border-[var(--hairline)] bg-sunken/55"
        style={{ boxShadow: 'inset 0 1px 2px color-mix(in oklch, var(--shadow-base) 6%, transparent)' }}
      >
        <svg
          viewBox={`0 0 ${constellation.viewWidth} ${constellation.viewHeight}`}
          className="block h-[84px] w-full"
          aria-label={`${displayTitle} 空间结构缩略预览`}
        >
          <line
            x1={0}
            y1={constellation.viewHeight / 2}
            x2={constellation.viewWidth}
            y2={constellation.viewHeight / 2}
            stroke="var(--hairline)"
            strokeWidth={0.75}
            strokeDasharray="3 3"
            vectorEffect="non-scaling-stroke"
          />
          <line
            x1={constellation.viewWidth / 2}
            y1={0}
            x2={constellation.viewWidth / 2}
            y2={constellation.viewHeight}
            stroke="var(--hairline)"
            strokeWidth={0.75}
            strokeDasharray="3 3"
            vectorEffect="non-scaling-stroke"
          />
          {isDeleted || (constellation.folios.length === 0 && constellation.cards.length === 0) ? (
            <text
              x={constellation.viewWidth / 2}
              y={constellation.viewHeight / 2}
              textAnchor="middle"
              dominantBaseline="central"
              fill="var(--ink-faint)"
              fontSize={12}
              fontFamily="var(--font-ui)"
            >
              {isDeleted ? '目标白板不存在' : '空白子白板'}
            </text>
          ) : (
            <>
              {constellation.folios.map((f) => (
                <rect
                  key={f.id}
                  x={f.x}
                  y={f.y}
                  width={f.width}
                  height={f.height}
                  rx={3}
                  fill={TINT_CARD_FILL[f.tint]}
                  fillOpacity={0.55}
                  stroke={TINT_CARD_BORDER[f.tint]}
                  strokeWidth={1}
                  strokeDasharray={f.isCollapsed ? '2.5 2' : undefined}
                  vectorEffect="non-scaling-stroke"
                />
              ))}
              {constellation.cards.map((c) => (
                <rect
                  key={c.id}
                  x={c.x}
                  y={c.y}
                  width={c.width}
                  height={c.height}
                  rx={2}
                  fill={
                    c.isSubDesk
                      ? 'var(--accent-indigo-soft)'
                      : c.isAside
                        ? 'var(--accent-seal-soft)'
                        : TINT_CARD_FILL[c.tint]
                  }
                  stroke={
                    c.isSubDesk
                      ? 'var(--accent-indigo)'
                      : c.isAside
                        ? 'var(--accent-seal)'
                        : TINT_CARD_BORDER[c.tint]
                  }
                  strokeWidth={1}
                  vectorEffect="non-scaling-stroke"
                />
              ))}
            </>
          )}
        </svg>
      </div>

      {(asset?.caption || editingCaption) && (
        <div className="mt-2 border-t border-[var(--hairline)] pt-1.5" onPointerDown={stopLeftPointer}>
          {editingCaption ? (
            <input
              autoFocus
              type="text"
              value={captionDraft}
              onChange={(e) => setCaptionDraft(e.target.value)}
              onBlur={() => commitCaption(captionDraft)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) commitCaption(captionDraft);
                else if (e.key === 'Escape') {
                  setCaptionDraft(asset?.caption ?? '');
                  setEditingCaption(false);
                }
              }}
              placeholder="子白板摘要…"
              className="w-full rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2 py-1 text-[12px] text-ink focus:outline-none"
            />
          ) : (
            <button
              type="button"
              onClick={() => setEditingCaption(true)}
              className="block w-full truncate text-left text-[12px] text-ink-secondary hover:text-ink"
            >
              {asset?.caption}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
