import { toast } from 'sonner';
import {
  buildSourceBibliographyIndex,
  compileManuscriptCitations,
  expandMarkdownTransclusions,
  extractInlineCitations,
  extractMarkdownSectionSlice,
  extractSourceBibMeta,
  parseWikiLinkTarget,
  resolveSingleTransclusion,
  type BibMetadata,
  type CitationStyle,
  type CompiledBibliographyEntry,
  type CompiledManuscriptCitations,
  type InlineCitationItem,
  type Leaf,
  type ParsedCitationCluster,
  type Source
} from '@cure/core';
import { escapeHtmlAttr } from './wikiLinkUtils';

export {
  buildSourceBibliographyIndex,
  compileManuscriptCitations,
  expandMarkdownTransclusions,
  extractInlineCitations,
  extractMarkdownSectionSlice,
  extractSourceBibMeta,
  resolveSingleTransclusion,
  type BibMetadata,
  type CitationStyle,
  type CompiledBibliographyEntry,
  type CompiledManuscriptCitations
};

export interface StaticTransclusionRenderContext {
  leaves: Iterable<Leaf> | ReadonlyMap<string, Leaf>;
  ancestorLeafIds?: ReadonlySet<string>;
  currentLeafId?: string | null;
  depth?: number;
  maxDepth?: number;
}

