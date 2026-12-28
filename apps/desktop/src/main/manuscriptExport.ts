/** Offline deterministic multi-format manuscript publishing engine (`.docx`, `.html`, `.zip`, `.md`). */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { zipSync, type Zippable } from 'fflate';
import katex from 'katex';
import { buildSourceBibliographyIndex, compileManuscriptCitations, expandMarkdownTransclusions, parseLeafAssetData, parseWikiLinkTarget, sanitizeFilename, shiftMarkdownHeadings, type Annotation, type BlobMeta, type CitationStyle, type CompiledBibliographyEntry, type Leaf, type ManuscriptAsideItem, type ManuscriptProjection, type Source } from '@cure/core';
import { resolveSafeChild } from './config';

const DEFAULT_MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024, DEFAULT_MAX_TOTAL_INLINE_BYTES = 32 * 1024 * 1024;
const DETERMINISTIC_ZIP_MTIME = new Date('2026-01-01T00:00:00.000Z');
const EMU_PER_PX = 9525, MAX_DOCX_W_PX = 560, MAX_DOCX_H_PX = 680, PAGE_BODY_DXA = 9026;
const XML_INVALID_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

export interface ManuscriptExportSourceInfo { id: string; title: string; author?: string; url?: string | null; siteName?: string; contentHtml?: string; contentMd?: string; excerpt?: string; kind?: Source['kind']; createdAt?: number; }
export interface ManuscriptExportBlobInfo { blobId: string; filename?: string; mime?: string; }
export interface ManuscriptExportCitation { sourceTitle: string; author?: string; url?: string | null; page?: number | null; quote?: string; }
export interface ManuscriptExportAside { id: string; leafId?: string; title?: string; contentMd: string; relationLabel?: string; citation?: ManuscriptExportCitation | null; }
export interface ManuscriptExportCard { id: string; leafId?: string; title?: string; kind?: 'note' | 'widget' | 'asset'; contentMd: string; bridgeNote?: string; headingShift?: number; widgetData?: Record<string, unknown>; citation?: ManuscriptExportCitation | null; asides?: readonly ManuscriptExportAside[]; }
export interface ManuscriptExportSection { id: string; title: string; depth?: number; cards: readonly ManuscriptExportCard[]; }
type EntityLookupInput<T> = ReadonlyMap<string, T> | Readonly<Record<string, T>> | readonly T[] | null | undefined;
export interface ManuscriptExportInput { title?: string; projection?: ManuscriptProjection; sections?: readonly ManuscriptExportSection[]; cards?: readonly ManuscriptExportCard[]; unanchoredAsides?: readonly ManuscriptExportAside[]; leaves?: EntityLookupInput<Leaf>; citationStyle?: CitationStyle; sources?: EntityLookupInput<Source | ManuscriptExportSourceInfo>; annotations?: EntityLookupInput<Annotation>; blobs?: EntityLookupInput<BlobMeta | ManuscriptExportBlobInfo>; blobsDir?: string | null; exportedAt?: number | string | Date; maxInlineImageBytes?: number; maxTotalInlineBytes?: number; }
export interface ParsedCureBlobRef { blobId: string; mimeHint: string | null; filenameHint: string | null; }
export function stripInvalidXmlChars(raw: string): string { return raw.replace(XML_INVALID_CTRL_RE, ''); }
export function escapeXml(raw: string): string { return stripInvalidXmlChars(raw).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;'); }
export function escapeHtml(raw: string): string { return stripInvalidXmlChars(raw).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;'); }

function sanitizeExternalHref(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  try { const u = new URL(stripInvalidXmlChars(rawUrl).trim()); return u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:' ? u.toString() : null; }
  catch { return null; }
}

function parseCureBlobRefInternal(rawUrl: string): ParsedCureBlobRef | null {
  if (!rawUrl || typeof rawUrl !== 'string' || rawUrl.length > 2048) return null;
  let u: URL;
  try { u = new URL(rawUrl.trim()); } catch { return null; }
  if (u.protocol.toLowerCase() !== 'cure-blob:') return null;
  const host = u.hostname, hostLower = host.toLowerCase(), segs = u.pathname.split('/').filter((s) => s.length > 0);
  let candidate = '';
  try {
    if (segs.length === 1 && (host === '' || hostLower === 'vault' || hostLower === 'blobs')) candidate = decodeURIComponent(segs[0]!).trim();
    else if (segs.length === 0 && host.length > 0 && hostLower !== 'vault' && hostLower !== 'blobs') candidate = decodeURIComponent(host).trim();
    else return null;
  } catch { return null; }
  if (!candidate || candidate === '.' || candidate === '..' || !/^[A-Za-z0-9._-]{1,128}$/.test(candidate)) return null;
  return { blobId: candidate, mimeHint: u.searchParams.get('type')?.split(';')[0]?.trim().toLowerCase() || null, filenameHint: u.searchParams.get('filename')?.trim() || u.searchParams.get('name')?.trim() || null };
}
export const parseCureBlobRef = parseCureBlobRefInternal;

interface ResolvedBlobImage { blobId: string; sha256Prefix: string; bytes: Uint8Array; ext: 'png' | 'jpg' | 'gif' | 'webp' | 'bmp' | 'svg'; mime: string; widthPx: number; heightPx: number; docxSupported: boolean; preferredFilename: string; }
const MIME_HINT_MAP: Readonly<Record<string, { ext: ResolvedBlobImage['ext']; mime: string; docxSupported: boolean }>> = {
  'image/png': { ext: 'png', mime: 'image/png', docxSupported: true }, 'image/jpeg': { ext: 'jpg', mime: 'image/jpeg', docxSupported: true },
  'image/jpg': { ext: 'jpg', mime: 'image/jpeg', docxSupported: true }, 'image/gif': { ext: 'gif', mime: 'image/gif', docxSupported: true }, 'image/webp': { ext: 'webp', mime: 'image/webp', docxSupported: false }
};

function inspectImageBuffer(buf: Buffer, mimeHint: string | null): Omit<ResolvedBlobImage, 'blobId' | 'sha256Prefix' | 'bytes' | 'preferredFilename'> | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const ok = buf.length >= 24 && buf.subarray(12, 16).toString('ascii') === 'IHDR', w = ok ? buf.readUInt32BE(16) : 0, h = ok ? buf.readUInt32BE(20) : 0;
    return { ext: 'png', mime: 'image/png', widthPx: w > 0 && w <= 32768 ? w : 480, heightPx: h > 0 && h <= 32768 ? h : 320, docxSupported: true };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let widthPx = 480, heightPx = 320, off = 2;
    while (off + 4 < buf.length && buf[off] === 0xff) {
      while (off < buf.length && buf[off] === 0xff) off += 1;
      if (off >= buf.length) break;
      const m = buf[off++]!;
      if (m === 0xd8 || m === 0xd9 || (m >= 0xd0 && m <= 0xd7)) continue;
      if (off + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(off);
      if (segLen < 2) break;
      if (((m >= 0xc0 && m <= 0xc3) || (m >= 0xc5 && m <= 0xc7) || (m >= 0xc9 && m <= 0xcb) || (m >= 0xcd && m <= 0xcf)) && off + 7 <= buf.length) {
        const h = buf.readUInt16BE(off + 3), w = buf.readUInt16BE(off + 5);
        if (w > 0 && h > 0) { widthPx = w; heightPx = h; }
        break;
      }
      off += segLen;
    }
    return { ext: 'jpg', mime: 'image/jpeg', widthPx, heightPx, docxSupported: true };
  }
  if (buf.length >= 10 && buf.subarray(0, 4).toString('ascii') === 'GIF8') { const w = buf.readUInt16LE(6), h = buf.readUInt16LE(8); return { ext: 'gif', mime: 'image/gif', widthPx: w > 0 ? w : 480, heightPx: h > 0 ? h : 320, docxSupported: true }; }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return { ext: 'webp', mime: 'image/webp', widthPx: 480, heightPx: 320, docxSupported: false };
  if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) { const w = Math.abs(buf.readInt32LE(18)), h = Math.abs(buf.readInt32LE(22)); return { ext: 'bmp', mime: 'image/bmp', widthPx: w > 0 && w <= 32768 ? w : 480, heightPx: h > 0 && h <= 32768 ? h : 320, docxSupported: true }; }
  if (buf.length >= 5 && buf.length <= 4 * 1024 * 1024) {
    const head = buf.subarray(0, Math.min(512, buf.length)).toString('utf8').trimStart();
    if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return { ext: 'svg', mime: 'image/svg+xml', widthPx: 480, heightPx: 320, docxSupported: false };
  }
  const fb = mimeHint ? MIME_HINT_MAP[mimeHint] : undefined;
  return fb ? { ...fb, widthPx: 480, heightPx: 320 } : null;
}

function createBlobResolver(blobsDir: string | null | undefined, blobsMap: Map<string, ManuscriptExportBlobInfo>) {
  const cache = new Map<string, ResolvedBlobImage | null>();
  return (rawUrl: string, altFallback = ''): ResolvedBlobImage | null => {
    const parsed = parseCureBlobRef(rawUrl);
    if (!parsed || !blobsDir) return null;
    if (cache.has(parsed.blobId)) return cache.get(parsed.blobId) ?? null;
    const fail = (): null => { cache.set(parsed.blobId, null); return null; };
    const safePath = resolveSafeChild(blobsDir, parsed.blobId);
    if (!safePath || !fs.existsSync(safePath)) return fail();
    try { const st = fs.statSync(safePath); if (!st.isFile() || st.size === 0 || st.size > 64 * 1024 * 1024) return fail(); } catch { return fail(); }
    const buf = fs.readFileSync(safePath), meta = blobsMap.get(parsed.blobId) ?? blobsMap.get(parsed.blobId.toLowerCase());
    const inspected = inspectImageBuffer(buf, parsed.mimeHint ?? meta?.mime ?? null);
    if (!inspected) return fail();
    const sha256Prefix = /^[0-9a-f]{64}$/i.test(parsed.blobId) ? parsed.blobId.toLowerCase().slice(0, 12) : crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
    const stem = (meta?.filename || parsed.filenameHint || altFallback || 'image').replace(/\.[A-Za-z0-9]{1,6}$/, '').trim() || 'image';
    const resolved: ResolvedBlobImage = {
      blobId: parsed.blobId, sha256Prefix, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      ...inspected, preferredFilename: `${sha256Prefix}-${sanitizeFilename(stem, inspected.ext, 72).replace(/\s+/g, '-')}`
    };
    cache.set(parsed.blobId, resolved);
    return resolved;
  };
}

interface NormalizedCard { id: string; bridgeNote: string; contentMd: string; citation: ManuscriptExportCitation | null; asides: ManuscriptExportAside[]; }
interface NormalizedSection { id: string; title: string; depth: number; cards: NormalizedCard[]; }

function toEntityMap<T extends object>(input: EntityLookupInput<T>, keyField: keyof T): Map<string, T> {
  const out = new Map<string, T>();
  if (!input) return out;
  if (input instanceof Map) for (const [k, v] of input.entries()) out.set(String(k), v);
  else if (Array.isArray(input)) { for (const item of input) { const k = item?.[keyField]; if (typeof k === 'string' && k) out.set(k, item); } }
  else for (const [k, v] of Object.entries(input as Record<string, T>)) if (v) out.set(k, v);
  return out;
}

function buildLeafExportMarkdown(card: { title?: string; kind?: 'note' | 'widget' | 'asset'; contentMd: string; widgetData?: Record<string, unknown> }): string {
  if (card.kind === 'asset' && card.widgetData) {
    const asset = parseLeafAssetData(card.widgetData);
    if (asset?.assetType === 'image' && asset.blobId && !card.contentMd.includes('cure-blob://')) {
      const alt = (card.title || asset.filename || '图片').replace(/[\[\]\r\n]+/g, ' ').trim(), qs = new URLSearchParams();
      if (asset.mime) qs.set('type', asset.mime);
      if (asset.filename) qs.set('filename', asset.filename);
      const q = qs.toString(), imgLine = `![${alt}](cure-blob://vault/${encodeURIComponent(asset.blobId)}${q ? `?${q}` : ''})`;
      return asset.caption?.trim() ? `${imgLine}\n\n*${asset.caption.trim()}*` : imgLine;
    }
  }
  return card.contentMd;
}

function formatCitationText(cit: ManuscriptExportCitation): string {
  const parts = [`来源：《${cit.sourceTitle.trim() || '未命名文献'}》`];
  if (cit.author?.trim()) parts.push(`（${cit.author.trim()}）`);
  if (typeof cit.page === 'number' && cit.page > 0) parts.push(`，第 ${cit.page} 页`);
  if (cit.quote?.trim()) parts.push(`：“${cit.quote.trim().replace(/\s+/g, ' ')}”`);
  const safeUrl = sanitizeExternalHref(cit.url);
  return (safeUrl ? [...parts, ` ${safeUrl}`] : parts).join('');
}
const toSyntheticLeaf = (id: string, title: string | undefined, contentMd: string): Leaf => ({ id, title: title ?? '', plainText: contentMd, contentMd, tags: [], status: 'note', sourceId: null, sourcePage: null, sourceAnnotationId: null, daybookDate: null, createdBy: 'user', kind: 'note', widgetCode: '', widgetData: {}, createdAt: 0, updatedAt: 0, deletedAtHlc: null });
const toFullSource = (s: Source | ManuscriptExportSourceInfo): Source => {
  const r = s as Partial<Source> & ManuscriptExportSourceInfo;
  return { id: r.id, kind: r.kind ?? (r.url ? 'web' : 'pdf'), title: r.title || '未命名文献', url: r.url ?? null, blobId: r.blobId ?? null, contentMd: r.contentMd ?? '', contentHtml: r.contentHtml ?? '', excerpt: r.excerpt ?? '', pageCount: r.pageCount ?? 0, author: r.author ?? '', siteName: r.siteName ?? '', createdAt: r.createdAt ?? 1_700_000_000_000, updatedAt: r.updatedAt ?? 1_700_000_000_000, deletedAtHlc: r.deletedAtHlc ?? null };
};

function normalizeExportInput(input: ManuscriptExportInput): { title: string; sections: NormalizedSection[]; bibliography: CompiledBibliographyEntry[]; blobsMap: Map<string, ManuscriptExportBlobInfo>; zipMtime: Date } {
  const sourcesMap = toEntityMap(input.sources, 'id'), annotationsMap = toEntityMap(input.annotations, 'id'), blobsMap = toEntityMap(input.blobs, 'blobId'), leavesMap = toEntityMap(input.leaves, 'id');
  const rawDate = input.exportedAt !== undefined ? (input.exportedAt instanceof Date ? input.exportedAt : new Date(input.exportedAt)) : null;
  const zipMtime = rawDate && !Number.isNaN(rawDate.getTime()) ? rawDate : DETERMINISTIC_ZIP_MTIME;
  const addSynthetic = (id: string, title: string | undefined, md: string): void => { if (!leavesMap.has(id)) leavesMap.set(id, toSyntheticLeaf(id, title, md)); };
  if (input.projection) {
    for (const bi of input.projection.flatBody) { if (!leavesMap.has(bi.leaf.id)) leavesMap.set(bi.leaf.id, bi.leaf); for (const a of bi.asides) if (!leavesMap.has(a.leaf.id)) leavesMap.set(a.leaf.id, a.leaf); }
    for (const a of input.projection.unanchoredAsides) if (!leavesMap.has(a.leaf.id)) leavesMap.set(a.leaf.id, a.leaf);
  }
  for (const sec of input.sections ?? []) for (const c of sec.cards) { addSynthetic(c.leafId ?? c.id, c.title, c.contentMd); for (const a of c.asides ?? []) addSynthetic(a.leafId ?? a.id, a.title, a.contentMd); }
  for (const c of input.cards ?? []) addSynthetic(c.leafId ?? c.id, c.title, c.contentMd);

  const resolveCit = (leaf: { sourceId?: string | null; sourcePage?: number | null; sourceAnnotationId?: string | null }): ManuscriptExportCitation | null => {
    const src = leaf.sourceId ? sourcesMap.get(leaf.sourceId) : undefined;
    if (!src) return null;
    const ann = leaf.sourceAnnotationId ? annotationsMap.get(leaf.sourceAnnotationId) : undefined;
    return { sourceTitle: src.title || '未命名文献', author: src.author || undefined, url: src.url ?? null, page: leaf.sourcePage ?? (ann && ann.page > 0 ? ann.page : null), quote: ann?.quote?.trim() || undefined };
  };
  const convertAside = (a: ManuscriptAsideItem): ManuscriptExportAside => ({ id: a.placement.id, leafId: a.leaf.id, title: a.leaf.title, contentMd: buildLeafExportMarkdown(a.leaf), relationLabel: a.relationLabel || undefined, citation: resolveCit(a.leaf) });
  const rawSecs: readonly ManuscriptExportSection[] = input.projection
    ? input.projection.chapters.map((chap) => ({
        id: chap.id, title: chap.title, depth: chap.depth,
        cards: chap.items.map((it) => ({ id: it.placement.id, leafId: it.leaf.id, title: it.leaf.title, kind: it.leaf.kind, contentMd: it.leaf.contentMd, bridgeNote: it.placement.bridgeNote, headingShift: it.placement.headingShift, widgetData: it.leaf.widgetData, citation: resolveCit(it.leaf), asides: it.asides.map(convertAside) }))
      }))
    : (input.sections ?? (input.cards ? [{ id: 'sec-default', title: '', depth: 0, cards: input.cards }] : []));

  const expandMd = (rawMd: string, currentLeafId?: string): string => rawMd.includes('![[') ? expandMarkdownTransclusions(rawMd, leavesMap, { maxDepth: 3, currentLeafId: currentLeafId ?? null }) : rawMd;
  const sections: NormalizedSection[] = [], citationChunks: string[] = [];
  for (const sec of rawSecs) {
    const secTitle = (sec.title ?? '').trim(), secDepth = secTitle ? Math.min(3, Math.max(1, sec.depth ?? 1)) : 0;
    const cards: NormalizedCard[] = sec.cards.map((c) => {
      const shiftedBody = shiftMarkdownHeadings(expandMd(buildLeafExportMarkdown(c).trim(), c.leafId ?? c.id), secDepth + (c.headingShift ?? 0));
      citationChunks.push(shiftedBody);
      const asides = (c.asides ?? []).map((a) => { const md = expandMd(a.contentMd, a.leafId ?? a.id); citationChunks.push(md); return { ...a, contentMd: md }; });
      return { id: c.id, bridgeNote: (c.bridgeNote ?? '').trim(), contentMd: shiftedBody, citation: c.citation ?? null, asides };
    });
    if (cards.length > 0 || secTitle) sections.push({ id: sec.id, title: secTitle, depth: secDepth, cards });
  }
  const extraAsides = [...(input.projection ? input.projection.unanchoredAsides.map(convertAside) : []), ...(input.unanchoredAsides ?? [])].map((a) => { const md = expandMd(a.contentMd, a.leafId ?? a.id); citationChunks.push(md); return { ...a, contentMd: md }; });
  if (extraAsides.length > 0) {
    const lastCard = sections[sections.length - 1]?.cards.at(-1);
    if (lastCard) lastCard.asides.push(...extraAsides);
    else sections.push({ id: 'sec-unanchored', title: '', depth: 0, cards: [{ id: 'card-unanchored', bridgeNote: '', contentMd: '', citation: null, asides: extraAsides }] });
  }
  const compiledBib = compileManuscriptCitations(citationChunks, [...sourcesMap.values()].map(toFullSource), input.citationStyle ?? 'gbt7714');
  if (compiledBib.entries.length > 0) {
    for (const sec of sections) for (const c of sec.cards) {
      c.contentMd = compiledBib.transformMarkdown(c.contentMd);
      c.asides = c.asides.map((a) => ({ ...a, contentMd: compiledBib.transformMarkdown(a.contentMd) }));
    }
  }
  return { title: (input.title ?? input.projection?.desk.title ?? '').trim() || '未命名文稿', sections, bibliography: compiledBib.entries, blobsMap, zipMtime };
}

function parseLinkDest(src: string, openParenIdx: number): { url: string; endIdx: number } | null {
  let i = openParenIdx + 1, url = '';
  while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i += 1;
  if (i >= src.length) return null;
  if (src[i] === '<') {
    const close = src.indexOf('>', i + 1);
    if (close === -1) return null;
    url = src.slice(i + 1, close).trim();
    i = close + 1;
  } else {
    let depth = 0; const start = i;
    while (i < src.length && src[i] !== ' ' && src[i] !== '\t' && src[i] !== '\n') {
      if (src[i] === '(') depth += 1;
      else if (src[i] === ')') { if (depth === 0) break; depth -= 1; }
      i += 1;
    }
    url = src.slice(start, i);
  }
  while (i < src.length && src[i] !== ')') i += 1;
  return i < src.length && src[i] === ')' ? { url, endIdx: i + 1 } : null;
}

type TableColAlign = 'left' | 'center' | 'right' | null;
type InlineNode = { type: 'text'; value: string } | { type: 'code'; value: string } | { type: 'math'; latex: string } | { type: 'bold' | 'italic' | 'boldItalic' | 'strike' | 'highlight'; children: InlineNode[] } | { type: 'image'; alt: string; url: string } | { type: 'link'; children: InlineNode[]; url: string };
type BlockNode = { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; inlines: InlineNode[] } | { type: 'paragraph'; inlines: InlineNode[] } | { type: 'blockquote'; paragraphs: InlineNode[][] } | { type: 'list'; ordered: boolean; items: InlineNode[][] } | { type: 'codeBlock'; lang: string; code: string } | { type: 'mathBlock'; latex: string } | { type: 'table'; alignments: TableColAlign[]; header: InlineNode[][]; rows: InlineNode[][][] } | { type: 'hr' };
const EMPH_DELIMS = [{ token: '***', kind: 'boldItalic' }, { token: '**', kind: 'bold' }, { token: '__', kind: 'bold' }, { token: '~~', kind: 'strike' }, { token: '==', kind: 'highlight' }, { token: '*', kind: 'italic' }, { token: '_', kind: 'italic' }] as const;
const CALLOUT_TAG_LABELS: Readonly<Record<string, string>> = { NOTE: '说明', TIP: '提示', IMPORTANT: '重点', WARNING: '注意', CAUTION: '风险' };

function parseInlines(src: string): InlineNode[] {
  const nodes: InlineNode[] = [];
  let buf = '', i = 0;
  const flush = (): void => { if (buf) { nodes.push({ type: 'text', value: buf }); buf = ''; } };
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '\\' && i + 1 < src.length && /[\\`*_{}[\]()#+\-.!~=|<>]/.test(src[i + 1]!)) { buf += src[i + 1]!; i += 2; continue; }
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < src.length && src[i + ticks] === '`') ticks += 1;
      const close = src.indexOf('`'.repeat(ticks), i + ticks);
      if (close !== -1) {
        flush();
        let val = src.slice(i + ticks, close);
        if (val.length >= 2 && val.startsWith(' ') && val.endsWith(' ') && val.trim()) val = val.slice(1, -1);
        nodes.push({ type: 'code', value: val });
        i = close + ticks; continue;
      }
    }
    if (ch === '$') {
      if (src[i + 1] === '$') {
        const close2 = src.indexOf('$$', i + 2);
        if (close2 > i + 2) { flush(); nodes.push({ type: 'math', latex: src.slice(i + 2, close2).trim() }); i = close2 + 2; continue; }
      } else if (i + 1 < src.length && src[i + 1] !== ' ' && src[i + 1] !== '\t') {
        let k = i + 1;
        while (k < src.length) { if (src[k] === '\\') { k += 2; continue; } if (src[k] === '$') break; k += 1; }
        if (k < src.length && src[k] === '$' && src[k - 1] !== ' ' && !/\d/.test(src[k + 1] ?? '')) {
          const body = src.slice(i + 1, k).trim();
          if (body && !(/^\d[\d,.]*\s+[A-Za-z]{2,}/.test(body) && !/[=+\-*/^_\\<>{}]/.test(body))) { flush(); nodes.push({ type: 'math', latex: body }); i = k + 1; continue; }
        }
      }
    }
    if ((ch === '!' && src[i + 1] === '[' && src[i + 2] !== '[') || (ch === '[' && src[i + 1] !== '[')) {
      const isImg = ch === '!', openIdx = isImg ? i + 2 : i + 1, cb = src.indexOf(']', openIdx);
      const dest = cb !== -1 && src[cb + 1] === '(' ? parseLinkDest(src, cb + 1) : null;
      if (dest) {
        flush();
        const inner = src.slice(openIdx, cb);
        nodes.push(isImg ? { type: 'image', alt: inner, url: dest.url } : { type: 'link', children: parseInlines(inner), url: dest.url });
        i = dest.endIdx; continue;
      }
    }
    if (ch === '[' && src[i + 1] === '[') {
      const cw = src.indexOf(']]', i + 2);
      if (cw !== -1) {
        const p = parseWikiLinkTarget(src.slice(i + 2, cw).replace(/\\\|/g, '|'));
        const label = p.alias ?? (p.title && p.section ? `${p.title} · ${p.section}` : p.title || p.section || '');
        if (label) { buf += label; i = cw + 2; continue; }
      }
    }
    if ((ch === 'h' || ch === 'H') && /^https?:\/\//i.test(src.slice(i, i + 8))) {
      const um = /^https?:\/\/[^\s<>)\]]+/i.exec(src.slice(i));
      if (um) {
        const rawUrl = um[0].replace(/[.,;!?，。；]+$/, '');
        const safe = sanitizeExternalHref(rawUrl);
        if (safe) { flush(); nodes.push({ type: 'link', children: [{ type: 'text', value: rawUrl }], url: safe }); i += rawUrl.length; continue; }
      }
    }
    if ((ch === 'D' || ch === 'd' || ch === '1') && /^(?:DOI:\s*)?10\.\d{4,9}\/\S+/i.test(src.slice(i))) {
      const dm = /^(?:DOI:\s*)?10\.\d{4,9}\/[^\s<>)\]]+/i.exec(src.slice(i));
      if (dm) { const tok = dm[0].replace(/[.,;!?，。；]+$/, ''); buf += tok; i += tok.length; continue; }
    }
    let matched = false;
    for (const d of EMPH_DELIMS) {
      if (!src.startsWith(d.token, i) || (d.token === '_' && i > 0 && /[A-Za-z0-9]/.test(src[i - 1]!))) continue;
      const after = i + d.token.length;
      if (after >= src.length || src[after] === ' ') continue;
      const close = src.indexOf(d.token, after);
      if (close > after && src[close - 1] !== ' ' && !(d.token === '_' && close + 1 < src.length && /[A-Za-z0-9]/.test(src[close + 1]!))) {
        flush();
        nodes.push({ type: d.kind, children: parseInlines(src.slice(after, close)) });
        i = close + d.token.length; matched = true; break;
      }
    }
    if (!matched) { buf += ch; i += 1; }
  }
  flush();
  return nodes;
}

function splitGfmTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = '', inCode = false, inMath = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '\\' && i + 1 < s.length) {
      if (s[i + 1] === '|') { cur += '|'; i += 1; continue; }
      cur += ch + s[++i]!; continue;
    }
    if (ch === '`') inCode = !inCode;
    else if (ch === '$' && !inCode) inMath = !inMath;
    if (ch === '|' && !inCode && !inMath) { cells.push(cur.trim()); cur = ''; } else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

const isGfmTableDelimiterLine = (line: string): boolean => {
  const t = line.trim();
  return (t.includes('|') || /^:?-{3,}:?$/.test(t)) && splitGfmTableRow(t).every((c) => /^:?-{2,}:?$/.test(c));
};

function parseMarkdownBlocks(md: string): BlockNode[] {
  const lines = md.replace(/\r\n?/g, '\n').split('\n'), blocks: BlockNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) { i += 1; continue; }
    const fence = /^\s*(`{3,}|~{3,})([^\n]*)$/.exec(line);
    if (fence) {
      const marker = fence[1]![0]!.repeat(fence[1]!.length), lang = (fence[2] ?? '').trim(), codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        if (lines[i]!.trimStart().startsWith(marker) && /^\s*[`~]+\s*$/.test(lines[i]!)) { i += 1; break; }
        codeLines.push(lines[i++]!);
      }
      blocks.push({ type: 'codeBlock', lang, code: codeLines.join('\n') }); continue;
    }
    if (/^\s*\$\$/.test(line)) {
      const single = /^\s*\$\$(.+?)\$\$\s*$/.exec(line);
      if (single) { blocks.push({ type: 'mathBlock', latex: single[1]!.trim() }); i += 1; continue; }
      if (/^\s*\$\$\s*$/.test(line)) {
        let close = i + 1;
        while (close < lines.length && !/^\s*\$\$\s*$/.test(lines[close]!)) close += 1;
        if (close < lines.length) { blocks.push({ type: 'mathBlock', latex: lines.slice(i + 1, close).join('\n').trim() }); i = close + 1; continue; }
      }
    }
    if (line.includes('|') && i + 1 < lines.length && isGfmTableDelimiterLine(lines[i + 1]!)) {
      const rawHeader = splitGfmTableRow(line), rawAlign = splitGfmTableRow(lines[i + 1]!);
      const colCount = Math.max(rawHeader.length, rawAlign.length);
      const alignments: TableColAlign[] = Array.from({ length: colCount }, (_, c) => {
        const sp = rawAlign[c] ?? '';
        return sp.startsWith(':') && sp.endsWith(':') ? 'center' : sp.endsWith(':') ? 'right' : sp.startsWith(':') ? 'left' : null;
      });
      const header = Array.from({ length: colCount }, (_, c) => parseInlines(rawHeader[c] ?? '')), rows: InlineNode[][][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.trim().includes('|') && !/^\s*(?:`{3,}|~{3,}|#{1,6}\s+|>\s?)/.test(lines[i]!)) {
        const cells = splitGfmTableRow(lines[i++]!);
        rows.push(Array.from({ length: colCount }, (_, c) => parseInlines(cells[c] ?? '')));
      }
      blocks.push({ type: 'table', alignments, header, rows }); continue;
    }
    const hm = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (hm) { blocks.push({ type: 'heading', level: Math.min(6, Math.max(1, hm[1]!.length)) as 1 | 2 | 3 | 4 | 5 | 6, inlines: parseInlines(hm[2]!) }); i += 1; continue; }
    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) { blocks.push({ type: 'hr' }); i += 1; continue; }
    if (/^\s*>\s?/.test(line)) {
      const qParas: string[][] = [[]]; let firstLine = true;
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        let stripped = lines[i++]!.replace(/^\s*>\s?/, '');
        if (firstLine) {
          firstLine = false;
          const cm = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+(.*))?$/i.exec(stripped.trim());
          if (cm) stripped = `**【${CALLOUT_TAG_LABELS[cm[1]!.toUpperCase()] ?? '说明'}${cm[2]?.trim() ? ` · ${cm[2].trim()}` : ''}】**`;
        }
        if (!stripped.trim()) { if (qParas[qParas.length - 1]!.length > 0) qParas.push([]); } else qParas[qParas.length - 1]!.push(stripped);
      }
      const paragraphs = qParas.filter((p) => p.length > 0).map((p) => parseInlines(p.join(' ')));
      if (paragraphs.length > 0) blocks.push({ type: 'blockquote', paragraphs });
      continue;
    }
    const isUl = /^\s*[-*+]\s+/.test(line), isOl = !isUl && /^\s*\d+[.)]\s+/.test(line);
    if (isUl || isOl) {
      const itemRe = isOl ? /^\s*\d+[.)]\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/, items: InlineNode[][] = [];
      while (i < lines.length) {
        const m = itemRe.exec(lines[i]!);
        if (!m) break;
        const tm = /^\[([ xX])\]\s+(.*)$/.exec(m[1]!);
        items.push(parseInlines(tm ? `${tm[1]!.toLowerCase() === 'x' ? '[已完成] ' : '[待办] '}${tm[2]!}` : m[1]!));
        i += 1;
      }
      blocks.push({ type: 'list', ordered: isOl, items }); continue;
    }
    const pLines: string[] = [];
    while (
      i < lines.length && lines[i]!.trim() &&
      !(lines[i]!.includes('|') && i + 1 < lines.length && isGfmTableDelimiterLine(lines[i + 1]!)) &&
      !/^(?:\s*(`{3,}|~{3,}|\$\$)|#{1,6}\s+|\s*(?:[-*_]\s*){3,}$|\s*>\s?|\s*(?:[-*+]|\d+[.)])\s+)/.test(lines[i]!)
    ) pLines.push(lines[i++]!.trim());
    if (pLines.length > 0) blocks.push({ type: 'paragraph', inlines: parseInlines(pLines.join(' ')) });
  }
  return blocks;
}

