/**
 * Pending draft flush registry & storage persistence helper so Android backgrounding
 * (`appStateChange` `!isActive` / `visibilitychange` `hidden`) AND Android Hardware Back
 * immediately commit any debounced `CardEditorSheet` or `JournalSheet` edits with zero data loss.
 */

type PendingEditorFlushCallback = () => void;

const activeFlushCallbacks = new Set<PendingEditorFlushCallback>();

export function registerPendingEditorFlush(cb: PendingEditorFlushCallback | null): () => void {
  if (!cb) return () => {};
  activeFlushCallbacks.add(cb);
  return () => {
    activeFlushCallbacks.delete(cb);
  };
}

export function flushAllPendingEditors(): number {
  let flushed = 0;
  for (const cb of [...activeFlushCallbacks]) {
    try {
      cb();
      flushed += 1;
    } catch {
      // keep flushing remaining editors
    }
  }
  return flushed;
}

export function flushPendingMobileEditorDraft(): boolean {
  return flushAllPendingEditors() > 0;
}

export async function requestPersistentMobileStorage(): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.storage?.persist === 'function') {
      return await navigator.storage.persist();
    }
  } catch {
    // ignore WebView / browser environments without StorageManager.persist
  }
  return false;
}
