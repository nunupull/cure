(() => {
  try {
    const saved =
      localStorage.getItem('cure:theme') ||
      localStorage.getItem('cure:mobile:theme') ||
      'system';
    const dark =
      saved === 'dark' ||
      (saved === 'system' &&
        window.matchMedia &&
        window.matchMedia('(prefers-color-scheme: dark)').matches);
    const resolved = dark ? 'dark' : 'light';
    const paperRaw = localStorage.getItem('cure:paper-stock') || 'xuan';
    const paper = ['xuan', 'linen', 'porcelain', 'travertine'].includes(paperRaw)
      ? paperRaw
      : 'xuan';
    const chrome = {
      xuan: { light: '#F8F5EF', dark: '#1D1B19' },
      linen: { light: '#F2F4ED', dark: '#161C17' },
      porcelain: { light: '#F3F6F9', dark: '#151A20' },
      travertine: { light: '#F4EEE6', dark: '#171A21' }
    };
    const hex = chrome[paper][resolved];
    const r = document.documentElement;
    r.dataset.theme = resolved;
    r.dataset.paper = paper;
    r.style.colorScheme = resolved;
    r.style.backgroundColor = hex;

    const voice = localStorage.getItem('cure:reading-voice') || 'sans';
    r.dataset.readingVoice = voice === 'serif' || voice === 'mixed' ? voice : 'sans';
    const scale = localStorage.getItem('cure:reading-scale') || 'standard';
    r.dataset.readingScale =
      scale === 'compact' || scale === 'relaxed' ? scale : 'standard';
  } catch {}
})();
