import { describe, expect, it, vi } from 'vitest';
import { STARTER_DESK_TEMPLATES } from '@cure/core';
import { HERO_DESK_SUMMARIES } from '../../desk/EmptyDeskTemplateHero';
import { sampleGraphCanvasPalette } from '../../graph/useGraphCanvasRenderer';
import {
  SECTOR_STATUS_META,
  buildSectorArcPath
} from '../SectorStateRing';
import { buildAppearancePaletteActions } from '../commandPaletteAppearanceActions';

describe('Cure v0.8.0 spatial UI micro-primitives and appearance actions', () => {
  it('defines distinct sector progress and SVG arc geometry for inbox, note, draft, and done', () => {
    expect(SECTOR_STATUS_META.inbox.progress).toBe(0);
    expect(SECTOR_STATUS_META.note.progress).toBeGreaterThan(0);
    expect(SECTOR_STATUS_META.note.progress).toBeLessThan(0.5);
    expect(SECTOR_STATUS_META.draft.progress).toBeGreaterThan(0.5);
    expect(SECTOR_STATUS_META.draft.progress).toBeLessThan(1);
    expect(SECTOR_STATUS_META.done.progress).toBe(1);

    const noteArc = buildSectorArcPath(SECTOR_STATUS_META.note.progress);
    const draftArc = buildSectorArcPath(SECTOR_STATUS_META.draft.progress);
    expect(noteArc).toContain('A4.4 4.4 0 0 1');
    expect(draftArc).toContain('A4.4 4.4 0 1 1');
  });

  it('builds 1-click CommandPalette actions for 4 paper stocks, 3 voices, and 3 reading scales', () => {
    const setPaperStock = vi.fn();
    const setReadingVoice = vi.fn();
    const toggleReadingVoice = vi.fn();
    const setReadingScale = vi.fn();

    const actions = buildAppearancePaletteActions({
      paperStock: 'porcelain',
      setPaperStock,
      readingVoice: 'mixed',
      setReadingVoice,
      toggleReadingVoice,
      readingScale: 'relaxed',
      setReadingScale
    });

    expect(actions.map((a) => a.id)).toEqual([
      'paper:xuan',
      'paper:linen',
      'paper:porcelain',
      'paper:travertine',
      'voice:sans',
      'voice:serif',
      'voice:mixed',
      'scale:compact',
      'scale:standard',
      'scale:relaxed',
      'voice-cycle'
    ]);

    expect(actions.find((a) => a.id === 'paper:porcelain')?.hint).toBe('当前');
    expect(actions.find((a) => a.id === 'voice:mixed')?.hint).toBe('当前');
    expect(actions.find((a) => a.id === 'scale:relaxed')?.hint).toBe('当前');

    actions.find((a) => a.id === 'paper:linen')?.run();
    expect(setPaperStock).toHaveBeenCalledWith('linen');

    actions.find((a) => a.id === 'voice:serif')?.run();
    expect(setReadingVoice).toHaveBeenCalledWith('serif');

    actions.find((a) => a.id === 'scale:compact')?.run();
    expect(setReadingScale).toHaveBeenCalledWith('compact');

    actions.find((a) => a.id === 'voice-cycle')?.run();
    expect(toggleReadingVoice).toHaveBeenCalledTimes(1);
  });

  it('provides crisp 16-18 character orphan-free summaries for all starter desk templates', () => {
    for (const tpl of STARTER_DESK_TEMPLATES) {
      const summary = HERO_DESK_SUMMARIES[tpl.id];
      expect(summary).toBeDefined();
      const charCount = [...(summary ?? '')].length;
      expect(charCount).toBeGreaterThanOrEqual(16);
      expect(charCount).toBeLessThanOrEqual(18);
    }
  });

  it('samples live CSS custom properties for GraphView across paper stocks', () => {
    const vars: Record<string, string> = {
      '--surface-canvas': 'oklch(0.953 0.008 244)',
      '--ink-primary': 'oklch(0.228 0.016 248)',
      '--accent-seal': 'oklch(0.475 0.112 244)'
    };
    const origDoc = globalThis.document;
    const origGetCs = globalThis.getComputedStyle;
    Object.defineProperty(globalThis, 'document', {
      value: { documentElement: {} },
      configurable: true
    });
    Object.defineProperty(globalThis, 'getComputedStyle', {
      value: () => ({ getPropertyValue: (name: string) => vars[name] ?? '' }),
      configurable: true
    });

    try {
      const pal = sampleGraphCanvasPalette(false);
      expect(pal.bg).toBe('oklch(0.953 0.008 244)');
      expect(pal.ink).toBe('oklch(0.228 0.016 248)');
      expect(pal.seal).toBe('oklch(0.475 0.112 244)');
    } finally {
      Object.defineProperty(globalThis, 'document', { value: origDoc, configurable: true });
      Object.defineProperty(globalThis, 'getComputedStyle', { value: origGetCs, configurable: true });
    }
  });
});
