/**
 * Lightweight pending draft flush registry so Android backgrounding (`appStateChange` `!isActive`
 * or `visibilitychange` `hidden`) immediately commits any debounced `CardEditorSheet` edit
 * before OS process suspension.
 */

type PendingEditorFlushCallback = () => void;

let activeFlushCallback: PendingEditorFlushCallback | null = null;

export function registerPendingEditorFlush(cb: PendingEditorFlushCallback | null): () => void {
  activeFlushCallback = cb;
  return () => {
    if (activeFlushCallback === cb) {
      activeFlushCallback = null;
    }
  };
}

export function flushPendingMobileEditorDraft(): boolean {
  if (!activeFlushCallback) return false;
  try {
    activeFlushCallback();
    return true;
  } catch {
    return false;
  }
}
