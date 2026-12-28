/**
 * Android 14–15 (`targetSdkVersion 35`) edge-to-edge soft-keyboard `visualViewport` tracker.
 * Ensures bottom action bars, inline autocomplete chips, and side drawers never hide under Gboard.
 */

import { useEffect, useState } from 'react';

export interface VisualViewportBox {
  top: number;
  height: number;
  keyboardInsetBottom: number;
}

export function useVisualViewportBox(active: boolean): VisualViewportBox | null {
  const [box, setBox] = useState<VisualViewportBox | null>(null);

  useEffect(() => {
    if (!active || typeof window === 'undefined') {
      setBox(null);
      return;
    }
    const vv = window.visualViewport;
    if (!vv) return;

    const sync = () => {
      const top = Math.max(0, Math.round(vv.offsetTop));
      const height = Math.round(vv.height);
      const layoutH = window.innerHeight || height;
      const keyboardInsetBottom = Math.max(0, Math.round(layoutH - (vv.offsetTop + vv.height)));
      setBox((prev) =>
        prev &&
        prev.top === top &&
        prev.height === height &&
        prev.keyboardInsetBottom === keyboardInsetBottom
          ? prev
          : { top, height, keyboardInsetBottom }
      );
    };

    sync();
    vv.addEventListener('resize', sync);
    vv.addEventListener('scroll', sync);
    window.addEventListener('resize', sync);
    return () => {
      vv.removeEventListener('resize', sync);
      vv.removeEventListener('scroll', sync);
      window.removeEventListener('resize', sync);
    };
  }, [active]);

  return box;
}
