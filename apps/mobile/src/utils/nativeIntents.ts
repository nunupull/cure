/**
 * Android System Share Sheet (`ACTION_SEND` / `ACTION_SEND_MULTIPLE` for text, PDFs, images & audio),
 * `cure-sync://v1/` deep-link, and home-screen static app shortcut (`新建纸卡` / `今日日记`) dispatcher.
 * Guarantees each `intentId` is consumed at most once across cold boot, warm `onNewIntent`,
 * screen rotation, and task-switcher resume.
 */

import { useEffect } from 'react';
import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import { base64ToBytes } from '@cure/sync-protocol';
import type { MobileState } from '../store/mobileTransport';
import { useMobileStore } from '../store/mobileStore';
import { CureIntentBridge } from './cureIntentPlugin';
import { isNativeMobileRuntime } from './mobileHttp';

export interface SharedNativeFileMeta {
  tempName?: string;
  filename?: string;
  mime?: string;
  size?: number;
  sha256?: string;
  error?: string;
}

export type IncomingNativeIntentPayload =
  | {
      intentId: string;
      kind: 'share-text';
      text?: string;
      subject?: string;
    }
  | {
      intentId: string;
      kind: 'share-files';
      caption?: string;
      text?: string;
      subject?: string;
      files: SharedNativeFileMeta[];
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

export function formatSharedTextToMarkdown(input: {
  subject?: string | null;
  text?: string | null;
}): string {
  const subject = (input.subject ?? '').trim();
  const text = (input.text ?? '').trim();
  if (!subject) return text;
  if (!text) return `## ${subject}`;
  if (
    text.startsWith(subject) ||
    text.startsWith(`# ${subject}`) ||
    text.startsWith(`## ${subject}`)
  ) {
    return text;
  }
  return `## ${subject}\n\n${text}`;
}

export type IntentDispatchActions = Pick<
  MobileState,
  | 'openCapture'
  | 'setJournalOpen'
  | 'setSyncSettingsOpen'
  | 'applyPairingCode'
  | 'showBanner'
> &
  Partial<Pick<MobileState, 'uploadBinaryCard'>>;

export type SharedTempFileReader = (
  tempName: string
) => Promise<{ base64: string; size: number }>;

const defaultTempFileReader: SharedTempFileReader = (tempName) =>
  CureIntentBridge.readSharedTempFile({ tempName });

export async function dispatchIncomingNativeIntent(
  payload: IncomingNativeIntentPayload | null | undefined,
  actions: IntentDispatchActions,
  consumedIds: Set<string>,
  readTempFile: SharedTempFileReader = defaultTempFileReader
): Promise<
  | { handled: false }
  | {
      handled: true;
      action: 'capture' | 'share-files' | 'sync-uri' | 'journal';
      importedCount?: number;
    }
> {
  if (!payload || !payload.intentId) {
    return { handled: false };
  }
  if (consumedIds.has(payload.intentId)) {
    return { handled: false };
  }
  consumedIds.add(payload.intentId);

  if (payload.kind === 'share-files') {
    const items = Array.isArray(payload.files) ? payload.files : [];
    if (items.length === 0 || !actions.uploadBinaryCard) {
      return { handled: false };
    }
    const sharedCaption = formatSharedTextToMarkdown({
      subject: payload.subject,
      text: payload.caption ?? payload.text
    });
    let importedCount = 0;
    let sawTooLarge = false;
    for (const item of items) {
      if (item.error === 'FILE_TOO_LARGE') {
        sawTooLarge = true;
        continue;
      }
      if (!item.tempName) continue;
      try {
        const raw = await readTempFile(item.tempName);
        if (!raw.base64) continue;
        const bytes = base64ToBytes(raw.base64);
        const ok = await actions.uploadBinaryCard({
          bytes,
          filename: item.filename || '分享附件',
          mime: item.mime || 'application/octet-stream',
          caption: importedCount === 0 && sharedCaption ? sharedCaption : undefined
        });
        if (ok) importedCount += 1;
      } catch {
        // continue importing remaining files
      }
    }
    if (sawTooLarge) {
      actions.showBanner({ message: '单个分享附件超过 64 MB 上限，已跳过超大文件' });
    } else if (importedCount > 1) {
      actions.showBanner({ message: `已从系统分享导入 ${importedCount} 个附件到白板` });
    }
    return importedCount > 0 || sawTooLarge
      ? { handled: true, action: 'share-files', importedCount }
      : { handled: false };
  }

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
      actions.showBanner({ message: '已填入同步服务器配置，请补充密钥或密码完成连接' });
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
