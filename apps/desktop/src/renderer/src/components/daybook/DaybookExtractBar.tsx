import { useMemo, useState, type RefObject } from 'react';
import { ArrowUpRight, Scissors, X } from 'lucide-react';
import { toast } from 'sonner';
import { extractTitleFromMarkdown, markdownToPlainText, type Leaf } from '@cure/core';
import { useUiStore } from '../../store/uiStore';
import { useVaultStore } from '../../store/vaultStore';
import {
  applyBlockExtractionToJournalMarkdown,
  applySelectionExtractionToJournalMarkdown,
  parseDaybookExtractableBlocks,
  spawnExtractedCardFromDaybook,
  syncDaybookBlockReplacementIntoYDoc,
  type DaybookExtractableBlock
} from './daybookExtractUtils';

export function DaybookExtractBar({
  entry,
  activeDeskId,
  editorWrapRef
}: {
  entry: Leaf;
  activeDeskId: string | null;
  editorWrapRef: RefObject<HTMLDivElement | null>;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);

  const blocks = useMemo(() => parseDaybookExtractableBlocks(entry.contentMd), [entry.contentMd]);
  const selectedBlock: DaybookExtractableBlock | null =
    blocks.find((b) => b.id === selectedBlockId) ?? blocks[0] ?? null;

  const notifyCreated = (leafId: string, cardTitle: string, placedOnDesk: boolean): void => {
    const deskTitle = activeDeskId ? useVaultStore.getState().desks.get(activeDeskId)?.title : null;
    toast.success(
      placedOnDesk
        ? `已提炼为白板卡片「${cardTitle}」（放入${deskTitle || '当前白板'}）`
        : `已提炼为独立卡片「${cardTitle}」`,
      {
        action: {
          label: placedOnDesk ? '前往白板' : '查看卡片',
          onClick: () => {
            void useVaultStore.getState().jumpToLeafLocation(leafId);
          }
        }
      }
    );
  };

  const handleQuickExtract = (): void => {
    const host = editorWrapRef.current;
    const activeEl = document.activeElement;

    // 1. Source mode `<textarea>` active selection
    if (host && activeEl instanceof HTMLTextAreaElement && host.contains(activeEl)) {
      const start = activeEl.selectionStart ?? 0;
      const end = activeEl.selectionEnd ?? 0;
      if (end > start) {
        const selected = activeEl.value.slice(start, end).trim();
        if (selected) {
          const { leaf, placement, cardTitle } = spawnExtractedCardFromDaybook({
            activeDeskId,
            daybookIso: entry.daybookDate ?? '',
            rawExtractedMd: selected
          });
          activeEl.setRangeText(`[[${cardTitle}]]`, start, end, 'end');
          activeEl.dispatchEvent(new Event('input', { bubbles: true }));
          notifyCreated(leaf.id, cardTitle, Boolean(placement));
          return;
        }
      }
    }

    // 2. Rich-text `.ProseMirror` active selection
    const domSel = typeof window !== 'undefined' ? window.getSelection() : null;
    if (
      host &&
      domSel &&
      !domSel.isCollapsed &&
      domSel.anchorNode &&
      host.contains(domSel.anchorNode)
    ) {
      const selectedText = domSel.toString().trim();
      if (selectedText) {
        const { leaf, placement, cardTitle } = spawnExtractedCardFromDaybook({
          activeDeskId,
          daybookIso: entry.daybookDate ?? '',
          rawExtractedMd: selectedText
        });
        let replacedViaEditor = false;
        try {
          replacedViaEditor = document.execCommand('insertText', false, `[[${cardTitle}]]`);
        } catch {
          replacedViaEditor = false;
        }
        if (!replacedViaEditor) {
          const updatedMd = applySelectionExtractionToJournalMarkdown(
            entry.contentMd,
            selectedText,
            cardTitle
          );
          useVaultStore
            .getState()
            .updateLeafContentCache(
              entry.id,
              updatedMd,
              markdownToPlainText(updatedMd),
              entry.title || extractTitleFromMarkdown(updatedMd)
            );
        }
        notifyCreated(leaf.id, cardTitle, Boolean(placement));
        return;
      }
    }

    // 3. No live selection: open section / paragraph picker
    if (blocks.length === 0) {
      toast.info('请先在日记中选中一段文字，或写下小节 / 段落后再提取为卡片');
      return;
    }
    const initial = blocks[0]!;
    setSelectedBlockId(initial.id);
    setTitleDraft(initial.label);
    setPickerOpen((v) => !v);
  };

  const handleExtractChosenBlock = async (): Promise<void> => {
    if (!selectedBlock) return;
    const { leaf, placement, cardTitle } = spawnExtractedCardFromDaybook({
      activeDeskId,
      daybookIso: entry.daybookDate ?? '',
      rawExtractedMd: selectedBlock.rawMarkdown,
      explicitTitle: titleDraft
    });
    const updatedMd = applyBlockExtractionToJournalMarkdown(
      entry.contentMd,
      selectedBlock,
      cardTitle
    );
    await syncDaybookBlockReplacementIntoYDoc(entry.id, selectedBlock, cardTitle, updatedMd);
    setPickerOpen(false);
    if (placement) {
      useUiStore.getState().selectSinglePlacement(placement.id);
    }
    notifyCreated(leaf.id, cardTitle, Boolean(placement));
  };

  return (
    <div className="relative">
      <button
        type="button"
        title="将选中文字或日记小节提炼为白板卡片，并在原处留下 [[双向链接]]"
        onPointerDown={(e) => {
          // Preserve active ProseMirror / textarea selection when clicking toolbar button
          e.preventDefault();
        }}
        onClick={handleQuickExtract}
        className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] px-2 py-1 text-[12px] font-medium text-ink-secondary"
      >
        <Scissors size={12.5} />
        <span>提取为白板卡片</span>
      </button>

      {pickerOpen && (
        <div
          role="dialog"
          aria-label="提取日记小节为白板卡片"
          className="cure-elevated cure-pop-in absolute top-9 right-0 z-30 w-[336px] rounded-[var(--radius-md)] p-3 text-[12.5px] text-ink"
          style={{ boxShadow: 'var(--shadow-float)' }}
        >
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[13px] font-semibold text-ink">选择要提炼为卡片的小节或段落</span>
            <button
              type="button"
              aria-label="关闭"
              onClick={() => setPickerOpen(false)}
              className="cure-wash rounded-[var(--radius-xs)] p-1 text-ink-muted"
            >
              <X size={13.5} />
            </button>
          </div>

          <div className="max-h-44 overflow-y-auto rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-shell/35 p-1">
            {blocks.map((blk) => {
              const active = selectedBlock?.id === blk.id;
              return (
                <button
                  key={blk.id}
                  type="button"
                  onClick={() => {
                    setSelectedBlockId(blk.id);
                    setTitleDraft(blk.label);
                  }}
                  className="flex w-full flex-col gap-0.5 rounded-[var(--radius-xs)] px-2.5 py-1.5 text-left transition-colors"
                  style={{
                    backgroundColor: active ? 'var(--accent-seal-soft)' : undefined,
                    color: active ? 'var(--ink-primary)' : 'var(--ink-secondary)'
                  }}
                >
                  <div className="flex items-center gap-1.5">
                    <span className="shrink-0 rounded bg-sunken px-1.5 py-0.2 text-[12px] font-medium text-ink-muted">
                      {blk.kind === 'section' ? `H${blk.headingLevel ?? 2}` : '段落'}
                    </span>
                    <span className="truncate font-medium">{blk.label}</span>
                  </div>
                  {blk.preview && blk.preview !== blk.label && (
                    <span className="truncate text-[12px] text-ink-muted">{blk.preview}</span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="mt-2.5 flex items-center gap-1.5">
            <input
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              placeholder="新白板卡片标题…"
              className="h-7 flex-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2 text-[12.5px] text-ink focus-visible:border-[var(--accent-seal)] focus-visible:outline-none"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleExtractChosenBlock();
                }
              }}
            />
            <button
              type="button"
              onClick={() => void handleExtractChosenBlock()}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[var(--radius-xs)] bg-[var(--accent-seal)] px-2.5 text-[12px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)]"
            >
              <span>提取并留链</span>
              <ArrowUpRight size={12.5} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
