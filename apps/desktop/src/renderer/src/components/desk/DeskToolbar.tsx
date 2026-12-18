import { useSyncExternalStore } from 'react';
import {
  ArrowRight,
  FolderPlus,
  Grid2x2,
  Hand,
  Link2,
  Map as MapIcon,
  Maximize,
  MousePointer2,
  PenTool,
  Redo2,
  Sparkles,
  StickyNote,
  Undo2
} from 'lucide-react';
import { useUiStore, type DeskTool } from '../../store/uiStore';
import { undoStack } from '../../store/vaultStore';

const TOOLS: Array<{ id: DeskTool; label: string; keyHint: string; icon: typeof MousePointer2 }> = [
  { id: 'select', label: '选择', keyHint: 'V', icon: MousePointer2 },
  { id: 'grab', label: '平移', keyHint: 'H', icon: Hand },
  { id: 'leaf', label: '新建卡片', keyHint: 'N', icon: StickyNote },
  { id: 'widget', label: '新建活笺交互卡', keyHint: 'W', icon: Sparkles },
  { id: 'folio', label: '新建分组/章节', keyHint: 'F', icon: FolderPlus },
  { id: 'thread-spine', label: '文脉连线（定文序）', keyHint: 'S', icon: ArrowRight },
  { id: 'thread-ref', label: '考脉连线（参考/眉批）', keyHint: 'C', icon: Link2 },
  { id: 'ink', label: '自由手绘墨水', keyHint: 'I', icon: PenTool }
];

export function DeskToolbar() {
  const tool = useUiStore((s) => s.tool);
  const setTool = useUiStore((s) => s.setTool);
  const showDotGrid = useUiStore((s) => s.showDotGrid);
  const toggleDotGrid = useUiStore((s) => s.toggleDotGrid);
  const showMinimap = useUiStore((s) => s.showMinimap);
  const toggleMinimap = useUiStore((s) => s.toggleMinimap);
  const requestFitView = useUiStore((s) => s.requestFitView);
  const history = useSyncExternalStore(undoStack.subscribe, undoStack.getSnapshot);

  return (
    <div
      className="cure-elevated cure-focus-fade cure-no-print absolute top-1/2 left-3.5 flex -translate-y-1/2 flex-col items-center gap-0.5 rounded-[var(--radius-md)] p-1"
      style={{ zIndex: 'var(--z-rail)' }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {TOOLS.map((t) => {
        const Icon = t.icon;
        const active = tool === t.id;
        return (
          <RailButton
            key={t.id}
            active={active}
            title={`${t.label} (${t.keyHint})`}
            onClick={() => setTool(t.id)}
          >
            <Icon size={16} strokeWidth={1.65} />
          </RailButton>
        );
      })}

      <div className="my-1 h-px w-5 bg-[var(--hairline-strong)]" />

      <RailButton active={showDotGrid} title="显示/隐藏点阵" onClick={toggleDotGrid}>
        <Grid2x2 size={15.5} strokeWidth={1.65} />
      </RailButton>
      <RailButton active={showMinimap} title="显示/隐藏小地图" onClick={toggleMinimap}>
        <MapIcon size={15.5} strokeWidth={1.65} />
      </RailButton>
      <RailButton active={false} title="全局居中 (Shift+1)" onClick={requestFitView}>
        <Maximize size={15.5} strokeWidth={1.65} />
      </RailButton>

      <div className="my-1 h-px w-5 bg-[var(--hairline-strong)]" />

      <RailButton
        active={false}
        disabled={!history.canUndo}
        title={history.undoLabel ? `撤销：${history.undoLabel} (Ctrl+Z)` : '撤销'}
        onClick={() => undoStack.undo()}
      >
        <Undo2 size={15} strokeWidth={1.65} />
      </RailButton>
      <RailButton
        active={false}
        disabled={!history.canRedo}
        title={history.redoLabel ? `重做：${history.redoLabel} (Ctrl+Shift+Z)` : '重做'}
        onClick={() => undoStack.redo()}
      >
        <Redo2 size={15} strokeWidth={1.65} />
      </RailButton>
    </div>
  );
}

function RailButton({
  active,
  disabled,
  title,
  onClick,
  children
}: {
  active: boolean;
  disabled?: boolean;
  title: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      title={title}
      aria-label={title}
      aria-pressed={active}
      onClick={onClick}
      className="cure-wash flex h-8 w-8 items-center justify-center rounded-[var(--radius-sm)] disabled:opacity-35"
      style={{
        color: active ? 'var(--accent-seal)' : 'var(--ink-secondary)',
        backgroundColor: active ? 'var(--accent-seal-soft)' : undefined
      }}
    >
      {children}
    </button>
  );
}
