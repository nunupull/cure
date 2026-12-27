/**
 * Client-side manuscript metrics & multi-format export bridge (`.md`, `.zip`, `.docx`, `.html`).
 *
 * Prefers native Electron `desktopApi.exportManuscript` once wired in Phase 2, and provides
 * a complete offline browser/unwired fallback using `desktopApi.readBlobBase64` + `fflate`
 * so `.docx`, `.html`, `.zip`, and `.md` exports work end-to-end in both desktop and web modes.
 */

import { zipSync, type Zippable } from 'fflate';
import {
  assembleManuscriptMarkdown, countMixedText, parseLeafAssetData, sanitizeFilename,
  shiftMarkdownHeadings, type Annotation, type ManuscriptAsideItem,
  type ManuscriptProjection, type Source
} from '@cure/core';
import { desktopApi, isElectronEnv } from '../../store/api';
import { base64ToUint8 } from '../../store/ydocHub';

export type ManuscriptExportFormat = 'docx' | 'html' | 'zip' | 'md';

export interface ManuscriptLiveMetrics {
  cjkChars: number; latinWords: number; nonSpaceChars: number;
  sectionCount: number; asideCount: number; estimatedMinutes: number;
}

const CJK_CHARS_PER_MINUTE = 380, LATIN_WORDS_PER_MINUTE = 220, MAX_CLIENT_INLINE_BYTES = 8 * 1024 * 1024;
const XML_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;
const MD_IMG_RE = /!\[([^\]]*)\]\((<[^>\n]+>|[^)\s]+)(\s+"[^"]*")?\)/g;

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
      cjkChars += bc.cjk;
      latinWords += bc.latinWords;
      nonSpaceChars += item.placement.bridgeNote.replace(/\s+/g, '').length;
    }
    asideCount += item.asides.length;
  }
  const rawMinutes = cjkChars / CJK_CHARS_PER_MINUTE + latinWords / LATIN_WORDS_PER_MINUTE;
  const estimatedMinutes = cjkChars + latinWords === 0 ? 0 : Math.max(1, Math.ceil(rawMinutes));
  return { cjkChars, latinWords, nonSpaceChars, sectionCount: projection.flatBody.length, asideCount, estimatedMinutes };
}

