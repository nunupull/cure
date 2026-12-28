/**
 * Browser-safe OOXML `.docx` & `.html` builder for client-fallback and non-default citation-style exports.
 * Renders real OOXML `<w:tbl>` Word tables (borders, column alignment, shaded header row, bold/italic/code/math runs),
 * embedded images, Word footnotes, and deduplicated `参考文献` bibliography entries.
 */

import { zipSync, type Zippable } from 'fflate';
import { parseWikiLinkTarget, type CompiledBibliographyEntry } from '@cure/core';

export interface ClientBlobMedia {
  blobId: string;
  base64: string;
  bytes: Uint8Array;
  ext: 'png' | 'jpg' | 'gif' | 'webp';
  mime: string;
  assetName: string;
}

export interface PreparedClientCard {
  bridgeNote: string;
  contentMd: string;
  citation: string | null;
  asides: Array<{ label: string; contentMd: string; citation: string | null }>;
}

export interface PreparedClientChapter {
  title: string;
  depth: number;
  cards: PreparedClientCard[];
}

const XML_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;
const PAGE_BODY_DXA = 9026;
const EMU_PER_PX = 9525;
const CALLOUT_LABELS_ZH: Readonly<Record<string, string>> = {
  NOTE: '说明', TIP: '提示', IMPORTANT: '重点', WARNING: '注意', CAUTION: '风险'
};

function inspectClientImageSize(bytes: Uint8Array, ext: ClientBlobMedia['ext']): { cx: number; cy: number } {
  let w = 480, h = 320;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (ext === 'png' && bytes.byteLength >= 24) {
    const pw = view.getUint32(16, false), ph = view.getUint32(20, false);
    if (pw > 0 && pw <= 32768 && ph > 0 && ph <= 32768) { w = pw; h = ph; }
  } else if (ext === 'gif' && bytes.byteLength >= 10) {
    const gw = view.getUint16(6, true), gh = view.getUint16(8, true);
    if (gw > 0 && gh > 0) { w = gw; h = gh; }
  } else if (ext === 'jpg' && bytes.byteLength >= 4) {
    let off = 2;
    while (off + 4 < bytes.byteLength && bytes[off] === 0xff) {
      while (off < bytes.byteLength && bytes[off] === 0xff) off += 1;
      if (off >= bytes.byteLength) break;
      const m = bytes[off++]!;
      if (m === 0xd8 || m === 0xd9 || (m >= 0xd0 && m <= 0xd7)) continue;
      if (off + 2 > bytes.byteLength) break;
      const segLen = view.getUint16(off, false);
      if (segLen < 2) break;
      if (((m >= 0xc0 && m <= 0xc3) || (m >= 0xc5 && m <= 0xc7)) && off + 7 <= bytes.byteLength) {
        const jh = view.getUint16(off + 3, false), jw = view.getUint16(off + 5, false);
        if (jw > 0 && jh > 0) { w = jw; h = jh; }
        break;
      }
      off += segLen;
    }
  }
  if (w > 560) { h = Math.max(16, Math.round(h * (560 / w))); w = 560; }
  if (h > 680) { w = Math.max(16, Math.round(w * (680 / h))); h = 680; }
  return { cx: Math.max(152400, Math.round(w * EMU_PER_PX)), cy: Math.max(152400, Math.round(h * EMU_PER_PX)) };
}

