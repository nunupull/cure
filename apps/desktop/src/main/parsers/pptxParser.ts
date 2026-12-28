/**
 * PPTX presentation offline parser (deck slide ordering + speaker notes extraction)
 * for Cure Reading Hub & asset cards (pure Node, zero Electron imports).
 */

import { decodeTextBuffer } from '@cure/core';
import type { ParsedDocument } from '../docParser';
import {
  buildExcerpt,
  decodeXmlEntities,
  escapeHtml,
  extractCoreXmlMetadata,
  getFilenameStem,
  getXmlAttr,
  getZipEntry,
  resolveZipPath,
  safeUnzip,
  type ZipArchiveIndex
} from './epubParser';

function extractPresentationParagraphs(xml: string, stripSlideNumField = false): string[] {
  const cleanedXml = stripSlideNumField
    ? xml.replace(/<a:fld\b[^>]*type=["']slidenum["'][^>]*>[\s\S]*?<\/a:fld>/gi, '')
    : xml;

  const paragraphs: string[] = [];
  const pRe = /<a:p\b[^>]*\/>|<a:p\b[^>]*>([\s\S]*?)<\/a:p>/gi;
  let pMatch: RegExpExecArray | null;
  while ((pMatch = pRe.exec(cleanedXml)) !== null) {
    const inner = pMatch[1];
    if (inner === undefined) continue;
    const tokenRe =
      /<a:t\b[^>]*\/>|<a:t\b[^>]*>([\s\S]*?)<\/a:t>|<a:br\b[^>]*\/>|<a:tab\b[^>]*\/>/gi;
    const parts: string[] = [];
    let tok: RegExpExecArray | null;
    while ((tok = tokenRe.exec(inner)) !== null) {
      if (tok[1] !== undefined) {
        parts.push(decodeXmlEntities(tok[1]));
      } else if (tok[0].toLowerCase().startsWith('<a:t')) {
        // Self-closing empty <a:t/> -> emit nothing
      } else if (tok[0].toLowerCase().startsWith('<a:br')) {
        parts.push('\n');
      } else {
        parts.push('\t');
      }
    }
    const text = parts.join('').trim();
    if (text) {
      paragraphs.push(text);
    }
  }
  return paragraphs;
}

function findSlideNotesPath(archive: ZipArchiveIndex, slideNum: number): string | null {
  const relsPath = `ppt/slides/_rels/slide${slideNum}.xml.rels`;
  const relsBytes = getZipEntry(archive, relsPath);
  if (relsBytes) {
    const relsXml = decodeTextBuffer(relsBytes);
    const relRe = /<Relationship\b[^>]*>/gi;
    let relMatch: RegExpExecArray | null;
    while ((relMatch = relRe.exec(relsXml)) !== null) {
      const type = getXmlAttr(relMatch[0], 'Type') ?? '';
      const target = getXmlAttr(relMatch[0], 'Target') ?? '';
      if (type.toLowerCase().includes('notesslide') && target) {
        const resolved = resolveZipPath('ppt/slides', target);
        if (getZipEntry(archive, resolved)) {
          return resolved;
        }
      }
    }
  }
  const direct = `ppt/notesSlides/notesSlide${slideNum}.xml`;
  return getZipEntry(archive, direct) ? direct : null;
}

export function parsePptx(bytes: Uint8Array, filename: string): ParsedDocument {
  const archive = safeUnzip(bytes);
  const coreMeta = extractCoreXmlMetadata(archive);

  const slideMap = new Map<string, { num: number; path: string; data: Uint8Array }>();
  for (const [p, data] of archive.byExact.entries()) {
    const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(p);
    if (m?.[1]) {
      slideMap.set(p.toLowerCase(), { num: Number.parseInt(m[1], 10), path: p, data });
    }
  }

  const orderedPaths: string[] = [];
  const presBytes = getZipEntry(archive, 'ppt/presentation.xml');
  const presRelsBytes = getZipEntry(archive, 'ppt/_rels/presentation.xml.rels');
  if (presBytes && presRelsBytes) {
    const relTargets = new Map<string, string>();
    const relsXml = decodeTextBuffer(presRelsBytes);
    const relRe = /<Relationship\b[^>]*>/gi;
    let relMatch: RegExpExecArray | null;
    while ((relMatch = relRe.exec(relsXml)) !== null) {
      const id = getXmlAttr(relMatch[0], 'Id');
      const target = getXmlAttr(relMatch[0], 'Target');
      if (id && target) {
        relTargets.set(id, resolveZipPath('ppt', target).toLowerCase());
      }
    }
    const presXml = decodeTextBuffer(presBytes);
    const sldIdRe = /<p:sldId\b[^>]*>/gi;
    let sldMatch: RegExpExecArray | null;
    while ((sldMatch = sldIdRe.exec(presXml)) !== null) {
      const rId = getXmlAttr(sldMatch[0], 'r:id') ?? getXmlAttr(sldMatch[0], 'id');
      const resolved = rId ? relTargets.get(rId) : undefined;
      if (resolved && slideMap.has(resolved) && !orderedPaths.includes(resolved)) {
        orderedPaths.push(resolved);
      }
    }
  }

  const slideEntries: Array<{ num: number; path: string; data: Uint8Array }> = [];
  const seen = new Set<string>();
  for (const key of orderedPaths) {
    const entry = slideMap.get(key);
    if (entry) {
      slideEntries.push(entry);
      seen.add(key);
    }
  }
  const remaining = [...slideMap.entries()]
    .filter(([k]) => !seen.has(k))
    .map(([, v]) => v)
    .sort((a, b) => a.num - b.num);
  slideEntries.push(...remaining);

  const htmlSections: string[] = [];
  const mdSections: string[] = [];
  const plainSections: string[] = [];
  let firstSlideHeading = '';

  slideEntries.forEach((slide, idx) => {
    const displayNum = idx + 1;
    const slideXml = decodeTextBuffer(slide.data);
    const paragraphs = extractPresentationParagraphs(slideXml);
    if (idx === 0 && paragraphs[0]) {
      firstSlideHeading = paragraphs[0].split('\n')[0]?.trim().slice(0, 120) ?? '';
    }

    const notesPath = findSlideNotesPath(archive, slide.num);
    let notesText = '';
    if (notesPath) {
      const notesBytes = getZipEntry(archive, notesPath);
      if (notesBytes) {
        const notesParas = extractPresentationParagraphs(decodeTextBuffer(notesBytes), true);
        notesText = notesParas.join('\n').trim();
      }
    }

    const bodyHtml = paragraphs
      .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
      .join('\n');
    const notesHtml = notesText
      ? `\n<blockquote>备注：${escapeHtml(notesText).replace(/\n/g, '<br>')}</blockquote>`
      : '';
    htmlSections.push(
      `<section class="cure-doc-slide">\n<h2>第 ${displayNum} 页</h2>${bodyHtml ? `\n${bodyHtml}` : ''}${notesHtml}\n</section>`
    );

    const mdLines = [`## 第 ${displayNum} 页`];
    if (paragraphs.length > 0) {
      mdLines.push(paragraphs.join('\n\n'));
    }
    if (notesText) {
      const quoted = notesText
        .split('\n')
        .map((line, lineIdx) => (lineIdx === 0 ? `> 备注：${line}` : `> ${line}`))
        .join('\n');
      mdLines.push(quoted);
    }
    mdSections.push(mdLines.join('\n\n'));

    const plainLines = [`第 ${displayNum} 页`, ...paragraphs];
    if (notesText) plainLines.push(`备注：${notesText}`);
    plainSections.push(plainLines.join('\n'));
  });

  const contentHtml = htmlSections.join('\n');
  const contentMd = mdSections.join('\n\n');
  const plainText = plainSections.join('\n\n').trim();
  const title = coreMeta.title || firstSlideHeading || getFilenameStem(filename);

  return {
    sourceKind: 'slides',
    title,
    author: coreMeta.author,
    excerpt: buildExcerpt(plainText),
    pageCount: slideEntries.length,
    contentHtml,
    contentMd,
    plainText,
    formatLabel: 'PPTX'
  };
}
