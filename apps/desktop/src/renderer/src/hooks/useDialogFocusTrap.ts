import { useEffect, useRef, type RefObject } from 'react';

const TABBABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]'
].join(',');

const activeTrapStack: symbol[] = [];

function isElementVisible(el: HTMLElement): boolean {
  if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
  // jsdom reports 0x0 client rects; check computed display/visibility first
  const style = window.getComputedStyle?.(el);
  if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
  return true;
}

export function getTabbableElements(container: HTMLElement): HTMLElement[] {
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR));
  return nodes.filter((el) => el.tabIndex >= 0 && isElementVisible(el));
}

export function useDialogFocusTrap(opts: {
  open: boolean;
  containerRef: RefObject<HTMLElement | null>;
  onClose?: () => void;
  initialFocusRef?: RefObject<HTMLElement | null>;
}): void {
  const { open, containerRef, onClose, initialFocusRef } = opts;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const initialFocusRefLatest = useRef(initialFocusRef);
  initialFocusRefLatest.current = initialFocusRef;

  useEffect(() => {
    if (!open) return;

    const trapId = Symbol('cure-dialog-trap');
    activeTrapStack.push(trapId);
    const previouslyFocused =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    const applyInitialFocus = (): void => {
      const container = containerRef.current;
      if (!container) return;
      const preferred = initialFocusRefLatest.current?.current;
      if (preferred && isElementVisible(preferred)) {
        preferred.focus({ preventScroll: true });
        return;
      }
      if (document.activeElement instanceof HTMLElement && container.contains(document.activeElement)) {
        return;
      }
      const tabbables = getTabbableElements(container);
      if (tabbables.length > 0) {
        tabbables[0]!.focus({ preventScroll: true });
        return;
      }
      if (!container.hasAttribute('tabindex')) {
        container.setAttribute('tabindex', '-1');
      }
      container.focus({ preventScroll: true });
    };

    const rafId =
      typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(applyInitialFocus)
        : window.setTimeout(applyInitialFocus, 0);

    const onKeyDownCapture = (e: KeyboardEvent): void => {
      if (activeTrapStack[activeTrapStack.length - 1] !== trapId) return;
      if (e.isComposing || e.keyCode === 229 || e.key === 'Process') return;

      if (e.key === 'Escape') {
        if (onCloseRef.current) {
          e.preventDefault();
          e.stopPropagation();
          onCloseRef.current();
        }
        return;
      }

      if (e.key !== 'Tab') return;
      const container = containerRef.current;
      if (!container) return;
      const tabbables = getTabbableElements(container);
      if (tabbables.length === 0) {
        e.preventDefault();
        if (!container.hasAttribute('tabindex')) container.setAttribute('tabindex', '-1');
        container.focus({ preventScroll: true });
        return;
      }

      const first = tabbables[0]!;
      const last = tabbables[tabbables.length - 1]!;
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const inside = active !== null && container.contains(active);

      if (e.shiftKey) {
        if (!inside || active === first || active === container) {
          e.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else if (!inside || active === last) {
        e.preventDefault();
        first.focus({ preventScroll: true });
      }
    };

    window.addEventListener('keydown', onKeyDownCapture, true);

    return () => {
      if (typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      } else {
        window.clearTimeout(rafId);
      }
      window.removeEventListener('keydown', onKeyDownCapture, true);
      const idx = activeTrapStack.lastIndexOf(trapId);
      if (idx !== -1) activeTrapStack.splice(idx, 1);

      if (
        previouslyFocused &&
        previouslyFocused.isConnected &&
        typeof previouslyFocused.focus === 'function'
      ) {
        try {
          previouslyFocused.focus({ preventScroll: true });
        } catch {
          // ignore detached/disabled elements
        }
      }
    };
  }, [open, containerRef]);
}