export function escXml(raw: string): string {
  return raw.replace(XML_CTRL_RE, '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

export function escHtml(raw: string): string {
  return raw.replace(XML_CTRL_RE, '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export function parseBlobIdFromUrl(rawUrl: string): string | null {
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

type ColAlign = 'left' | 'center' | 'right' | null;
interface RunStyle { bold?: boolean; italic?: boolean; strike?: boolean; highlight?: boolean; code?: boolean; math?: boolean; }

function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = '', inCode = false, inMath = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '\\' && i + 1 < s.length) {
      if (s[i + 1] === '|') { cur += '|'; i += 1; continue; }
      cur += ch + s[i + 1]!;
      i += 1;
      continue;
    }
    if (ch === '`') inCode = !inCode;
    else if (ch === '$' && !inCode) inMath = !inMath;
    if (ch === '|' && !inCode && !inMath) { cells.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isDelimiterRow(line: string): boolean {
  const t = line.trim();
  if (!t.includes('|') && !/^:?-{3,}:?$/.test(t)) return false;
  const cells = splitTableRow(t);
  return cells.length >= 1 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function runPropsXml(s: RunStyle): string {
  const t: string[] = [];
  if (s.math) t.push('<w:rFonts w:ascii="Cambria Math" w:hAnsi="Cambria Math" w:eastAsia="宋体" w:cs="Cambria Math"/><w:i/>');
  else if (s.code) t.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Microsoft YaHei" w:cs="Consolas"/><w:shd w:val="clear" w:color="auto" w:fill="F1EFEA"/>');
  if (s.bold) t.push('<w:b/><w:bCs/>');
  if (s.italic && !s.math) t.push('<w:i/><w:iCs/>');
  if (s.strike) t.push('<w:strike/>');
  if (s.highlight) t.push('<w:highlight w:val="yellow"/>');
  return t.length > 0 ? `<w:rPr>${t.join('')}</w:rPr>` : '';
}

function renderInlineRunsXml(
  text: string,
  base: RunStyle,
  renderImage?: (alt: string, url: string) => string
): string {
  const normalized = text.replace(/\[\[([^\[\]\n]+)\]\]/g, (_m, inner: string) => {
    const p = parseWikiLinkTarget(inner.replace(/\\\|/g, '|'));
    return p.alias ?? (p.title && p.section ? `${p.title} · ${p.section}` : p.title || p.section || inner);
  });
  const tokenRe = /(!\[[^\]]*\]\([^)\n]+\)|https?:\/\/[^\s<>)\]]+|(?:DOI:\s*)?10\.\d{4,9}\/[^\s<>)\]]+|`[^`\n]+`|\$\$[^$\n]+\$\$|\$(?!\s)(?:\\.|[^$\\\n])+?(?<!\s)\$|\*\*[^*\n]+\*\*|==[^=\n]+==|~~[^~\n]+~~|\*[^*\n]+\*)/gi;
  const out: string[] = [];
  let cursor = 0;
  const emitText = (str: string, st: RunStyle): void => {
    if (str) out.push(`<w:r>${runPropsXml(st)}<w:t xml:space="preserve">${escXml(str)}</w:t></w:r>`);
  };

  for (const m of normalized.matchAll(tokenRe)) {
    const idx = m.index ?? 0;
    if (idx > cursor) emitText(normalized.slice(cursor, idx), base);
    const tok = m[0];
    const imgMatch = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/.exec(tok);
    if (imgMatch && renderImage) {
      out.push(renderImage(imgMatch[1]!, imgMatch[2]!));
    } else if (tok.startsWith('`') && tok.endsWith('`')) {
      emitText(tok.slice(1, -1), { ...base, code: true });
    } else if (tok.startsWith('$$') && tok.endsWith('$$')) {
      emitText(tok.slice(2, -2).trim(), { ...base, math: true });
    } else if (tok.startsWith('$') && tok.endsWith('$')) {
      emitText(tok.slice(1, -1).trim(), { ...base, math: true });
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      out.push(renderInlineRunsXml(tok.slice(2, -2), { ...base, bold: true }, renderImage));
    } else if (tok.startsWith('==') && tok.endsWith('==')) {
      out.push(renderInlineRunsXml(tok.slice(2, -2), { ...base, highlight: true }, renderImage));
    } else if (tok.startsWith('~~') && tok.endsWith('~~')) {
      out.push(renderInlineRunsXml(tok.slice(2, -2), { ...base, strike: true }, renderImage));
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      out.push(renderInlineRunsXml(tok.slice(1, -1), { ...base, italic: true }, renderImage));
    } else {
      emitText(tok, base);
    }
    cursor = idx + tok.length;
  }
  if (cursor < normalized.length) emitText(normalized.slice(cursor), base);
  return out.join('');
}

function buildWordTableXml(
  alignments: ColAlign[],
  headerCells: string[],
  bodyRows: string[][],
  renderImage: (alt: string, url: string) => string
): string {
  const colCount = Math.max(1, alignments.length);
  const colW = Math.max(720, Math.floor(PAGE_BODY_DXA / colCount));
  const tblPr = '<w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>'
    + '<w:top w:val="single" w:sz="6" w:space="0" w:color="ABA59B"/><w:left w:val="single" w:sz="4" w:space="0" w:color="D0CCC4"/>'
    + '<w:bottom w:val="single" w:sz="6" w:space="0" w:color="ABA59B"/><w:right w:val="single" w:sz="4" w:space="0" w:color="D0CCC4"/>'
    + '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="D0CCC4"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="D0CCC4"/>'
    + '</w:tblBorders><w:tblCellMar><w:top w:w="90" w:type="dxa"/><w:left w:w="140" w:type="dxa"/><w:bottom w:w="90" w:type="dxa"/><w:right w:w="140" w:type="dxa"/></w:tblCellMar></w:tblPr>';
  const tblGrid = `<w:tblGrid>${Array.from({ length: colCount }, () => `<w:gridCol w:w="${colW}"/>`).join('')}</w:tblGrid>`;
  const renderRow = (cells: string[], isHeader: boolean): string => {
    const trPr = isHeader ? '<w:trPr><w:tblHeader/><w:cantSplit/></w:trPr>' : '<w:trPr><w:cantSplit/></w:trPr>';
    const tcs = Array.from({ length: colCount }, (_, c) => {
      const jc = alignments[c] ? `<w:jc w:val="${alignments[c]}"/>` : '';
      const shd = isHeader ? '<w:shd w:val="clear" w:color="auto" w:fill="F1EFEA"/>' : '';
      const runs = renderInlineRunsXml(cells[c] ?? '', isHeader ? { bold: true } : {}, renderImage);
      return `<w:tc><w:tcPr><w:tcW w:w="${colW}" w:type="dxa"/>${shd}<w:vAlign w:val="top"/></w:tcPr><w:p><w:pPr>${jc}</w:pPr>${runs}</w:p></w:tc>`;
    }).join('');
    return `<w:tr>${trPr}${tcs}</w:tr>`;
  };
  return `<w:tbl>${tblPr}${tblGrid}${renderRow(headerCells, true)}${bodyRows.map((r) => renderRow(r, false)).join('')}</w:tbl>`;
}

export function buildClientDocxBytes(params: {
  title: string;
  chapters: readonly PreparedClientChapter[];
  bibliography: readonly CompiledBibliographyEntry[];
  mediaMap: ReadonlyMap<string, ClientBlobMedia>;
}): Uint8Array {
  const footnotes: string[] = [];
  const usedMedia = new Map<string, { relId: string; entryPath: string; bytes: Uint8Array }>();
  let fnId = 1, drawId = 1;

  const addFn = (text: string): string => {
    const id = fnId++;
    footnotes.push(`<w:footnote w:id="${id}"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> ${escXml(text)}</w:t></w:r></w:p></w:footnote>`);
    return `<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:footnoteReference w:id="${id}"/></w:r>`;
  };

  const renderImgRun = (alt: string, rawUrl: string): string => {
    const bid = parseBlobIdFromUrl(rawUrl);
    const m = bid ? params.mediaMap.get(bid) : undefined;
    if (!m || (m.ext !== 'png' && m.ext !== 'jpg' && m.ext !== 'gif')) {
      return `<w:r>${runPropsXml({ italic: true })}<w:t xml:space="preserve">${escXml(`[图片：${alt || '附件'}]`)}</w:t></w:r>`;
    }
    let rec = usedMedia.get(m.blobId);
    if (!rec) {
      const idx = usedMedia.size + 1;
      rec = { relId: `rIdImg${idx}`, entryPath: `word/media/image${idx}.${m.ext}`, bytes: m.bytes };
      usedMedia.set(m.blobId, rec);
    }
    const did = drawId++, nm = escXml(alt || `Picture ${did}`);
    const { cx, cy } = inspectClientImageSize(m.bytes, m.ext);
    return `<w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${did}" name="${nm}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${did}" name="${nm}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rec.relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
  };

  const renderMarkdownToDocxElements = (md: string): string[] => {
    const lines = md.replace(/\r\n?/g, '\n').split('\n');
    const out: string[] = [];
    let i = 0;
    while (i < lines.length) {
      const ln = lines[i]!;
      if (!ln.trim()) { i += 1; continue; }
      if (/^\s*```/.test(ln)) {
        const codeLines: string[] = [];
        i += 1;
        while (i < lines.length && !/^\s*```/.test(lines[i]!)) codeLines.push(lines[i++]!);
        if (i < lines.length) i += 1;
        const runs = codeLines.map((c) => `<w:t xml:space="preserve">${escXml(c)}</w:t>`).join('<w:br/>');
        out.push(`<w:p><w:r>${runPropsXml({ code: true })}${runs}</w:r></w:p>`);
        continue;
      }
      if (/^\s*\$\$\s*$/.test(ln)) {
        let close = i + 1;
        while (close < lines.length && !/^\s*\$\$\s*$/.test(lines[close]!)) close += 1;
        if (close < lines.length) {
          const latex = lines.slice(i + 1, close).join('\n').trim();
          out.push(`<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r>${runPropsXml({ math: true })}<w:t xml:space="preserve">${escXml(latex)}</w:t></w:r></w:p>`);
          i = close + 1;
          continue;
        }
      }
      if (ln.includes('|') && i + 1 < lines.length && isDelimiterRow(lines[i + 1]!)) {
        const header = splitTableRow(ln);
        const alignCells = splitTableRow(lines[i + 1]!);
        const colCount = Math.max(header.length, alignCells.length);
        const aligns: ColAlign[] = Array.from({ length: colCount }, (_, c) => {
          const sp = alignCells[c] ?? '';
          return sp.startsWith(':') && sp.endsWith(':') ? 'center' : sp.endsWith(':') ? 'right' : sp.startsWith(':') ? 'left' : null;
        });
        const bodyRows: string[][] = [];
        i += 2;
        while (i < lines.length && lines[i]!.trim().includes('|') && !/^\s*(?:```|#{1,6}\s+|>\s?)/.test(lines[i]!)) {
          bodyRows.push(splitTableRow(lines[i++]!));
        }
        out.push(buildWordTableXml(aligns, header, bodyRows, renderImgRun));
        continue;
      }
      const hm = /^(#{1,3})\s+(.+)$/.exec(ln.trim());
      if (hm) {
        out.push(`<w:p><w:pPr><w:pStyle w:val="Heading${hm[1]!.length}"/></w:pPr>${renderInlineRunsXml(hm[2]!, {}, renderImgRun)}</w:p>`);
        i += 1;
        continue;
      }
      if (/^\s*>\s?/.test(ln)) {
        const qLines: string[] = [];
        let firstQ = true;
        while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
          let stripped = lines[i++]!.replace(/^\s*>\s?/, '');
          if (firstQ) {
            firstQ = false;
            const cm = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+(.*))?$/i.exec(stripped.trim());
            if (cm) stripped = `**【${CALLOUT_LABELS_ZH[cm[1]!.toUpperCase()] ?? '说明'}${cm[2]?.trim() ? ` · ${cm[2].trim()}` : ''}】**`;
          }
          if (stripped.trim()) qLines.push(stripped.trim());
        }
        if (qLines.length > 0) out.push(`<w:p>${renderInlineRunsXml(qLines.join(' '), { italic: true }, renderImgRun)}</w:p>`);
        continue;
      }
      const ulMatch = /^\s*[-*+]\s+(.*)$/.exec(ln);
      const olMatch = !ulMatch ? /^\s*(\d+)[.)]\s+(.*)$/.exec(ln) : null;
      if (ulMatch || olMatch) {
        const rawItem = ulMatch ? ulMatch[1]! : olMatch![2]!;
        const taskM = /^\[([ xX])\]\s+(.*)$/.exec(rawItem);
        const prefix = taskM
          ? taskM[1]!.toLowerCase() === 'x'
            ? '[已完成] '
            : '[待办] '
          : ulMatch
            ? '• '
            : `${olMatch![1]}. `;
        const bodyText = taskM ? taskM[2]! : rawItem;
        out.push(`<w:p><w:pPr><w:ind w:left="420" w:hanging="240"/></w:pPr>${renderInlineRunsXml(`${prefix}${bodyText.trim()}`, {}, renderImgRun)}</w:p>`);
        i += 1;
        continue;
      }
      out.push(`<w:p>${renderInlineRunsXml(ln.trim(), {}, renderImgRun)}</w:p>`);
      i += 1;
    }
    return out;
  };

  const blocks: string[] = [`<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>${escXml(params.title)}</w:t></w:r></w:p>`];
  for (const chap of params.chapters) {
    if (chap.title) blocks.push(`<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${escXml(chap.title)}</w:t></w:r></w:p>`);
    for (const card of chap.cards) {
      if (card.bridgeNote) blocks.push(`<w:p><w:r><w:rPr><w:i/></w:rPr><w:t>${escXml(card.bridgeNote)}</w:t></w:r></w:p>`);
      const refs: string[] = [];
      if (card.citation) refs.push(addFn(card.citation));
      for (const a of card.asides) {
        refs.push(addFn(`【${a.label}】${a.contentMd.replace(/\n+/g, ' ')}${a.citation ? `（${a.citation}）` : ''}`));
      }
      const cardEls = renderMarkdownToDocxElements(card.contentMd);
      if (refs.length > 0) {
        const last = cardEls[cardEls.length - 1];
        if (last && last.endsWith('</w:p>')) cardEls[cardEls.length - 1] = last.replace(/<\/w:p>$/, `${refs.join('')}</w:p>`);
        else cardEls.push(`<w:p>${refs.join('')}</w:p>`);
      }
      blocks.push(...cardEls);
    }
  }
  if (params.bibliography.length > 0) {
    blocks.push('<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>参考文献</w:t></w:r></w:p>');
    for (const e of params.bibliography) {
      blocks.push(`<w:p><w:pPr><w:ind w:left="480" w:hanging="480"/></w:pPr>${renderInlineRunsXml(e.formattedText, {})}</w:p>`);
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
    'word/styles.xml': enc('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Georgia" w:hAnsi="Georgia" w:eastAsia="宋体" w:cs="Georgia"/><w:sz w:val="24"/><w:szCs w:val="24"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:sz w:val="24"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:rPr><w:b/><w:sz w:val="52"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:b/><w:sz w:val="40"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style></w:styles>'),
    'word/document.xml': enc(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${blocks.join('')}</w:body></w:document>`),
    'word/footnotes.xml': enc(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote><w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>${footnotes.join('')}</w:footnotes>`),
    'word/_rels/document.xml.rels': enc(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`)
  };
  for (const m of usedMedia.values()) entries[m.entryPath] = [m.bytes, { level: 0 }];
  return zipSync(entries);
}
