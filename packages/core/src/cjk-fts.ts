/**
 * Zero-dictionary, deterministic CJK tokenizer for SQLite FTS5 `unicode61`.
 *
 * Uses Hangul Filler (U+3164) as a custom separator so every CJK ideograph / Kana / Hangul
 * character is indexed individually while keeping Latin words intact.
 * SQLite table definition:
 *   CREATE VIRTUAL TABLE search_fts USING fts5(
 *     leaf_id UNINDEXED, title, body,
 *     tokenize="unicode61 separators 'ㅤ'"
 *   );
 */

export const CJK_SEPARATOR = '\u3164';
const CJK_RUN_RX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]+/g;
const SEGMENT_RX =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]+|[^\s\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]+/g;
const CJK_CHAR_TEST_RX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
const STRIP_PUNCT_RX = /^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu;
const MAX_FTS_QUERY_TOKENS = 12;

export function tokenizeForFts(text: string): string {
  if (!text) return '';
  return text.replace(CJK_RUN_RX, (run) => {
    let out = CJK_SEPARATOR;
    for (const ch of run) {
      out += ch + CJK_SEPARATOR;
    }
    return out;
  });
}

export function restoreFtsText(text: string): string {
  return text.replaceAll(CJK_SEPARATOR, '');
}

/**
 * Builds an FTS5 `MATCH` expression:
 * - Single-char CJK ideographs use exact `"字"` matching (never redundant `"字"*` B-tree prefix scans).
 * - Multi-char CJK runs boost contiguous phrase hits via `("空 间" OR ("空" AND "间"))` so adjacent
 *   bigram/phrase matches outrank scattered single characters under BM25 while preserving recall.
 * - Latin/alphanumeric tokens retain `"token"*` prefix matching for live typeahead completion.
 */
export function buildFtsMatchQuery(rawQuery: string): string | null {
  const trimmed = rawQuery.trim();
  if (!trimmed) return null;

  const clauses: string[] = [];
  let tokenBudget = MAX_FTS_QUERY_TOKENS;
  SEGMENT_RX.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = SEGMENT_RX.exec(trimmed)) !== null && tokenBudget > 0) {
    const seg = match[0]!;
    if (CJK_CHAR_TEST_RX.test(seg[0]!)) {
      const chars = [...seg].slice(0, tokenBudget);
      if (chars.length === 0) continue;
      tokenBudget -= chars.length;
      if (chars.length === 1) {
        clauses.push(`"${chars[0]!}"`);
      } else {
        const phrase = `"${chars.join(' ')}"`;
        const allChars = chars.map((c) => `"${c}"`).join(' AND ');
        clauses.push(`(${phrase} OR (${allChars}))`);
      }
    } else {
      const clean = seg.replace(STRIP_PUNCT_RX, '').replaceAll('"', '').trim();
      if (!clean) continue;
      tokenBudget -= 1;
      clauses.push(`"${clean}"*`);
    }
  }

  return clauses.length > 0 ? clauses.join(' AND ') : null;
}
