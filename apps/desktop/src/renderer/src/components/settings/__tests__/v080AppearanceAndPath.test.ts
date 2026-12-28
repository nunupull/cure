import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PAPER_STOCK_CHROME_HEX,
  PAPER_STOCKS,
  resolvePaperChromeHex
} from '@cure/design-tokens/paper-stocks';
import { formatMiddleEllipsisPath } from '../LocalVaultStorageSection';
import {
  AI_PROVIDER_PRESETS,
  normalizeProviderBaseUrl,
  resolveActiveAiProviderPreset
} from '../../ai/aiPresets';

describe('v0.8.0 Desktop Appearance Studio, Zero-FOUC Bootstrap, Typography Floors & Middle-Ellipsis Path', () => {
  it('compresses OS user home prefixes and long vault paths via middle ellipsis without mid-word clipping', () => {
    const winSample = ['C:', 'Users', 'demo', 'AppData', 'Roaming', 'cure-dev', 'vault'].join('\\');
    const macSample = ['', 'Users', 'demo', 'Library', 'Application Support', 'Cure', 'vault'].join('/');
    expect(formatMiddleEllipsisPath(winSample, 40)).toBe('~\\AppData\\Roaming\\cure-dev\\vault');
    expect(formatMiddleEllipsisPath(winSample, 24)).toBe('~\\…\\cure-dev\\vault');
    expect(formatMiddleEllipsisPath(macSample, 34)).toBe('~/…/Cure/vault');
    expect(formatMiddleEllipsisPath('D:\\Archive\\vault', 40)).toBe('D:\\Archive\\vault');
  });

  it('aligns index.html pre-paint chrome hex table with @cure/design-tokens/paper-stocks across all 8 matrices', () => {
    const htmlPath = path.resolve(__dirname, '../../../../index.html');
    const html = fs.readFileSync(htmlPath, 'utf8');
    for (const stock of PAPER_STOCKS) {
      expect(html).toContain(stock.id);
      expect(html.toUpperCase()).toContain(
        PAPER_STOCK_CHROME_HEX[stock.id].light.toUpperCase()
      );
      expect(html.toUpperCase()).toContain(
        PAPER_STOCK_CHROME_HEX[stock.id].dark.toUpperCase()
      );
      expect(resolvePaperChromeHex(stock.id, 'light')).toBe(
        PAPER_STOCK_CHROME_HEX[stock.id].light
      );
      expect(resolvePaperChromeHex(stock.id, 'dark')).toBe(
        PAPER_STOCK_CHROME_HEX[stock.id].dark
      );
    }
    expect(html).toContain('cure:paper-stock');
    expect(html).toContain('cure:reading-voice');
    expect(html).toContain('cure:reading-scale');
  });

  it('enforces floor-guarded --type-* tokens, CJK-safe heading tracking, Bezold-Brucke shadows & concentric cmdk radii in styles.css', () => {
    const cssPath = path.resolve(__dirname, '../../../styles.css');
    const css = fs.readFileSync(cssPath, 'utf8');

    expect(css).toContain('font-size: var(--type-manuscript);');
    expect(css).toContain('font-size: var(--type-card);');
    expect(css).toContain('font-size: var(--type-aside);');
    expect(css).toContain('font-size: var(--type-code);');
    expect(css).toContain('font-size: var(--type-pre);');
    expect(css).toContain('font-size: var(--type-table);');
    expect(css).toContain('font-size: var(--type-quote);');

    // Never allow bare <12px em traps, anywhere mid-word breaking, or hardcoded hue-72 brown shadows
    expect(css).not.toContain('overflow-wrap: anywhere');
    expect(css).not.toMatch(/font-size:\s*0\.8[0-9]em/);
    expect(css).not.toMatch(/oklch\([^)]*\s72\s*\//);

    // Negative tracking restricted strictly to :lang(en)
    expect(css).toContain(':lang(en)');
    // Concentric 16px = 10px + 6px command palette list/item geometry
    expect(css).toMatch(/\[cmdk-list\]\s*\{\s*padding:\s*6px;/);
    expect(css).toContain('border-radius: 10px;');
  });

  it('exposes the locked uiStore appearance contract and cycles readingVoice sans -> serif -> mixed -> sans', async () => {
    const storage = new Map<string, string>();
    const dataset: Record<string, string> = {};
    const styleObj: Record<string, string> = {};
    const prevWin = (globalThis as Record<string, unknown>).window;
    const prevDoc = (globalThis as Record<string, unknown>).document;
    const prevLs = (globalThis as Record<string, unknown>).localStorage;

    try {
      (globalThis as Record<string, unknown>).localStorage = {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storage.set(k, v);
        },
        removeItem: (k: string) => {
          storage.delete(k);
        }
      };
      (globalThis as Record<string, unknown>).document = {
        documentElement: { dataset, style: styleObj }
      };
      (globalThis as Record<string, unknown>).window = {
        matchMedia: () => ({ matches: false })
      };

      const { useUiStore } = await import('../../../store/uiStore');
      useUiStore.getState().setTheme('light');
      useUiStore.getState().setPaperStock('porcelain');
      expect(useUiStore.getState().paperStock).toBe('porcelain');
      expect(storage.get('cure:paper-stock')).toBe('porcelain');
      expect(dataset.paper).toBe('porcelain');
      expect(styleObj.backgroundColor).toBe(PAPER_STOCK_CHROME_HEX.porcelain.light);

      useUiStore.getState().setReadingVoice('sans');
      useUiStore.getState().toggleReadingVoice();
      expect(useUiStore.getState().readingVoice).toBe('serif');
      useUiStore.getState().toggleReadingVoice();
      expect(useUiStore.getState().readingVoice).toBe('mixed');
      expect(dataset.readingVoice).toBe('mixed');
      useUiStore.getState().toggleReadingVoice();
      expect(useUiStore.getState().readingVoice).toBe('sans');

      useUiStore.getState().setReadingScale('relaxed');
      expect(useUiStore.getState().readingScale).toBe('relaxed');
      expect(storage.get('cure:reading-scale')).toBe('relaxed');
      expect(dataset.readingScale).toBe('relaxed');

      const {
        DEFAULT_MODULES,
        LEGACY_MODULES_STORAGE_KEY,
        MODULES_STORAGE_KEY,
        readInitialModules
      } = await import('../../../store/uiStore');
      expect(DEFAULT_MODULES.mindmap).toBe(true);
      expect(DEFAULT_MODULES.graph).toBe(true);

      // Fresh install defaults both mindmap & graph to true
      storage.delete(MODULES_STORAGE_KEY);
      storage.delete(LEGACY_MODULES_STORAGE_KEY);
      expect(readInitialModules().mindmap).toBe(true);
      expect(readInitialModules().graph).toBe(true);

      // Legacy v1.0.0 `cure:modules` with `mindmap: false` migrates once to `cure:modules:v2` with `mindmap: true` while preserving user toggles
      storage.set(
        LEGACY_MODULES_STORAGE_KEY,
        JSON.stringify({ reading: true, daybook: true, ledger: false, mindmap: false, graph: true })
      );
      const migrated = readInitialModules();
      expect(migrated.mindmap).toBe(true);
      expect(migrated.daybook).toBe(true);
      expect(migrated.graph).toBe(true);
      expect(storage.get(MODULES_STORAGE_KEY)).toBeTruthy();

      // Explicit v2 user opt-out of mindmap is respected after migration
      storage.set(
        MODULES_STORAGE_KEY,
        JSON.stringify({ ...migrated, mindmap: false })
      );
      expect(readInitialModules().mindmap).toBe(false);
    } finally {
      (globalThis as Record<string, unknown>).window = prevWin;
      (globalThis as Record<string, unknown>).document = prevDoc;
      (globalThis as Record<string, unknown>).localStorage = prevLs;
    }
  });

  it('provides 9 late-2026 AI provider presets and resolves active provider across normalized endpoints', () => {
    expect(AI_PROVIDER_PRESETS).toHaveLength(9);
    expect(AI_PROVIDER_PRESETS.map((p) => p.label)).toEqual([
      'Ollama 本地',
      'DeepSeek',
      'OpenAI',
      'Google Gemini',
      'Anthropic',
      '硅基流动',
      '阿里云百炼',
      'OpenRouter',
      'Groq'
    ]);
    expect(normalizeProviderBaseUrl('https://generativelanguage.googleapis.com/v1beta')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai'
    );
    expect(
      resolveActiveAiProviderPreset('https://generativelanguage.googleapis.com/v1beta')?.id
    ).toBe('gemini');
    expect(resolveActiveAiProviderPreset('http://localhost:11434/v1')?.id).toBe('ollama');
    expect(resolveActiveAiProviderPreset('https://api.anthropic.com/v1/')?.defaultModel).toBe(
      'claude-haiku-5-5'
    );
  });
});
