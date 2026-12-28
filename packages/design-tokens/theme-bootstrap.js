/* Blocking pre-paint zero-FOWT bootstrapper: polarity, paper stock, reading voice and scale */
(() => {
  try {
    const saved = localStorage.getItem('cure:theme') || 'system';
    const prefersDark =
      window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    const resolved = saved === 'dark' || (saved === 'system' && prefersDark) ? 'dark' : 'light';
    const root = document.documentElement;

    const paperRaw = localStorage.getItem('cure:paper-stock') || 'xuan';
    const paper = ['xuan', 'linen', 'porcelain', 'travertine'].includes(paperRaw) ? paperRaw : 'xuan';
    // Keep in sync with PAPER_STOCK_CHROME_HEX in paperStocks.ts (verified by verify-tokens.mjs)
    const chrome = {
      xuan: { light: '#F8F5EF', dark: '#1D1B19' },
      linen: { light: '#F2F4ED', dark: '#161C17' },
      porcelain: { light: '#F3F6F9', dark: '#151A20' },
      travertine: { light: '#F4EEE6', dark: '#171A21' }
    };
    root.dataset.theme = resolved;
    root.dataset.paper = paper;
    root.style.colorScheme = resolved;
    root.style.backgroundColor = chrome[paper][resolved];

    const voice = localStorage.getItem('cure:reading-voice') || 'sans';
    root.dataset.readingVoice = voice === 'serif' || voice === 'mixed' ? voice : 'sans';
    const scale = localStorage.getItem('cure:reading-scale') || 'standard';
    root.dataset.readingScale = scale === 'compact' || scale === 'relaxed' ? scale : 'standard';
  } catch {
    // Fallback gracefully if storage is restricted
  }
})();
