/**
 * Pure-TypeScript Rich Text Format (RTF) offline parser (supporting GB18030 / CP936,
 * Windows-1252 hex escapes, Unicode `\uN` signed 16-bit code units, and destination skipping)
 * for Cure Reading Hub & asset cards (pure Node, zero Electron imports).
 */

import type { ParsedDocument } from '../docParser';
import { buildExcerpt, escapeHtml, getFilenameStem } from './epubParser';

const RTF_SKIP_DESTINATIONS: ReadonlySet<string> = new Set([
  'fonttbl',
  'colortbl',
  'stylesheet',
  'info',
  'pict',
  'object',
  'header',
  'headerl',
  'headerr',
  'headerf',
  'footer',
  'footerl',
  'footerr',
  'footerf',
  'listtable',
  'listoverridetable',
  'revtbl',
  'rsidtbl',
  'pgdsctbl',
  'themedata',
  'colorschememapping',
  'datastore',
  'latentstyles',
  'xmlnstbl',
  'fldinst',
  'mmathpr'
]);

function decodeRtfHexBytes(
  bytes: number[],
  preferGb18030: boolean,
  explicitWesternCpg: boolean
): string {
  if (bytes.length === 0) return '';
  let out = '';
  const gbDecoder = new TextDecoder('gb18030', { fatal: false });
  const winDecoder = new TextDecoder('windows-1252', { fatal: false });

  if (explicitWesternCpg && !preferGb18030) {
    return winDecoder.decode(new Uint8Array(bytes));
  }

  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i]!;
    const next = i + 1 < bytes.length ? bytes[i + 1]! : -1;
    const isConsecutiveHighPair = b >= 0x80 && next >= 0x80;
    const isGbLeadTrail =
      preferGb18030 && b >= 0x81 && b <= 0xfe && next >= 0x40 && next <= 0xfe && next !== 0x7f;

    if (isConsecutiveHighPair || isGbLeadTrail) {
      const start = i;
      while (i + 1 < bytes.length) {
        const cur = bytes[i]!;
        const nxt = bytes[i + 1]!;
        const pairMatch =
          (cur >= 0x80 && nxt >= 0x80) ||
          (preferGb18030 &&
            cur >= 0x81 &&
            cur <= 0xfe &&
            nxt >= 0x40 &&
            nxt <= 0xfe &&
            nxt !== 0x7f);
        if (!pairMatch) break;
        i += 2;
      }
      out += gbDecoder.decode(new Uint8Array(bytes.slice(start, i)));
    } else {
      out += winDecoder.decode(new Uint8Array([b]));
      i++;
    }
  }
  return out;
}