interface DocxRunStyle { bold?: boolean; italic?: boolean; strike?: boolean; highlight?: boolean; code?: boolean; math?: boolean; }
interface DocxBuildContext {
  resolveBlob: ReturnType<typeof createBlobResolver>; hyperlinks: Array<{ relId: string; target: string }>;
  mediaByBlobId: Map<string, { relId: string; entryPath: string; bytes: Uint8Array; ext: string }>;
  footnotesXml: string[]; nextFootnoteId: number; nextDrawingId: number; orderedListIds: number[];
}

function docxRunProps(s: DocxRunStyle): string {
  const t: string[] = [];
  if (s.math) t.push('<w:rFonts w:ascii="Cambria Math" w:hAnsi="Cambria Math" w:eastAsia="宋体" w:cs="Cambria Math"/><w:i/>');
  else if (s.code) t.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Microsoft YaHei" w:cs="Consolas"/><w:shd w:val="clear" w:color="auto" w:fill="F1EFEA"/>');
  if (s.bold) t.push('<w:b/><w:bCs/>');
  if (s.italic && !s.math) t.push('<w:i/><w:iCs/>');
  if (s.strike) t.push('<w:strike/>');
  if (s.highlight) t.push('<w:highlight w:val="yellow"/>');
  return t.length > 0 ? `<w:rPr>${t.join('')}</w:rPr>` : '';
}

