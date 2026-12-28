import type { Editor } from '@tiptap/core';
import type {
  AutocompleteMenuState,
  AutocompleteSuggestionItem
} from './autocompleteEngine';

export {
  SLASH_ITEMS,
  buildSlashSuggestions,
  buildTagSuggestions,
  buildWikiLinkSuggestions,
  detectAutocompleteTrigger,
  fuzzyScore,
  type AutocompleteMenuState,
  type AutocompleteSuggestionItem,
  type AutocompleteTriggerKind,
  type AutocompleteTriggerMatch
} from './autocompleteEngine';

const MENU_HEADER_LABELS = {
  slash: '插入块',
  wikilink: '关联卡片与小节（输入 # 选小节）',
  tag: '层级标签'
} as const;

export function EditorAutocompleteMenu({
  state,
  items,
  editor,
  onClose
}: {
  state: AutocompleteMenuState;
  items: readonly AutocompleteSuggestionItem[];
  editor: Editor;
  onClose: () => void;
}) {
  if (items.length === 0) return null;

  return (
    <div
      role="listbox"
      aria-label={MENU_HEADER_LABELS[state.kind]}
      className="cure-elevated cure-pop-in absolute max-h-64 w-68 min-w-[248px] overflow-y-auto rounded-[var(--radius-md)] py-1"
      style={{ top: state.top, left: state.left, zIndex: 'var(--z-popover)' }}
      onMouseDown={(e) => e.preventDefault()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="border-b border-[var(--hairline)] px-2.5 py-1 text-[12px] font-medium text-ink-muted">
        {MENU_HEADER_LABELS[state.kind]}
      </div>
      {items.map((item, idx) => {
        const Icon = item.icon;
        const active = idx === state.index;
        return (
          <button
            key={item.id}
            type="button"
            role="option"
            aria-selected={active}
            className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-[13px] text-ink"
            style={{ backgroundColor: active ? 'var(--wash-hover)' : 'transparent' }}
            onClick={() => {
              item.apply(editor, state);
              onClose();
            }}
          >
            <span className="flex min-w-0 items-center gap-2">
              <Icon size={13.5} strokeWidth={1.65} className="shrink-0 text-ink-muted" />
              <span className="truncate">{item.label}</span>
              {item.detail && (
                <span className="truncate text-[12px] text-ink-muted">· {item.detail}</span>
              )}
            </span>
            {item.badge && (
              <span className="cure-tabular shrink-0 rounded-[var(--radius-xs)] bg-sunken px-1.5 py-0.5 text-[12px] text-ink-muted">
                {item.badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
