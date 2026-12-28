/**
 * Client-side manuscript metrics, transclusion/citation compilation, BibTeX `.bib` serializer &
 * multi-format export bridge (`.pdf`, `.docx`, `.html`, `.zip`, `.md`, `.bib`).
 */
import { zipSync, type Zippable } from 'fflate';
import {
  buildSourceBibliographyIndex, compileManuscriptCitations, countMixedText, expandMarkdownTransclusions,
  parseLeafAssetData, projectDeskToManuscript, sanitizeFilename, shiftMarkdownHeadings, type Annotation, type CitationStyle,
  type CompiledBibliographyEntry, type CompiledManuscriptCitations, type Folio, type Leaf, type ManuscriptProjection,
  type Placement, type Source, type Thread
} from '@cure/core';
import { flushAllRegisteredEditors } from '../../editor/editorFlushRegistry';
import { markdownToHtml } from '../../editor/markdownCodec';
import { desktopApi, isElectronEnv } from '../../store/api';
import { useVaultStore } from '../../store/vaultStore';
import { base64ToUint8 } from '../../store/ydocHub';
import {
  buildClientDocxBytes, escHtml, parseBlobIdFromUrl, type ClientBlobMedia, type PreparedClientChapter
} from './manuscriptClientDocx';

export type ManuscriptExportFormat = 'pdf' | 'docx' | 'html' | 'zip' | 'md' | 'bib';
export interface ManuscriptLiveMetrics {
  cjkChars: number; latinWords: number; nonSpaceChars: number;
  sectionCount: number; asideCount: number; estimatedMinutes: number;
}

const CJK_CHARS_PER_MINUTE = 380, LATIN_WORDS_PER_MINUTE = 220, MAX_CLIENT_INLINE_BYTES = 8 * 1024 * 1024;
const MD_IMG_RE = /!\[([^\]]*)\]\((<[^>\n]+>|[^)\s]+)(\s+"[^"]*")?\)/g;
const BIBTEX_TYPES: Readonly<Record<string, string>> = {
  article: 'article', inproceedings: 'inproceedings', book: 'book',
  thesis: 'phdthesis', report: 'techreport', webpage: 'online', misc: 'misc'
};
function escBib(raw: string): string {
  const s = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/\s+/g, ' ').trim();
  if (!s.includes('{') && !s.includes('}')) return s;
  const drop = new Set<number>(), openStack: number[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && i + 1 < s.length) { i += 1; continue; }
    if (s[i] === '{') openStack.push(i);
    else if (s[i] === '}') { if (openStack.length > 0) openStack.pop(); else drop.add(i); }
  }
  for (const idx of openStack) drop.add(idx);
  return drop.size === 0 ? s : [...s].filter((_, idx) => !drop.has(idx)).join('');
}

export function serializeBibTeX(
  sources: Iterable<Source>,
  opts?: { onlyCitekeys?: Iterable<string> | null; onlySourceIds?: Iterable<string> | null }
): string {
  const index = buildSourceBibliographyIndex(sources);
  const keySet = opts?.onlyCitekeys ? new Set([...opts.onlyCitekeys].map((k) => k.toLowerCase())) : null;
  const idSet = opts?.onlySourceIds ? new Set([...opts.onlySourceIds]) : null;
  const entries: string[] = [];
  for (const { source, meta } of index.values()) {
    if ((keySet || idSet) && !((keySet && keySet.has(meta.citekey.toLowerCase())) || (idSet && idSet.has(source.id)))) continue;
    const bt = BIBTEX_TYPES[meta.bibType] ?? 'misc';
    const authors = meta.authors.length > 0
      ? meta.authors.map((a) => (a.given ? `${a.family}, ${a.given}` : a.family)).join(' and ')
      : meta.authorText;
    const fields: Array<[string, string]> = [
      ['title', meta.title], ['author', authors], ['year', meta.year],
      [bt === 'inproceedings' ? 'booktitle' : 'journal', meta.containerTitle],
      [bt === 'phdthesis' ? 'school' : bt === 'techreport' ? 'institution' : 'publisher', meta.publisher],
      ['volume', meta.volume], ['number', meta.issue], ['pages', meta.pages],
      ['doi', meta.doi], ['url', meta.url], ['abstract', meta.abstract]
    ];
    const body = fields.filter(([, v]) => escBib(v).length > 0).map(([k, v]) => `  ${k} = {${escBib(v)}}`).join(',\n');
    entries.push(`@${bt}{${meta.citekey},\n${body}\n}`);
  }
  return entries.length > 0 ? `${entries.join('\n\n')}\n` : '';
}

