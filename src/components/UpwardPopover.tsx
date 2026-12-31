import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { computePopoverLayout, readViewportMetrics } from '../utils/popoverLayout';

interface UpwardPopoverProps {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  id?: string;
  role?: string;
  ariaLabel?: string;
  alignRight?: boolean;
  minWidth?: number;
  maxHeight?: number;
  className?: string;
  children: ReactNode;
}

export function UpwardPopover({
  open,
  anchorRef,
  id,
  role,
  ariaLabel,
  alignRight = false,
  minWidth,
  maxHeight = 256,
  className = '',
  children,
}: UpwardPopoverProps) {
  const panelRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open) return;

    const updatePosition = () => {
      const anchor = anchorRef.current;
      const panel = panelRef.current;
      if (!anchor || !panel) return;

      const layout = computePopoverLayout(anchor.getBoundingClientRect(), readViewportMetrics(), {
        alignRight,
        minWidth,
        maxHeight,
      });

      panel.style.left = `${layout.left}px`;
      panel.style.right = 'auto';
      panel.style.top = layout.top !== null ? `${layout.top}px` : 'auto';
      panel.style.bottom = layout.bottom !== null ? `${layout.bottom}px` : 'auto';
      panel.style.width = `${layout.width}px`;
      panel.style.maxHeight = `${layout.maxHeight}px`;
      panel.dataset.popoverPlacement = layout.placement;
    };

    updatePosition();
    const vv = window.visualViewport;
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    vv?.addEventListener('resize', updatePosition);
    vv?.addEventListener('scroll', updatePosition);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
      vv?.removeEventListener('resize', updatePosition);
      vv?.removeEventListener('scroll', updatePosition);
    };
  }, [open, anchorRef, alignRight, minWidth, maxHeight]);

  if (!open || typeof document === 'undefined') {
    return null;
  }

  return createPortal(
    <div
      ref={panelRef}
      id={id}
      role={role}
      aria-label={ariaLabel}
      data-upward-popover={id || 'true'}
      onClick={(e) => e.stopPropagation()}
      className={`fixed z-[130] flex flex-col rounded-2xl border border-outline ios-picker-menu shadow-2xl antialiased overflow-hidden ${className}`}
    >
      {children}
    </div>,
    document.body,
  );
}
