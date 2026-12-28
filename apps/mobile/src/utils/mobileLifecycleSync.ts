/**
 * Android & WebView lifecycle auto-sync orchestrator:
 * - On background (`appStateChange` `!isActive` or `document.visibilityState === 'hidden'`):
 *   flushes pending 900ms editor auto-save draft immediately and pauses WS/LAN timers.
 * - On foreground resume (`isActive` / `visible`) or network `online`:
 *   resumes live WebSocket/LAN streams and triggers `syncNow()` (immediate if `pendingOutboxCount > 0`,
 *   otherwise throttled to 10s so rapid app-switching does not storm the server).
 */

import { App as CapacitorApp } from '@capacitor/app';
import type { MobileState } from '../store/mobileTransport';
import {
  flushPendingMobileEditorDraft,
  requestPersistentMobileStorage
} from './editorLifecycleFlush';
import { isNativeMobileRuntime } from './mobileHttp';

export const RESUME_SYNC_THROTTLE_MS = 10_000;

export function shouldRunResumedSync(params: {
  now: number;
  lastTriggerAt: number;
  pendingOutboxCount: number;
  throttleMs?: number;
}): boolean {
  if (params.pendingOutboxCount > 0) return true;
  const throttle = params.throttleMs ?? RESUME_SYNC_THROTTLE_MS;
  return params.now - params.lastTriggerAt >= throttle;
}

export interface MobileLifecycleSyncHooks {
  getState: () => MobileState;
  onPauseLive: () => void;
  onResumeLive: () => void;
  onOnlineWake: () => void;
}

let lifecycleBound = false;

export function bindMobileLifecycleSync(hooks: MobileLifecycleSyncHooks): void {
  if (lifecycleBound || typeof window === 'undefined') return;
  lifecycleBound = true;
  void requestPersistentMobileStorage();

  let lastSyncTriggerAt = 0;

  const triggerThrottledSync = () => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const state = hooks.getState();
    const now = Date.now();
    if (
      !shouldRunResumedSync({
        now,
        lastTriggerAt: lastSyncTriggerAt,
        pendingOutboxCount: state.pendingOutboxCount
      })
    ) {
      return;
    }
    lastSyncTriggerAt = now;
    void state.syncNow();
  };

  const handleBackground = () => {
    flushPendingMobileEditorDraft();
    hooks.onPauseLive();
  };

  const handleForeground = () => {
    hooks.onResumeLive();
    triggerThrottledSync();
  };

  window.addEventListener('online', () => {
    hooks.onOnlineWake();
    triggerThrottledSync();
  });

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        handleBackground();
      } else if (document.visibilityState === 'visible') {
        handleForeground();
      }
    });
  }

  if (isNativeMobileRuntime()) {
    try {
      void CapacitorApp.addListener('appStateChange', ({ isActive }) => {
        if (!isActive) {
          handleBackground();
        } else {
          handleForeground();
        }
      });
    } catch {
      // ignore outside native Capacitor host
    }
  }
}
