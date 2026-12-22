/**
 * Pure, dependency-free vector math and Reciprocal Rank Fusion helpers for
 * local hybrid search (FTS5 lexical retrieval combined with semantic embeddings).
 *
 * Compatible with both browser and Node.js runtimes; avoids alignment-sensitive
 * typed-array views and SharedArrayBuffer assumptions when serializing vectors.
 */

export interface RrfOptions {
  k?: number;
  lexicalWeight?: number;
  semanticWeight?: number;
}

export interface RrfFusedResult {
  id: string;
  score: number;
  lexicalRank: number | null;
  semanticRank: number | null;
}

function collapseWhitespace(input: string): string {
  return input
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Combines trimmed title and plain text into a normalized string capped at `maxChars`.
 */
export function prepareEmbeddingText(title: string, plainText: string, maxChars = 4000): string {
  if (maxChars <= 0) return '';
  const cleanTitle = collapseWhitespace(title);
  const cleanBody = collapseWhitespace(plainText);
  let combined: string;
  if (cleanTitle && cleanBody) {
    combined = `${cleanTitle}\n\n${cleanBody}`;
  } else {
    combined = cleanTitle || cleanBody;
  }
  return combined.slice(0, maxChars);
}

/**
 * Computes cosine similarity between two equal-length numeric vectors.
 * Returns `0` when lengths differ, either vector is empty, either norm is `0`,
 * or non-finite values are encountered.
 */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const len = a.length;
  if (len === 0 || len !== b.length) return 0;

  let dot = 0;
  let normSqA = 0;
  let normSqB = 0;
  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normSqA += av * av;
    normSqB += bv * bv;
  }

  const denom = Math.sqrt(normSqA) * Math.sqrt(normSqB);
  if (denom === 0 || !Number.isFinite(denom) || !Number.isFinite(dot)) return 0;
  return dot / denom;
}

/**
 * Returns an L2-normalized copy of `vec` as a `Float32Array`.
 * Returns a zero-filled `Float32Array` when the vector norm is `0` or non-finite.
 */
export function normalizeVector(vec: ArrayLike<number>): Float32Array {
  const len = vec.length;
  const out = new Float32Array(len);
  if (len === 0) return out;

  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const v = vec[i] ?? 0;
    if (!Number.isFinite(v)) return out;
    sumSq += v * v;
  }

  const norm = Math.sqrt(sumSq);
  if (norm === 0 || !Number.isFinite(norm)) return out;

  for (let i = 0; i < len; i++) {
    out[i] = (vec[i] ?? 0) / norm;
  }
  return out;
}

/**
 * Fuses ranked lexical and semantic hit lists via weighted Reciprocal Rank Fusion
 * (`weight / (k + rank)`, 1-based rank). Results are sorted by descending `score`
 * with deterministic ascending code-unit tie-breaking on `id`.
 */
export function fuseRrf(
  lexical: ReadonlyArray<{ id: string }>,
  semantic: ReadonlyArray<{ id: string }>,
  opts?: RrfOptions
): Array<RrfFusedResult> {
  const k = Math.max(0, opts?.k ?? 60);
  const lexicalWeight = opts?.lexicalWeight ?? 1.0;
  const semanticWeight = opts?.semanticWeight ?? 1.0;

  const entries = new Map<string, RrfFusedResult>();

  for (let i = 0; i < lexical.length; i++) {
    const item = lexical[i];
    if (!item) continue;
    const rank = i + 1;
    const existing = entries.get(item.id);
    if (existing) {
      if (existing.lexicalRank !== null) continue;
      existing.lexicalRank = rank;
      existing.score += lexicalWeight / (k + rank);
    } else {
      entries.set(item.id, {
        id: item.id,
        score: lexicalWeight / (k + rank),
        lexicalRank: rank,
        semanticRank: null
      });
    }
  }

  for (let i = 0; i < semantic.length; i++) {
    const item = semantic[i];
    if (!item) continue;
    const rank = i + 1;
    const existing = entries.get(item.id);
    if (existing) {
      if (existing.semanticRank !== null) continue;
      existing.semanticRank = rank;
      existing.score += semanticWeight / (k + rank);
    } else {
      entries.set(item.id, {
        id: item.id,
        score: semanticWeight / (k + rank),
        lexicalRank: null,
        semanticRank: rank
      });
    }
  }

  return Array.from(entries.values()).sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/**
 * Serializes a `Float32Array` into a freshly allocated little-endian `Uint8Array`.
 */
export function float32ToBytes(vec: Float32Array): Uint8Array {
  const stride = Float32Array.BYTES_PER_ELEMENT;
  const buffer = new ArrayBuffer(vec.length * stride);
  const view = new DataView(buffer);
  for (let i = 0; i < vec.length; i++) {
    view.setFloat32(i * stride, vec[i] ?? 0, true);
  }
  return new Uint8Array(buffer);
}

/**
 * Deserializes a little-endian `Uint8Array` into a new `Float32Array` using `DataView`,
 * remaining safe regardless of `bytes.byteOffset` alignment or backing buffer type.
 */
export function bytesToFloat32(bytes: Uint8Array): Float32Array {
  const stride = Float32Array.BYTES_PER_ELEMENT;
  const count = Math.floor(bytes.byteLength / stride);
  const out = new Float32Array(count);
  if (count === 0) return out;

  const view = new DataView(bytes.buffer, bytes.byteOffset, count * stride);
  for (let i = 0; i < count; i++) {
    out[i] = view.getFloat32(i * stride, true);
  }
  return out;
}
