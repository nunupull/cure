/**
 * Zero-dependency `.bib` (BibTeX / Better BibTeX) and `.ris` (RIS) reference library parsers
 * and deterministic citation-key synthesis.
 */

export type CitationStyle = 'gbt7714' | 'apa7';

export type BibEntryType =
  | 'article'
  | 'inproceedings'
  | 'book'
  | 'thesis'
  | 'report'
  | 'webpage'
  | 'misc';

export interface BibAuthor {
  family: string;
  given: string;
}

export interface BibMetadata {
  citekey: string;
  bibType: BibEntryType;
  title: string;
  authors: BibAuthor[];
  authorText: string;
  year: string;
  containerTitle: string;
  publisher: string;
  volume: string;
  issue: string;
  pages: string;
  doi: string;
  url: string;
  abstract: string;
}

function cleanLatexText(raw: string): string {
  return raw
    .replace(/\\&/g, '&')
    .replace(/\\%/g, '%')
    .replace(/\\_/g, '_')
    .replace(/\\textendash\b|--/g, '–')
    .replace(/\\textemdash\b|---/g, '—')
    .replace(/\\['"`^~=.uvHckbdrt]\{?([A-Za-z])\}?/g, '$1')
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function sanitizeCitekey(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^@+/, '')
    .replace(/[^\p{L}\p{N}_:.-]/gu, '')
    .slice(0, 64);
  return cleaned || 'ref';
}

export function parseSingleBibAuthor(raw: string): BibAuthor | null {
  const t = cleanLatexText(raw);
  if (!t) return null;
  if (/[\u3400-\u9fff]/.test(t) && !t.includes(',')) {
    return { family: t, given: '' };
  }
  const commaIdx = t.indexOf(',');
  if (commaIdx >= 0) {
    return {
      family: t.slice(0, commaIdx).trim(),
      given: t.slice(commaIdx + 1).trim()
    };
  }
  const parts = t.split(/\s+/);
  if (parts.length === 1) return { family: parts[0]!, given: '' };
  return {
    family: parts[parts.length - 1]!,
    given: parts.slice(0, -1).join(' ')
  };
}

export function parseAuthorList(rawAuthorField: string): BibAuthor[] {
  const trimmed = rawAuthorField.trim();
  if (!trimmed) return [];
  const chunks = /\sand\s/i.test(trimmed)
    ? trimmed.split(/\s+and\s+/i)
    : trimmed.split(/\s*[;；、]\s*/);
  const out: BibAuthor[] = [];
  for (const c of chunks) {
    const parsed = parseSingleBibAuthor(c);
    if (parsed) out.push(parsed);
  }
  return out;
}

export function formatAuthorPlainText(authors: readonly BibAuthor[]): string {
  return authors
    .map((a) => (a.given ? `${a.family}, ${a.given}` : a.family))
    .filter(Boolean)
    .join('; ');
}

export function synthesizeCitekey(params: {
  authors?: readonly BibAuthor[];
  authorText?: string;
  year?: string;
  title?: string;
  fallbackId?: string;
}): string {
  const firstFamily =
    params.authors?.[0]?.family ||
    parseAuthorList(params.authorText ?? '')[0]?.family ||
    '';
  const authorSlug = firstFamily
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\u4e00-\u9fff]/gu, '')
    .slice(0, 16);
  const yearMatch =
    /\b(19\d{2}|20\d{2})\b/.exec(params.year ?? '') ??
    /\b(19\d{2}|20\d{2})\b/.exec(params.title ?? '');
  const yearPart = yearMatch ? yearMatch[1]! : '';
  const stopWords = new Set([
    'the',
    'and',
    'for',
    'with',
    'from',
    'into',
    'over',
    'under',
    'study',
    'based'
  ]);
  const titleWords =
    (params.title ?? '').toLowerCase().match(/[\p{L}\p{N}\u4e00-\u9fff]{2,}/gu) ?? [];
  const firstWord = (
    titleWords.find((w) => !stopWords.has(w)) ??
    titleWords[0] ??
    ''
  ).slice(0, 12);

  const combined = `${authorSlug}${yearPart}${firstWord}`;
  if (combined.length >= 3) return sanitizeCitekey(combined);
  const idTail = (params.fallbackId ?? 'source')
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(-8)
    .toLowerCase();
  return sanitizeCitekey(`ref${yearPart}${idTail}`);
}