function escXml(raw: string): string {
  return raw.replace(XML_CTRL_RE, '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}
function escHtml(raw: string): string {
  return raw.replace(XML_CTRL_RE, '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function parseBlobIdFromUrl(rawUrl: string): string | null {
  if (!rawUrl.toLowerCase().startsWith('cure-blob:')) return null;
  try {
    const u = new URL(rawUrl.trim());
    const segs = u.pathname.split('/').filter(Boolean);
    const host = u.hostname;
    const raw =
      segs.length === 1 && (!host || host === 'vault' || host === 'blobs')
        ? decodeURIComponent(segs[0]!)
        : segs.length === 0 && host && host !== 'vault' && host !== 'blobs'
          ? decodeURIComponent(host)
          : '';
    return /^[A-Za-z0-9._-]{1,128}$/.test(raw) && raw !== '.' && raw !== '..' ? raw : null;
  } catch {
    return null;
  }
}

interface ClientBlobMedia {
  blobId: string; base64: string; bytes: Uint8Array;
  ext: 'png' | 'jpg' | 'gif' | 'webp'; mime: string; assetName: string;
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

function formatLeafCitation(
  leaf: { sourceId: string | null; sourcePage: number | null; sourceAnnotationId: string | null },
  sources: ReadonlyMap<string, Source>,
  annotations: ReadonlyMap<string, Annotation>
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

async function preloadReferencedImages(
  projection: ManuscriptProjection
): Promise<Map<string, ClientBlobMedia>> {
  const wanted = new Map<string, { filename?: string; mime?: string }>();
  const registerAssetMeta = (leaf: { kind: string; widgetData: Record<string, unknown> }): void => {
    if (leaf.kind !== 'asset') return;
    const asset = parseLeafAssetData(leaf.widgetData);
    if (asset?.blobId) {
      wanted.set(asset.blobId, { filename: asset.filename, mime: asset.mime });
    }
  };
  const collect = (md: string): void => {
    for (const m of md.matchAll(MD_IMG_RE)) {
      const raw = (m[2] ?? '').replace(/^<|>$/g, '');
      const id = parseBlobIdFromUrl(raw);
      if (id && !wanted.has(id)) {
        wanted.set(id, { filename: m[1]?.trim() || undefined });
      }
    }
  };
  for (const bi of projection.flatBody) {
    registerAssetMeta(bi.leaf);
    collect(cardMarkdownWithAsset(bi.leaf));
    for (const a of bi.asides) {
      registerAssetMeta(a.leaf);
      collect(cardMarkdownWithAsset(a.leaf));
    }
  }

  const resolved = new Map<string, ClientBlobMedia>();
  for (const [blobId, meta] of wanted.entries()) {
    try {
      const b64 = await desktopApi.readBlobBase64(blobId);
      if (!b64) continue;
      const bytes = base64ToUint8(b64);
      const info = detectClientImage(bytes, meta.mime);
      if (!info) continue;
      const stem = (meta.filename || 'image').replace(/\.[A-Za-z0-9]{1,6}$/, '').trim() || 'image';
      const assetName = `${blobId.slice(0, 12)}-${sanitizeFilename(stem, info.ext, 72).replace(/\s+/g, '-')}`;
      resolved.set(blobId, { blobId, base64: b64, bytes, ext: info.ext, mime: info.mime, assetName });
    } catch {
      // ignore missing local blob in preview fallback
    }
  }
  return resolved;
}

function triggerBrowserDownload(bytes: Uint8Array | string, mime: string, filename: string): void {
  const part: BlobPart =
    typeof bytes === 'string'
      ? bytes
      : (bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  const blob = new Blob([part], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1200);
}

function renderSimpleHtmlMd(md: string, mediaMap: Map<string, ClientBlobMedia>): string {
  return md
    .split(/\n{2,}/)
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((block) => {
      const hm = /^(#{1,4})\s+(.+)$/.exec(block);
      if (hm) return `<h${hm[1]!.length}>${escHtml(hm[2]!)}</h${hm[1]!.length}>`;
      if (block.startsWith('```')) {
        const inner = block.replace(/^```[^\n]*\n?|\n?```$/g, '');
        return `<pre><code>${escHtml(inner)}</code></pre>`;
      }
      if (block.startsWith('>')) {
        const inner = block.replace(/^\s*>\s?/gm, '');
        return `<blockquote><p>${escHtml(inner)}</p></blockquote>`;
      }
      const withImgs = escHtml(block).replace(
        /!\[([^\]]*)\]\((cure-blob:[^)\s]+)\)/gi,
        (_m, alt: string, rawUrl: string) => {
          const bid = parseBlobIdFromUrl(rawUrl);
          const media = bid ? mediaMap.get(bid) : undefined;
          if (!media || media.bytes.byteLength > MAX_CLIENT_INLINE_BYTES) {
            return `<span class="cure-missing-img">[图片：${alt || '未内联'}]</span>`;
          }
          return `<figure class="cure-figure"><img src="data:${media.mime};base64,${media.base64}" alt="${alt}"/></figure>`;
        }
      );
      const formatted = withImgs
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/\*([^*]+)\*/g, '<em>$1</em>')
        .replace(/`([^`]+)`/g, '<code>$1</code>');
      return `<p>${formatted}</p>`;
    })
    .join('\n');
}

function buildClientHtmlFallback(
  projection: ManuscriptProjection,
  title: string,
  sources: ReadonlyMap<string, Source>,
  annotations: ReadonlyMap<string, Annotation>,
  mediaMap: Map<string, ClientBlobMedia>
): string {
  const hasAsides = projection.flatBody.some((b) => b.asides.length > 0);
  let asideIdx = 0;
  const sections = projection.chapters
    .map((chap) => {
      const shiftBase = chap.title.trim() ? Math.min(3, Math.max(1, chap.depth || 1)) : 0;
      const head = chap.title.trim() ? `<h2 class="cure-sec-heading">${escHtml(chap.title.trim())}</h2>` : '';
      const rows = chap.items
        .map((it) => {
          const md = shiftMarkdownHeadings(cardMarkdownWithAsset(it.leaf).trim(), shiftBase + it.placement.headingShift);
          const bridge = it.placement.bridgeNote.trim() ? `<p class="cure-bridge">${escHtml(it.placement.bridgeNote.trim())}</p>` : '';
          const cit = formatLeafCitation(it.leaf, sources, annotations);
          const citHtml = cit ? `<footer class="cure-citation">${escHtml(cit)}</footer>` : '';
          const asidesHtml = hasAsides
            ? `<aside class="cure-margin-col">${it.asides
                .map((a: ManuscriptAsideItem) => {
                  const n = ++asideIdx;
                  const acit = formatLeafCitation(a.leaf, sources, annotations);
                  return `<div class="cure-aside-card"><div class="cure-aside-label">[${n}] ${escHtml(a.relationLabel || '旁注')}</div>${renderSimpleHtmlMd(cardMarkdownWithAsset(a.leaf), mediaMap)}${acit ? `<div class="cure-aside-cit">${escHtml(acit)}</div>` : ''}</div>`;
                })
                .join('')}</aside>`
            : '';
          return `<div class="cure-row"><div class="cure-body-col">${bridge}${renderSimpleHtmlMd(md, mediaMap)}${citHtml}</div>${asidesHtml}</div>`;
        })
        .join('\n');
      return `<section class="cure-section">${head}${rows}</section>`;
    })
    .join('\n');

  const cols = hasAsides ? 'minmax(0, 680px) 248px' : 'minmax(0, 680px)';
  return `<!DOCTYPE html>\n<html lang="zh-CN"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${escHtml(title)}</title><style>
    * { box-sizing: border-box; } html, body { margin: 0; background: #faf8f4; color: #24211e; font-family: "Newsreader", "Songti SC", Georgia, serif; font-size: 16px; line-height: 1.78; }
    main { max-width: ${hasAsides ? '1020px' : '720px'}; margin: 0 auto; padding: 48px 28px 80px; }
    h1 { font-size: 30px; margin: 0 0 32px; padding-bottom: 18px; border-bottom: 1px solid rgba(36,33,30,0.14); max-width: 680px; }
    .cure-sec-heading { font-size: 22px; max-width: 680px; border-bottom: 1px solid rgba(36,33,30,0.13); padding-bottom: 8px; break-after: avoid; }
    .cure-row { display: grid; grid-template-columns: ${cols}; gap: 36px; align-items: start; margin-bottom: 22px; }
    .cure-body-col p { margin: 0 0 14px; font-size: 16px; } .cure-bridge { padding-left: 12px; border-left: 2px solid rgba(36,33,30,0.18); font-size: 14px; font-style: italic; color: #666058; }
    blockquote { margin: 14px 0; padding: 10px 16px; border-left: 3px solid #a63a2b; background: rgba(166,58,43,0.05); font-size: 15px; break-inside: avoid; }
    code { font-family: Consolas, monospace; font-size: 13.5px; background: #f1eee8; padding: 2px 6px; border-radius: 4px; }
    pre { padding: 14px; background: #f1eee8; border-radius: 6px; overflow-x: auto; font-size: 13px; break-inside: avoid; } pre code { padding: 0; background: none; }
    .cure-figure { margin: 16px 0; break-inside: avoid; } .cure-figure img { max-width: 100%; border-radius: 6px; }
    .cure-citation, .cure-aside-cit { margin-top: 6px; font-size: 12px; color: #335884; }
    .cure-margin-col { display: flex; flex-direction: column; gap: 12px; font-size: 13px; }
    .cure-aside-card { padding: 10px 12px; border-left: 2.5px solid #a63a2b; background: #fff; border-radius: 4px; font-size: 13px; break-inside: avoid; }
    .cure-aside-card p { margin: 0 0 6px; font-size: 13px; } .cure-aside-label { font-size: 12px; font-weight: 600; color: #a63a2b; margin-bottom: 4px; }
    @media (max-width: 920px) { .cure-row { grid-template-columns: 1fr; gap: 12px; } }
    @media print { @page { size: A4; margin: 18mm 16mm; } html, body { background: #fff !important; font-size: 14px; } main { max-width: 100%; padding: 0; } }
  </style></head><body><main><h1>${escHtml(title)}</h1>${sections}</main></body></html>`;
}

function buildClientDocxFallback(
  projection: ManuscriptProjection,
  title: string,
  sources: ReadonlyMap<string, Source>,
  annotations: ReadonlyMap<string, Annotation>,
  mediaMap: Map<string, ClientBlobMedia>
): Uint8Array {
  const footnotes: string[] = [];
  const usedMedia = new Map<string, { relId: string; entryPath: string; bytes: Uint8Array }>();
  let fnId = 1;
  let drawId = 1;

  const addFn = (text: string): string => {
    const id = fnId++;
    footnotes.push(`<w:footnote w:id="${id}"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> ${escXml(text)}</w:t></w:r></w:p></w:footnote>`);
    return `<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteReference w:id="${id}"/></w:r>`;
  };

  const paras: string[] = [`<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>${escXml(title)}</w:t></w:r></w:p>`];
  for (const chap of projection.chapters) {
    if (chap.title.trim()) paras.push(`<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${escXml(chap.title.trim())}</w:t></w:r></w:p>`);
    for (const it of chap.items) {
      if (it.placement.bridgeNote.trim()) paras.push(`<w:p><w:r><w:rPr><w:i/></w:rPr><w:t>${escXml(it.placement.bridgeNote.trim())}</w:t></w:r></w:p>`);
      const refs: string[] = [];
      const cit = formatLeafCitation(it.leaf, sources, annotations);
      if (cit) refs.push(addFn(cit));
      for (const a of it.asides) {
        const acit = formatLeafCitation(a.leaf, sources, annotations);
        const prefix = a.relationLabel ? `【旁注 · ${a.relationLabel}】` : '【旁注】';
        refs.push(addFn(`${prefix}${a.leaf.plainText.replace(/\n+/g, ' ')}${acit ? `（${acit}）` : ''}`));
      }
      const chunks = cardMarkdownWithAsset(it.leaf).split(/\n{2,}/).map((s) => s.trim()).filter(Boolean);
      const cardParas = chunks.map((blk) => {
        const imgMatch = /^!\[([^\]]*)\]\((cure-blob:[^)\s]+)\)$/.exec(blk);
        const bid = imgMatch ? parseBlobIdFromUrl(imgMatch[2]!) : null;
        const m = bid ? mediaMap.get(bid) : undefined;
        if (m && (m.ext === 'png' || m.ext === 'jpg' || m.ext === 'gif')) {
          let rec = usedMedia.get(m.blobId);
          if (!rec) {
            const idx = usedMedia.size + 1;
            rec = { relId: `rIdImg${idx}`, entryPath: `word/media/image${idx}.${m.ext}`, bytes: m.bytes };
            usedMedia.set(m.blobId, rec);
          }
          const did = drawId++;
          const nm = escXml(imgMatch?.[1] || `Picture ${did}`);
          return `<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="4572000" cy="3048000"/><wp:docPr id="${did}" name="${nm}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${did}" name="${nm}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rec.relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="4572000" cy="3048000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
        }
        const hm = /^(#{1,3})\s+(.+)$/.exec(blk);
        if (hm) return `<w:p><w:pPr><w:pStyle w:val="Heading${hm[1]!.length}"/></w:pPr><w:r><w:t>${escXml(hm[2]!)}</w:t></w:r></w:p>`;
        return `<w:p><w:r><w:t xml:space="preserve">${escXml(blk.replace(/^>\s?/gm, ''))}</w:t></w:r></w:p>`;
      });
      if (refs.length > 0) {
        if (cardParas.length > 0) cardParas[cardParas.length - 1] = cardParas[cardParas.length - 1]!.replace(/<\/w:p>$/, `${refs.join('')}</w:p>`);
        else cardParas.push(`<w:p>${refs.join('')}</w:p>`);
      }
      paras.push(...cardParas);
    }
  }

  const enc = (s: string) => new TextEncoder().encode(s);
  const rels = [
    '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
    '<Relationship Id="rIdFootnotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>',
    ...[...usedMedia.values()].map((m) => `<Relationship Id="${m.relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${m.entryPath.replace(/^word\//, '')}"/>`)
  ].join('');
  const entries: Zippable = {
    '[Content_Types].xml': enc('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpg" ContentType="image/jpeg"/><Default Extension="gif" ContentType="image/gif"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/></Types>'),
    '_rels/.rels': enc('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/styles.xml': enc('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:sz w:val="24"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:rPr><w:b/><w:sz w:val="52"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:b/><w:sz w:val="40"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style></w:styles>'),
    'word/document.xml': enc(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${paras.join('')}</w:body></w:document>`),
    'word/footnotes.xml': enc(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote><w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>${footnotes.join('')}</w:footnotes>`),
    'word/_rels/document.xml.rels': enc(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`)
  };
  for (const m of usedMedia.values()) entries[m.entryPath] = [m.bytes, { level: 0 }];
  return zipSync(entries);
}

type Phase2DesktopExportBridge = {
  exportManuscript?: (params: {
    deskId: string;
    format: ManuscriptExportFormat;
    suggestedName: string;
  }) => Promise<{ saved: boolean; filePath?: string }>;
};

export async function runManuscriptExport(params: {
  format: ManuscriptExportFormat;
  projection: ManuscriptProjection;
  title: string;
  sources: ReadonlyMap<string, Source>;
  annotations: ReadonlyMap<string, Annotation>;
}): Promise<{ saved: boolean; filename: string }> {
  const cleanTitle = params.title.trim() || params.projection.desk.title.trim() || '未命名笔记';
  const phase2Bridge = desktopApi as unknown as Phase2DesktopExportBridge;

  if (typeof phase2Bridge.exportManuscript === 'function') {
    const res = await phase2Bridge.exportManuscript({
      deskId: params.projection.desk.id,
      format: params.format,
      suggestedName: cleanTitle
    });
    return { saved: res.saved, filename: sanitizeFilename(cleanTitle, params.format) };
  }

  if (params.format === 'md') {
    const md = assembleManuscriptMarkdown(params.projection, { asideStyle: 'footnotes' });
    const filename = sanitizeFilename(cleanTitle, 'md');
    const res = await desktopApi.exportFile({
      suggestedName: cleanTitle,
      filters: [{ name: 'Markdown 文稿', extensions: ['md'] }],
      content: md
    });
    return { saved: res.saved, filename };
  }

  const mediaMap = await preloadReferencedImages(params.projection);

  if (params.format === 'html') {
    const html = buildClientHtmlFallback(
      params.projection,
      cleanTitle,
      params.sources,
      params.annotations,
      mediaMap
    );
    const filename = sanitizeFilename(cleanTitle, 'html');
    if (isElectronEnv) {
      const res = await desktopApi.exportFile({
        suggestedName: cleanTitle,
        filters: [{ name: 'HTML 单文件网页', extensions: ['html'] }],
        content: html
      });
      return { saved: res.saved, filename };
    }
    triggerBrowserDownload(html, 'text/html;charset=utf-8', filename);
    return { saved: true, filename };
  }

  if (params.format === 'zip') {
    let md = assembleManuscriptMarkdown(params.projection, {
      includeFrontmatter: false,
      asideStyle: 'footnotes'
    });
    const entries: Zippable = {};
    md = md.replace(MD_IMG_RE, (full, alt: string, rawDest: string) => {
      const bid = parseBlobIdFromUrl(rawDest.replace(/^<|>$/g, ''));
      const media = bid ? mediaMap.get(bid) : undefined;
      if (!media) return full;
      entries[`assets/${media.assetName}`] = [media.bytes, { level: 0 }];
      return `![${alt}](assets/${media.assetName})`;
    });
    entries['manuscript.md'] = [new TextEncoder().encode(md), { level: 6 }];
    const zipBytes = zipSync(entries);
    const filename = sanitizeFilename(cleanTitle, 'zip');
    triggerBrowserDownload(zipBytes, 'application/zip', filename);
    return { saved: true, filename };
  }

  const docxBytes = buildClientDocxFallback(
    params.projection,
    cleanTitle,
    params.sources,
    params.annotations,
    mediaMap
  );
  const filename = sanitizeFilename(cleanTitle, 'docx');
  triggerBrowserDownload(
    docxBytes,
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    filename
  );
  return { saved: true, filename };
}