export function computeManuscriptMetrics(projection: ManuscriptProjection, titleDraft: string): ManuscriptLiveMetrics {
  const titleCounts = countMixedText(titleDraft);
  let cjkChars = projection.totalCjkChars + titleCounts.cjk;
  let latinWords = projection.totalLatinWords + titleCounts.latinWords;
  let nonSpaceChars = titleDraft.replace(/\s+/g, '').length;
  let asideCount = 0;
  for (const item of projection.flatBody) {
    nonSpaceChars += item.leaf.plainText.replace(/\s+/g, '').length;
    if (item.placement.bridgeNote.trim()) {
      const bc = countMixedText(item.placement.bridgeNote);
      cjkChars += bc.cjk; latinWords += bc.latinWords;
      nonSpaceChars += item.placement.bridgeNote.replace(/\s+/g, '').length;
    }
    asideCount += item.asides.length;
  }
  const rawMinutes = cjkChars / CJK_CHARS_PER_MINUTE + latinWords / LATIN_WORDS_PER_MINUTE;
  const estimatedMinutes = cjkChars + latinWords === 0 ? 0 : Math.max(1, Math.ceil(rawMinutes));
  return { cjkChars, latinWords, nonSpaceChars, sectionCount: projection.flatBody.length, asideCount, estimatedMinutes };
}

function cardMarkdownWithAsset(leaf: { title: string; kind: string; contentMd: string; widgetData: Record<string, unknown> }): string {
  if (leaf.kind === 'asset') {
    const asset = parseLeafAssetData(leaf.widgetData);
    if (asset?.assetType === 'image' && asset.blobId && !leaf.contentMd.includes('cure-blob://')) {
      const alt = (leaf.title || asset.filename || '图片').replace(/[\[\]\r\n]+/g, ' ').trim();
      const img = `![${alt}](cure-blob://vault/${encodeURIComponent(asset.blobId)})`;
      return asset.caption?.trim() ? `${img}\n\n*${asset.caption.trim()}*` : img;
    }
  }
  return leaf.contentMd;
}

export function compileLiveManuscriptBibliography(
  projection: ManuscriptProjection, leaves: ReadonlyMap<string, Leaf>,
  sources: ReadonlyMap<string, Source>, style: CitationStyle
): CompiledManuscriptCitations {
  const chunks: string[] = [];
  for (const item of projection.flatBody) {
    const raw = cardMarkdownWithAsset(item.leaf);
    chunks.push(raw.includes('![[') ? expandMarkdownTransclusions(raw, leaves, { maxDepth: 3, currentLeafId: item.leaf.id }) : raw);
    for (const aside of item.asides) {
      const aRaw = cardMarkdownWithAsset(aside.leaf);
      chunks.push(aRaw.includes('![[') ? expandMarkdownTransclusions(aRaw, leaves, { maxDepth: 3, currentLeafId: aside.leaf.id }) : aRaw);
    }
  }
  for (const aside of projection.unanchoredAsides) {
    const aRaw = cardMarkdownWithAsset(aside.leaf);
    chunks.push(aRaw.includes('![[') ? expandMarkdownTransclusions(aRaw, leaves, { maxDepth: 3, currentLeafId: aside.leaf.id }) : aRaw);
  }
  return compileManuscriptCitations(chunks, sources.values(), style);
}

