import {
  BookOpen,
  EyeOff,
  FileText,
  FolderOpen,
  History,
  Image as ImageIcon,
  Layers,
  Link2,
  MessageSquarePlus,
  MessageSquareQuote,
  Plus,
  RotateCw,
  Share2,
  Trash2
} from 'lucide-react';
import {
  linkUnlinkedMentionInMarkdown,
  type FlowRole,
  type Folio,
  type Leaf,
  type Placement,
  type UnlinkedMentionEntry
} from '@cure/core';
import { useMobileStore, type MobileSource } from '../store/mobileStore';
import { haptic } from '../utils/haptic';
import { shareCardAsQuoteImage, shareCardMarkdown } from '../utils/mobileShare';

const ROLE_OPTIONS: Array<{ id: FlowRole; label: string; icon: typeof FileText }> = [
  { id: 'body', label: '正文', icon: FileText },
  { id: 'aside', label: '旁注', icon: MessageSquareQuote },
  { id: 'excluded', label: '不入笔记', icon: EyeOff }
];

export interface PaperCardBackFaceProps {
  placement: Placement;
  leaf: Leaf;
  source: MobileSource | null;
  folios: Folio[];
  incomingLinks: Array<{ sourceLeafId: string; sourceTitle: string }>;
  outgoingLinks: Array<{ targetTitle: string; resolvedLeafId: string | null }>;
  unlinkedMentions: UnlinkedMentionEntry[];
  flipped: boolean;
  onFlipFront: () => void;
  onAddAside: () => void;
  onJumpLeaf: (leafId: string) => void;
  onUpdateRole: (role: FlowRole) => void;
  onMoveFolio: (folioId: string | null) => void;
  onDelete: () => void;
}

