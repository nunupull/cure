/* Blocking pre-paint zero-FOWT theme & reading-voice bootstrapper */
(() => {
  try {
    const saved = localStorage.getItem('cure:theme') || 'system';
    const prefersDark =
      window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    const resolved = saved === 'dark' || (saved === 'system' && prefersDark) ? 'dark' : 'light';
    const root = document.documentElement;
    root.dataset.theme = resolved;
    root.style.colorScheme = resolved;
    root.style.backgroundColor = resolved === 'dark' ? '#1d1b19' : '#f8f5ef';

    const voice = localStorage.getItem('cure:reading-voice') || 'sans';
    root.dataset.readingVoice = voice === 'serif' ? 'serif' : 'sans';
  } catch {
    // Fallback gracefully if storage is restricted
  }
})();
