import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { App } from './App';
import { MobileErrorBoundary } from './components/MobileErrorBoundary';
import { isNativeMobileRuntime } from './utils/mobileHttp';

export async function configureMobileServiceWorker(options?: {
  isNative?: boolean;
  swContainer?: Pick<ServiceWorkerContainer, 'register' | 'getRegistrations'> | null;
  cacheStorage?: Pick<CacheStorage, 'keys' | 'delete'> | null;
  protocol?: string;
  hostname?: string;
}): Promise<'skipped-native-purged' | 'registered-pwa' | 'skipped-insecure'> {
  const isNative = options?.isNative ?? isNativeMobileRuntime();
  const sw =
    options?.swContainer !== undefined
      ? options.swContainer
      : typeof navigator !== 'undefined' && 'serviceWorker' in navigator
        ? navigator.serviceWorker
        : null;
  const cacheStore =
    options?.cacheStorage !== undefined
      ? options.cacheStorage
      : typeof caches !== 'undefined'
        ? caches
        : null;

  if (isNative) {
    try {
      if (sw && typeof sw.getRegistrations === 'function') {
        const regs = await sw.getRegistrations();
        await Promise.all(regs.map((r) => r.unregister().catch(() => false)));
      }
      if (cacheStore) {
        const keys = await cacheStore.keys();
        await Promise.all(
          keys
            .filter((k) => k.startsWith('cure-mobile-shell-'))
            .map((k) => cacheStore.delete(k).catch(() => false))
        );
      }
    } catch {
      // ignore WebView SW cleanup errors
    }
    return 'skipped-native-purged';
  }

  if (!sw) return 'skipped-insecure';
  const protocol = options?.protocol ?? (typeof window !== 'undefined' ? window.location.protocol : '');
  const hostname = options?.hostname ?? (typeof window !== 'undefined' ? window.location.hostname : '');
  const isSecure =
    protocol === 'https:' || hostname === 'localhost' || hostname === '127.0.0.1';
  if (!isSecure) return 'skipped-insecure';

  try {
    await sw.register('./sw.js');
  } catch {
    // ignore SW registration failure in private browsing
  }
  return 'registered-pwa';
}

if (typeof window !== 'undefined') {
  window.addEventListener('load', () => {
    void configureMobileServiceWorker();
  });
}

const rootEl = typeof document !== 'undefined' ? document.getElementById('root') : null;
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <MobileErrorBoundary>
        <App />
      </MobileErrorBoundary>
    </StrictMode>
  );
}