export function PaperCardBackFace({
  placement,
  leaf,
  source,
  folios,
  incomingLinks,
  outgoingLinks,
  unlinkedMentions,
  flipped,
  onFlipFront,
  onAddAside,
  onJumpLeaf,
  onUpdateRole,
  onMoveFolio,
  onDelete
}: PaperCardBackFaceProps) {
  const desks = useMobileStore((s) => s.desks);
  const updateLeaf = useMobileStore((s) => s.updateLeaf);
  const movePlacementToDesk = useMobileStore((s) => s.movePlacementToDesk);
  const showBanner = useMobileStore((s) => s.showBanner);
  const setHistoryLeafId = useMobileStore((s) => s.setHistoryLeafId);
  const setReadingLeafId = useMobileStore((s) => s.setReadingLeafId);

  const otherDesks = desks.filter((d) => d.id !== placement.deskId && !d.deletedAtHlc);

  const handleShareText = async () => {
    haptic(8);
    const res = await shareCardMarkdown(leaf, useMobileStore.getState().leaves);
    if (res.mode === 'clipboard' && res.ok) {
      showBanner({ message: '卡片内容已复制到剪贴板' });
    }
  };

  const handleShareQuoteImage = async () => {
    haptic(10);
    try {
      const res = await shareCardAsQuoteImage({
        leaf,
        allLeaves: useMobileStore.getState().leaves,
        sourceTitle: source?.title ?? null
      });
      if (res.mode === 'download' && res.ok) {
        showBanner({ message: '已生成宣纸引文图片' });
      }
    } catch {
      showBanner({ message: '生成分享图片失败，请改用文本分享' });
    }
  };

  return (
    <div
      data-tint={placement.tint}
      className={`cure-flip-face cure-flip-back cure-paper-card flex flex-col justify-between rounded-[16px] p-4 ${
        flipped
          ? 'relative min-h-[276px]'
          : 'pointer-events-none invisible absolute inset-0 overflow-hidden'
      }`}
      style={{
        backgroundColor: 'var(--surface-paper)'
      }}
    >
      <div className="space-y-3">
        <div className="flex items-center justify-between border-b border-[var(--hairline)] pb-2">
          <span className="text-[12px] font-semibold tracking-wide text-ink-secondary">
            卡片背面 · 出处、历史与分享
          </span>
          <button
            type="button"
            onClick={() => {
              haptic(8);
              onFlipFront();
            }}
            className="inline-flex min-h-[44px] items-center gap-1 rounded-[8px] bg-sunken px-3 py-1 text-[12px] font-medium text-ink"
          >
            <RotateCw size={11.5} strokeWidth={1.65} />
            翻回正面
          </button>
        </div>

        {/* Quick Actions: Revision History, Markdown Share & Xuan-Paper Quote Image */}
        <div className="grid grid-cols-3 gap-1.5">
          <button
            type="button"
            onClick={() => {
              haptic(8);
              onFlipFront();
              setHistoryLeafId(leaf.id);
            }}
            className="inline-flex min-h-[44px] items-center justify-center gap-1 rounded-[8px] bg-sunken px-2 text-[12px] font-medium text-ink-secondary ring-1 ring-[var(--hairline)] active:scale-95"
          >
            <History size={12.5} strokeWidth={1.65} />
            <span>历史版本</span>
          </button>
          <button
            type="button"
            onClick={() => void handleShareText()}
            className="inline-flex min-h-[44px] items-center justify-center gap-1 rounded-[8px] bg-sunken px-2 text-[12px] font-medium text-ink-secondary ring-1 ring-[var(--hairline)] active:scale-95"
          >
            <Share2 size={12.5} strokeWidth={1.65} />
            <span>分享文本</span>
          </button>
          <button
            type="button"
            onClick={() => void handleShareQuoteImage()}
            className="inline-flex min-h-[44px] items-center justify-center gap-1 rounded-[8px] bg-[var(--accent-seal-soft)] px-2 text-[12px] font-semibold text-[var(--accent-seal)] active:scale-95"
          >
            <ImageIcon size={12.5} strokeWidth={1.65} />
            <span>宣纸长图</span>
          </button>
        </div>

        {/* Source Provenance */}
        {source && (
          <button
            type="button"
            onClick={() => {
              onFlipFront();
              setReadingLeafId(leaf.id);
            }}
            className="flex w-full items-center gap-2 rounded-[8px] bg-[var(--accent-indigo-soft)] px-3 py-2 text-left text-[12px] text-[var(--accent-indigo)] active:scale-[0.99]"
          >
            <BookOpen size={13.5} strokeWidth={1.65} className="shrink-0" />
            <span className="min-w-0 flex-1 truncate font-medium">
              {source.title}
              {leaf.sourcePage ? ` · 第 ${leaf.sourcePage} 页` : ''}
            </span>
            <span className="shrink-0 text-[12px] opacity-80">阅读</span>
          </button>
        )}

        {/* Backlinks & Outgoing links */}
        {(incomingLinks.length > 0 || outgoingLinks.length > 0) && (
          <div className="space-y-1.5">
            <div className="flex items-center gap-1 text-[12px] font-medium text-ink-muted">
              <Link2 size={11.5} />
              <span>双链关联</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {incomingLinks.map((b) => (
                <button
                  key={`in-${b.sourceLeafId}`}
                  type="button"
                  onClick={() => {
                    onFlipFront();
                    onJumpLeaf(b.sourceLeafId);
                  }}
                  className="rounded-full bg-sunken px-2.5 py-1 text-[12px] text-ink-secondary ring-1 ring-[var(--hairline)]"
                >
                  ← {b.sourceTitle}
                </button>
              ))}
              {outgoingLinks
                .filter((o) => o.resolvedLeafId)
                .map((o) => (
                  <button
                    key={`out-${o.resolvedLeafId}`}
                    type="button"
                    onClick={() => {
                      onFlipFront();
                      onJumpLeaf(o.resolvedLeafId!);
                    }}
                    className="rounded-full bg-[var(--accent-indigo-soft)] px-2.5 py-1 text-[12px] text-[var(--accent-indigo)]"
                  >
                    → {o.targetTitle}
                  </button>
                ))}
            </div>
          </div>
        )}

        {/* Unlinked Mentions */}
        {unlinkedMentions.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-[12px] font-medium text-ink-muted">潜在提及</div>
            <div className="space-y-1.5">
              {unlinkedMentions.map((m) => (
                <div
                  key={m.sourceLeafId}
                  className="flex items-center justify-between gap-2 rounded-[10px] bg-sunken/75 px-2.5 py-1.5 ring-1 ring-[var(--hairline)]"
                >
                  <button
                    type="button"
                    onClick={() => {
                      onFlipFront();
                      onJumpLeaf(m.sourceLeafId);
                    }}
                    className="min-w-0 flex-1 truncate text-left text-[12px] font-medium text-ink-secondary"
                  >
                    {m.sourceTitle}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const srcLeaf = useMobileStore
                        .getState()
                        .leaves.find((x) => x.id === m.sourceLeafId);
                      if (!srcLeaf) return;
                      const linked = linkUnlinkedMentionInMarkdown(
                        srcLeaf.contentMd,
                        leaf.title,
                        { allOccurrences: true }
                      );
                      if (linked.replacedCount > 0) {
                        haptic(8);
                        void updateLeaf(srcLeaf.id, linked.contentMd);
                        showBanner({ message: `已在「${m.sourceTitle}」中关联双链` });
                      }
                    }}
                    className="inline-flex min-h-[44px] shrink-0 items-center gap-0.5 rounded-full bg-[var(--accent-indigo-soft)] px-3 text-[12px] font-semibold text-[var(--accent-indigo)]"
                  >
                    <Plus size={11.5} />
                    <span>关联双链</span>
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Role selector */}
        <div className="space-y-1.5">
          <div className="text-[12px] font-medium text-ink-muted">笔记角色</div>
          <div className="grid grid-cols-3 gap-1.5">
            {ROLE_OPTIONS.map((opt) => {
              const Icon = opt.icon;
              const active = placement.flowRole === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    onUpdateRole(opt.id);
                    onFlipFront();
                  }}
                  className="flex min-h-[44px] items-center justify-center gap-1 rounded-[8px] py-1.5 text-[12px] font-medium ring-1 transition-colors"
                  style={{
                    backgroundColor: active ? 'var(--accent-seal-soft)' : 'var(--surface-sunken)',
                    color: active ? 'var(--accent-seal)' : 'var(--ink-secondary)',
                    borderColor: active ? 'var(--accent-seal)' : 'transparent'
                  }}
                >
                  <Icon size={12} strokeWidth={1.65} />
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Group mover */}
        {folios.length > 0 && (
          <div className="space-y-1.5">
            <div className="flex items-center gap-1 text-[12px] font-medium text-ink-muted">
              <FolderOpen size={11.5} />
              <span>所属分组</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {folios.map((f) => {
                const active = placement.folioId === f.id;
                return (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => {
                      onMoveFolio(f.id);
                      onFlipFront();
                    }}
                    className="max-w-full truncate rounded-full px-2.5 py-1 text-[12px] font-medium"
                    style={{
                      backgroundColor: active ? 'var(--accent-seal)' : 'var(--surface-sunken)',
                      color: active ? 'var(--ink-on-seal)' : 'var(--ink-secondary)'
                    }}
                  >
                    {f.title}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Cross-Board Move (`移至其他白板`) */}
        {otherDesks.length > 0 && (
          <div className="space-y-1.5">
            <div className="flex items-center gap-1 text-[12px] font-medium text-ink-muted">
              <Layers size={11.5} />
              <span>移至其他白板</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {otherDesks.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => {
                    haptic(8);
                    onFlipFront();
                    void movePlacementToDesk(placement.id, d.id);
                  }}
                  className="max-w-full truncate rounded-full bg-sunken px-2.5 py-1 text-[12px] font-medium text-ink-secondary ring-1 ring-[var(--hairline)] active:scale-95"
                >
                  {d.title}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="mt-3 flex items-center justify-between border-t border-[var(--hairline)] pt-2">
        <button
          type="button"
          onClick={() => {
            onFlipFront();
            onAddAside();
          }}
          className="inline-flex min-h-[44px] items-center gap-1 px-1 text-[12px] font-medium text-[var(--accent-indigo)]"
        >
          <MessageSquarePlus size={13} />
          挂一条旁注
        </button>
        <button
          type="button"
          onClick={onDelete}
          className="inline-flex min-h-[44px] items-center gap-1 px-1 text-[12px] text-[var(--sem-danger)]"
        >
          <Trash2 size={13} />
          移出白板
        </button>
      </div>
    </div>
  );
}