function buildDocxDrawingRun(ctx: DocxBuildContext, img: ResolvedBlobImage, altText: string): string {
  let media = ctx.mediaByBlobId.get(img.blobId);
  if (!media) {
    const idx = ctx.mediaByBlobId.size + 1;
    media = { relId: `rIdImg${idx}`, entryPath: `word/media/image${idx}.${img.ext}`, bytes: img.bytes, ext: img.ext };
    ctx.mediaByBlobId.set(img.blobId, media);
  }
  let w = img.widthPx, h = img.heightPx;
  if (w > MAX_DOCX_W_PX) { h = Math.max(16, Math.round(h * (MAX_DOCX_W_PX / w))); w = MAX_DOCX_W_PX; }
  if (h > MAX_DOCX_H_PX) { w = Math.max(16, Math.round(w * (MAX_DOCX_H_PX / h))); h = MAX_DOCX_H_PX; }
  const cx = Math.max(152400, Math.round(w * EMU_PER_PX)), cy = Math.max(152400, Math.round(h * EMU_PER_PX));
  const id = ctx.nextDrawingId++, name = escapeXml(altText || `Picture ${id}`);
  return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="${name}" descr="${name}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${id}" name="${name}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${media.relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
}

const DOCX_STYLE_PATCH: Record<'bold' | 'italic' | 'boldItalic' | 'strike' | 'highlight', DocxRunStyle> = {
  bold: { bold: true }, italic: { italic: true }, boldItalic: { bold: true, italic: true }, strike: { strike: true }, highlight: { highlight: true }
};

