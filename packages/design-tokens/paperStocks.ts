/**
 * Single source of truth for Cure's four paper and ink stocks, shared by Desktop (Electron chrome,
 * pre-paint background) and Android (`@capacitor/status-bar`).
 * Hex values equal each stock's computed `--surface-shell`; `verify-tokens.mjs` fails the build on drift.
 */

export type PaperStockId = 'xuan' | 'linen' | 'porcelain' | 'travertine';
export type PaperPolarity = 'light' | 'dark';
export type ReadingVoice = 'sans' | 'serif' | 'mixed';
export type ReadingScale = 'compact' | 'standard' | 'relaxed';

export interface PaperStockMeta {
  id: PaperStockId;
  label: string;
  caption: string;
}

export const PAPER_STOCKS: readonly PaperStockMeta[] = [
  { id: 'xuan', label: '宣纸', caption: '宣纸与松烟' },
  { id: 'linen', label: '亚麻', caption: '亚麻与深松' },
  { id: 'porcelain', label: '钛瓷', caption: '钛瓷与峡湾' },
  { id: 'travertine', label: '洞石', caption: '洞石与群青' }
];

export const PAPER_STOCK_CHROME_HEX: Record<PaperStockId, Record<PaperPolarity, string>> = {
  xuan: { light: '#F8F5EF', dark: '#1D1B19' },
  linen: { light: '#F2F4ED', dark: '#161C17' },
  porcelain: { light: '#F3F6F9', dark: '#151A20' },
  travertine: { light: '#F4EEE6', dark: '#171A21' }
};

export const READING_VOICES: ReadonlyArray<{ id: ReadingVoice; label: string }> = [
  { id: 'sans', label: '无衬线' },
  { id: 'serif', label: '衬线' },
  { id: 'mixed', label: '混排' }
];

export const READING_SCALES: ReadonlyArray<{ id: ReadingScale; label: string }> = [
  { id: 'compact', label: '紧凑' },
  { id: 'standard', label: '标准' },
  { id: 'relaxed', label: '宽松' }
];

export const DEFAULT_PAPER_STOCK: PaperStockId = 'xuan';

export function isPaperStockId(value: unknown): value is PaperStockId {
  return value === 'xuan' || value === 'linen' || value === 'porcelain' || value === 'travertine';
}

export function resolvePaperChromeHex(stock: PaperStockId, polarity: PaperPolarity): string {
  return PAPER_STOCK_CHROME_HEX[isPaperStockId(stock) ? stock : DEFAULT_PAPER_STOCK][polarity];
}
