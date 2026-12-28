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
  type Leaf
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

  return `<div class="cure-transclusion" data-cure-transclusion="${escapeHtmlAttr(raw)}"><div class="cure-transclusion-header"><span class="cure-transclusion-badge">嵌入</span><span class="cure-wikilink cure-transclusion-link" data-wikilink="${safeTarget}" role="link" tabindex="0" title="跳转至源卡片：${safeTarget}">${safeLabel}</span></div><div class="cure-transclusion-body">${bodyHtml}</div></div>`;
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
