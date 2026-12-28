/**
 * Academic Literature Citation & Bibliography Engine:
 * - Re-exports zero-dependency `.bib` (BibTeX) & `.ris` (RIS) parsers (`./bibParser`)
 * - Embeds & extracts structured bibliographic metadata backward-compatibly inside Schema v5 `Source`
 * - Parses Pandoc-style inline `[@citekey, p. 12; @wang2025]` prose citations outside code spans
 * - Formats in-text citations & deduplicated `参考文献` bibliographies in `GB/T 7714` and `APA 7`
 */

import {
  formatAuthorPlainText,
  parseAuthorList,
  sanitizeCitekey,
  synthesizeCitekey,
  type BibMetadata,
  type CitationStyle
} from './bibParser';
import type { Source } from './types';

export {
  formatAuthorPlainText,
  parseAuthorList,
  parseBibliographyText,
  parseBibTeX,
  parseRis,
  parseSingleBibAuthor,
  sanitizeCitekey,
  synthesizeCitekey,
  type BibAuthor,
  type BibEntryType,
  type BibMetadata,
  type CitationStyle
} from './bibParser';

const BIB_COMMENT_RE = /<!--\s*cure-bib:([\s\S]*?)-->/;

/* ---------- 1. Schema v5 `Source` Metadata Embedding & Lookup ---------- */

export function embedBibMetaInHtml(existingHtml: string, meta: BibMetadata): string {
  const cleanHtml = String(existingHtml ?? '').replace(BIB_COMMENT_RE, '').trim();
  const payload = JSON.stringify(meta).replace(/-->/g, '--\\u003e');
  return cleanHtml ? `${cleanHtml}\n<!--cure-bib:${payload}-->` : `<!--cure-bib:${payload}-->`;
}

export function buildBibSummaryMarkdown(meta: BibMetadata): string {
  const lines: string[] = [`## ${meta.title}`, '', `- **引用键**：\`@${meta.citekey}\``];
  if (meta.authorText) lines.push(`- **作者**：${meta.authorText}`);
  if (meta.year) lines.push(`- **年份**：${meta.year}`);
  if (meta.containerTitle) lines.push(`- **刊物 / 会议**：${meta.containerTitle}`);
  if (meta.volume || meta.issue || meta.pages) {
    const volPart = [meta.volume, meta.issue ? `(${meta.issue})` : ''].filter(Boolean).join('');
    lines.push(`- **卷期页码**：${[volPart, meta.pages].filter(Boolean).join(', ')}`);
  }
  if (meta.doi) lines.push(`- **DOI**：${meta.doi}`);
  if (meta.url) lines.push(`- **链接**：[${meta.url}](${meta.url})`);
  if (meta.abstract) lines.push('', '### 摘要', '', meta.abstract);
  return lines.join('\n');
}

export function extractSourceBibMeta(source: Source): BibMetadata {
  const commentMatch = BIB_COMMENT_RE.exec(source.contentHtml ?? '');
  if (commentMatch?.[1]) {
    try {
      const parsed = JSON.parse(commentMatch[1]) as Partial<BibMetadata>;
      if (parsed && typeof parsed.citekey === 'string' && parsed.citekey.trim()) {
        const authors = Array.isArray(parsed.authors)
          ? parsed.authors
          : parseAuthorList(parsed.authorText ?? source.author ?? '');
        return {
          citekey: sanitizeCitekey(parsed.citekey),
          bibType: parsed.bibType ?? 'article',
          title: parsed.title || source.title || parsed.citekey,
          authors,
          authorText: parsed.authorText || formatAuthorPlainText(authors) || source.author || '',
          year: parsed.year ?? '',
          containerTitle: parsed.containerTitle ?? '',
          publisher: parsed.publisher ?? '',
          volume: parsed.volume ?? '',
          issue: parsed.issue ?? '',
          pages: parsed.pages ?? '',
          doi: parsed.doi ?? '',
          url: parsed.url ?? source.url ?? '',
          abstract: parsed.abstract ?? source.excerpt ?? ''
        };
      }
    } catch {
      // fall through to deterministic synthesis
    }
  }

  const authors = parseAuthorList(source.author ?? '');
  const yearMatch =
    /\b(19\d{2}|20\d{2})\b/.exec(source.title ?? '') ??
    /\b(19\d{2}|20\d{2})\b/.exec(source.siteName ?? '');
  const year = yearMatch
    ? yearMatch[1]!
    : String(new Date(source.createdAt || Date.now()).getFullYear());
  const citekey = synthesizeCitekey({
    authors,
    authorText: source.author,
    year,
    title: source.title,
    fallbackId: source.id
  });

  return {
    citekey,
    bibType: source.kind === 'web' ? 'webpage' : source.kind === 'pdf' ? 'article' : 'misc',
    title: source.title || '未命名文献',
    authors,
    authorText: source.author || formatAuthorPlainText(authors),
    year,
    containerTitle: source.kind === 'web' ? source.siteName : '',
    publisher: '',
    volume: '',
    issue: '',
    pages: '',
    doi: '',
    url: source.url ?? '',
    abstract: source.excerpt ?? ''
  };
}

