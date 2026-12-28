/**
 * Single shared Capacitor plugin registration for `CureIntentBridge`
 * (prevents duplicate `registerPlugin("CureIntentBridge")` warnings across modules).
 */

import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { IncomingNativeIntentPayload } from './nativeIntents';

export interface CureIntentBridgePluginContract {
  consumePendingIntent(): Promise<{ intent: IncomingNativeIntentPayload | null }>;
  readSharedTempFile(options: { tempName: string }): Promise<{ base64: string; size: number }>;
  ensureMicrophonePermission(): Promise<{ granted: boolean }>;
  addListener(
    eventName: 'incomingIntent',
    listenerFunc: (payload: IncomingNativeIntentPayload) => void
  ): Promise<PluginListenerHandle>;
}

export const CureIntentBridge =
  registerPlugin<CureIntentBridgePluginContract>('CureIntentBridge');