function renderDocxInlines(ctx: DocxBuildContext, nodes: readonly InlineNode[], style: DocxRunStyle = {}, allowLinks = true): string {
  return nodes.map((n) => {
    if (n.type === 'text') return n.value ? `<w:r>${docxRunProps(style)}<w:t xml:space="preserve">${escapeXml(n.value)}</w:t></w:r>` : '';
    if (n.type === 'code') return `<w:r>${docxRunProps({ ...style, code: true })}<w:t xml:space="preserve">${escapeXml(n.value)}</w:t></w:r>`;
    if (n.type === 'math') return `<w:r>${docxRunProps({ ...style, math: true })}<w:t xml:space="preserve">${escapeXml(n.latex)}</w:t></w:r>`;
    if (n.type === 'image') {
      const img = ctx.resolveBlob(n.url, n.alt);
      return img && img.docxSupported && allowLinks
        ? buildDocxDrawingRun(ctx, img, n.alt)
        : `<w:r>${docxRunProps({ ...style, italic: true })}<w:t xml:space="preserve">${escapeXml(`[图片：${n.alt || '未找到本地附件'}]`)}</w:t></w:r>`;
    }
    if (n.type === 'link') {
      const href = allowLinks ? sanitizeExternalHref(n.url) : null;
      if (!href) return renderDocxInlines(ctx, n.children, style, allowLinks);
      const relId = `rIdLink${ctx.hyperlinks.length + 1}`;
      ctx.hyperlinks.push({ relId, target: href });
      return `<w:hyperlink r:id="${relId}">${renderDocxInlines(ctx, n.children, style, false)}</w:hyperlink>`;
    }
    return renderDocxInlines(ctx, n.children, { ...style, ...DOCX_STYLE_PATCH[n.type] }, allowLinks);
  }).join('');
}

function renderDocxTable(ctx: DocxBuildContext, tbl: Extract<BlockNode, { type: 'table' }>): string {
  const colCount = Math.max(1, tbl.alignments.length), colW = Math.max(720, Math.floor(PAGE_BODY_DXA / colCount));
  const tblPr = '<w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders><w:top w:val="single" w:sz="6" w:space="0" w:color="ABA59B"/><w:left w:val="single" w:sz="4" w:space="0" w:color="D0CCC4"/><w:bottom w:val="single" w:sz="6" w:space="0" w:color="ABA59B"/><w:right w:val="single" w:sz="4" w:space="0" w:color="D0CCC4"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="D0CCC4"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="D0CCC4"/></w:tblBorders><w:tblCellMar><w:top w:w="90" w:type="dxa"/><w:left w:w="140" w:type="dxa"/><w:bottom w:w="90" w:type="dxa"/><w:right w:w="140" w:type="dxa"/></w:tblCellMar><w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr>';
  const tblGrid = `<w:tblGrid>${Array.from({ length: colCount }, () => `<w:gridCol w:w="${colW}"/>`).join('')}</w:tblGrid>`;
  const renderRow = (cells: InlineNode[][], isHeader: boolean): string => {
    const trPr = isHeader ? '<w:trPr><w:tblHeader/><w:cantSplit/></w:trPr>' : '<w:trPr><w:cantSplit/></w:trPr>';
    const tcs = Array.from({ length: colCount }, (_, c) => {
      const jc = tbl.alignments[c] ? `<w:jc w:val="${tbl.alignments[c]}"/>` : '';
      const shd = isHeader ? '<w:shd w:val="clear" w:color="auto" w:fill="F1EFEA"/>' : '';
      return `<w:tc><w:tcPr><w:tcW w:w="${colW}" w:type="dxa"/>${shd}<w:vAlign w:val="top"/></w:tcPr><w:p><w:pPr>${jc}<w:spacing w:before="40" w:after="40" w:line="280" w:lineRule="auto"/></w:pPr>${renderDocxInlines(ctx, cells[c] ?? [], isHeader ? { bold: true } : {})}</w:p></w:tc>`;
    }).join('');
    return `<w:tr>${trPr}${tcs}</w:tr>`;
  };
  return `<w:tbl>${tblPr}${tblGrid}${renderRow(tbl.header, true)}${tbl.rows.map((r) => renderRow(r, false)).join('')}</w:tbl>`;
}

function registerDocxFootnote(ctx: DocxBuildContext, runsXml: string): string {
  const id = ctx.nextFootnoteId++;
  ctx.footnotesXml.push(`<w:footnote w:id="${id}"><w:p><w:pPr><w:pStyle w:val="FootnoteText"/></w:pPr><w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> </w:t></w:r>${runsXml}</w:p></w:footnote>`);
  return `<w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteReference w:id="${id}"/></w:r>`;
}

function buildAsideFootnoteRuns(ctx: DocxBuildContext, aside: ManuscriptExportAside): string {
  const prefix = aside.relationLabel?.trim() ? `【旁注 · ${aside.relationLabel.trim()}】` : '【旁注】';
  const runs = [`<w:r>${docxRunProps({ bold: true })}<w:t xml:space="preserve">${escapeXml(prefix)}</w:t></w:r>`], segs: string[] = [];
  for (const b of parseMarkdownBlocks(aside.contentMd)) {
    if (b.type === 'heading' || b.type === 'paragraph') segs.push(renderDocxInlines(ctx, b.inlines, {}, false));
    else if (b.type === 'blockquote') for (const p of b.paragraphs) segs.push(renderDocxInlines(ctx, p, { italic: true }, false));
    else if (b.type === 'list') b.items.forEach((it, idx) => segs.push(`<w:r><w:t xml:space="preserve">${escapeXml(b.ordered ? `${idx + 1}. ` : '• ')}</w:t></w:r>${renderDocxInlines(ctx, it, {}, false)}`));
    else if (b.type === 'codeBlock') segs.push(`<w:r>${docxRunProps({ code: true })}<w:t xml:space="preserve">${escapeXml(b.code.replace(/\n+/g, ' '))}</w:t></w:r>`);
    else if (b.type === 'mathBlock') segs.push(`<w:r>${docxRunProps({ math: true })}<w:t xml:space="preserve">${escapeXml(b.latex)}</w:t></w:r>`);
    else if (b.type === 'table') {
      const pipe = '<w:r><w:t xml:space="preserve"> | </w:t></w:r>', semi = '<w:r><w:t xml:space="preserve"> ； </w:t></w:r>';
      const tRows = [b.header.map((c) => renderDocxInlines(ctx, c, { bold: true }, false)).join(pipe), ...b.rows.map((r) => r.map((c) => renderDocxInlines(ctx, c, {}, false)).join(pipe))];
      segs.push(tRows.join(semi));
    }
  }
  if (segs.length > 0) runs.push(segs.join('<w:r><w:t xml:space="preserve"> </w:t></w:r>'));
  if (aside.citation) runs.push(`<w:r><w:t xml:space="preserve">（${escapeXml(formatCitationText(aside.citation))}）</w:t></w:r>`);
  return runs.join('');
}

const DOCX_STYLES_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Georgia" w:hAnsi="Georgia" w:eastAsia="宋体" w:cs="Georgia"/><w:sz w:val="24"/><w:szCs w:val="24"/><w:color w:val="24211E"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="360" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="120" w:after="320" w:line="320" w:lineRule="auto"/></w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="52"/><w:szCs w:val="52"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="360" w:after="160"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="40"/><w:szCs w:val="40"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="280" w:after="120"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="220" w:after="100"/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:pPr><w:pBdr><w:left w:val="single" w:sz="18" w:space="12" w:color="A63A2B"/></w:pBdr><w:ind w:left="360" w:right="180"/><w:spacing w:before="120" w:after="160"/></w:pPr><w:rPr><w:color w:val="4A453F"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="CodeBlock"><w:name w:val="Code Block"/><w:basedOn w:val="Normal"/><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F3F1EC"/><w:ind w:left="240" w:right="240"/><w:spacing w:before="120" w:after="160" w:line="300" w:lineRule="auto"/></w:pPr><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Microsoft YaHei" w:cs="Consolas"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="FootnoteText"><w:name w:val="footnote text"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="80" w:line="280" w:lineRule="auto"/></w:pPr><w:rPr><w:sz w:val="24"/><w:szCs w:val="24"/><w:color w:val="3D3934"/></w:rPr></w:style><w:style w:type="character" w:styleId="FootnoteReference"><w:name w:val="footnote reference"/><w:rPr><w:vertAlign w:val="superscript"/><w:color w:val="A63A2B"/></w:rPr></w:style></w:styles>';
const DOCX_CONTENT_TYPES_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpg" ContentType="image/jpeg"/><Default Extension="jpeg" ContentType="image/jpeg"/><Default Extension="gif" ContentType="image/gif"/><Default Extension="bmp" ContentType="image/bmp"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>';