function normalizeMatchTitle(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\.pdf$/i, '')
    .replace(/[^\p{L}\p{N}\u4e00-\u9fff]+/gu, '');
}

export function matchBibEntryToExistingSource(
  meta: BibMetadata,
  sources: Iterable<Source>
): Source | null {
  const active = [...sources].filter((s) => s.deletedAtHlc === null);
  const cleanDoi = meta.doi.trim().toLowerCase();
  if (cleanDoi) {
    const byDoi = active.find((s) => {
      const existing = extractSourceBibMeta(s);
      return (
        existing.doi.toLowerCase() === cleanDoi || (s.url ?? '').toLowerCase().includes(cleanDoi)
      );
    });
    if (byDoi) return byDoi;
  }
  const targetTitle = normalizeMatchTitle(meta.title);
  if (targetTitle.length >= 6) {
    return (
      active.find(
        (s) =>
          normalizeMatchTitle(s.title) === targetTitle ||
          normalizeMatchTitle(s.siteName ?? '') === targetTitle
      ) ?? null
    );
  }
  return null;
}

export function buildSourceBibliographyIndex(
  sources: Iterable<Source>
): Map<string, { source: Source; meta: BibMetadata }> {
  const map = new Map<string, { source: Source; meta: BibMetadata }>();
  for (const src of sources) {
    if (src.deletedAtHlc !== null) continue;
    const baseMeta = extractSourceBibMeta(src);
    let key = baseMeta.citekey;
    let suffix = 2;
    while (map.has(key.toLowerCase()) && map.get(key.toLowerCase())!.source.id !== src.id) {
      key = `${baseMeta.citekey}_${suffix++}`;
    }
    const finalMeta = key === baseMeta.citekey ? baseMeta : { ...baseMeta, citekey: key };
    map.set(key.toLowerCase(), { source: src, meta: finalMeta });
  }
  return map;
}

/* ---------- 2. Inline `[@citekey, p. N]` Parser & GB/T 7714 / APA 7 Compiler ---------- */

export interface InlineCitationItem {
  citekey: string;
  locator: string | null;
  prefix: string | null;
}

export interface ParsedCitationCluster {
  raw: string;
  index: number;
  length: number;
  items: InlineCitationItem[];
}

const BRACKET_CLUSTER_RE =
  /\[([^[\]\n]*@[A-Za-z0-9_\u4e00-\u9fff][\w:.\-\u4e00-\u9fff]*[^[\]\n]*)\]/g;