function mapRawBibType(rawType: string): BibEntryType {
  const lower = rawType.trim().toLowerCase();
  if (lower === 'article' || lower === 'jour') return 'article';
  if (
    lower === 'inproceedings' ||
    lower === 'conference' ||
    lower === 'cpaper' ||
    lower === 'conf'
  ) {
    return 'inproceedings';
  }
  if (lower === 'book' || lower === 'inbook' || lower === 'incollection' || lower === 'chap') {
    return 'book';
  }
  if (lower === 'phdthesis' || lower === 'mastersthesis' || lower === 'thesis' || lower === 'thes') {
    return 'thesis';
  }
  if (lower === 'techreport' || lower === 'report' || lower === 'rprt') return 'report';
  if (lower === 'online' || lower === 'webpage' || lower === 'electronic' || lower === 'elec') {
    return 'webpage';
  }
  return 'misc';
}

export function parseBibTeX(rawBib: string): BibMetadata[] {
  const out: BibMetadata[] = [];
  const src = String(rawBib ?? '');
  let i = 0;

  while (i < src.length) {
    const atIdx = src.indexOf('@', i);
    if (atIdx === -1) break;
    const headerMatch = /^@([A-Za-z]+)\s*([({])/.exec(src.slice(atIdx));
    if (!headerMatch) {
      i = atIdx + 1;
      continue;
    }
    const entryTypeRaw = headerMatch[1]!.toLowerCase();
    const openCh = headerMatch[2]!;
    let pos = atIdx + headerMatch[0].length;
    let depth = 1;
    while (pos < src.length && depth > 0) {
      const ch = src[pos]!;
      if (ch === '\\') {
        pos += 2;
        continue;
      }
      if (ch === '{' || (openCh === '(' && ch === '(')) depth += 1;
      else if (ch === '}' || (openCh === '(' && ch === ')')) depth -= 1;
      pos += 1;
    }
    const body = src.slice(
      atIdx + headerMatch[0].length,
      Math.max(atIdx + headerMatch[0].length, pos - 1)
    );
    i = pos;

    if (entryTypeRaw === 'comment' || entryTypeRaw === 'preamble' || entryTypeRaw === 'string') {
      continue;
    }

    const firstComma = body.indexOf(',');
    if (firstComma === -1) continue;
    const rawKey = body.slice(0, firstComma).trim();
    const fieldsSrc = body.slice(firstComma + 1);
    const fields = new Map<string, string>();

    let fp = 0;
    while (fp < fieldsSrc.length) {
      while (fp < fieldsSrc.length && /[\s,]/.test(fieldsSrc[fp]!)) fp += 1;
      const keyMatch = /^([A-Za-z0-9_:-]+)\s*=\s*/.exec(fieldsSrc.slice(fp));
      if (!keyMatch) break;
      const fieldName = keyMatch[1]!.toLowerCase();
      fp += keyMatch[0].length;

      let val = '';
      if (fieldsSrc[fp] === '{') {
        let bDepth = 1;
        fp += 1;
        const vStart = fp;
        while (fp < fieldsSrc.length && bDepth > 0) {
          if (fieldsSrc[fp] === '\\') {
            fp += 2;
            continue;
          }
          if (fieldsSrc[fp] === '{') bDepth += 1;
          else if (fieldsSrc[fp] === '}') bDepth -= 1;
          fp += 1;
        }
        val = fieldsSrc.slice(vStart, Math.max(vStart, fp - 1));
      } else if (fieldsSrc[fp] === '"') {
        fp += 1;
        const vStart = fp;
        while (fp < fieldsSrc.length) {
          if (fieldsSrc[fp] === '\\') {
            fp += 2;
            continue;
          }
          if (fieldsSrc[fp] === '"') break;
          fp += 1;
        }
        val = fieldsSrc.slice(vStart, fp);
        if (fieldsSrc[fp] === '"') fp += 1;
      } else {
        const vStart = fp;
        while (fp < fieldsSrc.length && fieldsSrc[fp] !== ',' && fieldsSrc[fp] !== '\n') fp += 1;
        val = fieldsSrc.slice(vStart, fp);
      }
      fields.set(fieldName, cleanLatexText(val));
    }

    const title = fields.get('title') ?? '';
    if (!title && !rawKey) continue;
    const authors = parseAuthorList(fields.get('author') ?? fields.get('editor') ?? '');
    const dateRaw = fields.get('year') ?? fields.get('date') ?? '';
    const year = /\b(19\d{2}|20\d{2})\b/.exec(dateRaw)?.[1] ?? dateRaw.slice(0, 4);
    const citekey = rawKey ? sanitizeCitekey(rawKey) : synthesizeCitekey({ authors, year, title });
    const doi = (fields.get('doi') ?? '').replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').trim();

    out.push({
      citekey,
      bibType: mapRawBibType(entryTypeRaw),
      title: title || citekey,
      authors,
      authorText: formatAuthorPlainText(authors),
      year,
      containerTitle:
        fields.get('journal') ??
        fields.get('journaltitle') ??
        fields.get('booktitle') ??
        fields.get('series') ??
        '',
      publisher:
        fields.get('publisher') ?? fields.get('school') ?? fields.get('institution') ?? '',
      volume: fields.get('volume') ?? '',
      issue: fields.get('number') ?? fields.get('issue') ?? '',
      pages: fields.get('pages') ?? '',
      doi,
      url: fields.get('url') ?? (doi ? `https://doi.org/${doi}` : ''),
      abstract: fields.get('abstract') ?? ''
    });
  }
  return out;
}

export function parseRis(rawRis: string): BibMetadata[] {
  const out: BibMetadata[] = [];
  const lines = String(rawRis ?? '').split(/\r?\n/);
  let current: Map<string, string[]> | null = null;
  let lastTag: string | null = null;

  const flushRecord = (): void => {
    if (!current) return;
    const first = (tags: string[]): string => {
      for (const t of tags) {
        const v = current?.get(t)?.[0];
        if (v) return v.trim();
      }
      return '';
    };
    const ty = first(['TY']);
    const title = first(['TI', 'T1', 'CT']);
    const rawAuthors = [...(current.get('AU') ?? []), ...(current.get('A1') ?? [])];
    const authors = rawAuthors
      .map((a) => parseSingleBibAuthor(a))
      .filter((a): a is BibAuthor => a !== null);
    const pyRaw = first(['PY', 'Y1', 'DA']);
    const year = /\b(19\d{2}|20\d{2})\b/.exec(pyRaw)?.[1] ?? '';
    const sp = first(['SP']);
    const ep = first(['EP']);
    const pages = sp && ep ? `${sp}–${ep}` : sp;
    const doi = first(['DO']).replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').trim();
    const rawId = first(['ID', 'AN']);
    if (title || rawId) {
      const citekey = rawId ? sanitizeCitekey(rawId) : synthesizeCitekey({ authors, year, title });
      out.push({
        citekey,
        bibType: mapRawBibType(ty),
        title: title || citekey,
        authors,
        authorText: formatAuthorPlainText(authors),
        year,
        containerTitle: first(['JO', 'JF', 'T2', 'BT']),
        publisher: first(['PB']),
        volume: first(['VL']),
        issue: first(['IS']),
        pages,
        doi,
        url: first(['UR', 'L2']) || (doi ? `https://doi.org/${doi}` : ''),
        abstract: first(['AB', 'N2'])
      });
    }
    current = null;
    lastTag = null;
  };

  for (const line of lines) {
    const m = /^([A-Z0-9]{2})\s{1,2}-\s?(.*)$/.exec(line);
    if (m) {
      const tag = m[1]!;
      const val = m[2]!.trim();
      if (tag === 'TY') {
        flushRecord();
        current = new Map([[tag, [val]]]);
        lastTag = tag;
      } else if (tag === 'ER') {
        flushRecord();
      } else {
        if (!current) current = new Map();
        const arr = current.get(tag) ?? [];
        arr.push(val);
        current.set(tag, arr);
        lastTag = tag;
      }
    } else if (current && lastTag && line.trim()) {
      const arr = current.get(lastTag);
      if (arr && arr.length > 0) {
        arr[arr.length - 1] = `${arr[arr.length - 1]} ${line.trim()}`;
      }
    }
  }
  flushRecord();
  return out;
}

export function parseBibliographyText(rawText: string, filenameHint = ''): BibMetadata[] {
  const lowerName = filenameHint.toLowerCase();
  if (lowerName.endsWith('.ris') || /^\s*TY\s{1,2}-/m.test(rawText)) {
    return parseRis(rawText);
  }
  return parseBibTeX(rawText);
}