export function exportManuscriptDocx(input: ManuscriptExportInput): Uint8Array {
  const doc = normalizeExportInput(input);
  const ctx: DocxBuildContext = { resolveBlob: createBlobResolver(input.blobsDir, doc.blobsMap), mediaByBlobId: new Map(), hyperlinks: [], footnotesXml: [], nextFootnoteId: 1, nextDrawingId: 1, orderedListIds: [] };
  const bodyBlocks = [`<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t xml:space="preserve">${escapeXml(doc.title)}</w:t></w:r></w:p>`];

  for (const sec of doc.sections) {
    if (sec.title) bodyBlocks.push(`<w:p><w:pPr><w:pStyle w:val="${sec.depth <= 1 ? 'Heading1' : sec.depth === 2 ? 'Heading2' : 'Heading3'}"/></w:pPr><w:r><w:t xml:space="preserve">${escapeXml(sec.title)}</w:t></w:r></w:p>`);
    for (const card of sec.cards) {
      if (card.bridgeNote) bodyBlocks.push(`<w:p><w:pPr><w:pStyle w:val="Quote"/></w:pPr><w:r>${docxRunProps({ italic: true })}<w:t xml:space="preserve">${escapeXml(card.bridgeNote)}</w:t></w:r></w:p>`);
      const fnRefs: string[] = [];
      if (card.citation) fnRefs.push(registerDocxFootnote(ctx, `<w:r><w:t xml:space="preserve">${escapeXml(formatCitationText(card.citation))}</w:t></w:r>`));
      for (const aside of card.asides) fnRefs.push(registerDocxFootnote(ctx, buildAsideFootnoteRuns(ctx, aside)));

      const cardEls: string[] = [];
      for (const b of parseMarkdownBlocks(card.contentMd)) {
        if (b.type === 'heading') cardEls.push(`<w:p><w:pPr><w:pStyle w:val="${b.level === 1 ? 'Heading1' : b.level === 2 ? 'Heading2' : 'Heading3'}"/></w:pPr>${renderDocxInlines(ctx, b.inlines)}</w:p>`);
        else if (b.type === 'paragraph') cardEls.push(`<w:p>${renderDocxInlines(ctx, b.inlines)}</w:p>`);
        else if (b.type === 'blockquote') for (const p of b.paragraphs) cardEls.push(`<w:p><w:pPr><w:pStyle w:val="Quote"/></w:pPr>${renderDocxInlines(ctx, p)}</w:p>`);
        else if (b.type === 'table') cardEls.push(renderDocxTable(ctx, b));
        else if (b.type === 'mathBlock') cardEls.push(`<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r>${docxRunProps({ math: true })}<w:t xml:space="preserve">${escapeXml(b.latex)}</w:t></w:r></w:p>`);
        else if (b.type === 'list') {
          const numId = b.ordered ? 2 + ctx.orderedListIds.length : 1;
          if (b.ordered) ctx.orderedListIds.push(numId);
          for (const item of b.items) cardEls.push(`<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr><w:spacing w:after="80"/></w:pPr>${renderDocxInlines(ctx, item)}</w:p>`);
        } else if (b.type === 'codeBlock') {
          cardEls.push(`<w:p><w:pPr><w:pStyle w:val="CodeBlock"/></w:pPr><w:r>${b.code.split('\n').map((ln) => `<w:t xml:space="preserve">${escapeXml(ln)}</w:t>`).join('<w:br/>')}</w:r></w:p>`);
        } else cardEls.push('<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="D0CCC4"/></w:pBdr></w:pPr></w:p>');
      }
      if (fnRefs.length > 0) {
        const last = cardEls[cardEls.length - 1];
        if (last && last.endsWith('</w:p>')) cardEls[cardEls.length - 1] = last.replace(/<\/w:p>$/, `${fnRefs.join('')}</w:p>`);
        else cardEls.push(`<w:p>${fnRefs.join('')}</w:p>`);
      }
      bodyBlocks.push(...cardEls);
    }
  }
  if (doc.bibliography.length > 0) {
    bodyBlocks.push('<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t xml:space="preserve">参考文献</w:t></w:r></w:p>');
    for (const entry of doc.bibliography) bodyBlocks.push(`<w:p><w:pPr><w:ind w:left="480" w:hanging="480"/><w:spacing w:after="100" w:line="320" w:lineRule="auto"/></w:pPr>${renderDocxInlines(ctx, parseInlines(entry.formattedText))}</w:p>`);
  }

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${bodyBlocks.join('\n')}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const footnotesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote><w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>${ctx.footnotesXml.join('\n')}</w:footnotes>`;
  const numberingXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="540" w:hanging="280"/></w:pPr></w:lvl></w:abstractNum><w:abstractNum w:abstractNumId="2"><w:multiLevelType w:val="hybridMultilevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="540" w:hanging="280"/></w:pPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>${ctx.orderedListIds.map((id) => `<w:num w:numId="${id}"><w:abstractNumId w:val="2"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride></w:num>`).join('')}</w:numbering>`;
  const relLines = [
    '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
    '<Relationship Id="rIdFootnotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>',
    '<Relationship Id="rIdNumbering" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>',
    ...[...ctx.mediaByBlobId.values()].map((m) => `<Relationship Id="${m.relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${escapeXml(m.entryPath.replace(/^word\//, ''))}"/>`),
    ...ctx.hyperlinks.map((l) => `<Relationship Id="${l.relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${escapeXml(l.target)}" TargetMode="External"/>`)
  ];
  const documentRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relLines.join('')}</Relationships>`;
  const rootRelsXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';

  const enc = (s: string): [Uint8Array, { level: 6; mtime: Date }] => [Buffer.from(s, 'utf8'), { level: 6, mtime: doc.zipMtime }];
  const entries: Zippable = {
    '[Content_Types].xml': enc(DOCX_CONTENT_TYPES_XML), '_rels/.rels': enc(rootRelsXml), 'word/document.xml': enc(documentXml),
    'word/styles.xml': enc(DOCX_STYLES_XML), 'word/footnotes.xml': enc(footnotesXml), 'word/numbering.xml': enc(numberingXml), 'word/_rels/document.xml.rels': enc(documentRelsXml)
  };
  for (const media of ctx.mediaByBlobId.values()) entries[media.entryPath] = [media.bytes, { level: 0, mtime: doc.zipMtime }];
  return zipSync(entries);
}

interface HtmlMediaContext {
  resolveBlob: ReturnType<typeof createBlobResolver>; maxSingleBytes: number; maxTotalBytes: number;
  usedInlineBytes: number; dataUriByBlobId: Map<string, string | null>;
}
const HTML_WRAP_TAGS: Record<'bold' | 'italic' | 'boldItalic' | 'strike' | 'highlight', [string, string]> = {
  bold: ['<strong>', '</strong>'], italic: ['<em>', '</em>'], boldItalic: ['<strong><em>', '</em></strong>'], strike: ['<del>', '</del>'], highlight: ['<mark>', '</mark>']
};

function renderMathMl(latex: string, displayMode: boolean): string {
  try { return katex.renderToString(latex, { displayMode, throwOnError: false, output: 'mathml' }); }
  catch { return displayMode ? `<pre class="cure-math-block"><code>${escapeHtml(latex)}</code></pre>` : `<code class="cure-math">${escapeHtml(latex)}</code>`; }
}

function renderHtmlInlines(ctx: HtmlMediaContext, nodes: readonly InlineNode[]): string {
  return nodes.map((n) => {
    if (n.type === 'text') return escapeHtml(n.value);
    if (n.type === 'code') return `<code>${escapeHtml(n.value)}</code>`;
    if (n.type === 'math') return renderMathMl(n.latex, false);
    if (n.type === 'image') {
      let src: string | null = null, reason = n.alt || '不支持的图片地址';
      if (n.url.toLowerCase().startsWith('cure-blob:')) {
        const img = ctx.resolveBlob(n.url, n.alt);
        if (!img) reason = `未找到本地图片附件：${n.alt || '未命名图片'}`;
        else if (ctx.dataUriByBlobId.has(img.blobId)) { src = ctx.dataUriByBlobId.get(img.blobId) ?? null; reason = `图片超出单文件内联体积上限：${n.alt || img.preferredFilename}`; }
        else if (img.bytes.byteLength > ctx.maxSingleBytes || ctx.usedInlineBytes + img.bytes.byteLength > ctx.maxTotalBytes) {
          ctx.dataUriByBlobId.set(img.blobId, null);
          reason = `图片超出单文件内联体积上限：${n.alt || img.preferredFilename}`;
        } else {
          ctx.usedInlineBytes += img.bytes.byteLength;
          src = `data:${img.mime};base64,${Buffer.from(img.bytes).toString('base64')}`;
          ctx.dataUriByBlobId.set(img.blobId, src);
        }
      } else src = sanitizeExternalHref(n.url);
      if (!src) return `<span class="cure-missing-img">[${escapeHtml(reason)}]</span>`;
      const altEsc = escapeHtml(n.alt);
      return `<figure class="cure-figure"><img src="${escapeHtml(src)}" alt="${altEsc}"/>${n.alt ? `<figcaption>${altEsc}</figcaption>` : ''}</figure>`;
    }
    if (n.type === 'link') {
      const href = sanitizeExternalHref(n.url), inner = renderHtmlInlines(ctx, n.children);
      return href ? `<a href="${escapeHtml(href)}" rel="noopener noreferrer">${inner}</a>` : inner;
    }
    const [openTag, closeTag] = HTML_WRAP_TAGS[n.type];
    return `${openTag}${renderHtmlInlines(ctx, n.children)}${closeTag}`;
  }).join('');
}

function renderHtmlBlocks(ctx: HtmlMediaContext, md: string): string {
  return parseMarkdownBlocks(md).map((b) => {
    if (b.type === 'heading') { const tag = `h${Math.min(4, Math.max(1, b.level))}`; return `<${tag}>${renderHtmlInlines(ctx, b.inlines)}</${tag}>`; }
    if (b.type === 'paragraph') return b.inlines.length === 1 && b.inlines[0]?.type === 'image' ? renderHtmlInlines(ctx, b.inlines) : `<p>${renderHtmlInlines(ctx, b.inlines)}</p>`;
    if (b.type === 'blockquote') return `<blockquote>${b.paragraphs.map((p) => `<p>${renderHtmlInlines(ctx, p)}</p>`).join('')}</blockquote>`;
    if (b.type === 'mathBlock') return `<div class="cure-math-block">${renderMathMl(b.latex, true)}</div>`;
    if (b.type === 'table') {
      const cellStyle = (c: number) => (b.alignments[c] ? ` style="text-align:${b.alignments[c]}"` : '');
      const ths = b.header.map((h, c) => `<th${cellStyle(c)}>${renderHtmlInlines(ctx, h)}</th>`).join('');
      const trs = b.rows.map((r) => `<tr>${r.map((cell, c) => `<td${cellStyle(c)}>${renderHtmlInlines(ctx, cell)}</td>`).join('')}</tr>`).join('');
      return `<table class="cure-table"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`;
    }
    if (b.type === 'list') return `<${b.ordered ? 'ol' : 'ul'}>${b.items.map((it) => `<li>${renderHtmlInlines(ctx, it)}</li>`).join('')}</${b.ordered ? 'ol' : 'ul'}>`;
    if (b.type === 'codeBlock') return `<pre><code${b.lang ? ` data-lang="${escapeHtml(b.lang)}"` : ''}>${escapeHtml(b.code)}</code></pre>`;
    return '<hr/>';
  }).join('\n');
}

function buildEditorialCss(hasAnyAsides: boolean): string {
  const cols = hasAnyAsides ? 'minmax(0, 680px) 248px' : 'minmax(0, 680px)', printCols = hasAnyAsides ? 'minmax(0, 1fr) 195px' : 'minmax(0, 1fr)';
  const monoStack = '"JetBrains Mono", "Cascadia Mono", Consolas, "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei UI", monospace';
  return [
    `:root { --paper: #faf8f4; --sunken: #f1eee8; --ink: #24211e; --ink-sec: #4b4640; --ink-muted: #666058; --seal: #a63a2b; --indigo: #335884; --hairline: rgba(36, 33, 30, 0.13); } * { box-sizing: border-box; } html, body { margin: 0; padding: 0; background: var(--paper); color: var(--ink); font-family: "Newsreader", "Songti SC", "Noto Serif CJK SC", Georgia, serif; font-size: 16px; line-height: 1.78; } main.cure-sheet { max-width: ${hasAnyAsides ? '1020px' : '720px'}; margin: 0 auto; padding: 52px 28px 88px; } header.cure-doc-header { max-width: 680px; margin-bottom: 40px; border-bottom: 1px solid var(--hairline); padding-bottom: 20px; } header.cure-doc-header h1 { margin: 0; font-size: 30px; line-height: 1.28; font-weight: 600; text-wrap: balance; } :is(h1, h2, h3, h4):lang(en) { letter-spacing: -0.015em; }`,
    `.cure-section { margin-bottom: 40px; } .cure-sec-heading { max-width: 680px; margin: 32px 0 18px; padding-bottom: 8px; border-bottom: 1px solid var(--hairline); font-size: 22px; line-height: 1.35; color: var(--ink-sec); break-after: avoid; page-break-after: avoid; text-wrap: balance; } .cure-row { display: grid; grid-template-columns: ${cols}; gap: 36px; align-items: start; margin-bottom: 22px; } .cure-body-col { overflow-wrap: break-word; line-break: strict; } .cure-body-col p { margin: 0 0 14px; font-size: 16px; text-wrap: pretty; } .cure-body-col h1, .cure-body-col h2, .cure-body-col h3, .cure-body-col h4 { margin: 22px 0 10px; line-height: 1.35; break-after: avoid; page-break-after: avoid; text-wrap: balance; } .cure-body-col h1 { font-size: 24px; } .cure-body-col h2 { font-size: 20px; } .cure-body-col h3 { font-size: 17px; } .cure-body-col h4 { font-size: 15px; }`,
    `.cure-bridge { padding-left: 12px; border-left: 2px solid var(--hairline); font-size: 14px; font-style: italic; color: var(--ink-muted); } blockquote { margin: 14px 0; padding: 10px 16px; border-left: 3px solid var(--seal); background: rgba(166, 58, 43, 0.05); color: var(--ink-sec); font-size: 15px; break-inside: avoid; page-break-inside: avoid; } blockquote p:last-child { margin-bottom: 0; } code { font-family: ${monoStack}; font-size: max(12px, 0.875em); line-height: 1; background: var(--sunken); padding: 2px 6px; border-radius: 4px; box-decoration-break: clone; -webkit-box-decoration-break: clone; } pre { font-family: ${monoStack}; margin: 14px 0; padding: 14px 16px; background: var(--sunken); border-radius: 8px; overflow-x: auto; break-inside: avoid; page-break-inside: avoid; } pre code { background: transparent; padding: 0; font-size: 13px; line-height: 1.6; }`,
    'table.cure-table { width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 14px; font-variant-numeric: tabular-nums; break-inside: avoid; } table.cure-table th, table.cure-table td { border: 1px solid var(--hairline); padding: 7px 11px; vertical-align: top; } table.cure-table th { background: var(--sunken); font-weight: 600; } .cure-math-block { margin: 16px 0; padding: 10px 14px; text-align: center; overflow-x: auto; break-inside: avoid; } ul, ol { margin: 10px 0 14px; padding-left: 24px; } ol > li::marker { font-variant-numeric: tabular-nums; } li { margin: 4px 0; font-size: 16px; } mark { background: rgba(232, 186, 74, 0.34); padding: 1px 4px; border-radius: 2px; } a { color: var(--indigo); text-decoration: underline; text-underline-offset: 3px; } hr { border: none; border-top: 1px solid var(--hairline); margin: 22px 0; }',
    '.cure-figure { margin: 16px 0; break-inside: avoid; page-break-inside: avoid; } .cure-figure img { display: block; max-width: 100%; height: auto; border-radius: 8px; border: 1px solid var(--hairline); } .cure-figure figcaption { margin-top: 6px; font-size: 12.5px; color: var(--ink-muted); } .cure-missing-img { display: inline-block; padding: 4px 8px; border: 1px dashed var(--hairline); border-radius: 4px; font-size: 12.5px; color: var(--ink-muted); } .cure-aside-sup { font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--seal); text-decoration: none; margin-left: 3px; vertical-align: super; } .cure-citation { margin-top: 8px; font-size: 12.5px; font-variant-numeric: tabular-nums; color: var(--indigo); } .cure-margin-col { display: flex; flex-direction: column; gap: 12px; font-size: 13px; line-height: 1.6; }',
    '.cure-aside-card { padding: 10px 12px; border-left: 2.5px solid var(--seal); background: #ffffff; border-radius: 8px; box-shadow: 0 1px 3px rgba(36, 33, 30, 0.07); font-size: 13px; color: var(--ink-sec); break-inside: avoid; page-break-inside: avoid; } .cure-aside-card p { margin: 0 0 6px; font-size: 13px; } .cure-aside-card p:last-child { margin-bottom: 0; } .cure-aside-label { margin-bottom: 4px; font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--seal); } .cure-aside-cit { margin-top: 6px; font-size: 12px; font-variant-numeric: tabular-nums; color: var(--indigo); } .cure-bibliography { max-width: 680px; } .cure-bib-item { margin: 0 0 10px; padding-left: 28px; text-indent: -28px; font-size: 14.5px; line-height: 1.65; font-variant-numeric: tabular-nums; color: var(--ink-sec); }',
    `@media (max-width: 920px) { .cure-row { grid-template-columns: minmax(0, 1fr); gap: 12px; } } @media print { @page { size: A4; margin: 18mm 16mm; } html, body { background: #ffffff !important; color: #191816 !important; font-size: 14px; } main.cure-sheet { max-width: 100%; padding: 0; } .cure-row { grid-template-columns: ${printCols}; gap: 22px; } .cure-section { page-break-inside: auto; } .cure-aside-card { box-shadow: none; border: 1px solid var(--hairline); border-left: 2.5px solid var(--seal); } }`
  ].join('\n    ');
}