export function extractInlineCitations(markdown: string): ParsedCitationCluster[] {
  if (!markdown || !markdown.includes('@')) return [];
  const masked = markdown
    .replace(/(?:`{3,}|~{3,})[\s\S]*?(?:`{3,}|~{3,})/g, (m) => ' '.repeat(m.length))
    .replace(/`[^`\n]+`/g, (m) => ' '.repeat(m.length));

  const out: ParsedCitationCluster[] = [];
  BRACKET_CLUSTER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = BRACKET_CLUSTER_RE.exec(masked)) !== null) {
    const prevChar = m.index > 0 ? masked[m.index - 1] : '';
    const nextChar = masked[m.index + m[0].length] ?? '';
    if (prevChar === '!' || nextChar === '(') continue;

    const raw = markdown.slice(m.index, m.index + m[0].length);
    const inner = raw.slice(1, -1);
    const segments = inner.split(/\s*[;；]\s*/);
    const items: InlineCitationItem[] = [];
    let validCluster = true;

    for (const seg of segments) {
      const atMatch = /^(.*?)@([A-Za-z0-9_\u4e00-\u9fff][\w:.\-\u4e00-\u9fff]*)(.*)$/u.exec(
        seg.trim()
      );
      if (!atMatch) {
        validCluster = false;
        break;
      }
      const pre = atMatch[1]!.trim();
      if (pre && /[A-Za-z0-9._+-]$/.test(pre)) {
        validCluster = false;
        break;
      }
      const citekey = atMatch[2]!.replace(/[.,;:]+$/, '');
      const locator = atMatch[3]!.replace(/^\s*[,，]\s*/, '').trim();
      items.push({
        citekey,
        prefix: pre || null,
        locator: locator || null
      });
    }

    if (validCluster && items.length > 0) {
      out.push({ raw, index: m.index, length: raw.length, items });
    }
  }
  return out;
}

export function formatReferenceEntry(
  meta: BibMetadata,
  number: number,
  style: CitationStyle
): string {
  if (style === 'apa7') {
    const authorStr =
      meta.authors.length > 0
        ? meta.authors
            .map((a) => {
              if (!a.given) return a.family;
              const initials = a.given
                .split(/[\s.-]+/)
                .filter(Boolean)
                .map((p) => `${p[0]!.toUpperCase()}.`)
                .join(' ');
              return `${a.family}, ${initials}`;
            })
            .join(', ')
        : meta.authorText || '佚名';
    const yearStr = meta.year ? `(${meta.year}).` : '(n.d.).';
    const containerPart = meta.containerTitle
      ? ` *${meta.containerTitle}*${meta.volume ? `, *${meta.volume}*` : ''}${meta.issue ? `(${meta.issue})` : ''}${meta.pages ? `, ${meta.pages}` : ''}.`
      : meta.publisher
        ? ` ${meta.publisher}.`
        : '';
    const linkPart = meta.doi
      ? ` https://doi.org/${meta.doi}`
      : meta.url
        ? ` ${meta.url}`
        : '';
    return `${authorStr} ${yearStr} ${meta.title}.${containerPart}${linkPart}`
      .replace(/\s+/g, ' ')
      .trim();
  }

  const typeCode =
    meta.bibType === 'article'
      ? 'J'
      : meta.bibType === 'inproceedings'
        ? 'C'
        : meta.bibType === 'book'
          ? 'M'
          : meta.bibType === 'thesis'
            ? 'D'
            : meta.bibType === 'report'
              ? 'R'
              : meta.bibType === 'webpage'
                ? 'EB/OL'
                : 'Z';
  const gbtAuthors =
    meta.authors.length > 0
      ? meta.authors
          .slice(0, 3)
          .map((a) => (a.given ? `${a.family} ${a.given}` : a.family))
          .join(', ') +
        (meta.authors.length > 3
          ? meta.authors[0] && /[\u4e00-\u9fff]/.test(meta.authors[0].family)
            ? ', 等'
            : ', et al'
          : '')
      : meta.authorText || '佚名';
  const venueParts: string[] = [];
  if (meta.containerTitle) venueParts.push(meta.containerTitle);
  else if (meta.publisher) venueParts.push(meta.publisher);
  if (meta.year) venueParts.push(meta.year);
  const volIssue = `${meta.volume}${meta.issue ? `(${meta.issue})` : ''}`;
  const tail = [venueParts.join(', '), volIssue].filter(Boolean).join(', ');
  const pageSuffix = meta.pages ? `: ${meta.pages}` : '';
  const doiSuffix = meta.doi ? `. DOI:${meta.doi}` : meta.url ? `. ${meta.url}` : '';
  return `[${number}] ${gbtAuthors}. ${meta.title}[${typeCode}]${tail ? `. ${tail}` : ''}${pageSuffix}${doiSuffix}.`
    .replace(/\.\./g, '.')
    .trim();
}

export interface CompiledBibliographyEntry {
  number: number;
  citekey: string;
  sourceId: string | null;
  meta: BibMetadata;
  formattedText: string;
}

export interface CompiledManuscriptCitations {
  style: CitationStyle;
  entries: CompiledBibliographyEntry[];
  byCitekey: Map<string, CompiledBibliographyEntry>;
  transformMarkdown: (md: string) => string;
  formatBibliographyMarkdown: (headingTitle?: string) => string;
}

