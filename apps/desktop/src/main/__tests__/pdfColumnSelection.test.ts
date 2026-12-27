import { describe, expect, it } from 'vitest';
import {
  joinWrappedPdfLines,
  reconstructPdfSelectionText,
  type PdfTextSpan
} from '../../renderer/src/components/reading/pdfColumnSelection';

describe('pdfColumnSelection (2-column academic PDF reconstruction & hyphen/CJK repair)', () => {
  it('preserves full-width title & abstract above a 2-column body and orders left column before right column', () => {
    const pageWidth = 600;
    const spans: PdfTextSpan[] = [
      { text: 'Spatial Knowledge Projection Over Local SQLite', left: 110, top: 44, width: 380, height: 18 },
      { text: 'Abstract—We present a local-first architecture for structured', left: 64, top: 82, width: 472, height: 12 },
      { text: 'synthesis across spatial boards and continuous manuscripts.', left: 64, top: 96, width: 460, height: 12 },
      { text: '1. Introduction. Modern tools', left: 54, top: 136, width: 228, height: 12 },
      { text: 'latency remains bounded under', left: 316, top: 136, width: 226, height: 12 },
      { text: 'often fragment notes into iso-', left: 54, top: 150, width: 226, height: 12 },
      { text: 'offline multi-device edits.', left: 316, top: 150, width: 210, height: 12 },
      { text: 'lated files. Our deterministic', left: 54, top: 164, width: 225, height: 12 },
      { text: '2. Evaluation. Experiments confirm', left: 316, top: 182, width: 228, height: 12 },
      { text: 'projection keeps tail', left: 54, top: 178, width: 185, height: 12 },
      { text: 'sub-millisecond R-Tree culling.', left: 316, top: 196, width: 220, height: 12 }
    ];

    const lines = reconstructPdfSelectionText(spans, pageWidth).split('\n');
    expect(lines[0]).toBe('Spatial Knowledge Projection Over Local SQLite');
    expect(lines[1]).toBe(
      'Abstract—We present a local-first architecture for structured synthesis across spatial boards and continuous manuscripts.'
    );
    expect(lines[2]).toBe(
      '1. Introduction. Modern tools often fragment notes into isolated files. Our deterministic projection keeps tail latency remains bounded under offline multi-device edits.'
    );
    expect(lines[3]).toBe('2. Evaluation. Experiments confirm sub-millisecond R-Tree culling.');
  });

  it('handles a full-width figure caption dividing upper and lower 2-column bands', () => {
    const pageWidth = 600;
    const spans: PdfTextSpan[] = [
      { text: 'Upper left paragraph.', left: 50, top: 60, width: 220, height: 12 },
      { text: 'Upper right paragraph.', left: 320, top: 60, width: 220, height: 12 },
      { text: 'Figure 2: End-to-end throughput across concurrent sync clients.', left: 70, top: 140, width: 460, height: 12 },
      { text: 'Lower left discussion.', left: 50, top: 190, width: 220, height: 12 },
      { text: 'Lower right conclusion.', left: 320, top: 190, width: 220, height: 12 }
    ];

    expect(reconstructPdfSelectionText(spans, pageWidth)).toBe(
      [
        'Upper left paragraph.',
        'Upper right paragraph.',
        'Figure 2: End-to-end throughput across concurrent sync clients.',
        'Lower left discussion.',
        'Lower right conclusion.'
      ].join('\n')
    );
  });

  it('keeps single-column papers (word-by-word spans, kerning splits, and short tails) in top-to-bottom order', () => {
    const pageWidth = 600;
    const spans: PdfTextSpan[] = [
      { text: 'We', left: 72, top: 100, width: 20, height: 12 },
      { text: 'fi', left: 97, top: 100, width: 8, height: 12 },
      { text: 'nd', left: 105.5, top: 100, width: 14, height: 12 },
      { text: 'incremental', left: 125, top: 100, width: 74, height: 12 },
      { text: 'synchronization', left: 204, top: 100, width: 96, height: 12 },
      { text: 'under', left: 306, top: 100, width: 38, height: 12 },
      { text: 'packet', left: 349, top: 100, width: 42, height: 12 },
      { text: 'loss.', left: 396, top: 100, width: 30, height: 12 },
      { text: 'The', left: 72, top: 115, width: 24, height: 12 },
      { text: 'append-only', left: 101, top: 115, width: 76, height: 12 },
      { text: 'storage', left: 182, top: 115, width: 48, height: 12 },
      { text: 'guarantees', left: 235, top: 115, width: 70, height: 12 },
      { text: 'conver-', left: 310, top: 115, width: 48, height: 12 },
      { text: 'gence', left: 72, top: 130, width: 38, height: 12 },
      { text: 'without', left: 115, top: 130, width: 48, height: 12 },
      { text: 'locks.', left: 168, top: 130, width: 36, height: 12 }
    ];

    expect(reconstructPdfSelectionText(spans, pageWidth)).toBe(
      'We find incremental synchronization under packet loss. The append-only storage guarantees convergence without locks.'
    );
  });

  it('preserves CJK character continuity without spurious spaces while keeping CJK-English spacing clean', () => {
    const pageWidth = 595;
    const spans: PdfTextSpan[] = [
      { text: '基于二维空间拓扑的一维长文确定性', left: 50, top: 120, width: 224, height: 13 },
      { text: '实验结果表明，在三百六十张卡片的', left: 318, top: 120, width: 224, height: 13 },
      { text: '投影算法能够保留', left: 50, top: 136, width: 112, height: 13 },
      { text: 'R-Tree', left: 166, top: 136, width: 44, height: 13 },
      { text: '空间索引', left: 214, top: 136, width: 56, height: 13 },
      { text: '画布上视口裁剪延迟低于两毫秒。', left: 318, top: 136, width: 210, height: 13 },
      { text: '的局部邻近关系。', left: 50, top: 152, width: 112, height: 13 }
    ];

    const result = reconstructPdfSelectionText(spans, pageWidth);
    expect(result).toBe(
      '基于二维空间拓扑的一维长文确定性投影算法能够保留 R-Tree 空间索引的局部邻近关系。\n实验结果表明，在三百六十张卡片的画布上视口裁剪延迟低于两毫秒。'
    );
    expect(result).not.toContain('确定性 投影');
    expect(result).not.toContain('空间索引 的');
  });

  it('repairs soft word-wrap hyphens while retaining compound hyphens and handles empty inputs', () => {
    expect(joinWrappedPdfLines('high-perform-', 'ance')).toBe('high-performance');
    expect(joinWrappedPdfLines('algo-', 'rithms and data')).toBe('algorithms and data');
    expect(joinWrappedPdfLines('SHA-', '256 digest')).toBe('SHA-256 digest');
    expect(joinWrappedPdfLines('non-', 'Euclidean')).toBe('non-Euclidean');
    expect(joinWrappedPdfLines('跨页断行不插空格', '继续拼接中文')).toBe('跨页断行不插空格继续拼接中文');
    expect(reconstructPdfSelectionText([], 600)).toBe('');
    expect(reconstructPdfSelectionText([{ text: '   ', left: 0, top: 0, width: 10, height: 10 }], 600)).toBe('');
  });
});
