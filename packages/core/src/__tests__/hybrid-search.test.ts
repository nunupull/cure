import { describe, expect, it } from 'vitest';
import {
  bytesToFloat32,
  cosineSimilarity,
  float32ToBytes,
  fuseRrf,
  normalizeVector,
  prepareEmbeddingText
} from '../hybrid-search';

describe('cosineSimilarity', () => {
  it('returns 1 for identical, 0 for orthogonal, and -1 for opposite vectors', () => {
    expect(cosineSimilarity([1, 2, 3], [1, 2, 3])).toBeCloseTo(1, 6);
    expect(cosineSimilarity([2, 4, 6], [1, 2, 3])).toBeCloseTo(1, 6);
    expect(cosineSimilarity([1, 0, 0], [0, 1, 0])).toBeCloseTo(0, 6);
    expect(cosineSimilarity([1, -2, 3], [-1, 2, -3])).toBeCloseTo(-1, 6);
  });

  it('returns 0 for mismatched lengths, empty vectors, and zero vectors', () => {
    expect(cosineSimilarity([1, 2], [1, 2, 3])).toBe(0);
    expect(cosineSimilarity([], [])).toBe(0);
    expect(cosineSimilarity([0, 0, 0], [1, 2, 3])).toBe(0);
    expect(cosineSimilarity([1, 2, 3], [0, 0, 0])).toBe(0);
    expect(cosineSimilarity([0, 0], [0, 0])).toBe(0);
  });
});

describe('normalizeVector', () => {
  it('produces a unit-length Float32Array preserving direction', () => {
    const normalized = normalizeVector([3, 4]);
    expect(normalized).toBeInstanceOf(Float32Array);
    expect(normalized.length).toBe(2);
    expect(normalized[0]).toBeCloseTo(0.6, 6);
    expect(normalized[1]).toBeCloseTo(0.8, 6);
    const norm = Math.hypot(normalized[0]!, normalized[1]!);
    expect(norm).toBeCloseTo(1, 6);
  });

  it('returns zeros for a zero vector and handles empty input', () => {
    expect(Array.from(normalizeVector([0, 0, 0]))).toEqual([0, 0, 0]);
    expect(Array.from(normalizeVector([]))).toEqual([]);
  });
});

describe('float32ToBytes / bytesToFloat32', () => {
  it('round-trips values in little-endian IEEE-754 order', () => {
    const original = new Float32Array([0, 1, -1, 3.1415927, -0.000125, 1024.5]);
    const bytes = float32ToBytes(original);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.byteLength).toBe(original.length * 4);

    // 1.0f in little-endian IEEE-754 is 00 00 80 3f (second element starts at offset 4)
    expect(Array.from(bytes.subarray(4, 8))).toEqual([0x00, 0x00, 0x80, 0x3f]);

    const decoded = bytesToFloat32(bytes);
    expect(decoded).toBeInstanceOf(Float32Array);
    expect(Array.from(decoded)).toEqual(Array.from(original));
  });

  it('round-trips safely from sliced Uint8Arrays with non-4-byte-aligned byteOffsets', () => {
    const original = new Float32Array([0.25, -42.5, 1.5, 99.75]);
    const bytes = float32ToBytes(original);

    for (const offset of [1, 2, 3]) {
      const padded = new Uint8Array(bytes.byteLength + offset + 2);
      padded.fill(0xff);
      padded.set(bytes, offset);
      const sliced = padded.subarray(offset, offset + bytes.byteLength);
      expect(sliced.byteOffset % 4).toBe(offset);

      const decoded = bytesToFloat32(sliced);
      expect(Array.from(decoded)).toEqual(Array.from(original));
    }
  });

  it('handles empty inputs and subarray Float32Array views', () => {
    expect(Array.from(bytesToFloat32(float32ToBytes(new Float32Array(0))))).toEqual([]);
    const backing = new Float32Array([10, 20, 30, 40]);
    const sub = backing.subarray(1, 3);
    expect(Array.from(bytesToFloat32(float32ToBytes(sub)))).toEqual([20, 30]);
  });
});

describe('fuseRrf', () => {
  it('boosts items ranked high in both lists and preserves 1-based ranks', () => {
    const lexical = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const semantic = [{ id: 'd' }, { id: 'b' }, { id: 'e' }];

    const fused = fuseRrf(lexical, semantic);
    expect(fused[0]?.id).toBe('b');
    expect(fused[0]?.lexicalRank).toBe(2);
    expect(fused[0]?.semanticRank).toBe(2);
    expect(fused[0]?.score).toBeCloseTo(2 / 62, 10);

    const itemA = fused.find((r) => r.id === 'a');
    expect(itemA).toEqual({
      id: 'a',
      score: 1 / 61,
      lexicalRank: 1,
      semanticRank: null
    });

    const itemD = fused.find((r) => r.id === 'd');
    expect(itemD).toEqual({
      id: 'd',
      score: 1 / 61,
      lexicalRank: null,
      semanticRank: 1
    });
  });

  it('respects lexicalWeight, semanticWeight, and custom k', () => {
    const lexical = [{ id: 'lex-top' }];
    const semantic = [{ id: 'sem-top' }];

    const fused = fuseRrf(lexical, semantic, {
      k: 10,
      lexicalWeight: 0.5,
      semanticWeight: 2.0
    });

    expect(fused.map((r) => r.id)).toEqual(['sem-top', 'lex-top']);
    expect(fused[0]?.score).toBeCloseTo(2.0 / 11, 10);
    expect(fused[1]?.score).toBeCloseTo(0.5 / 11, 10);
  });

  it('handles disjoint lists with deterministic ascending id tie-breaking', () => {
    const lexical = [{ id: 'zeta' }, { id: 'mid' }];
    const semantic = [{ id: 'alpha' }];

    const fused = fuseRrf(lexical, semantic);
    expect(fused.map((r) => r.id)).toEqual(['alpha', 'zeta', 'mid']);
    expect(fused[0]?.score).toBe(fused[1]?.score);
  });
});

describe('prepareEmbeddingText', () => {
  it('combines trimmed title and plain text and collapses excessive whitespace', () => {
    const out = prepareEmbeddingText(
      '  Notes   on\t\tSQLite  ',
      '  Line  one.\r\n\r\n\r\n\r\n   Line\ttwo.  '
    );
    expect(out).toBe('Notes on SQLite\n\nLine one.\n\nLine two.');
  });

  it('omits empty separators when either title or body is blank', () => {
    expect(prepareEmbeddingText('  Only Title  ', '   \n\t  ')).toBe('Only Title');
    expect(prepareEmbeddingText('   ', '  Only   Body  ')).toBe('Only Body');
    expect(prepareEmbeddingText('', '')).toBe('');
  });

  it('truncates to maxChars', () => {
    const longBody = 'x'.repeat(5000);
    expect(prepareEmbeddingText('', longBody).length).toBe(4000);
    expect(prepareEmbeddingText('Title', longBody, 12)).toBe('Title\n\nxxxxx');
    expect(prepareEmbeddingText('Title', 'Body', 0)).toBe('');
  });
});
