import { Suspense, lazy } from 'react';
import { FileText, Link2, X } from 'lucide-react';
import { useVaultStore } from '../../store/vaultStore';
import { useUiStore } from '../../store/uiStore';
import { StaticLeafView } from '../../editor/StaticLeafView';

const CureEditor = lazy(() =>
  import('../../editor/CureEditor').then((m) => ({ default: m.CureEditor }))
);

export interface MindmapProsePanelProps {
  leafId: string;
  onClose: () => void;
}

export function MindmapProsePanel({ leafId, onClose }: MindmapProsePanelProps) {
  const leaf = useVaultStore((s) => s.leaves.get(leafId));
  const inspectorLeafId = useUiStore((s) => s.inspectorLeafId);
  const setInspectorLeafId = useUiStore((s) => s.setInspectorLeafId);
  const setAssistantOpen = useUiStore((s) => s.setAssistantOpen);

  if (!leaf) return null;

  return (
    <aside
      data-mm-ui="true"
      aria-label="脑图节点正文编辑"
      className="cure-elevated absolute top-14 right-3.5 bottom-14 flex w-88 flex-col overflow-hidden rounded-[var(--radius-md)] border border-[var(--hairline-strong)] bg-paper shadow-xl select-text"
      style={{ zIndex: 'var(--z-rail)' }}
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline)] bg-shell/65 px-3 py-2 text-[12.5px]">
        <div className="flex min-w-0 items-center gap-1.5 font-semibold text-ink">
          <FileText size={13.5} strokeWidth={1.65} className="shrink-0 text-[var(--accent-seal)]" />
          <span className="truncate">{leaf.title || '未命名卡片'}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            title="打开双向链接与卡片详情侧栏"
            onClick={() => {
              setAssistantOpen(false);
              setInspectorLeafId(inspectorLeafId === leaf.id ? null : leaf.id);
            }}
            className="cure-wash inline-flex items-center gap-1 rounded-[4px] px-1.5 py-0.5 text-[12px] text-ink-secondary"
            style={{
              backgroundColor: inspectorLeafId === leaf.id ? 'var(--wash-hover)' : undefined,
              color: inspectorLeafId === leaf.id ? 'var(--accent-indigo)' : undefined
            }}
          >
            <Link2 size={12} strokeWidth={1.65} />
            <span>双链详情</span>
          </button>
          <button
            type="button"
            aria-label="关闭正文面板"
            title="关闭正文面板"
            onClick={onClose}
            className="cure-wash rounded-[4px] p-1 text-ink-muted"
          >
            <X size={13.5} strokeWidth={1.65} />
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-3">
        {leaf.kind === 'note' ? (
          <Suspense fallback={<StaticLeafView markdown={leaf.contentMd} variant="card" />}>
            <CureEditor leafId={leaf.id} variant="card" autoFocus />
          </Suspense>
        ) : (
          <StaticLeafView markdown={leaf.contentMd || leaf.plainText} variant="card" />
        )}
      </div>
    </aside>
  );
}