export function compileManuscriptCitations(
  markdownBlocks: readonly string[],
  sources: Iterable<Source>,
  style: CitationStyle = 'gbt7714'
): CompiledManuscriptCitations {
  const sourceIndex = buildSourceBibliographyIndex(sources);
  const orderedKeys: string[] = [];
  const seenKeys = new Set<string>();

  for (const blk of markdownBlocks) {
    for (const cluster of extractInlineCitations(blk)) {
      for (const item of cluster.items) {
        const lower = item.citekey.toLowerCase();
        if (!seenKeys.has(lower)) {
          seenKeys.add(lower);
          orderedKeys.push(item.citekey);
        }
      }
    }
  }

  const rawEntries = orderedKeys.map((rawKey) => {
    const hit = sourceIndex.get(rawKey.toLowerCase());
    const meta: BibMetadata = hit
      ? hit.meta
      : {
          citekey: rawKey,
          bibType: 'misc',
          title: rawKey,
          authors: [{ family: rawKey, given: '' }],
          authorText: rawKey,
          year: '',
          containerTitle: '',
          publisher: '',
          volume: '',
          issue: '',
          pages: '',
          doi: '',
          url: '',
          abstract: ''
        };
    return {
      citekey: meta.citekey,
      lookupKey: rawKey.toLowerCase(),
      sourceId: hit?.source.id ?? null,
      meta
    };
  });

  if (style === 'apa7') {
    rawEntries.sort(
      (a, b) =>
        (a.meta.authorText || a.citekey).localeCompare(b.meta.authorText || b.citekey) ||
        a.meta.year.localeCompare(b.meta.year)
    );
  }

  const entries: CompiledBibliographyEntry[] = [];
  const byCitekey = new Map<string, CompiledBibliographyEntry>();
  rawEntries.forEach((re, idx) => {
    const number = idx + 1;
    const entry: CompiledBibliographyEntry = {
      number,
      citekey: re.citekey,
      sourceId: re.sourceId,
      meta: re.meta,
      formattedText: formatReferenceEntry(re.meta, number, style)
    };
    entries.push(entry);
    byCitekey.set(re.lookupKey, entry);
    byCitekey.set(re.citekey.toLowerCase(), entry);
  });

  const formatCluster = (cluster: ParsedCitationCluster): string => {
    if (style === 'apa7') {
      const parts = cluster.items.map((it) => {
        const hit = byCitekey.get(it.citekey.toLowerCase());
        const m = hit?.meta;
        const firstFam = m?.authors[0]?.family || m?.authorText || it.citekey;
        const authorShort =
          m && m.authors.length > 2
            ? /[\u4e00-\u9fff]/.test(firstFam)
              ? `${firstFam} 等`
              : `${firstFam} et al.`
            : m && m.authors.length === 2
              ? `${firstFam} & ${m.authors[1]!.family}`
              : firstFam;
        const core = [authorShort, m?.year || 'n.d.', it.locator].filter(Boolean).join(', ');
        return it.prefix ? `${it.prefix} ${core}` : core;
      });
      return `(${parts.join('; ')})`;
    }
    const parts = cluster.items.map((it) => {
      const hit = byCitekey.get(it.citekey.toLowerCase());
      const num = hit ? String(hit.number) : it.citekey;
      const core = it.locator ? `${num}, ${it.locator}` : num;
      return it.prefix ? `${it.prefix} ${core}` : core;
    });
    return `[${parts.join('; ')}]`;
  };

  const transformMarkdown = (md: string): string => {
    const clusters = extractInlineCitations(md);
    if (clusters.length === 0) return md;
    let out = md;
    for (let i = clusters.length - 1; i >= 0; i--) {
      const cl = clusters[i]!;
      out = `${out.slice(0, cl.index)}${formatCluster(cl)}${out.slice(cl.index + cl.length)}`;
    }
    return out;
  };

  const formatBibliographyMarkdown = (headingTitle = '参考文献'): string => {
    if (entries.length === 0) return '';
    return [`## ${headingTitle}`, '', ...entries.map((e) => e.formattedText)].join('\n\n');
  };

  return { style, entries, byCitekey, transformMarkdown, formatBibliographyMarkdown };
}
