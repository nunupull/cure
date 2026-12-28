import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ArrowRight,
  Download,
  FolderPlus,
  Globe,
  Hand,
  Layers,
  LayoutDashboard,
  Link2,
  MousePointer2,
  Paperclip,
  PenTool,
  Redo2,
  Sparkles,
  StickyNote,
  Undo2,
  Upload
} from 'lucide-react';
import { toast } from 'sonner';
import { canEmbedSubDesk, normalizeExternalUrl } from '@cure/core';
import { useUiStore, type DeskTool } from '../../store/uiStore';
import { undoStack, useVaultStore } from '../../store/vaultStore';
import { exportActiveDeskVisual } from './deskVectorExportClient';
import {
  createSubDeskAndPlacePortal,
  embedExistingSubDeskPortal,
  ensureAllNonBenchDesksLoaded
} from './subDeskActions';

export interface DeskToolbarProps {
  deskId: string;
  onImportFiles?: (files: File[]) => void | Promise<void>;
  onInsertUrl?: (url: string) => void | Promise<void>;
  getInsertCenterWorld?: () => { x: number; y: number };
}

export function DeskToolbar({
  deskId,
  onImportFiles,
  onInsertUrl,
  getInsertCenterWorld
}: DeskToolbarProps) {
  const tool = useUiStore((s) => s.tool);
  const setTool = useUiStore((s) => s.setTool);
  const modules = useUiStore((s) => s.modules);
  const history = useSyncExternalStore(undoStack.subscribe, undoStack.getSnapshot);

  const desks = useVaultStore((s) => s.desks);
  const placements = useVaultStore((s) => s.placements);
  const leaves = useVaultStore((s) => s.leaves);

  const [openPopover, setOpenPopover] = useState<'media' | 'subdesk' | 'export' | null>(null);
  const [urlInput, setUrlInput] = useState('');
  const [subDeskTitle, setSubDeskTitle] = useState('');
  const rootRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!openPopover) return;
    if (openPopover === 'subdesk') {
      void ensureAllNonBenchDesksLoaded();
    }
    const onPointerDown = (e: PointerEvent): void => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpenPopover(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpenPopover(null);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [openPopover]);

  const embeddableDesks = useMemo(() => {
    if (openPopover !== 'subdesk') return [];
    return [...desks.values()]
      .filter((d) => d.id !== deskId && d.deletedAtHlc === null && !d.id.startsWith('bench-desk-'))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((d) => ({
        desk: d,
        check: canEmbedSubDesk({
          hostDeskId: deskId,
          targetDeskId: d.id,
          desks: desks.values(),
          placements: placements.values(),
          leavesById: leaves
        })
      }));
  }, [openPopover, deskId, desks, placements, leaves]);

  const tools: Array<{ id: DeskTool; label: string; keyHint: string; icon: typeof MousePointer2 }> = [
    { id: 'select', label: '选择（拖空白平移 / Shift 框选 / 按住滚轮拖动缩放）', keyHint: 'V', icon: MousePointer2 },
    { id: 'grab', label: '抓手（任意处拖动画布）', keyHint: 'H / 空格', icon: Hand },
    { id: 'leaf', label: '新建卡片', keyHint: 'N', icon: StickyNote },
    { id: 'folio', label: '新建分组', keyHint: 'F', icon: FolderPlus },
    { id: 'thread-spine', label: '顺序连线', keyHint: 'S', icon: ArrowRight }
  ];
  if (tool === 'thread-ref') {
    tools.push({ id: 'thread-ref', label: '参考连线', keyHint: 'C', icon: Link2 });
  }
  if (modules.widget || tool === 'widget') {
    tools.push({ id: 'widget', label: '交互卡片', keyHint: 'W', icon: Sparkles });
  }
  if (modules.ink || tool === 'ink' || tool === 'eraser') {
    tools.push({ id: 'ink', label: '手绘画笔', keyHint: 'I', icon: PenTool });
  }

  const submitUrl = (): void => {
    const normalized = normalizeExternalUrl(urlInput);
    if (!normalized) {
      toast.error('请输入有效的视频或网页链接（如 https://...）');
      return;
    }
    setUrlInput('');
    setOpenPopover(null);
    void onInsertUrl?.(normalized);
  };

  const submitNewSubDesk = (): void => {
    const center = getInsertCenterWorld?.();
    createSubDeskAndPlacePortal({
      hostDeskId: deskId,
      title: subDeskTitle.trim() || '新子白板',
      x: center ? center.x - 156 : undefined,
      y: center ? center.y - 80 : undefined
    });
    setSubDeskTitle('');
    setOpenPopover(null);
  };

  return (
    <div
      ref={rootRef}
      className={`cure-elevated cure-focus-fade cure-no-print absolute top-1/2 left-3.5 flex -translate-y-1/2 flex-col items-center gap-0.5 rounded-[12px] p-1 transition-opacity ${
        openPopover ? 'opacity-100' : 'opacity-80 hover:opacity-100'
      }`}
      style={{ zIndex: 'var(--z-rail)' }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {tools.map((t) => {
        const Icon = t.icon;
        const active = tool === t.id || (t.id === 'ink' && tool === 'eraser');
        return (
          <RailButton
            key={t.id}
            active={active}
            title={`${t.label} (${t.keyHint})`}
            onClick={() => {
              setOpenPopover(null);
              setTool(t.id);
            }}
          >
            <Icon size={16} strokeWidth={1.65} />
          </RailButton>
        );
      })}

      <div className="my-1 h-px w-5 bg-[var(--hairline-strong)]" />

      <RailButton
        active={openPopover === 'subdesk'}
        title="新建或嵌入子白板"
        onClick={() => setOpenPopover((v) => (v === 'subdesk' ? null : 'subdesk'))}
      >
        <Layers size={15.5} strokeWidth={1.65} />
      </RailButton>

      {(onImportFiles || onInsertUrl) && (
        <>
          <RailButton
            active={openPopover === 'media'}
            title="放入文件 / 视频或网页链接"
            onClick={() => setOpenPopover((v) => (v === 'media' ? null : 'media'))}
          >
            <Paperclip size={15.5} strokeWidth={1.65} />
          </RailButton>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              const files = e.target.files ? Array.from(e.target.files) : [];
              e.target.value = '';
              if (files.length === 0) return;
              setOpenPopover(null);
              void onImportFiles?.(files);
            }}
          />
        </>
      )}

      <RailButton
        active={openPopover === 'export'}
        title="导出白板（SVG 矢量图 / 2x PNG / JSON Canvas）"
        onClick={() => setOpenPopover((v) => (v === 'export' ? null : 'export'))}
      >
        <Download size={15.5} strokeWidth={1.65} />
      </RailButton>

      {(history.canUndo || history.canRedo) && (
        <>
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
        </>
      )}

      {openPopover === 'subdesk' && (
        <div
          role="dialog"
          aria-label="放入子白板"
          className="cure-elevated cure-pop-in absolute top-1/2 left-full ml-2.5 w-72 -translate-y-1/2 rounded-[16px] p-3 text-[12.5px] shadow-xl"
          style={{ zIndex: 'var(--z-popover)' }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <form
            className="flex flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              submitNewSubDesk();
            }}
          >
            <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-ink">
              <Layers size={13.5} strokeWidth={1.65} className="text-[var(--accent-indigo)]" />
              <span>新建子白板</span>
            </div>
            <div className="flex items-center gap-1.5">
              <input
                autoFocus
                type="text"
                value={subDeskTitle}
                onChange={(e) => setSubDeskTitle(e.target.value)}
                placeholder="输入子课题或分章名称…"
                className="min-w-0 flex-1 rounded-[4px] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1.5 text-[12px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-indigo)] focus:outline-none"
              />
              <button
                type="submit"
                className="shrink-0 rounded-[4px] bg-[var(--accent-indigo)] px-2.5 py-1.5 text-[12px] font-medium text-white hover:opacity-90"
              >
                新建
              </button>
            </div>
          </form>

          {embeddableDesks.length > 0 && (
            <div className="mt-3 border-t border-[var(--hairline)] pt-2.5">
              <div className="mb-1.5 text-[12px] font-medium text-ink-secondary">
                嵌入已有白板
              </div>
              <div className="flex max-h-40 flex-col gap-0.5 overflow-y-auto">
                {embeddableDesks.map(({ desk, check }) => (
                  <button
                    key={desk.id}
                    type="button"
                    disabled={!check.ok}
                    onClick={() => {
                      const center = getInsertCenterWorld?.();
                      void embedExistingSubDeskPortal({
                        hostDeskId: deskId,
                        targetDeskId: desk.id,
                        x: center ? center.x - 156 : undefined,
                        y: center ? center.y - 80 : undefined
                      });
                      setOpenPopover(null);
                    }}
                    className="cure-wash flex items-center justify-between gap-2 rounded-[4px] px-2 py-1.5 text-left text-[12px] text-ink-secondary disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <LayoutDashboard size={12.5} strokeWidth={1.65} className="shrink-0 text-ink-muted" />
                      <span className="truncate font-medium text-ink">{desk.title}</span>
                    </span>
                    {!check.ok && check.reason === 'cycle' && (
                      <span className="shrink-0 rounded-[4px] bg-sunken px-1.5 py-0.5 text-[12px] text-ink-faint">
                        上级白板
                      </span>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {openPopover === 'export' && (
        <div
          role="menu"
          aria-label="导出当前白板"
          className="cure-elevated cure-pop-in absolute top-1/2 left-full ml-2.5 w-60 -translate-y-1/2 rounded-[12px] p-1 text-[12.5px] shadow-xl"
          style={{ zIndex: 'var(--z-popover)' }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {(
            [
              { fmt: 'svg', label: '导出矢量海报', ext: '.svg' },
              { fmt: 'png', label: '导出 2x 高清图片', ext: '.png' },
              { fmt: 'canvas', label: '导出开放白板格式', ext: '.canvas' }
            ] as const
          ).map((item) => (
            <button
              key={item.fmt}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpenPopover(null);
                void exportActiveDeskVisual(deskId, item.fmt).catch((err) =>
                  toast.error(err instanceof Error ? err.message : '导出白板失败')
                );
              }}
              className="cure-wash flex w-full items-center justify-between rounded-[8px] px-2.5 py-1.5 text-left text-ink"
            >
              <span>{item.label}</span>
              <span className="ui-protocol-badge text-ink-muted">{item.ext}</span>
            </button>
          ))}
        </div>
      )}

      {openPopover === 'media' && (
        <div
          role="dialog"
          aria-label="放入文件或链接"
          className="cure-elevated cure-pop-in absolute top-1/2 left-full ml-2.5 w-72 -translate-y-1/2 rounded-[16px] p-3 text-[12.5px] shadow-xl"
          style={{ zIndex: 'var(--z-popover)' }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {onImportFiles && (
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="cure-wash flex w-full items-center justify-center gap-2 rounded-[4px] border border-dashed border-[var(--hairline-strong)] bg-sunken/50 px-3 py-2.5 font-medium text-ink hover:border-[var(--accent-seal)]"
            >
              <Upload size={14.5} strokeWidth={1.65} className="text-[var(--accent-seal)]" />
              上传任意本地文件（可多选）
            </button>
          )}

          {onInsertUrl && (
            <form
              className="mt-2.5 flex flex-col gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                submitUrl();
              }}
            >
              <div className="flex items-center gap-1.5 text-[12px] font-medium text-ink-secondary">
                <Globe size={12.5} strokeWidth={1.65} className="text-ink-muted" />
                <span>粘贴视频或网页链接</span>
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  autoFocus
                  type="text"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder="B站 / YouTube / 视频直链或网页…"
                  className="min-w-0 flex-1 rounded-[4px] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1.5 text-[12px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-seal)] focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={!urlInput.trim()}
                  className="shrink-0 rounded-[4px] bg-[var(--accent-seal)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)] disabled:opacity-45"
                >
                  放入
                </button>
              </div>
            </form>
          )}
        </div>
      )}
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
      className="cure-wash flex h-8 w-8 items-center justify-center rounded-[8px] disabled:opacity-35"
      style={{
        color: active ? 'var(--accent-seal)' : 'var(--ink-secondary)',
        backgroundColor: active ? 'var(--accent-seal-soft)' : undefined
      }}
    >
      {children}
    </button>
  );
}