export function exportManuscriptHtml(input: ManuscriptExportInput): string {
  const doc = normalizeExportInput(input);
  const ctx: HtmlMediaContext = { resolveBlob: createBlobResolver(input.blobsDir, doc.blobsMap), maxSingleBytes: Math.max(1024, input.maxInlineImageBytes ?? DEFAULT_MAX_INLINE_IMAGE_BYTES), maxTotalBytes: Math.max(1024, input.maxTotalInlineBytes ?? DEFAULT_MAX_TOTAL_INLINE_BYTES), usedInlineBytes: 0, dataUriByBlobId: new Map() };
  const hasAnyAsides = doc.sections.some((s) => s.cards.some((c) => c.asides.length > 0));
  let asideNum = 0;
  const sectionHtml = doc.sections.map((sec) => {
    const hTag = sec.depth <= 1 ? 'h2' : 'h3', secHeader = sec.title ? `<${hTag} class="cure-sec-heading">${escapeHtml(sec.title)}</${hTag}>` : '';
    const rows = sec.cards.map((card) => {
      const bridge = card.bridgeNote ? `<p class="cure-bridge">${escapeHtml(card.bridgeNote)}</p>` : '', body = renderHtmlBlocks(ctx, card.contentMd);
      const numbered = card.asides.map((a) => ({ num: ++asideNum, aside: a }));
      const markers = numbered.length > 0 ? `<span class="cure-aside-refs">${numbered.map((na) => `<a href="#aside-${na.num}" class="cure-aside-sup">[${na.num}]</a>`).join('')}</span>` : '';
      const cit = card.citation ? `<footer class="cure-citation">${escapeHtml(formatCitationText(card.citation))}</footer>` : '';
      const margin = hasAnyAsides ? `<aside class="cure-margin-col" aria-label="旁注">${numbered.map(({ num, aside }) => `<div id="aside-${num}" class="cure-aside-card"><div class="cure-aside-label">[${num}] ${escapeHtml(aside.relationLabel?.trim() || '旁注')}</div><div class="cure-aside-body">${renderHtmlBlocks(ctx, aside.contentMd)}</div>${aside.citation ? `<div class="cure-aside-cit">${escapeHtml(formatCitationText(aside.citation))}</div>` : ''}</div>`).join('')}</aside>` : '';
      return `<div class="cure-row"><div class="cure-body-col">${bridge}${body}${markers}${cit}</div>${margin}</div>`;
    }).join('\n');
    return `<section class="cure-section">${secHeader}\n${rows}</section>`;
  }).join('\n');
  const bibHtml = doc.bibliography.length > 0 ? `\n    <section class="cure-section cure-bibliography"><h2 class="cure-sec-heading">参考文献</h2>${doc.bibliography.map((e) => `<p class="cure-bib-item">${renderHtmlInlines(ctx, parseInlines(e.formattedText))}</p>`).join('\n')}</section>` : '';
  return `<!DOCTYPE html>\n<html lang="zh-CN">\n<head>\n  <meta charset="UTF-8"/>\n  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>\n  <title>${escapeHtml(doc.title)}</title>\n  <style>\n    ${buildEditorialCss(hasAnyAsides)}\n  </style>\n</head>\n<body>\n  <main class="cure-sheet">\n    <header class="cure-doc-header"><h1>${escapeHtml(doc.title)}</h1></header>\n    ${sectionHtml}${bibHtml}\n  </main>\n</body>\n</html>\n`;
}

