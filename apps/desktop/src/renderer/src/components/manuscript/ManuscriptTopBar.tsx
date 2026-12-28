import { AlertTriangle, Eye, ListTree, Lock, RefreshCw, Unlock } from 'lucide-react';
import type { Annotation, CitationStyle, Leaf, ManuscriptProjection, Source } from '@cure/core';
import { ManuscriptAppearancePopover } from './ManuscriptAppearancePopover';
import { ManuscriptExportPopover } from './ManuscriptExportPopover';
import type { ManuscriptLiveMetrics } from './manuscriptClientExport';

export interface ManuscriptTopBarProps {
  projection: ManuscriptProjection;
  metrics: ManuscriptLiveMetrics;
  title: string;
  isCurated: boolean;
  showOutline: boolean;
  focusMode: boolean;
  sources: ReadonlyMap<string, Source>;
  annotations: ReadonlyMap<string, Annotation>;
  leaves: ReadonlyMap<string, Leaf>;
  citationStyle: CitationStyle;
  onCitationStyleChange: (next: CitationStyle) => void;
  onToggleOutline: () => void;
  onToggleFlowMode: () => void;
  onResetCuratedToSpatial: () => void;
  onToggleFocusMode: () => void;
}

export function ManuscriptTopBar({
  projection,
  metrics,
  title,
  isCurated,
  showOutline,
  focusMode,
  sources,
  annotations,
  leaves,
  citationStyle,
  onCitationStyleChange,
  onToggleOutline,
  onToggleFlowMode,
  onResetCuratedToSpatial,
  onToggleFocusMode
}: ManuscriptTopBarProps) {
  return (
    <div
      className={`cure-no-print ${focusMode ? '' : 'cure-focus-fade'} relative z-20 flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline)] bg-paper/94 px-3 text-[12px] whitespace-nowrap text-ink-muted backdrop-blur-md`}
    >
      <div className="flex min-w-0 items-center gap-1.5 overflow-x-auto">
        <button
          type="button"
          aria-label={showOutline ? '收起笔记大纲' : '展开笔记大纲'}
          onClick={onToggleOutline}
          aria-pressed={showOutline}
          className="cure-wash inline-flex shrink-0 items-center gap-1.5 rounded-[var(--radius-xs)] px-2 py-1 whitespace-nowrap text-ink-secondary"
          style={{ backgroundColor: showOutline ? 'var(--wash-hover)' : undefined }}
        >
          <ListTree size={14} strokeWidth={1.65} />
          <span>大纲</span>
        </button>

        <button
          type="button"
          aria-pressed={isCurated}
          title={
            isCurated
              ? '已锁定顺序：拖动白板卡片不会打乱当前笔记顺序（点击切回自动跟随）'
              : '自动跟随白板：按顺序连线、分组与从左到右排布实时生成顺序（点击锁定）'
          }
          onClick={onToggleFlowMode}
          className="cure-wash inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] px-2 py-1 font-medium whitespace-nowrap"
          style={{
            color: isCurated ? 'var(--accent-seal)' : 'var(--ink-secondary)',
            backgroundColor: isCurated ? 'var(--accent-seal-soft)' : 'var(--wash-subtle)'
          }}
        >
          {isCurated ? (
            <Lock size={12.5} strokeWidth={1.65} />
          ) : (
            <Unlock size={12.5} strokeWidth={1.65} />
          )}
          <span>{isCurated ? '顺序已锁定' : '跟随白板'}</span>
        </button>

        {isCurated && (
          <button
            type="button"
            title="按当前白板的位置与顺序连线重新排列"
            onClick={onResetCuratedToSpatial}
            className="cure-wash inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] px-2 py-1 whitespace-nowrap text-ink-muted"
          >
            <RefreshCw size={12} strokeWidth={1.65} />
            <span>按白板重排</span>
          </button>
        )}

        <button
          type="button"
          aria-pressed={focusMode}
          title={
            focusMode
              ? '退出专注写作，恢复全篇完整对比度'
              : '弱化非当前段落与侧栏干扰，保持居中行宽专注写作'
          }
          onClick={onToggleFocusMode}
          className="cure-wash inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] px-2 py-1 font-medium whitespace-nowrap"
          style={{
            color: focusMode ? 'var(--accent-seal)' : 'var(--ink-secondary)',
            backgroundColor: focusMode ? 'var(--accent-seal-soft)' : undefined
          }}
        >
          <Eye size={13} strokeWidth={1.65} />
          <span>{focusMode ? '退出专注' : '专注写作'}</span>
        </button>

        {projection.hasSpineCycle && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] bg-[var(--sem-warning-soft)] px-2 py-0.5 text-[12px] whitespace-nowrap text-[var(--sem-warning)]">
            <AlertTriangle size={12} strokeWidth={1.65} />
            顺序线存在环路，已按位置自动断环
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <div
          className="cure-tabular mr-1 flex items-center gap-2 text-[12px] whitespace-nowrap tabular-nums"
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

        <ManuscriptAppearancePopover />

        <ManuscriptExportPopover
          projection={projection}
          title={title}
          sources={sources}
          annotations={annotations}
          leaves={leaves}
          citationStyle={citationStyle}
          onCitationStyleChange={onCitationStyleChange}
        />
      </div>
    </div>
  );
}