function parseRtfText(rawRtf: string): string {
  const stack: Array<{ uc: number; skip: boolean }> = [{ uc: 1, skip: false }];
  let out = '';
  let pendingHex: number[] = [];
  let skipChars = 0;
  let justOpenedGroup = false;
  let preferGb18030 = false;
  let explicitWesternCpg = false;

  const top = () => stack[stack.length - 1]!;
  const flushHex = () => {
    if (pendingHex.length === 0) return;
    if (!top().skip) {
      out += decodeRtfHexBytes(pendingHex, preferGb18030, explicitWesternCpg);
    }
    pendingHex = [];
  };

  let i = 0;
  const len = rawRtf.length;

  while (i < len) {
    const ch = rawRtf[i]!;

    if (ch === '{') {
      flushHex();
      const parent = top();
      stack.push({ uc: parent.uc, skip: parent.skip });
      justOpenedGroup = true;
      i++;
      continue;
    }

    if (ch === '}') {
      flushHex();
      if (stack.length > 1) {
        stack.pop();
      }
      justOpenedGroup = false;
      i++;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      i++;
      continue;
    }

    if (ch === '\\') {
      i++;
      if (i >= len) break;
      const next = rawRtf[i]!;

      if (next === "'") {
        const hex = rawRtf.slice(i + 1, i + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          i += 3;
          justOpenedGroup = false;
          if (skipChars > 0) {
            skipChars--;
          } else if (!top().skip) {
            pendingHex.push(Number.parseInt(hex, 16));
          }
          continue;
        }
        i++;
        continue;
      }

      flushHex();

      if (next === '*') {
        if (justOpenedGroup) {
          top().skip = true;
        }
        justOpenedGroup = false;
        i++;
        continue;
      }

      if (!/[a-zA-Z]/.test(next)) {
        justOpenedGroup = false;
        i++;
        if (next === '\r') {
          if (rawRtf[i] === '\n') i++;
          if (!top().skip) out += '\n';
          continue;
        }
        if (next === '\n') {
          if (!top().skip) out += '\n';
          continue;
        }
        if (skipChars > 0) {
          skipChars--;
          continue;
        }
        if (!top().skip) {
          if (next === '\\' || next === '{' || next === '}') {
            out += next;
          } else if (next === '~') {
            out += '\u00A0';
          } else if (next === '_') {
            out += '-';
          }
        }
        continue;
      }

      const wordStart = i;
      while (i < len && /[a-zA-Z]/.test(rawRtf[i]!)) {
        i++;
      }
      const word = rawRtf.slice(wordStart, i).toLowerCase();

      let param: number | null = null;
      const paramStart = i;
      if (i < len && (rawRtf[i] === '-' || /[0-9]/.test(rawRtf[i]!))) {
        if (rawRtf[i] === '-') i++;
        while (i < len && /[0-9]/.test(rawRtf[i]!)) {
          i++;
        }
        const rawParam = rawRtf.slice(paramStart, i);
        if (/^-?\d+$/.test(rawParam)) {
          param = Number.parseInt(rawParam, 10);
        }
      }

      if (i < len && rawRtf[i] === ' ') {
        i++;
      }

      const wasGroupStart = justOpenedGroup;
      justOpenedGroup = false;

      if (word === 'ansicpg' && param !== null) {
        if (param === 936 || param === 54936) {
          preferGb18030 = true;
          explicitWesternCpg = false;
        } else if (param > 0) {
          preferGb18030 = false;
          explicitWesternCpg = true;
        }
        continue;
      }
      if (word === 'bin' && param !== null && param > 0) {
        i += param;
        continue;
      }
      if (wasGroupStart && RTF_SKIP_DESTINATIONS.has(word)) {
        top().skip = true;
        continue;
      }
      if (top().skip) {
        continue;
      }

      if (word === 'uc' && param !== null) {
        top().uc = Math.max(0, param);
      } else if (word === 'u' && param !== null) {
        const codeUnit = param < 0 ? param + 65536 : param;
        if (codeUnit >= 0 && codeUnit <= 0xffff) {
          out += String.fromCharCode(codeUnit);
        }
        skipChars = top().uc;
      } else if (word === 'par' || word === 'line' || word === 'row') {
        out += '\n';
      } else if (word === 'tab' || word === 'cell') {
        out += '\t';
      } else if (word === 'emdash') {
        out += '—';
      } else if (word === 'endash') {
        out += '–';
      } else if (word === 'lquote') {
        out += '‘';
      } else if (word === 'rquote') {
        out += '’';
      } else if (word === 'ldblquote') {
        out += '“';
      } else if (word === 'rdblquote') {
        out += '”';
      } else if (word === 'bullet') {
        out += '•';
      }
      continue;
    }

    flushHex();
    justOpenedGroup = false;
    i++;
    if (skipChars > 0) {
      skipChars--;
      continue;
    }
    if (!top().skip) {
      out += ch;
    }
  }

  flushHex();
  return out;
}

export function parseRtfDocument(bytes: Uint8Array, filename: string): ParsedDocument {
  const rawRtf = new TextDecoder('latin1').decode(bytes);
  const extracted = parseRtfText(rawRtf);
  const paragraphs = extracted
    .split(/\n+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  const contentHtml = paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join('\n');
  const contentMd = paragraphs.join('\n\n');
  const plainText = paragraphs.join('\n');

  return {
    sourceKind: 'text',
    title: getFilenameStem(filename),
    author: '',
    excerpt: buildExcerpt(plainText),
    pageCount: 1,
    contentHtml,
    contentMd,
    plainText,
    formatLabel: 'RTF'
  };
}
