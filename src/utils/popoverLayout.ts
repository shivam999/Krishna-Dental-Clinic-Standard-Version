export interface AnchorRectLike {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
}

export interface ViewportMetrics {
  width: number;
  height: number;
  offsetTop: number;
  offsetLeft: number;
  layoutHeight: number;
}

export interface PopoverLayoutOptions {
  alignRight?: boolean;
  minWidth?: number;
  maxHeight?: number;
  margin?: number;
  gap?: number;
}

export interface PopoverLayoutResult {
  placement: 'above' | 'below';
  left: number;
  top: number | null;
  bottom: number | null;
  width: number;
  maxHeight: number;
}

/**
 * Computes consistent viewport- and visualViewport-safe popover coordinates.
 * Prefers upward placement when vertical headroom is adequate and flips cleanly
 * below or clamps inside visible bounds on compact/keyboard-constrained screens.
 */
export function computePopoverLayout(
  anchorRect: AnchorRectLike,
  viewport: ViewportMetrics,
  options: PopoverLayoutOptions = {},
): PopoverLayoutResult {
  const {
    alignRight = false,
    minWidth,
    maxHeight = 256,
    margin = 8,
    gap = 6,
  } = options;

  const isCompactMobile = viewport.width < 640;
  const maxAllowedWidth = Math.max(160, viewport.width - margin * 2);
  const desiredWidth = minWidth
    ? Math.max(anchorRect.width, minWidth)
    : isCompactMobile
      ? Math.max(anchorRect.width, Math.min(360, maxAllowedWidth))
      : anchorRect.width;
  const width = Math.min(desiredWidth, maxAllowedWidth);

  const vvLeft = viewport.offsetLeft;
  const vvRight = viewport.offsetLeft + viewport.width;
  const rawLeft = alignRight ? anchorRect.right - width : anchorRect.left;
  const left = Math.max(vvLeft + margin, Math.min(rawLeft, vvRight - width - margin));

  const visibleTop = viewport.offsetTop + margin;
  const visibleBottom = Math.max(
    visibleTop + 96,
    Math.min(viewport.layoutHeight, viewport.offsetTop + viewport.height) - margin,
  );

  const spaceAbove = Math.max(0, anchorRect.top - gap - visibleTop);
  const spaceBelow = Math.max(0, visibleBottom - (anchorRect.bottom + gap));
  const shouldPlaceAbove =
    spaceAbove >= maxHeight ||
    (spaceAbove >= spaceBelow && spaceAbove >= 96);

  if (shouldPlaceAbove) {
    const cappedMaxHeight = Math.max(96, Math.min(maxHeight, spaceAbove));
    const anchorBottomEdge = Math.min(anchorRect.top - gap, visibleBottom);
    const bottom = Math.max(margin, viewport.layoutHeight - anchorBottomEdge);
    return {
      placement: 'above',
      left,
      top: null,
      bottom,
      width,
      maxHeight: cappedMaxHeight,
    };
  }

  if (spaceBelow >= 96) {
    const cappedMaxHeight = Math.max(96, Math.min(maxHeight, spaceBelow));
    const top = Math.max(
      visibleTop,
      Math.min(anchorRect.bottom + gap, visibleBottom - Math.min(cappedMaxHeight, 96)),
    );
    return {
      placement: 'below',
      left,
      top,
      bottom: null,
      width,
      maxHeight: cappedMaxHeight,
    };
  }

  // Fallback for severely compressed viewports (e.g., short landscape iframe + keyboard)
  const availableTotal = Math.max(96, visibleBottom - visibleTop);
  const cappedMaxHeight = Math.min(maxHeight, availableTotal);
  return {
    placement: 'below',
    left,
    top: visibleTop,
    bottom: null,
    width,
    maxHeight: cappedMaxHeight,
  };
}

export function readViewportMetrics(): ViewportMetrics {
  const vv = typeof window !== 'undefined' ? window.visualViewport : null;
  const layoutHeight = typeof window !== 'undefined' ? window.innerHeight : 768;
  const layoutWidth = typeof window !== 'undefined' ? window.innerWidth : 1024;
  if (vv) {
    return {
      width: vv.width || layoutWidth,
      height: vv.height || layoutHeight,
      offsetTop: vv.offsetTop || 0,
      offsetLeft: vv.offsetLeft || 0,
      layoutHeight,
    };
  }
  return {
    width: layoutWidth,
    height: layoutHeight,
    offsetTop: 0,
    offsetLeft: 0,
    layoutHeight,
  };
}