function formatLeafCitation(
  leaf: { sourceId: string | null; sourcePage: number | null; sourceAnnotationId: string | null },
  sources: ReadonlyMap<string, Source>, annotations: ReadonlyMap<string, Annotation>
): string | null {
  if (!leaf.sourceId) return null;
  const src = sources.get(leaf.sourceId);
  if (!src) return null;
  const ann = leaf.sourceAnnotationId ? annotations.get(leaf.sourceAnnotationId) : undefined;
  const parts = [`来源：《${src.title || '未命名文献'}》`];
  if (src.author?.trim()) parts.push(`（${src.author.trim()}）`);
  const page = leaf.sourcePage ?? (ann && ann.page > 0 ? ann.page : null);
  if (page) parts.push(`，第 ${page} 页`);
  if (ann?.quote?.trim()) parts.push(`：“${ann.quote.trim().replace(/\s+/g, ' ')}”`);
  return parts.join('');
}

function detectClientImage(bytes: Uint8Array, fallbackMime?: string): { ext: ClientBlobMedia['ext']; mime: string } | null {
  if (bytes.byteLength >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return { ext: 'png', mime: 'image/png' };
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
  if (bytes.byteLength >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return { ext: 'gif', mime: 'image/gif' };
  if (bytes.byteLength >= 12 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return { ext: 'webp', mime: 'image/webp' };
  if (fallbackMime === 'image/png') return { ext: 'png', mime: 'image/png' };
  if (fallbackMime === 'image/jpeg') return { ext: 'jpg', mime: 'image/jpeg' };
  return null;
}

function prepareClientManuscript(params: {
  projection: ManuscriptProjection; leaves: ReadonlyMap<string, Leaf>;
  sources: ReadonlyMap<string, Source>; annotations: ReadonlyMap<string, Annotation>; citationStyle: CitationStyle;
}): {
  chapters: PreparedClientChapter[]; bibliography: CompiledBibliographyEntry[];
  citedSourceIds: Set<string>; hasCrossDeskTransclusion: boolean;
} {
  const deskLeafIds = new Set<string>(), citedSourceIds = new Set<string>();
  for (const bi of params.projection.flatBody) {
    deskLeafIds.add(bi.leaf.id);
    if (bi.leaf.sourceId) citedSourceIds.add(bi.leaf.sourceId);
    for (const a of bi.asides) {
      deskLeafIds.add(a.leaf.id);
      if (a.leaf.sourceId) citedSourceIds.add(a.leaf.sourceId);
    }
  }
  for (const a of params.projection.unanchoredAsides) {
    deskLeafIds.add(a.leaf.id);
    if (a.leaf.sourceId) citedSourceIds.add(a.leaf.sourceId);
  }
  const deskOnlyLeaves = new Map([...deskLeafIds].flatMap((id) => {
    const l = params.leaves.get(id);
    return l ? [[id, l] as const] : [];
  }));
  let hasCrossDeskTransclusion = false;
  const expand = (raw: string, leafId: string): string => {
    if (!raw.includes('![[')) return raw;
    const expanded = expandMarkdownTransclusions(raw, params.leaves, { maxDepth: 3, currentLeafId: leafId });
    if (!hasCrossDeskTransclusion && expandMarkdownTransclusions(raw, deskOnlyLeaves, { maxDepth: 3, currentLeafId: leafId }) !== expanded) {
      hasCrossDeskTransclusion = true;
    }
    return expanded;
  };

  const mdChunks: string[] = [];
  const chapters: PreparedClientChapter[] = params.projection.chapters.map((chap) => {
    const shiftBase = chap.title.trim() ? Math.min(3, Math.max(1, chap.depth || 1)) : 0;
    const cards = chap.items.map((it) => {
      const shifted = shiftMarkdownHeadings(expand(cardMarkdownWithAsset(it.leaf).trim(), it.leaf.id), shiftBase + it.placement.headingShift);
      mdChunks.push(shifted);
      const asides = it.asides.map((a) => {
        const aMd = expand(cardMarkdownWithAsset(a.leaf).trim(), a.leaf.id);
        mdChunks.push(aMd);
        return { label: a.relationLabel || '旁注', contentMd: aMd, citation: formatLeafCitation(a.leaf, params.sources, params.annotations) };
      });
      return { bridgeNote: it.placement.bridgeNote.trim(), contentMd: shifted, citation: formatLeafCitation(it.leaf, params.sources, params.annotations), asides };
    });
    return { title: chap.title.trim(), depth: shiftBase, cards };
  });

  if (params.projection.unanchoredAsides.length > 0) {
    const extraAsides = params.projection.unanchoredAsides.map((a) => {
      const aMd = expand(cardMarkdownWithAsset(a.leaf).trim(), a.leaf.id);
      mdChunks.push(aMd);
      return {
        label: a.relationLabel || '旁注',
        contentMd: aMd,
        citation: formatLeafCitation(a.leaf, params.sources, params.annotations)
      };
    });
    const lastCard = chapters[chapters.length - 1]?.cards.at(-1);
    if (lastCard) lastCard.asides.push(...extraAsides);
    else chapters.push({ title: '', depth: 0, cards: [{ bridgeNote: '', contentMd: '', citation: null, asides: extraAsides }] });
  }

  const compiled = compileManuscriptCitations(mdChunks, params.sources.values(), params.citationStyle);
  for (const e of compiled.entries) if (e.sourceId) citedSourceIds.add(e.sourceId);
  if (compiled.entries.length > 0) {
    for (const ch of chapters) for (const c of ch.cards) {
      c.contentMd = compiled.transformMarkdown(c.contentMd);
      c.asides = c.asides.map((a) => ({ ...a, contentMd: compiled.transformMarkdown(a.contentMd) }));
    }
  }
  return { chapters, bibliography: compiled.entries, citedSourceIds, hasCrossDeskTransclusion };
}

async function preloadReferencedImages(
  chapters: readonly PreparedClientChapter[], projection: ManuscriptProjection
): Promise<Map<string, ClientBlobMedia>> {
  const wanted = new Map<string, { filename?: string; mime?: string }>();
  for (const bi of projection.flatBody) {
    if (bi.leaf.kind === 'asset') {
      const a = parseLeafAssetData(bi.leaf.widgetData);
      if (a?.blobId) wanted.set(a.blobId, { filename: a.filename, mime: a.mime });
    }
  }
  const collect = (md: string): void => {
    for (const m of md.matchAll(MD_IMG_RE)) {
      const id = parseBlobIdFromUrl((m[2] ?? '').replace(/^<|>$/g, ''));
      if (id && !wanted.has(id)) wanted.set(id, { filename: m[1]?.trim() || undefined });
    }
  };
  for (const ch of chapters) for (const c of ch.cards) { collect(c.contentMd); for (const a of c.asides) collect(a.contentMd); }
  const resolved = new Map<string, ClientBlobMedia>();
  for (const [blobId, meta] of wanted.entries()) {
    try {
      const b64 = await desktopApi.readBlobBase64(blobId);
      if (!b64) continue;
      const bytes = base64ToUint8(b64), info = detectClientImage(bytes, meta.mime);
      if (!info) continue;
      const stem = (meta.filename || 'image').replace(/\.[A-Za-z0-9]{1,6}$/, '').trim() || 'image';
      const assetName = `${blobId.slice(0, 12)}-${sanitizeFilename(stem, info.ext, 72).replace(/\s+/g, '-')}`;
      resolved.set(blobId, { blobId, base64: b64, bytes, ext: info.ext, mime: info.mime, assetName });
    } catch {}
  }
  return resolved;
}

function triggerBrowserDownload(bytes: Uint8Array | string, mime: string, filename: string): void {
  const part: BlobPart = typeof bytes === 'string' ? bytes : (bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  const url = URL.createObjectURL(new Blob([part], { type: mime }));
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1200);
}

function triggerPrintPreviewFallback(html: string): boolean {
  if (typeof document === 'undefined' || typeof window === 'undefined') return false;
  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
  iframe.srcdoc = html;
  iframe.onload = () => {
    try { iframe.contentWindow?.focus(); iframe.contentWindow?.print(); }
    finally { window.setTimeout(() => iframe.remove(), 1200); }
  };
  document.body.appendChild(iframe);
  return true;
}

function assemblePreparedMarkdown(
  title: string, chapters: readonly PreparedClientChapter[],
  bibliography: readonly CompiledBibliographyEntry[], rewriteImg: (md: string) => string = (m) => m
): string {
  const parts: string[] = [`# ${title}\n`], footnotes: string[] = [];
  for (const ch of chapters) {
    if (ch.title) parts.push(`${'#'.repeat(Math.min(6, Math.max(2, ch.depth + 1)))} ${ch.title}\n`);
    for (const c of ch.cards) {
      if (c.bridgeNote) parts.push(`*${c.bridgeNote}*\n`);
      let body = rewriteImg(c.contentMd.trim());
      const refs: string[] = [];
      if (c.citation) { footnotes.push(c.citation); refs.push(`[^${footnotes.length}]`); }
      for (const a of c.asides) {
        footnotes.push(`**${a.label}**：${rewriteImg(a.contentMd.trim())}${a.citation ? ` （${a.citation}）` : ''}`);
        refs.push(`[^${footnotes.length}]`);
      }
      if (refs.length > 0) body = body ? `${body} ${refs.join('')}` : refs.join('');
      if (body) parts.push(`${body}\n`);
    }
  }
  if (bibliography.length > 0) parts.push('## 参考文献\n', ...bibliography.map((e) => `${e.formattedText}\n`));
  if (footnotes.length > 0) parts.push('---\n', ...footnotes.map((fn, idx) => `[^${idx + 1}]: ${fn}`), '');
  return parts.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

function formatReferenceHtml(formattedText: string): string {
  const escaped = escHtml(formattedText);
  return escaped.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
}

export function renderPreparedHtml(
  title: string, chapters: readonly PreparedClientChapter[],
  bibliography: readonly CompiledBibliographyEntry[], mediaMap: ReadonlyMap<string, ClientBlobMedia>
): string {
  const renderBlockHtml = (md: string): string => {
    const raw = markdownToHtml(md, { renderStaticEnhancements: true });
    return raw
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<img\b([^>]*)>/gi, (full, attrs: string) => {
        const blobAttr = /\bdata-cure-blob-id="([^"]*)"/i.exec(attrs)?.[1];
        const srcAttr = /\bsrc="([^"]*)"/i.exec(attrs)?.[1] ?? '';
        const bid = blobAttr || parseBlobIdFromUrl(srcAttr);
        if (!bid) return full;
        const m = mediaMap.get(bid);
        return m && m.bytes.byteLength <= MAX_CLIENT_INLINE_BYTES
          ? full.replace(/\bsrc="[^"]*"/i, `src="data:${m.mime};base64,${m.base64}"`)
          : '<span class="cure-missing-img">[图片未内联]</span>';
      });
  };
  const hasAsides = chapters.some((ch) => ch.cards.some((c) => c.asides.length > 0));
  let asideIdx = 0;
  const secHtml = chapters.map((ch) => {
    const head = ch.title ? `<h2 class="cure-sec-heading">${escHtml(ch.title)}</h2>` : '';
    const rows = ch.cards.map((c) => {
      const bridge = c.bridgeNote ? `<p class="cure-bridge">${escHtml(c.bridgeNote)}</p>` : '';
      const cit = c.citation ? `<footer class="cure-citation">${escHtml(c.citation)}</footer>` : '';
      const margin = hasAsides
        ? `<aside class="cure-margin-col">${c.asides.map((a) => `<div class="cure-aside-card"><div class="cure-aside-label">[${++asideIdx}] ${escHtml(a.label)}</div>${renderBlockHtml(a.contentMd)}${a.citation ? `<div class="cure-aside-cit">${escHtml(a.citation)}</div>` : ''}</div>`).join('')}</aside>`
        : '';
      return `<div class="cure-row"><div class="cure-body-col">${bridge}${renderBlockHtml(c.contentMd)}${cit}</div>${margin}</div>`;
    }).join('\n');
    return `<section class="cure-section">${head}${rows}</section>`;
  }).join('\n');
  const bibHtml = bibliography.length > 0
    ? `<section class="cure-section"><h2 class="cure-sec-heading">参考文献</h2>${bibliography.map((e) => `<p class="cure-bib-item">${formatReferenceHtml(e.formattedText)}</p>`).join('')}</section>`
    : '';
  const cols = hasAsides ? 'minmax(0, 680px) 248px' : 'minmax(0, 680px)';
  const monoStack = '"JetBrains Mono", "Cascadia Mono", Consolas, "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei UI", monospace';
  return `<!DOCTYPE html>\n<html lang="zh-CN"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${escHtml(title)}</title><style>
    * { box-sizing: border-box; } html, body { margin: 0; background: #faf8f4; color: #24211e; font-family: "Newsreader", "Songti SC", "Noto Serif CJK SC", Georgia, serif; font-size: 16px; line-height: 1.78; }
    main { max-width: ${hasAsides ? '1020px' : '720px'}; margin: 0 auto; padding: 48px 28px 80px; }
    h1 { font-size: 30px; margin: 0 0 32px; padding-bottom: 18px; border-bottom: 1px solid rgba(36,33,30,0.14); max-width: 680px; text-wrap: balance; }
    .cure-sec-heading { font-size: 22px; max-width: 680px; border-bottom: 1px solid rgba(36,33,30,0.13); padding-bottom: 8px; break-after: avoid; text-wrap: balance; }
    :is(h1, h2, h3, h4):lang(en) { letter-spacing: -0.015em; }
    .cure-row { display: grid; grid-template-columns: ${cols}; gap: 36px; align-items: start; margin-bottom: 22px; }
    .cure-body-col { overflow-wrap: break-word; line-break: strict; }
    table { width: 100%; border-collapse: collapse; margin: 14px 0; font-size: 14px; font-variant-numeric: tabular-nums; } th, td { border: 1px solid rgba(36,33,30,0.16); padding: 7px 11px; } th { background: #f1eee8; font-weight: 600; }
    blockquote { margin: 14px 0; padding: 10px 16px; border-left: 3px solid #a63a2b; background: rgba(166,58,43,0.05); font-size: 15px; }
    code { font-family: ${monoStack}; font-size: max(12px, 0.875em); line-height: 1; background: #f1eee8; padding: 2px 6px; border-radius: 4px; box-decoration-break: clone; -webkit-box-decoration-break: clone; }
    pre { font-family: ${monoStack}; padding: 14px; background: #f1eee8; border-radius: 8px; overflow-x: auto; font-size: 13px; } pre code { padding: 0; background: none; font-size: 13px; line-height: 1.6; }
    img { max-width: 100%; border-radius: 8px; } .cure-citation, .cure-aside-cit { margin-top: 6px; font-size: 12px; font-variant-numeric: tabular-nums; color: #335884; }
    .cure-margin-col { display: flex; flex-direction: column; gap: 12px; font-size: 13px; } .cure-aside-card { padding: 10px 12px; border-left: 2.5px solid #a63a2b; background: #fff; border-radius: 8px; font-size: 13px; }
    .cure-aside-label { font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; color: #a63a2b; margin-bottom: 4px; } .cure-bib-item { max-width: 680px; margin: 0 0 10px; padding-left: 28px; text-indent: -28px; font-size: 14.5px; font-variant-numeric: tabular-nums; }
    @media print { @page { size: A4; margin: 18mm 16mm; } html, body { background: #fff !important; font-size: 14px; } main { max-width: 100%; padding: 0; } }
  </style></head><body><main><h1>${escHtml(title)}</h1>${secHtml}${bibHtml}</main></body></html>`;
}

