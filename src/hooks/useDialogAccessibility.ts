import { useEffect, useRef, type RefObject } from 'react';

const DIALOG_FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

interface UseDialogAccessibilityOptions {
  isOpen: boolean;
  dialogRef: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
}

/**
 * Manages modal scroll locking, Escape dismissal, initial focus entry,
 * Tab / Shift+Tab focus trapping, and focus restoration back to the trigger element.
 */
export function useDialogAccessibility({
  isOpen,
  dialogRef,
  initialFocusRef,
  onClose,
}: UseDialogAccessibilityOptions): void {
  const previousActiveElementRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    if (!isOpen) return;

    previousActiveElementRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const focusTimer = window.setTimeout(() => {
      const target = initialFocusRef?.current ?? dialogRef.current;
      target?.focus();
    }, 30);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onCloseRef.current();
        return;
      }

      if (event.key !== 'Tab') return;
      const dialogEl = dialogRef.current;
      if (!dialogEl) return;

      const focusables = Array.from(
        dialogEl.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE_SELECTOR),
      ).filter((el) => el.offsetParent !== null || el.getClientRects().length > 0);

      if (focusables.length === 0) {
        event.preventDefault();
        dialogEl.focus();
        return;
      }

      const activeEl = document.activeElement as HTMLElement | null;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];

      if (event.shiftKey) {
        if (!activeEl || activeEl === first || !dialogEl.contains(activeEl)) {
          event.preventDefault();
          last.focus();
        }
      } else if (!activeEl || activeEl === last || !dialogEl.contains(activeEl)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);

    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = prevOverflow;

      const triggerEl = previousActiveElementRef.current;
      previousActiveElementRef.current = null;
      if (triggerEl && triggerEl.isConnected) {
        window.requestAnimationFrame(() => {
          triggerEl.focus();
        });
      }
    };
  }, [isOpen, dialogRef, initialFocusRef]);
}
