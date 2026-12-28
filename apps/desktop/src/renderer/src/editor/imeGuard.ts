/**
 * Unified Chinese Pinyin / Japanese IME composition guard across ProseMirror `EditorView`,
 * Tiptap `addKeyboardShortcuts`, React controlled NodeViews, and capture-phase `Escape` listeners.
 *
 * Covers three real-world Chromium/Windows/macOS IME hazards:
 * 1. `event.isComposing === true` during active pre-edit syllable entry;
 * 2. `event.keyCode === 229` (`VK_PROCESSKEY`) emitted when the OS IME owns the keystroke;
 * 3. Trailing `Enter` / `Escape` keydown dispatched within ~35ms after `compositionend` in Blink/WebKit.
 */

export const IME_POST_COMPOSITION_GUARD_MS = 35;

export interface MinimalComposingView {
  composing?: boolean;
}

export interface ImeLikeKeyEvent {
  isComposing?: boolean;
  keyCode?: number;
  which?: number;
}

const viewCompositionEndMap = new WeakMap<object, number>();

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function recordViewCompositionEnd(
  view: MinimalComposingView | null | undefined,
  ts: number = nowMs()
): void {
  if (view && typeof view === 'object') {
    viewCompositionEndMap.set(view, ts);
  }
}

export function getViewLastCompositionEnd(view: MinimalComposingView | null | undefined): number {
  if (!view || typeof view !== 'object') return -Infinity;
  return viewCompositionEndMap.get(view) ?? -Infinity;
}

export function isWithinPostCompositionWindow(
  lastCompositionEndTs: number,
  now: number = nowMs()
): boolean {
  if (!Number.isFinite(lastCompositionEndTs)) return false;
  const elapsed = now - lastCompositionEndTs;
  return elapsed >= 0 && elapsed < IME_POST_COMPOSITION_GUARD_MS;
}

export function isNativeImeComposing(
  event: ImeLikeKeyEvent | null | undefined,
  lastCompositionEndTs = -Infinity,
  now: number = nowMs()
): boolean {
  if (!event) return isWithinPostCompositionWindow(lastCompositionEndTs, now);
  if (event.isComposing === true) return true;
  if (event.keyCode === 229 || event.which === 229) return true;
  return isWithinPostCompositionWindow(lastCompositionEndTs, now);
}

export function isImeComposingEvent(
  view: MinimalComposingView | null | undefined,
  event: ImeLikeKeyEvent | null | undefined,
  lastCompositionEndTs?: number,
  now: number = nowMs()
): boolean {
  if (view?.composing) return true;
  const effectiveEnd =
    lastCompositionEndTs !== undefined ? lastCompositionEndTs : getViewLastCompositionEnd(view);
  return isNativeImeComposing(event, effectiveEnd, now);
}

export function isProseMirrorViewComposing(
  view: MinimalComposingView | null | undefined,
  now: number = nowMs()
): boolean {
  if (!view) return false;
  if (view.composing) return true;
  return isWithinPostCompositionWindow(getViewLastCompositionEnd(view), now);
}

export function isReactImeComposing(
  event: {
    isComposing?: boolean;
    keyCode?: number;
    nativeEvent?: ImeLikeKeyEvent;
  },
  lastCompositionEndTs = -Infinity,
  now: number = nowMs()
): boolean {
  if (event.isComposing === true || event.keyCode === 229) return true;
  return isNativeImeComposing(event.nativeEvent, lastCompositionEndTs, now);
}
