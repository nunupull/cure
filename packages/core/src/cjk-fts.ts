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
const STRIP_PUNCT_RX = /^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu;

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

export function buildFtsMatchQuery(rawQuery: string): string | null {
  const trimmed = rawQuery.trim();
  if (!trimmed) return null;

  const segmented = trimmed.replace(CJK_RUN_RX, (run) => ` ${[...run].join(' ')} `);
  const tokens = segmented
    .split(/\s+/)
    .map((t) => t.replace(STRIP_PUNCT_RX, '').replaceAll('"', '').trim())
    .filter((t) => t.length > 0)
    .slice(0, 12);

  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t}"*`).join(' AND ');
}
