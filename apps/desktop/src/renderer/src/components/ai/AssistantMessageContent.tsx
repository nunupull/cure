import { Fragment, type ReactNode } from 'react';
import { toast } from 'sonner';
import { buildSourceBibliographyIndex } from '@cure/core';
import { useUiStore } from '../../store/uiStore';
import { useVaultStore } from '../../store/vaultStore';

type InlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'wikilink'; raw: string; title: string; label: string }
  | {
      kind: 'citationCluster';
      raw: string;
      items: Array<{ citekey: string; page?: number; suffix: string }>;
    };

const INLINE_REF_RE = /\[\[([^[\]\n]+)\]\]|\[(@[A-Za-z0-9_:.+-][^\][\n]*)\]/g;

function parseCitationClusterBody(inner: string): Array<{ citekey: string; page?: number; suffix: string }> {
  const parts = inner.split(';').map((s) => s.trim()).filter(Boolean);
  const items: Array<{ citekey: string; page?: number; suffix: string }> = [];
  for (const part of parts) {
    const m = /^@([A-Za-z0-9_:.+-]+)(.*)$/.exec(part);
    if (!m) continue;
    const citekey = m[1]!;
    const rest = (m[2] ?? '').trim();
    const pageMatch = /(?:p{1,2}\.?\s*|第\s*)(\d+)/i.exec(rest);
    const page = pageMatch ? Number.parseInt(pageMatch[1]!, 10) : undefined;
    items.push({ citekey, ...(page && page > 0 ? { page } : {}), suffix: rest });
  }
  return items;
}

export function tokenizeAssistantGroundedText(content: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let lastIdx = 0;
  for (const match of content.matchAll(INLINE_REF_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIdx) tokens.push({ kind: 'text', text: content.slice(lastIdx, idx) });
    if (match[1]) {
      const inner = match[1].trim();
      const [targetPart, aliasPart] = inner.split('|');
      const rawTarget = (targetPart ?? '').trim();
      const cardTitle = (rawTarget.split('#')[0] ?? '').trim() || rawTarget;
      const label = (aliasPart ?? rawTarget).trim() || cardTitle;
      tokens.push({ kind: 'wikilink', raw: match[0], title: cardTitle, label });
    } else if (match[2]) {
      const items = parseCitationClusterBody(match[2]);
      if (items.length > 0) {
        tokens.push({ kind: 'citationCluster', raw: match[0], items });
      } else {
        tokens.push({ kind: 'text', text: match[0] });
      }
    }
    lastIdx = idx + match[0].length;
  }
  if (lastIdx < content.length) tokens.push({ kind: 'text', text: content.slice(lastIdx) });
  return tokens;
}

async function handleOpenWikiCard(title: string): Promise<void> {
  await useVaultStore.getState().ensureAllLeavesLoaded();
  const norm = title.trim().toLowerCase();
  let matchedId: string | null = null;
  for (const leaf of useVaultStore.getState().leaves.values()) {
    if (leaf.deletedAtHlc === null && leaf.title.trim().toLowerCase() === norm) {
      matchedId = leaf.id;
      break;
    }
  }
  if (!matchedId) {
    toast.info(`未在当前文库中找到卡片「${title}」`);
    return;
  }
  const ok = await useVaultStore.getState().jumpToLeafLocation(matchedId);
  if (!ok) {
    useUiStore.getState().setInspectorLeafId(matchedId);
  }
}

function handleOpenCitation(citekey: string, page?: number): void {
  const index = buildSourceBibliographyIndex(useVaultStore.getState().sources.values());
  const lower = citekey.toLowerCase();
  let hit = index.get(citekey) ?? index.get(lower);
  if (!hit) {
    for (const [k, v] of index) {
      if (k.toLowerCase() === lower) {
        hit = v;
        break;
      }
    }
  }
  if (!hit) {
    toast.info(`未在书摘库中找到引用键 @${citekey}`);
    return;
  }
  const ui = useUiStore.getState();
  ui.setPage('reading');
  ui.openSource(hit.source.id, page && page > 0 ? { page } : undefined);
}

export function AssistantMessageContent({ content }: { content: string }): ReactNode {
  const tokens = tokenizeAssistantGroundedText(content);
  return (
    <>
      {tokens.map((tok, i) => {
        if (tok.kind === 'text') return <Fragment key={i}>{tok.text}</Fragment>;
        if (tok.kind === 'wikilink') {
          return (
            <button
              key={i}
              type="button"
              onClick={() => void handleOpenWikiCard(tok.title)}
              title={`跳转到卡片：${tok.title}`}
              className="mx-0.5 inline-flex items-center rounded-[var(--radius-xs)] bg-[var(--accent-seal-soft)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--accent-seal)] hover:underline"
            >
              [[{tok.label}]]
            </button>
          );
        }
        return (
          <span key={i} className="mx-0.5 inline-flex flex-wrap items-center gap-1">
            {tok.items.map((item, j) => (
              <button
                key={j}
                type="button"
                onClick={() => handleOpenCitation(item.citekey, item.page)}
                title={item.page ? `打开文献 @${item.citekey} 第 ${item.page} 页` : `打开文献 @${item.citekey}`}
                className="inline-flex items-center rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-sunken px-1.5 py-0.5 font-mono text-[12px] text-[var(--accent-indigo)] hover:underline"
              >
                @{item.citekey}
                {item.page ? `, p.${item.page}` : ''}
              </button>
            ))}
          </span>
        );
      })}
    </>
  );
}
