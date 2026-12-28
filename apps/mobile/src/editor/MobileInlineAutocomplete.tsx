/**
 * Touch-friendly keyboard-docked `[[` / `![[` / `【【` (Card & `#小节`), `#` / `＃` (`#父/子` tags),
 * and 3-stage `@` / `[@` / `[...; @` / `＠` (`@citekey` bibliography) inline autocomplete strip
 * for `RichMobileEditor`, with CJK Pinyin IME `composing` & `onPointerDown` focus-retention guard.
 */

import { useEffect, useMemo, useState } from 'react';
import type { Editor } from '@tiptap/react';
import { BookOpen, Hash, Link2 } from 'lucide-react';
import {
  buildSourceBibliographyIndex,
  type Leaf,
  type Source
} from '@cure/core';
import { useMobileStore } from '../store/mobileStore';
import { haptic } from '../utils/haptic';
import { sharedMobileRelationCache } from '../utils/mobileRelationIndex';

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
    }
  | {
      kind: 'citation';
      inCluster: boolean;
      hasLeadingBracket: boolean;
      query: string;
      from: number;
      to: number;
    };

export function detectInlineEditorTrigger(
  textBeforeCursor: string,
  cursorPos: number
): InlineTriggerMatch | null {
  // 1. `![[query`, `[[query`, `！【【query`, or `【【query` (not closed by `]]` / `】】` yet)
  const wikiMatch = /([!！]?)(?:\[\[|【【)([^[\]【】\n]{0,48})$/u.exec(textBeforeCursor);
  if (wikiMatch) {
    const full = wikiMatch[0]!;
    const bang = wikiMatch[1] ?? '';
    return {
      kind: 'wikilink',
      embed: bang === '!' || bang === '！',
      query: (wikiMatch[2] ?? '').replace(/'/g, ''),
      from: cursorPos - full.length,
      to: cursorPos
    };
  }

  // 2. 3-stage `@citekey` / `＠citekey` trigger (handles Chinese prose, `[@` / `【＠`, multi-cite, and Pinyin `'`)
  const multiCite = /[[【][^[\]【】\n]*[;；][ \t]*([@＠]([A-Za-z0-9_.:'\-\u4e00-\u9fff]{0,48}))$/u.exec(
    textBeforeCursor
  );
  if (multiCite) {
    const tok = multiCite[1]!;
    return {
      kind: 'citation',
      inCluster: true,
      hasLeadingBracket: false,
      query: (multiCite[2] ?? '').replace(/'/g, ''),
      from: cursorPos - tok.length,
      to: cursorPos
    };
  }
  const bracketCite = /(?<![[【])([[【][@＠]([A-Za-z0-9_.:'\-\u4e00-\u9fff]{0,48}))$/u.exec(
    textBeforeCursor
  );
  if (bracketCite) {
    const tok = bracketCite[1]!;
    return {
      kind: 'citation',
      inCluster: false,
      hasLeadingBracket: true,
      query: (bracketCite[2] ?? '').replace(/'/g, ''),
      from: cursorPos - tok.length,
      to: cursorPos
    };
  }
  const bareCite = /(?<![A-Za-z0-9._%+\-[【])([@＠]([A-Za-z0-9_.:'\-\u4e00-\u9fff]{0,48}))$/u.exec(
    textBeforeCursor
  );
  if (bareCite) {
    const tok = bareCite[1]!;
    return {
      kind: 'citation',
      inCluster: false,
      hasLeadingBracket: false,
      query: (bareCite[2] ?? '').replace(/'/g, ''),
      from: cursorPos - tok.length,
      to: cursorPos
    };
  }

  // 3. `#tag` / `＃父/子` (never ATX `# ` heading at column 0)
  const tagMatch = /(?:^|[\s(（[【，。；：])[#＃]([\p{L}\p{N}_'\-\/\u4e00-\u9fff]{0,40})$/u.exec(
    textBeforeCursor
  );
  if (tagMatch) {
    const rawMatched = tagMatch[1] ?? '';
    const hashLen = rawMatched.length + 1;
    const isAtLineStart = cursorPos - hashLen <= 1 || textBeforeCursor.length === hashLen;
    if (isAtLineStart && rawMatched.length === 0) return null;
    return {
      kind: 'tag',
      query: rawMatched.replace(/'/g, ''),
      from: cursorPos - hashLen,
      to: cursorPos
    };
  }

  return null;
}

const preventChipBlur = (e: React.PointerEvent | React.MouseEvent) => {
  e.preventDefault();
};

export function MobileInlineAutocomplete({
  editor,
  leaves,
  sources: sourcesProp,
  currentLeafId
}: {
  editor: Editor | null;
  leaves: Leaf[];
  sources?: Source[];
  currentLeafId?: string | null;
}) {
  const storeSources = useMobileStore((s) => s.sources);
  const sources = sourcesProp ?? storeSources;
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
      if (editor.view?.composing) return;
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

    const onBlur = () => setTrigger(null);
    const dom = editor.view?.dom;
    editor.on('selectionUpdate', updateTrigger);
    editor.on('transaction', updateTrigger);
    editor.on('blur', onBlur);
    dom?.addEventListener('compositionend', updateTrigger);
    return () => {
      editor.off('selectionUpdate', updateTrigger);
      editor.off('transaction', updateTrigger);
      editor.off('blur', onBlur);
      dom?.removeEventListener('compositionend', updateTrigger);
    };
  }, [editor]);

  const relationSnap = useMemo(
    () => (trigger ? sharedMobileRelationCache.sync(leaves) : null),
    [trigger, leaves]
  );

  const wikiSuggestions = useMemo(() => {
    if (!trigger || trigger.kind !== 'wikilink' || !relationSnap) return [];
    const q = trigger.query.trim().toLowerCase();
    const hasHash = q.includes('#') || q.includes('＃');
    const [titleFilter, secFilter] = hasHash ? q.split(/[#＃]/, 2) : [q, ''];
    const out: Array<{ key: string; target: string; label: string }> = [];

    for (const l of leaves) {
      if (l.deletedAtHlc !== null || l.id === currentLeafId) continue;
      const title = l.title.trim();
      if (!title) continue;
      if (titleFilter && !title.toLowerCase().includes(titleFilter)) continue;
      if (!hasHash) out.push({ key: l.id, target: title, label: title });
      if (hasHash || (q.length >= 2 && out.length < 10)) {
        for (const h of relationSnap.getHeadings(l)) {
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
  }, [trigger, leaves, currentLeafId, relationSnap]);

  const tagSuggestions = useMemo(() => {
    if (!trigger || trigger.kind !== 'tag' || !relationSnap) return [];
    const q = trigger.query.trim().toLowerCase();
    return relationSnap.flatTagNodes
      .filter((n) => !q || n.tag.toLowerCase().includes(q))
      .slice(0, 14);
  }, [trigger, relationSnap]);

  const citationSuggestions = useMemo(() => {
    if (!trigger || trigger.kind !== 'citation') return [];
    const q = trigger.query.trim().toLowerCase();
    const bibIdx = buildSourceBibliographyIndex(sources);
    const out: Array<{ citekey: string; label: string }> = [];
    for (const { meta } of bibIdx.values()) {
      const hay = `${meta.citekey} ${meta.title} ${meta.authorText} ${meta.year} ${meta.containerTitle}`.toLowerCase();
      if (!q || hay.includes(q)) {
        const shortTitle = meta.title.length > 18 ? `${meta.title.slice(0, 18)}…` : meta.title;
        out.push({
          citekey: meta.citekey,
          label: `@${meta.citekey} · ${shortTitle}${meta.year ? ` (${meta.year})` : ''}`
        });
        if (out.length >= 14) break;
      }
    }
    return out;
  }, [trigger, sources]);

  if (!editor || editor.isDestroyed || !trigger) return null;
  if (trigger.kind === 'wikilink' && wikiSuggestions.length === 0) return null;
  if (trigger.kind === 'tag' && tagSuggestions.length === 0 && !trigger.query.trim()) return null;
  if (trigger.kind === 'citation' && citationSuggestions.length === 0) return null;

  const applyReplacement = (replacement: string) => {
    if (editor.isDestroyed) return;
    haptic(6);
    const { doc } = editor.state;
    let endPos = trigger.to;
    if (trigger.kind === 'wikilink') {
      const after = doc.textBetween(trigger.to, Math.min(doc.content.size, trigger.to + 2), '');
      if (after === ']]' || after === '】】') endPos += 2;
    } else if (trigger.kind === 'citation' && trigger.hasLeadingBracket) {
      const after = doc.textBetween(trigger.to, Math.min(doc.content.size, trigger.to + 1), '');
      if (after === ']' || after === '】') endPos += 1;
    }
    editor.chain().focus().insertContentAt({ from: trigger.from, to: endPos }, replacement).run();
    setTrigger(null);
  };

  return (
    <div
      role="listbox"
      aria-label="快捷补全建议"
      style={{ backgroundColor: 'var(--surface-elevated)' }}
      className="cure-no-scrollbar flex items-center gap-1.5 overflow-x-auto border-t border-[var(--hairline)] px-3 py-1.5"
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
              role="option"
              onPointerDown={preventChipBlur}
              onMouseDown={preventChipBlur}
              onClick={() =>
                applyReplacement(trigger.embed ? `![[${item.target}]] ` : `[[${item.target}]] `)
              }
              className="min-h-[44px] shrink-0 rounded-full bg-[var(--accent-indigo-soft)] px-3.5 text-[12.5px] font-medium whitespace-nowrap text-[var(--accent-indigo)] active:scale-95"
            >
              {item.label}
            </button>
          ))}
        </>
      ) : trigger.kind === 'citation' ? (
        <>
          <span className="inline-flex shrink-0 items-center gap-1 text-[12px] font-semibold text-ink-muted">
            <BookOpen size={12.5} />
            引用
          </span>
          {citationSuggestions.map((c) => (
            <button
              key={c.citekey}
              type="button"
              role="option"
              onPointerDown={preventChipBlur}
              onMouseDown={preventChipBlur}
              onClick={() =>
                applyReplacement(trigger.inCluster ? `@${c.citekey}` : `[@${c.citekey}]`)
              }
              className="min-h-[44px] shrink-0 rounded-full bg-[var(--accent-indigo-soft)] px-3.5 text-[12.5px] font-medium whitespace-nowrap text-[var(--accent-indigo)] active:scale-95"
            >
              {c.label}
            </button>
          ))}
        </>
      ) : (
        <>
          <span className="inline-flex shrink-0 items-center gap-1 text-[12px] font-semibold text-ink-muted">
            <Hash size={12.5} />
            标签
          </span>
          {trigger.query.trim() && !tagSuggestions.some((t) => t.tag === trigger.query.trim()) && (
            <button
              type="button"
              role="option"
              onPointerDown={preventChipBlur}
              onMouseDown={preventChipBlur}
              onClick={() => applyReplacement(`#${trigger.query.trim()} `)}
              className="min-h-[44px] shrink-0 rounded-full bg-[var(--accent-seal-soft)] px-3.5 text-[12.5px] font-semibold whitespace-nowrap text-[var(--accent-seal)]"
            >
              新建 #{trigger.query.trim()}
            </button>
          )}
          {tagSuggestions.map((node) => (
            <button
              key={node.tag}
              type="button"
              role="option"
              onPointerDown={preventChipBlur}
              onMouseDown={preventChipBlur}
              onClick={() => applyReplacement(`#${node.tag} `)}
              className="inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-full bg-sunken px-3.5 text-[12.5px] font-medium whitespace-nowrap text-ink-secondary ring-1 ring-[var(--hairline)] active:scale-95"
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
