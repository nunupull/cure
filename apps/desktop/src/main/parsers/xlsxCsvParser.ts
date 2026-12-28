/**
 * XLSX workbook & CSV/TSV spreadsheet offline parsers + shared table renderer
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

const MAX_SHEET_ROWS = 500;
const MAX_SHEET_COLS = 50;

function colLettersToIndex(letters: string): number {
  const upper = letters.toUpperCase();
  let idx = 0;
  for (let i = 0; i < upper.length; i++) {
    const code = upper.charCodeAt(i);
    if (code < 65 || code > 90) continue;
    idx = idx * 26 + (code - 64);
  }
  return Math.max(0, idx - 1);
}

function parseSharedStringsXml(xml: string): string[] {
  const strings: string[] = [];
  const siRe = /<si\b[^>]*\/>|<si\b[^>]*>([\s\S]*?)<\/si>/gi;
  let match: RegExpExecArray | null;
  while ((match = siRe.exec(xml)) !== null) {
    const inner = match[1];
    if (inner === undefined) {
      strings.push('');
      continue;
    }
    const withoutPhonetic = inner.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/gi, '');
    const tRe = /<t\b[^>]*\/>|<t\b[^>]*>([\s\S]*?)<\/t>/gi;
    const chunks: string[] = [];
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tRe.exec(withoutPhonetic)) !== null) {
      if (tMatch[1] !== undefined) {
        chunks.push(decodeXmlEntities(tMatch[1]));
      }
    }
    strings.push(chunks.join(''));
  }
  return strings;
}

function buildTruncationNote(truncatedRows: boolean, truncatedCols: boolean): string {
  if (truncatedRows && truncatedCols) {
    return `仅展示前 ${MAX_SHEET_ROWS} 行、前 ${MAX_SHEET_COLS} 列`;
  }
  if (truncatedRows) {
    return `仅展示前 ${MAX_SHEET_ROWS} 行`;
  }
  if (truncatedCols) {
    return `仅展示前 ${MAX_SHEET_COLS} 列`;
  }
  return '';
}

function renderTableOutputs(
  sheetName: string | null,
  rows: string[][],
  truncatedRows: boolean,
  truncatedCols: boolean
): { html: string; md: string; plain: string } {
  const colCount = rows.reduce((max, r) => Math.max(max, r.length), 0);
  const normalizedRows = rows.map((r) => Array.from({ length: colCount }, (_, i) => r[i] ?? ''));
  const note = buildTruncationNote(truncatedRows, truncatedCols);

  const headingHtml = sheetName ? `<h2>${escapeHtml(sheetName)}</h2>\n` : '';
  const headingMd = sheetName ? `## ${sheetName}\n\n` : '';

  if (normalizedRows.length === 0 || colCount === 0) {
    const emptyHtml = `<section class="cure-doc-sheet">\n${headingHtml}<p>（空白工作表）</p>\n</section>`;
    const emptyMd = `${headingMd}（空白工作表）`;
    const emptyPlain = sheetName ? `${sheetName}\n（空白工作表）` : '';
    return { html: emptyHtml, md: emptyMd, plain: emptyPlain };
  }

  const [headerRow, ...bodyRows] = normalizedRows;
  const theadHtml = `<thead><tr>${headerRow!.map((c) => `<th>${escapeHtml(c)}</th>`).join('')}</tr></thead>`;
  const tbodyHtml =
    bodyRows.length > 0
      ? `<tbody>${bodyRows
          .map((row) => `<tr>${row.map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`)
          .join('')}</tbody>`
      : '';
  const noteHtml = note ? `\n<p class="cure-doc-note">${escapeHtml(note)}</p>` : '';
  const html = `<section class="cure-doc-sheet">\n${headingHtml}<table>${theadHtml}${tbodyHtml}</table>${noteHtml}\n</section>`;

  const escapeMdCell = (cell: string) => cell.replace(/\r?\n/g, ' ').replaceAll('|', '\\|').trim();
  const mdHeader = `| ${headerRow!.map(escapeMdCell).join(' | ')} |`;
  const mdSep = `| ${headerRow!.map(() => '---').join(' | ')} |`;
  const mdBody = bodyRows.map((row) => `| ${row.map(escapeMdCell).join(' | ')} |`);
  const mdNote = note ? `\n\n*${note}*` : '';
  const md = `${headingMd}${[mdHeader, mdSep, ...mdBody].join('\n')}${mdNote}`;

  const plainLines = normalizedRows.map((row) => row.join('\t').trimEnd());
  if (sheetName) plainLines.unshift(sheetName);
  if (note) plainLines.push(note);
  const plain = plainLines.join('\n');

  return { html, md, plain };
}

function parseWorksheetXml(
  xml: string,
  sharedStrings: readonly string[]
): { rows: string[][]; truncatedRows: boolean; truncatedCols: boolean } {
  const rows: string[][] = [];
  let truncatedRows = false;
  let truncatedCols = false;

  const rowRe = /<row\b[^>]*\/>|<row\b[^>]*>([\s\S]*?)<\/row>/gi;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRe.exec(xml)) !== null) {
    const rowBody = rowMatch[1];
    if (rowBody === undefined) continue;
    const cellRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/gi;
    const rowValues = new Map<number, string>();
    let seqCol = 0;
    let maxColInRow = -1;
    let cellMatch: RegExpExecArray | null;

    while ((cellMatch = cellRe.exec(rowBody)) !== null) {
      const attrPart = `<c ${cellMatch[1] ?? ''}>`;
      const inner = cellMatch[2] ?? '';
      const ref = getXmlAttr(attrPart, 'r');
      const colMatch = ref ? /^([A-Za-z]+)/.exec(ref) : null;
      const colIdx = colMatch?.[1] ? colLettersToIndex(colMatch[1]) : seqCol;
      seqCol = colIdx + 1;

      if (colIdx >= MAX_SHEET_COLS) {
        truncatedCols = true;
        continue;
      }

      const cellType = getXmlAttr(attrPart, 't') ?? '';
      let value = '';
      if (cellType === 's') {
        const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(inner);
        const sIdx = vMatch?.[1] ? Number.parseInt(vMatch[1].trim(), 10) : Number.NaN;
        if (Number.isFinite(sIdx) && sIdx >= 0 && sIdx < sharedStrings.length) {
          value = sharedStrings[sIdx]!;
        }
      } else if (cellType === 'inlineStr') {
        const withoutPhonetic = inner.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/gi, '');
        const tRe = /<t\b[^>]*\/>|<t\b[^>]*>([\s\S]*?)<\/t>/gi;
        const parts: string[] = [];
        let tMatch: RegExpExecArray | null;
        while ((tMatch = tRe.exec(withoutPhonetic)) !== null) {
          if (tMatch[1] !== undefined) {
            parts.push(decodeXmlEntities(tMatch[1]));
          }
        }
        value = parts.join('');
      } else if (cellType === 'b') {
        const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(inner);
        value = vMatch?.[1]?.trim() === '1' ? 'TRUE' : 'FALSE';
      } else {
        const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(inner);
        if (vMatch?.[1] !== undefined) {
          value = decodeXmlEntities(vMatch[1]);
        }
      }

      if (value !== '') {
        rowValues.set(colIdx, value);
        if (colIdx > maxColInRow) maxColInRow = colIdx;
      }
    }

    if (maxColInRow < 0) continue;
    if (rows.length >= MAX_SHEET_ROWS) {
      truncatedRows = true;
      continue;
    }

    const denseRow = Array.from({ length: maxColInRow + 1 }, (_, i) => rowValues.get(i) ?? '');
    rows.push(denseRow);
  }

  return { rows, truncatedRows, truncatedCols };
}

function resolveWorkbookSheets(archive: ZipArchiveIndex): Array<{ name: string; path: string }> {
  const sheets: Array<{ name: string; path: string }> = [];
  const wbBytes = getZipEntry(archive, 'xl/workbook.xml');
  if (wbBytes) {
    const relsMap = new Map<string, string>();
    const relsBytes = getZipEntry(archive, 'xl/_rels/workbook.xml.rels');
    if (relsBytes) {
      const relsXml = decodeTextBuffer(relsBytes);
      const relRe = /<Relationship\b[^>]*>/gi;
      let relMatch: RegExpExecArray | null;
      while ((relMatch = relRe.exec(relsXml)) !== null) {
        const id = getXmlAttr(relMatch[0], 'Id');
        const target = getXmlAttr(relMatch[0], 'Target');
        if (id && target) {
          relsMap.set(id, resolveZipPath('xl', target));
        }
      }
    }

    const wbXml = decodeTextBuffer(wbBytes);
    const sheetRe = /<sheet\b[^>]*>/gi;
    let sheetMatch: RegExpExecArray | null;
    let fallbackIdx = 0;
    while ((sheetMatch = sheetRe.exec(wbXml)) !== null) {
      fallbackIdx++;
      const tag = sheetMatch[0];
      const name = getXmlAttr(tag, 'name') || `工作表 ${fallbackIdx}`;
      const rId = getXmlAttr(tag, 'r:id') ?? getXmlAttr(tag, 'id');
      const path = (rId ? relsMap.get(rId) : undefined) ?? `xl/worksheets/sheet${fallbackIdx}.xml`;
      if (getZipEntry(archive, path)) {
        sheets.push({ name, path });
      }
    }
  }

  if (sheets.length > 0) {
    return sheets;
  }

  const discovered: Array<{ num: number; path: string }> = [];
  for (const path of archive.byExact.keys()) {
    const m = /^xl\/worksheets\/sheet(\d+)\.xml$/i.exec(path);
    if (m?.[1]) {
      discovered.push({ num: Number.parseInt(m[1], 10), path });
    }
  }
  discovered.sort((a, b) => a.num - b.num);
  return discovered.map((s) => ({ name: `工作表 ${s.num}`, path: s.path }));
}

export function parseXlsx(bytes: Uint8Array, filename: string): ParsedDocument {
  const archive = safeUnzip(bytes);
  const coreMeta = extractCoreXmlMetadata(archive);

  const ssBytes = getZipEntry(archive, 'xl/sharedStrings.xml');
  const sharedStrings = ssBytes ? parseSharedStringsXml(decodeTextBuffer(ssBytes)) : [];

  const sheetSpecs = resolveWorkbookSheets(archive);
  const htmlParts: string[] = [];
  const mdParts: string[] = [];
  const plainParts: string[] = [];

  for (const spec of sheetSpecs) {
    const sheetBytes = getZipEntry(archive, spec.path);
    if (!sheetBytes) continue;
    const { rows, truncatedRows, truncatedCols } = parseWorksheetXml(
      decodeTextBuffer(sheetBytes),
      sharedStrings
    );
    const rendered = renderTableOutputs(spec.name, rows, truncatedRows, truncatedCols);
    htmlParts.push(rendered.html);
    mdParts.push(rendered.md);
    plainParts.push(rendered.plain);
  }

  const contentHtml = htmlParts.join('\n');
  const contentMd = mdParts.join('\n\n');
  const plainText = plainParts.join('\n\n').trim();
  const title = coreMeta.title || getFilenameStem(filename);

  return {
    sourceKind: 'spreadsheet',
    title,
    author: coreMeta.author,
    excerpt: buildExcerpt(plainText),
    pageCount: sheetSpecs.length,
    contentHtml,
    contentMd,
    plainText,
    formatLabel: 'XLSX'
  };
}

function detectDelimiter(text: string, ext: string): string {
  if (ext === 'tsv') return '\t';
  const firstLine = text.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '';
  let inQuotes = false;
  let hasComma = false;
  let hasTab = false;
  for (let i = 0; i < firstLine.length; i++) {
    const ch = firstLine[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === ',') hasComma = true;
      else if (ch === '\t') hasTab = true;
    }
  }
  if (!hasComma && hasTab) return '\t';
  return ',';
}

function parseDelimitedText(
  text: string,
  delimiter: string
): { rows: string[][]; truncatedRows: boolean; truncatedCols: boolean } {
  const rows: string[][] = [];
  let truncatedRows = false;
  let truncatedCols = false;

  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let colIdx = 0;

  const pushField = () => {
    if (colIdx < MAX_SHEET_COLS) {
      row.push(field);
    } else {
      truncatedCols = true;
    }
    colIdx++;
    field = '';
  };

  const pushRow = () => {
    const isCompletelyEmpty = row.length === 1 && row[0] === '';
    if (!isCompletelyEmpty && row.length > 0) {
      if (rows.length < MAX_SHEET_ROWS) {
        rows.push(row);
      } else {
        truncatedRows = true;
      }
    }
    row = [];
    colIdx = 0;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      pushField();
    } else if (ch === '\r') {
      pushField();
      pushRow();
      if (text[i + 1] === '\n') i++;
    } else if (ch === '\n') {
      pushField();
      pushRow();
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    pushField();
    pushRow();
  }

  return { rows, truncatedRows, truncatedCols };
}

export function parseDelimitedDocument(
  bytes: Uint8Array,
  filename: string,
  ext: string
): ParsedDocument {
  const text = decodeTextBuffer(bytes);
  const delimiter = detectDelimiter(text, ext);
  const { rows, truncatedRows, truncatedCols } = parseDelimitedText(text, delimiter);
  const rendered = renderTableOutputs(null, rows, truncatedRows, truncatedCols);

  return {
    sourceKind: 'spreadsheet',
    title: getFilenameStem(filename),
    author: '',
    excerpt: buildExcerpt(rendered.plain),
    pageCount: 1,
    contentHtml: rendered.html,
    contentMd: rendered.md,
    plainText: rendered.plain.trim(),
    formatLabel: ext === 'tsv' ? 'TSV' : 'CSV'
  };
}
