import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PAPER_STOCK_CHROME_HEX,
  PAPER_STOCKS,
  READING_SCALES,
  READING_VOICES
} from '@cure/design-tokens/paper-stocks';
import {
  applyMobileAppearance,
  resolveMobilePolarity
} from '../../store/mobileTransport';

const MOBILE_ROOT = path.resolve(__dirname, '../../..');

describe('Cure Mobile v0.8.0 — 4 Paper Stocks, Floor-Guarded Typography & Adaptive/Monochrome 2D Brand Mark', () => {
  it('resolves all 8 PaperStock x Polarity chrome hexes and updates document dataset attributes cleanly', () => {
    expect(PAPER_STOCKS.map((s) => s.id)).toEqual(['xuan', 'linen', 'porcelain', 'travertine']);
    expect(READING_VOICES.map((v) => v.id)).toEqual(['sans', 'serif', 'mixed']);
    expect(READING_SCALES.map((s) => s.id)).toEqual(['compact', 'standard', 'relaxed']);
    expect(resolveMobilePolarity('light')).toBe('light');
    expect(resolveMobilePolarity('dark')).toBe('dark');

    const fakeMeta = {
      content: '',
      setAttribute(_name: string, val: string) {
        this.content = val;
      }
    };
    const fakeRoot = {
      dataset: {} as Record<string, string>,
      style: {} as Record<string, string>
    };
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
      documentElement: fakeRoot,
      querySelectorAll: () => [fakeMeta]
    };

    try {
      for (const stock of PAPER_STOCKS) {
        for (const polarity of ['light', 'dark'] as const) {
          applyMobileAppearance({
            theme: polarity,
            paperStock: stock.id,
            readingVoice: 'mixed',
            readingScale: 'relaxed'
          });
          expect(fakeRoot.dataset.theme).toBe(polarity);
          expect(fakeRoot.dataset.paper).toBe(stock.id);
          expect(fakeRoot.dataset.readingVoice).toBe('mixed');
          expect(fakeRoot.dataset.readingScale).toBe('relaxed');
          expect(fakeRoot.style.backgroundColor).toBe(PAPER_STOCK_CHROME_HEX[stock.id][polarity]);
          expect(fakeMeta.content).toBe(PAPER_STOCK_CHROME_HEX[stock.id][polarity]);
        }
      }
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });

  it('enforces >= 12px floor-guarded typography, :lang(en)-only heading tracking, and Bezold-Brucke shadows in styles.css', () => {
    const css = fs.readFileSync(path.join(MOBILE_ROOT, 'src/styles.css'), 'utf8');
    expect(css).not.toContain('overflow-wrap: anywhere');
    expect(css).toContain('overflow-wrap: break-word');
    expect(css).toContain('line-break: strict');
    expect(css).toContain(':lang(en) .cure-mobile-prose h1');
    expect(css).toContain('box-shadow: var(--shadow-leaf)');
    expect(css).toContain('font-size: var(--type-code, max(12px, 0.875em))');
    expect(css).toContain('font-size: var(--type-pre, max(12px, 0.86em))');
    expect(css).toContain('font-size: var(--type-table, max(12px, 0.92em))');
    expect(css).toContain('.cure-mobile-prose table code');
    expect(css).toContain('.cure-mobile-prose blockquote code');
    expect(css).toContain('.cure-mobile-prose .cure-callout code');
    expect(css).toContain('font-size: max(12px, 0.88em)');
  });

  it('aligns CureLogo, public/icon.svg, Android Adaptive VectorDrawables, and Android 13+ <monochrome> onto modular-golden-interlock', () => {
    const logoTsx = fs.readFileSync(path.join(MOBILE_ROOT, 'src/components/CureLogo.tsx'), 'utf8');
    const publicSvg = fs.readFileSync(path.join(MOBILE_ROOT, 'public/icon.svg'), 'utf8');
    const fgXml = fs.readFileSync(
      path.join(MOBILE_ROOT, 'android/app/src/main/res/drawable/ic_launcher_foreground.xml'),
      'utf8'
    );
    const bgXml = fs.readFileSync(
      path.join(MOBILE_ROOT, 'android/app/src/main/res/drawable/ic_launcher_background.xml'),
      'utf8'
    );
    const monoXml = fs.readFileSync(
      path.join(MOBILE_ROOT, 'android/app/src/main/res/drawable/ic_launcher_monochrome.xml'),
      'utf8'
    );
    const adaptiveXml = fs.readFileSync(
      path.join(MOBILE_ROOT, 'android/app/src/main/res/mipmap-anydpi-v26/ic_launcher.xml'),
      'utf8'
    );
    const adaptiveRoundXml = fs.readFileSync(
      path.join(MOBILE_ROOT, 'android/app/src/main/res/mipmap-anydpi-v26/ic_launcher_round.xml'),
      'utf8'
    );

    expect(logoTsx).toContain('M 26 50.57 A 24.57 24.57 0 0 1 50.57 26');
    expect(logoTsx).toContain('#F59E0B');
    expect(publicSvg).toContain('M 26 50.57 A 24.57 24.57 0 0 1 50.57 26');
    expect(publicSvg).toContain('#D9483B');
    expect(publicSvg).toContain('#F59E0B');
    expect(bgXml).toContain('#F8F5EF');
    expect(fgXml).toContain('M 26,50.57 A 24.57,24.57 0 0 1 50.57,26');
    expect(fgXml).toContain('#D9483B');
    expect(fgXml).toContain('#F59E0B');
    expect(monoXml).toContain('#FFFFFF');
    expect(monoXml).toContain('M 26,50.57 A 24.57,24.57 0 0 1 50.57,26');
    expect(adaptiveXml).toContain('<monochrome android:drawable="@drawable/ic_launcher_monochrome" />');
    expect(adaptiveRoundXml).toContain('<monochrome android:drawable="@drawable/ic_launcher_monochrome" />');
  });
});
