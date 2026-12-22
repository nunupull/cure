import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  ArrowRight,
  FolderPlus,
  Globe,
  Hand,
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
import { normalizeExternalUrl } from '@cure/core';
import { useUiStore, type DeskTool } from '../../store/uiStore';
import { undoStack } from '../../store/vaultStore';

export interface DeskToolbarProps {
  onImportFiles?: (files: File[]) => void | Promise<void>;
  onInsertUrl?: (url: string) => void | Promise<void>;
}

export function DeskToolbar({ onImportFiles, onInsertUrl }: DeskToolbarProps) {
  const tool = useUiStore((s) => s.tool);
  const setTool = useUiStore((s) => s.setTool);
  const modules = useUiStore((s) => s.modules);
  const history = useSyncExternalStore(undoStack.subscribe, undoStack.getSnapshot);

  const [insertOpen, setInsertOpen] = useState(false);
  const [urlInput, setUrlInput] = useState('');
  const rootRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!insertOpen) return;
    const onPointerDown = (e: PointerEvent): void => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setInsertOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setInsertOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [insertOpen]);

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
    setInsertOpen(false);
    void onInsertUrl?.(normalized);
  };

  return (
    <div
      ref={rootRef}
      className={`cure-elevated cure-focus-fade cure-no-print absolute top-1/2 left-3.5 flex -translate-y-1/2 flex-col items-center gap-0.5 rounded-[var(--radius-md)] p-1 transition-opacity ${
        insertOpen ? 'opacity-100' : 'opacity-80 hover:opacity-100'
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
              setInsertOpen(false);
              setTool(t.id);
            }}
          >
            <Icon size={16} strokeWidth={1.65} />
          </RailButton>
        );
      })}

      {(onImportFiles || onInsertUrl) && (
        <>
          <div className="my-1 h-px w-5 bg-[var(--hairline-strong)]" />
          <RailButton
            active={insertOpen}
            title="放入文件 / 视频或网页链接"
            onClick={() => setInsertOpen((v) => !v)}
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
              setInsertOpen(false);
              void onImportFiles?.(files);
            }}
          />
        </>
      )}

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

      {insertOpen && (
        <div
          role="dialog"
          aria-label="放入文件或链接"
          className="cure-elevated cure-pop-in absolute top-1/2 left-full ml-2.5 w-72 -translate-y-1/2 rounded-[var(--radius-md)] p-3 text-[12.5px] shadow-xl"
          style={{ zIndex: 'var(--z-popover)' }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {onImportFiles && (
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="cure-wash flex w-full items-center justify-center gap-2 rounded-[var(--radius-sm)] border border-dashed border-[var(--hairline-strong)] bg-sunken/50 px-3 py-2.5 font-medium text-ink hover:border-[var(--accent-seal)]"
            >
              <Upload size={14.5} className="text-[var(--accent-seal)]" />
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
              <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-ink-secondary">
                <Globe size={12.5} className="text-ink-muted" />
                <span>粘贴视频或网页链接</span>
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  autoFocus
                  type="text"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder="B站 / YouTube / 视频直链或网页…"
                  className="min-w-0 flex-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1.5 text-[12px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-seal)] focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={!urlInput.trim()}
                  className="shrink-0 rounded-[var(--radius-xs)] bg-[var(--accent-seal)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)] disabled:opacity-45"
                >
                  放入
                </button>
              </div>
              <p className="text-[11px] leading-relaxed text-ink-faint">
                支持图片、音视频、PDF/Office/EPUB 等任意文件，以及视频内嵌播放与网页链接。
              </p>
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