function escapeText(raw: string): string {
  return raw.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function normalizeTransclusionRaw(raw: string): string {
  let clean = String(raw ?? '').trim();
  if (clean.startsWith('![[') && clean.endsWith(']]')) clean = clean.slice(3, -2).trim();
  else if (clean.startsWith('[[') && clean.endsWith(']]')) clean = clean.slice(2, -2).trim();
  return clean.replace(/\\\|/g, '|');
}

export function renderStaticTransclusionCard(
  raw: string,
  ctx: StaticTransclusionRenderContext | undefined,
  renderMarkdown: (md: string, nextCtx: StaticTransclusionRenderContext) => string
): string {
  const parts = parseWikiLinkTarget(raw);
  const rawTarget = parts.section ? `${parts.title}#${parts.section}` : parts.title;
  const safeTarget = escapeHtmlAttr(rawTarget || raw);
  const label =
    parts.alias ||
    (parts.title && parts.section
      ? `${parts.title} · #${parts.section}`
      : parts.title || (parts.section ? `#${parts.section}` : raw));
  const safeLabel = escapeText(label);
  const maxDepth = ctx?.maxDepth ?? 3;
  const depth = ctx?.depth ?? 0;

  const badgeBox = (badge: string, cycle = false, extra = ''): string =>
    `<div class="cure-transclusion${cycle ? ' cure-transclusion--cycle' : ''}" data-cure-transclusion="${escapeHtmlAttr(raw)}"><div class="cure-transclusion-header"><span class="cure-transclusion-badge">${badge}</span><span class="cure-wikilink cure-transclusion-link" data-wikilink="${safeTarget}" role="link" tabindex="0">${safeLabel}</span>${extra}</div></div>`;

  if (!ctx?.leaves) return badgeBox('嵌入');
  if (depth >= maxDepth) return badgeBox('嵌套达上限', true);

  const res = resolveSingleTransclusion(`![[${raw}]]`, ctx.leaves, {
    ancestorLeafIds: ctx.ancestorLeafIds,
    currentLeafId: ctx.currentLeafId,
    includeSectionHeading: true
  });
  if (res.status === 'cycle') return badgeBox('循环嵌入已拦截', true);
  if (res.status !== 'ok' || !res.leaf) {
    const msg = res.status === 'missing_section' ? `未找到小节 #${escapeText(parts.section ?? '')}` : '未找到源卡片';
    return badgeBox('嵌入', false, `<span class="text-ink-muted">（${msg}）</span>`);
  }

  const nextAncestors = new Set<string>(ctx.ancestorLeafIds ?? []);
  if (ctx.currentLeafId) nextAncestors.add(ctx.currentLeafId);
  nextAncestors.add(res.leaf.id);
  nextAncestors.add(`${res.leaf.id}#${res.parts.sectionSlug ?? ''}`);

  const bodyHtml = res.markdown.trim()
    ? renderMarkdown(res.markdown, {
        leaves: ctx.leaves,
        ancestorLeafIds: nextAncestors,
        currentLeafId: res.leaf.id,
        depth: depth + 1,
        maxDepth
      })
    : '<p>（源卡片暂无正文）</p>';

  return `<div class="cure-transclusion" data-cure-transclusion="${escapeHtmlAttr(raw)}"><div class="cure-transclusion-header"><span class="cure-transclusion-badge">嵌入</span><span class="cure-wikilink cure-transclusion-link" data-wikilink="${safeTarget}" role="link" tabindex="0" title="跳转至源卡片：${safeTarget}">${safeLabel}</span><button type="button" data-edit-host="true" class="cure-wash ml-auto shrink-0 rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[12px] text-ink-muted">修改目标</button></div><div class="cure-transclusion-body">${bodyHtml}</div></div>`;
}

export interface CitationClusterItemSpan {
  item: InlineCitationItem;
  relStart: number;
  relEnd: number;
  text: string;
}

/**
 * Splits a single or multi-citation cluster (`[@smith2024, p. 12; @wang2025, p. 45]`)
 * into per-citekey sub-spans relative to `cluster.raw` so each `@citekey` is independently
 * clickable and carries its own resolved bibliography tooltip.
 */
export function locateCitationClusterItemSpans(
  cluster: ParsedCitationCluster
): CitationClusterItemSpan[] {
  if (cluster.items.length <= 1) {
    const only = cluster.items[0];
    return only
      ? [{ item: only, relStart: 0, relEnd: cluster.raw.length, text: cluster.raw }]
      : [];
  }
  const inner = cluster.raw.slice(1, -1);
  const sepRe = /\s*[;；]\s*/g;
  const spans: CitationClusterItemSpan[] = [];
  let cursor = 0;
  let idx = 0;
  let m: RegExpExecArray | null;
  while ((m = sepRe.exec(inner)) !== null && idx < cluster.items.length) {
    const segText = inner.slice(cursor, m.index);
    const leadWs = segText.length - segText.trimStart().length;
    const trailWs = segText.length - segText.trimEnd().length;
    const relStart = 1 + cursor + leadWs;
    const relEnd = Math.max(relStart, 1 + m.index - trailWs);
    spans.push({
      item: cluster.items[idx]!,
      relStart,
      relEnd,
      text: cluster.raw.slice(relStart, relEnd)
    });
    cursor = m.index + m[0].length;
    idx += 1;
  }
  if (idx < cluster.items.length) {
    const segText = inner.slice(cursor);
    const leadWs = segText.length - segText.trimStart().length;
    const trailWs = segText.length - segText.trimEnd().length;
    const relStart = 1 + cursor + leadWs;
    const relEnd = Math.max(relStart, 1 + inner.length - trailWs);
    spans.push({
      item: cluster.items[idx]!,
      relStart,
      relEnd,
      text: cluster.raw.slice(relStart, relEnd)
    });
  }
  return spans;
}

let cachedTooltipStamp = '';
let cachedTooltipMap = new Map<string, BibMetadata>();

export function syncCitationTooltipIndex(sources: Iterable<Source>): void {
  const active: Source[] = [];
  let count = 0;
  let sum = 0;
  for (const s of sources) {
    if (s.deletedAtHlc !== null) continue;
    active.push(s);
    count += 1;
    sum = (sum + (s.updatedAt || 0) + s.title.length * 31) % 1_000_000_007;
  }
  const stamp = `${count}:${sum}`;
  if (stamp === cachedTooltipStamp) return;
  cachedTooltipStamp = stamp;
  const next = new Map<string, BibMetadata>();
  for (const [key, entry] of buildSourceBibliographyIndex(active).entries()) {
    next.set(key, entry.meta);
  }
  cachedTooltipMap = next;
}

export function resolveCitationTooltip(
  citekey: string,
  locator?: string | null,
  sources?: Iterable<Source>
): string {
  if (sources) syncCitationTooltipIndex(sources);
  const cleanKey = citekey.replace(/^@+/, '').trim();
  const meta = cachedTooltipMap.get(cleanKey.toLowerCase());
  const locPart = locator?.trim() ? ` · ${locator.trim()}` : '';
  if (!meta) {
    return `打开文献 @${cleanKey}${locPart}`;
  }
  const authorLead =
    meta.authors[0]?.family ||
    meta.authorText.split(/[,;，；]/)[0]?.trim() ||
    '';
  const authorYear = [authorLead, meta.year].filter(Boolean).join(', ');
  return `打开文献：${meta.title}${authorYear ? `（${authorYear}）` : ''}${locPart} [@${cleanKey}]`;
}

export function parseCitationLocatorPage(locator: string | null | undefined): number | null {
  if (!locator) return null;
  const m = /(?:p{1,2}\.?\s*|第\s*|^)(\d+)\b/i.exec(locator.trim());
  if (!m) return null;
  const page = Number.parseInt(m[1]!, 10);
  return Number.isFinite(page) && page > 0 ? page : null;
}

export async function navigateToCitation(citekey: string, locator?: string | null): Promise<void> {
  if (typeof window === 'undefined') return;
  const cleanKey = citekey.replace(/^@+/, '').trim();
  if (!cleanKey) return;
  const [{ useVaultStore }, { useUiStore }] = await Promise.all([
    import('../store/vaultStore'),
    import('../store/uiStore')
  ]);
  const hit = buildSourceBibliographyIndex(useVaultStore.getState().sources.values()).get(cleanKey.toLowerCase());
  if (!hit) {
    toast(`未找到引用键 @${cleanKey} 对应的文献`);
    return;
  }
  useUiStore.getState().openSource(hit.source.id, {
    page: parseCitationLocatorPage(locator) ?? undefined
  });
}
