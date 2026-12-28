import { describe, expect, it } from 'vitest';
import {
  computeCanvasCropPixels,
  extractCureBlobIdsFromText,
  extractIntersectingOcrCaption,
  formatPdfAreaSnipQuote,
  parsePdfAreaSnipQuote
} from '../../renderer/src/components/reading/pdfAreaSnip';

const SAMPLE_BLOB_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00';

describe('pdfAreaSnip (2x DPR visual figure crop, region OCR caption & quote roundtrip)', () => {
  it('computes clamped 2x DPR pixel crop boxes and rejects degenerate dimensions', () => {
    expect(
      computeCanvasCropPixels(1190, 1684, { x: 0.1, y: 0.25, width: 0.5, height: 0.3 })
    ).toEqual({ sx: 119, sy: 421, sw: 595, sh: 506 });

    expect(
      computeCanvasCropPixels(1200, 1600, { x: -0.05, y: 0.9, width: 0.3, height: 0.2 })
    ).toEqual({ sx: 0, sy: 1440, sw: 300, sh: 160 });

    expect(computeCanvasCropPixels(0, 1600, { x: 0.1, y: 0.1, width: 0.4, height: 0.4 })).toBeNull();
    expect(computeCanvasCropPixels(1200, 1600, { x: 0.5, y: 0.5, width: 0, height: 0.2 })).toBeNull();
  });

  it('extracts intersecting OCR caption words in line/x order with smart CJK + Latin spacing', () => {
    const ocrWords = [
      { text: '正文无关段落', x: 0.1, y: 0.08, width: 0.4, height: 0.02, line: 1 },
      { text: '图', x: 0.15, y: 0.62, width: 0.03, height: 0.02, line: 8 },
      { text: '3:', x: 0.185, y: 0.62, width: 0.03, height: 0.02, line: 8 },
      { text: 'Attention', x: 0.23, y: 0.62, width: 0.12, height: 0.02, line: 8 },
      { text: '收敛曲线', x: 0.36, y: 0.62, width: 0.12, height: 0.02, line: 8 },
      { text: 'Table', x: 0.15, y: 0.66, width: 0.08, height: 0.02, line: 9 },
      { text: '2', x: 0.24, y: 0.66, width: 0.02, height: 0.02, line: 9 },
      { text: '页脚页码', x: 0.48, y: 0.94, width: 0.08, height: 0.02, line: 15 }
    ];

    const caption = extractIntersectingOcrCaption(ocrWords, {
      x: 0.12,
      y: 0.35,
      width: 0.72,
      height: 0.35
    });
    expect(caption).toBe('图3: Attention收敛曲线Table 2');
  });

  it('formats and parses Schema v5 compatible figure snip quotes and extracts cure-blob SHA-256 refs', () => {
    const formatted = formatPdfAreaSnipQuote({
      pageNum: 7,
      blobId: SAMPLE_BLOB_ID,
      ocrCaption: 'Figure 4: Ablation accuracy across 3 datasets'
    });
    expect(formatted).toBe(
      `![第 7 页图表摘录](cure-blob://vault/${SAMPLE_BLOB_ID})\n\nFigure 4: Ablation accuracy across 3 datasets`
    );

    const parsed = parsePdfAreaSnipQuote(formatted);
    expect(parsed).toEqual({
      imageUrl: `cure-blob://vault/${SAMPLE_BLOB_ID}`,
      blobId: SAMPLE_BLOB_ID,
      alt: '第 7 页图表摘录',
      caption: 'Figure 4: Ablation accuracy across 3 datasets'
    });

    const plainParsed = parsePdfAreaSnipQuote('普通文字高亮内容');
    expect(plainParsed.imageUrl).toBeNull();
    expect(plainParsed.caption).toBe('普通文字高亮内容');

    const ids = extractCureBlobIdsFromText(
      `> ${formatted}\n> — 《论文》第 7 页`
    );
    expect(ids).toEqual([SAMPLE_BLOB_ID]);
  });
});