type DesktopExportBridge = {
  exportManuscript?: (params: {
    deskId: string; format: Exclude<ManuscriptExportFormat, 'pdf'>;
    suggestedName: string; citationStyle?: CitationStyle;
  }) => Promise<{ saved: boolean; filePath?: string }>;
  exportManuscriptPdf?: (params: {
    deskId?: string | null; suggestedName: string; citationStyle?: CitationStyle; html?: string;
  }) => Promise<{ saved: boolean; filePath?: string }>;
};

export async function runManuscriptExport(params: {
  format: ManuscriptExportFormat; projection: ManuscriptProjection; title: string;
  sources: ReadonlyMap<string, Source>; annotations: ReadonlyMap<string, Annotation>;
  leaves?: ReadonlyMap<string, Leaf>; citationStyle?: CitationStyle;
}): Promise<{ saved: boolean; filename: string }> {
  flushAllRegisteredEditors();
  const cleanTitle = params.title.trim() || params.projection.desk.title.trim() || '未命名笔记';
  const citationStyle: CitationStyle = params.citationStyle ?? 'gbt7714';
  const storeBeforeDrain = useVaultStore.getState();
  const liveDeskBefore = storeBeforeDrain.desks.get(params.projection.desk.id);
  if (liveDeskBefore && params.title.trim() && liveDeskBefore.title !== cleanTitle) {
    storeBeforeDrain.renameDesk(liveDeskBefore.id, cleanTitle);
  }
  try {
    await desktopApi.ackFlushBeforeClose?.('pre-export-drain');
  } catch {
    // ignore in standalone browser preview
  }
  if (!params.leaves && !useVaultStore.getState().allLeavesLoaded) await useVaultStore.getState().ensureAllLeavesLoaded();
  const latestStore = useVaultStore.getState();
  const leaves = params.leaves ?? latestStore.leaves;
  let activeProjection = params.projection;
  const liveDesk = latestStore.desks.get(params.projection.desk.id);
  if (!params.leaves && liveDesk) {
    const deskId = liveDesk.id;
    const placements: Placement[] = [];
    for (const id of latestStore.placementIdsByDesk.get(deskId) ?? []) {
      const p = latestStore.placements.get(id);
      if (p) placements.push(p);
    }
    const folios: Folio[] = [];
    for (const id of latestStore.folioIdsByDesk.get(deskId) ?? []) {
      const f = latestStore.folios.get(id);
      if (f) folios.push(f);
    }
    const threads: Thread[] = [];
    for (const id of latestStore.threadIdsByDesk.get(deskId) ?? []) {
      const t = latestStore.threads.get(id);
      if (t) threads.push(t);
    }
    activeProjection = projectDeskToManuscript({
      desk: liveDesk,
      placements,
      folios,
      threads,
      leavesById: leaves
    });
  }
  const prepared = prepareClientManuscript({
    projection: activeProjection, leaves, sources: params.sources, annotations: params.annotations, citationStyle
  });
  const bridge = desktopApi as unknown as DesktopExportBridge;

  if (params.format === 'pdf') {
    const filename = sanitizeFilename(cleanTitle, 'pdf');
    if (typeof bridge.exportManuscriptPdf === 'function') {
      const res = await bridge.exportManuscriptPdf({ deskId: activeProjection.desk.id, suggestedName: cleanTitle, citationStyle });
      return { saved: res.saved, filename };
    }
    const mediaMap = await preloadReferencedImages(prepared.chapters, activeProjection);
    const html = renderPreparedHtml(cleanTitle, prepared.chapters, prepared.bibliography, mediaMap);
    if (!triggerPrintPreviewFallback(html)) triggerBrowserDownload(html, 'text/html;charset=utf-8', sanitizeFilename(cleanTitle, 'html'));
    return { saved: true, filename };
  }

  if (typeof bridge.exportManuscript === 'function') {
    const res = await bridge.exportManuscript({ deskId: activeProjection.desk.id, format: params.format, suggestedName: cleanTitle, citationStyle });
    return { saved: res.saved, filename: sanitizeFilename(cleanTitle, params.format) };
  }

  if (params.format === 'bib') {
    const citedKeys = prepared.bibliography.map((e) => e.citekey);
    const hasRefs = citedKeys.length > 0 || prepared.citedSourceIds.size > 0;
    const bib = hasRefs
      ? serializeBibTeX(params.sources.values(), { onlyCitekeys: citedKeys, onlySourceIds: prepared.citedSourceIds })
      : '% 当前文稿暂无引用文献题录\n';
    const filename = sanitizeFilename(cleanTitle, 'bib');
    const res = await desktopApi.exportFile({
      suggestedName: cleanTitle, filters: [{ name: 'BibTeX 题录 (.bib)', extensions: ['bib'] }], content: bib || '% 当前文稿暂无引用文献题录\n'
    });
    return { saved: res.saved, filename };
  }

  if (params.format === 'md') {
    const md = assemblePreparedMarkdown(cleanTitle, prepared.chapters, prepared.bibliography);
    const filename = sanitizeFilename(cleanTitle, 'md');
    const res = await desktopApi.exportFile({
      suggestedName: cleanTitle, filters: [{ name: 'Markdown 文稿', extensions: ['md'] }], content: md
    });
    return { saved: res.saved, filename };
  }

  const mediaMap = await preloadReferencedImages(prepared.chapters, activeProjection);

  if (params.format === 'html') {
    const html = renderPreparedHtml(cleanTitle, prepared.chapters, prepared.bibliography, mediaMap);
    const filename = sanitizeFilename(cleanTitle, 'html');
    if (isElectronEnv) {
      const res = await desktopApi.exportFile({
        suggestedName: cleanTitle, filters: [{ name: 'HTML 单文件网页', extensions: ['html'] }], content: html
      });
      return { saved: res.saved, filename };
    }
    triggerBrowserDownload(html, 'text/html;charset=utf-8', filename);
    return { saved: true, filename };
  }

  if (params.format === 'zip') {
    const entries: Zippable = {};
    const md = assemblePreparedMarkdown(cleanTitle, prepared.chapters, prepared.bibliography, (raw) =>
      raw.replace(MD_IMG_RE, (full, alt: string, rawDest: string) => {
        const bid = parseBlobIdFromUrl(rawDest.replace(/^<|>$/g, ''));
        const media = bid ? mediaMap.get(bid) : undefined;
        if (!media) return full;
        entries[`assets/${media.assetName}`] = [media.bytes, { level: 0 }];
        return `![${alt}](assets/${media.assetName})`;
      })
    );
    entries['manuscript.md'] = [new TextEncoder().encode(md), { level: 6 }];
    const filename = sanitizeFilename(cleanTitle, 'zip');
    triggerBrowserDownload(zipSync(entries), 'application/zip', filename);
    return { saved: true, filename };
  }

  const docxBytes = buildClientDocxBytes({ title: cleanTitle, chapters: prepared.chapters, bibliography: prepared.bibliography, mediaMap });
  const filename = sanitizeFilename(cleanTitle, 'docx');
  triggerBrowserDownload(docxBytes, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', filename);
  return { saved: true, filename };
}
