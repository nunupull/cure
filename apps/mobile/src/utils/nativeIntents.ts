/**
 * Android System Share Sheet (`ACTION_SEND` `text/plain`), `cure-sync://v1/` deep-link,
 * and home-screen static app shortcut (`新建纸卡` / `今日日记`) dispatcher for Cure Mobile.
 * Guarantees each `intentId` is consumed at most once across cold boot, warm `onNewIntent`,
 * screen rotation, and task-switcher resume.
 */

import { useEffect } from 'react';
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { MobileState } from '../store/mobileTransport';
import { useMobileStore } from '../store/mobileStore';
import { isNativeMobileRuntime } from './mobileHttp';

export type IncomingNativeIntentPayload =
  | {
      intentId: string;
      kind: 'share-text';
      text?: string;
      subject?: string;
    }
  | {
      intentId: string;
      kind: 'sync-uri';
      uri: string;
    }
  | {
      intentId: string;
      kind: 'shortcut';
      uri?: string;
      target?: string;
    };

interface CureIntentBridgePlugin {
  consumePendingIntent(): Promise<{ intent: IncomingNativeIntentPayload | null }>;
  addListener(
    eventName: 'incomingIntent',
    listenerFunc: (payload: IncomingNativeIntentPayload) => void
  ): Promise<PluginListenerHandle>;
}

const CureIntentBridge = registerPlugin<CureIntentBridgePlugin>('CureIntentBridge');

export function formatSharedTextToMarkdown(input: {
  subject?: string | null;
  text?: string | null;
}): string {
  const subject = (input.subject ?? '').trim();
  const text = (input.text ?? '').trim();
  if (!subject) return text;
  if (!text) return `## ${subject}`;
  if (text.startsWith(subject) || text.startsWith(`# ${subject}`) || text.startsWith(`## ${subject}`)) {
    return text;
  }
  return `## ${subject}\n\n${text}`;
}

export type IntentDispatchActions = Pick<
  MobileState,
  'openCapture' | 'setJournalOpen' | 'setSyncSettingsOpen' | 'applyPairingCode' | 'showBanner'
>;

export async function dispatchIncomingNativeIntent(
  payload: IncomingNativeIntentPayload | null | undefined,
  actions: IntentDispatchActions,
  consumedIds: Set<string>
): Promise<
  | { handled: false }
  | { handled: true; action: 'capture' | 'sync-uri' | 'journal' }
> {
  if (!payload || !payload.intentId) {
    return { handled: false };
  }
  if (consumedIds.has(payload.intentId)) {
    return { handled: false };
  }
  consumedIds.add(payload.intentId);

  if (payload.kind === 'share-text') {
    const rawText = (payload.text ?? '').trim();
    const syncMatch = /(cure-sync:\/\/v1\/[A-Za-z0-9+/_=-]+)/i.exec(rawText);
    if (syncMatch) {
      actions.setSyncSettingsOpen(true);
      const res = await actions.applyPairingCode(syncMatch[1]!);
      if (res.ok && !res.connected) {
        actions.showBanner({ message: '已识别同步配置码，请补充密码完成连接' });
      }
      return { handled: true, action: 'sync-uri' };
    }

    const md = formatSharedTextToMarkdown({
      subject: payload.subject,
      text: payload.text
    });
    if (!md) return { handled: false };
    actions.openCapture(null, md);
    return { handled: true, action: 'capture' };
  }

  if (payload.kind === 'sync-uri') {
    const uri = (payload.uri ?? '').trim();
    if (!uri) return { handled: false };
    actions.setSyncSettingsOpen(true);
    const res = await actions.applyPairingCode(uri);
    if (res.ok && !res.connected) {
      actions.showBanner({ message: '已填入同步服务器配置，请补充密码完成连接' });
    } else if (!res.ok && res.error) {
      actions.showBanner({ message: res.error });
    }
    return { handled: true, action: 'sync-uri' };
  }

  if (payload.kind === 'shortcut') {
    const key = `${payload.target ?? ''} ${payload.uri ?? ''}`.toLowerCase();
    if (key.includes('daily-journal') || key.includes('journal')) {
      actions.setJournalOpen(true);
      return { handled: true, action: 'journal' };
    }
    if (key.includes('new-card') || key.includes('capture')) {
      actions.openCapture(null, '');
      return { handled: true, action: 'capture' };
    }
  }

  return { handled: false };
}

const sessionConsumedIntentIds = new Set<string>();

export function useNativeIntentBridge(): void {
  useEffect(() => {
    if (!isNativeMobileRuntime() || !Capacitor.isPluginAvailable('CureIntentBridge')) {
      return;
    }
    let cancelled = false;
    let listenerPromise: Promise<PluginListenerHandle> | null = null;

    const handlePayload = (intent: IncomingNativeIntentPayload | null | undefined) => {
      if (cancelled || !intent) return;
      void dispatchIncomingNativeIntent(
        intent,
        useMobileStore.getState(),
        sessionConsumedIntentIds
      );
    };

    try {
      listenerPromise = CureIntentBridge.addListener('incomingIntent', handlePayload);
      void CureIntentBridge.consumePendingIntent()
        .then((res) => handlePayload(res.intent))
        .catch(() => {});
    } catch {
      // ignore outside native Capacitor host
    }

    return () => {
      cancelled = true;
      if (listenerPromise) {
        void listenerPromise.then((h) => h.remove()).catch(() => {});
      }
    };
  }, []);
}
