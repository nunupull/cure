/**
 * Responsive viewport profile for Cure Android (`v0.7.0`):
 * - `isTabletSplit` (`width >= 768px`): unlocks side-by-side Tablet / Unfolded Foldable split workspace
 *   and 2-column WalletDeck cover grid.
 * - `isCompactLandscape` (`visualHeight < 440px && width > visualHeight`): triggers compact toolbar chrome
 *   when typing in phone landscape with the Android soft keyboard open.
 */

import { useEffect, useState } from 'react';

export interface MobileViewportProfile {
  width: number;
  height: number;
  isTabletSplit: boolean;
  isCompactLandscape: boolean;
}

export function computeMobileViewportProfile(
  width: number,
  height: number
): MobileViewportProfile {
  const safeW = Math.max(320, Math.round(width) || 360);
  const safeH = Math.max(200, Math.round(height) || 640);
  return {
    width: safeW,
    height: safeH,
    isTabletSplit: safeW >= 768,
    isCompactLandscape: safeH < 440 && safeW > safeH
  };
}

function readLiveViewportProfile(): MobileViewportProfile {
  if (typeof window === 'undefined') {
    return computeMobileViewportProfile(390, 844);
  }
  const w = window.innerWidth || 390;
  const h = window.visualViewport?.height || window.innerHeight || 844;
  return computeMobileViewportProfile(w, h);
}

export function useViewportProfile(): MobileViewportProfile {
  const [profile, setProfile] = useState<MobileViewportProfile>(() => readLiveViewportProfile());

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => {
      const next = readLiveViewportProfile();
      setProfile((prev) =>
        prev.width === next.width &&
        prev.height === next.height &&
        prev.isTabletSplit === next.isTabletSplit &&
        prev.isCompactLandscape === next.isCompactLandscape
          ? prev
          : next
      );
    };
    sync();
    window.addEventListener('resize', sync);
    const vv = window.visualViewport;
    vv?.addEventListener('resize', sync);
    return () => {
      window.removeEventListener('resize', sync);
      vv?.removeEventListener('resize', sync);
    };
  }, []);

  return profile;
}