const MD_IMAGE_RE = /!\[([^\]]*)\]\((<[^>\n]+>|[^)\s]+)(\s+"[^"]*")?\)/g;

function assembleNormalizedMarkdown(doc: ReturnType<typeof normalizeExportInput>, rewriteImages: (rawMd: string) => string): string {
  const parts: string[] = [`# ${doc.title}\n`], footnotes: Array<{ num: number; body: string }> = [];
  for (const sec of doc.sections) {
    if (sec.title) parts.push(`${'#'.repeat(Math.min(6, Math.max(2, sec.depth + 1)))} ${sec.title}\n`);
    for (const card of sec.cards) {
      if (card.bridgeNote) parts.push(`*${card.bridgeNote}*\n`);
      let body = rewriteImages(card.contentMd.trim());
      const refs: string[] = [];
      if (card.citation) { footnotes.push({ num: footnotes.length + 1, body: formatCitationText(card.citation) }); refs.push(`[^${footnotes.length}]`); }
      for (const aside of card.asides) {
        const label = aside.relationLabel?.trim() ? `**${aside.relationLabel.trim()}**：` : '', citSuffix = aside.citation ? ` （${formatCitationText(aside.citation)}）` : '';
        const formatted = `${label}${rewriteImages(aside.contentMd.trim())}${citSuffix}`.split(/\r?\n/).map((ln, idx) => (idx === 0 ? ln : `    ${ln}`)).join('\n');
        footnotes.push({ num: footnotes.length + 1, body: formatted }); refs.push(`[^${footnotes.length}]`);
      }
      if (refs.length > 0) body = body ? `${body} ${refs.join('')}` : refs.join('');
      if (body) parts.push(`${body}\n`);
    }
  }
  if (doc.bibliography.length > 0) parts.push('## 参考文献\n', ...doc.bibliography.map((e) => `${e.formattedText}\n`));
  if (footnotes.length > 0) parts.push('---\n', ...footnotes.map((fn) => `[^${fn.num}]: ${fn.body}`), '');
  return parts.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

export function exportManuscriptPlainMarkdown(input: ManuscriptExportInput): string {
  return assembleNormalizedMarkdown(normalizeExportInput(input), (md) => md);
}

const BIBTEX_ENTRY_TYPES: Readonly<Record<string, string>> = { article: 'article', inproceedings: 'inproceedings', book: 'book', thesis: 'phdthesis', report: 'techreport', webpage: 'online', misc: 'misc' };
function escBibField(v: string): string {
  const s = stripInvalidXmlChars(v).replace(/\s+/g, ' ').trim();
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

export function serializeBibTeX(sources: EntityLookupInput<Source | ManuscriptExportSourceInfo>, opts?: { onlyCitekeys?: Iterable<string> | null; onlySourceIds?: Iterable<string> | null }): string {
  const full = [...toEntityMap(sources, 'id').values()].filter((s) => !('deletedAtHlc' in s && s.deletedAtHlc !== null && s.deletedAtHlc !== undefined)).map(toFullSource);
  const idx = buildSourceBibliographyIndex(full), keySet = opts?.onlyCitekeys ? new Set([...opts.onlyCitekeys].map((k) => k.toLowerCase())) : null, idSet = opts?.onlySourceIds ? new Set([...opts.onlySourceIds]) : null;
  const entries: string[] = [];
  for (const { source, meta } of idx.values()) {
    if ((keySet || idSet) && !((keySet && keySet.has(meta.citekey.toLowerCase())) || (idSet && idSet.has(source.id)))) continue;
    const bt = BIBTEX_ENTRY_TYPES[meta.bibType] ?? 'misc', authors = meta.authors.length > 0 ? meta.authors.map((a) => (a.given ? `${a.family}, ${a.given}` : a.family)).join(' and ') : meta.authorText;
    const fields: Array<[string, string]> = [['title', meta.title], ['author', authors], ['year', meta.year], [bt === 'inproceedings' ? 'booktitle' : 'journal', meta.containerTitle], [bt === 'phdthesis' ? 'school' : bt === 'techreport' ? 'institution' : 'publisher', meta.publisher], ['volume', meta.volume], ['number', meta.issue], ['pages', meta.pages], ['doi', meta.doi], ['url', meta.url], ['abstract', meta.abstract]];
    const body = fields.filter(([, v]) => escBibField(v).length > 0).map(([k, v]) => `  ${k} = {${escBibField(v)}}`).join(',\n');
    entries.push(`@${bt}{${meta.citekey},\n${body}\n}`);
  }
  return entries.length > 0 ? `${entries.join('\n\n')}\n` : '';
}

export function exportManuscriptBibTeX(input: ManuscriptExportInput): string {
  const doc = normalizeExportInput(input), citedKeys = doc.bibliography.map((e) => e.citekey), citedIds = new Set<string>(doc.bibliography.flatMap((e) => (e.sourceId ? [e.sourceId] : [])));
  if (input.projection) {
    for (const bi of input.projection.flatBody) { if (bi.leaf.sourceId) citedIds.add(bi.leaf.sourceId); for (const a of bi.asides) if (a.leaf.sourceId) citedIds.add(a.leaf.sourceId); }
    for (const a of input.projection.unanchoredAsides) if (a.leaf.sourceId) citedIds.add(a.leaf.sourceId);
  }
  return citedKeys.length === 0 && citedIds.size === 0 ? '' : serializeBibTeX(input.sources, { onlyCitekeys: citedKeys, onlySourceIds: citedIds });
}

export function exportManuscriptMarkdownBundle(input: ManuscriptExportInput): Uint8Array {
  const doc = normalizeExportInput(input), resolveBlob = createBlobResolver(input.blobsDir, doc.blobsMap);
  const bundledAssets = new Map<string, { relPath: string; bytes: Uint8Array; ext: string }>(), usedNames = new Set<string>();
  const rewriteImages = (rawMd: string): string => rawMd.replace(MD_IMAGE_RE, (full, alt: string, rawDest: string, optTitle?: string) => {
    const cleanUrl = rawDest.startsWith('<') && rawDest.endsWith('>') ? rawDest.slice(1, -1).trim() : rawDest.trim();
    if (!cleanUrl.toLowerCase().startsWith('cure-blob:')) return full;
    const resolved = resolveBlob(cleanUrl, alt);
    if (!resolved) return full;
    let asset = bundledAssets.get(resolved.blobId);
    if (!asset) {
      let filename = resolved.preferredFilename, suffix = 2;
      while (usedNames.has(filename.toLowerCase())) { const dot = filename.lastIndexOf('.'); filename = `${dot > 0 ? filename.slice(0, dot) : filename}-${suffix++}.${resolved.ext}`; }
      usedNames.add(filename.toLowerCase());
      asset = { relPath: `assets/${filename}`, bytes: resolved.bytes, ext: resolved.ext };
      bundledAssets.set(resolved.blobId, asset);
    }
    return `![${alt}](${asset.relPath}${optTitle ?? ''})`;
  });
  const entries: Zippable = { 'manuscript.md': [Buffer.from(assembleNormalizedMarkdown(doc, rewriteImages), 'utf8'), { level: 6, mtime: doc.zipMtime }] };
  for (const asset of bundledAssets.values()) entries[asset.relPath] = [asset.bytes, { level: asset.ext === 'svg' || asset.ext === 'bmp' ? 6 : 0, mtime: doc.zipMtime }];
  return zipSync(entries);
}
