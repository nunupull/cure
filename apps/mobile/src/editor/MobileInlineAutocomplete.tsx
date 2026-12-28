/**
 * Touch-friendly keyboard-docked `[[` / `![[` (Card & `#小节` Heading) and `#` (`#父标签/子标签`)
 * inline autocomplete strip for `RichMobileEditor`.
 */

import { useEffect, useMemo, useState } from 'react';
import type { Editor } from '@tiptap/react';
import { Hash, Link2 } from 'lucide-react';
import {
  buildTagHierarchy,
  extractMarkdownHeadings,
  flattenTagHierarchy,
  getMergedLeafTags,
  type Leaf
} from '@cure/core';
import { haptic } from '../utils/haptic';

export type InlineTriggerMatch =
  | {
      kind: 'wikilink';
      embed: boolean;
      query: string;
      from: number;
      to: number;
    }
  | {
      kind: 'tag';
      query: string;
      from: number;
      to: number;
    };

export function detectInlineEditorTrigger(
  textBeforeCursor: string,
  cursorPos: number
): InlineTriggerMatch | null {
  // 1. `![[query` or `[[query` (not closed by `]]` yet)
  const wikiMatch = /(!?)\[\[([^[\]\n]{0,48})$/.exec(textBeforeCursor);
  if (wikiMatch) {
    const full = wikiMatch[0]!;
    return {
      kind: 'wikilink',
      embed: wikiMatch[1] === '!',
      query: wikiMatch[2] ?? '',
      from: cursorPos - full.length,
      to: cursorPos
    };
  }

  // 2. `#tag` / `#父/子` (must be preceded by start-of-block with non-space right after `#`, or whitespace/punctuation; never ATX `# ` heading)
  const tagMatch = /(?:^|[\s(（[【，。；：])#([\p{L}\p{N}_\-\/\u4e00-\u9fff]{0,40})$/u.exec(
    textBeforeCursor
  );
  if (tagMatch) {
    // Reject column-0 bare `#` when typing `# ` heading (only show at column 0 once >= 1 tag char is typed, or after whitespace)
    const rawQuery = tagMatch[1] ?? '';
    const hashLen = rawQuery.length + 1;
    const isAtLineStart = cursorPos - hashLen <= 1 || textBeforeCursor.length === hashLen;
    if (isAtLineStart && rawQuery.length === 0) {
      return null;
    }
    return {
      kind: 'tag',
      query: rawQuery,
      from: cursorPos - hashLen,
      to: cursorPos
    };
  }

  return null;
}

export function MobileInlineAutocomplete({
  editor,
  leaves,
  currentLeafId
}: {
  editor: Editor | null;
  leaves: Leaf[];
  currentLeafId?: string | null;
}) {
  const [trigger, setTrigger] = useState<InlineTriggerMatch | null>(null);

  useEffect(() => {
    if (!editor || editor.isDestroyed) {
      setTrigger(null);
      return;
    }
    const updateTrigger = () => {
      if (editor.isDestroyed || !editor.isFocused) {
        setTrigger(null);
        return;
      }
      const { selection } = editor.state;
      if (!selection.empty) {
        setTrigger(null);
        return;
      }
      const $from = selection.$from;
      if (
        $from.parent.type.name === 'codeBlock' ||
        $from.marks().some((m) => m.type.name === 'code')
      ) {
        setTrigger(null);
        return;
      }
      const before = $from.parent.textBetween(0, $from.parentOffset, '\n', '\0');
      setTrigger(detectInlineEditorTrigger(before, selection.from));
    };

    editor.on('selectionUpdate', updateTrigger);
    editor.on('transaction', updateTrigger);
    editor.on('blur', () => setTrigger(null));
    return () => {
      editor.off('selectionUpdate', updateTrigger);
      editor.off('transaction', updateTrigger);
    };
  }, [editor]);

  const wikiSuggestions = useMemo(() => {
    if (!trigger || trigger.kind !== 'wikilink') return [];
    const q = trigger.query.trim().toLowerCase();
    const hasHash = q.includes('#');
    const [titleFilter, secFilter] = hasHash ? q.split('#', 2) : [q, ''];
    const out: Array<{ key: string; target: string; label: string }> = [];

    for (const l of leaves) {
      if (l.deletedAtHlc !== null || l.id === currentLeafId) continue;
      const title = l.title.trim();
      if (!title) continue;
      if (titleFilter && !title.toLowerCase().includes(titleFilter)) continue;

      if (!hasHash) {
        out.push({ key: l.id, target: title, label: title });
      }
      if (hasHash || (q.length >= 2 && out.length < 10)) {
        const headings = extractMarkdownHeadings(l.contentMd, 3);
        for (const h of headings) {
          if (h.text === title) continue;
          if (secFilter && !h.text.toLowerCase().includes(secFilter)) continue;
          const target = `${title}#${h.text}`;
          out.push({ key: `${l.id}#${h.slug}`, target, label: target });
          if (out.length >= 14) break;
        }
      }
      if (out.length >= 14) break;
    }
    return out;
  }, [trigger, leaves, currentLeafId]);

  const tagSuggestions = useMemo(() => {
    if (!trigger || trigger.kind !== 'tag') return [];
    const q = trigger.query.trim().toLowerCase();
    const lists = leaves
      .filter((l) => l.deletedAtHlc === null)
      .map((l) => getMergedLeafTags(l));
    const flat = flattenTagHierarchy(buildTagHierarchy(lists));
    return flat
      .filter((n) => !q || n.tag.toLowerCase().includes(q))
      .slice(0, 14);
  }, [trigger, leaves]);

  if (!editor || editor.isDestroyed || !trigger) return null;
  if (trigger.kind === 'wikilink' && wikiSuggestions.length === 0) return null;
  if (trigger.kind === 'tag' && tagSuggestions.length === 0 && !trigger.query.trim()) return null;

  const applyReplacement = (replacement: string) => {
    if (editor.isDestroyed) return;
    haptic(6);
    const { doc } = editor.state;
    // Consume trailing auto-paired `]]` if present
    let endPos = trigger.to;
    if (trigger.kind === 'wikilink') {
      const after = doc.textBetween(trigger.to, Math.min(doc.content.size, trigger.to + 2), '');
      if (after === ']]') endPos += 2;
    }
    editor
      .chain()
      .focus()
      .insertContentAt({ from: trigger.from, to: endPos }, replacement)
      .run();
    setTrigger(null);
  };

  return (
    <div
      style={{ backgroundColor: 'var(--surface-elevated)' }}
      className="cure-no-scrollbar flex items-center gap-1.5 overflow-x-auto border-t border-[var(--hairline)] px-3 py-2"
    >
      {trigger.kind === 'wikilink' ? (
        <>
          <span className="inline-flex shrink-0 items-center gap-1 text-[12px] font-semibold text-ink-muted">
            <Link2 size={12.5} />
            {trigger.embed ? '嵌入' : '双链'}
          </span>
          {wikiSuggestions.map((item) => (
            <button
              key={item.key}
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() =>
                applyReplacement(
                  trigger.embed ? `![[${item.target}]] ` : `[[${item.target}]] `
                )
              }
              className="min-h-[32px] shrink-0 rounded-full bg-[var(--accent-indigo-soft)] px-3 text-[12.5px] font-medium whitespace-nowrap text-[var(--accent-indigo)] active:scale-95"
            >
              {item.label}
            </button>
          ))}
        </>
      ) : (
        <>
          <span className="inline-flex shrink-0 items-center gap-1 text-[12px] font-semibold text-ink-muted">
            <Hash size={12.5} />
            标签
          </span>
          {trigger.query.trim() &&
            !tagSuggestions.some((t) => t.tag === trigger.query.trim()) && (
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => applyReplacement(`#${trigger.query.trim()} `)}
                className="min-h-[32px] shrink-0 rounded-full bg-[var(--accent-seal-soft)] px-3 text-[12.5px] font-semibold whitespace-nowrap text-[var(--accent-seal)]"
              >
                新建 #{trigger.query.trim()}
              </button>
            )}
          {tagSuggestions.map((node) => (
            <button
              key={node.tag}
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => applyReplacement(`#${node.tag} `)}
              className="inline-flex min-h-[32px] shrink-0 items-center gap-1 rounded-full bg-sunken px-3 text-[12.5px] font-medium whitespace-nowrap text-ink-secondary ring-1 ring-[var(--hairline)] active:scale-95"
            >
              <span>#{node.tag}</span>
              <span className="cure-tabular text-[12px] text-ink-faint">{node.totalCount}</span>
            </button>
          ))}
        </>
      )}
    </div>
  );
}
