import {
  useEffect,
  useRef,
  useState,
  type ElementType,
  type HTMLAttributes,
  type ReactNode,
} from 'react';
import { usePrefersReducedMotion } from '../hooks/usePrefersReducedMotion';

const FLUID_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';

/**
 * Root wrapper that coordinates smooth in-page anchor navigation while preserving
 * native trackpad/touch physics, Google Maps pan/zoom, and modal scroll locks.
 */
export function SmoothScrollRoot({ children }: { children: ReactNode }) {
  const reduceMotion = usePrefersReducedMotion();

  useEffect(() => {
    if (typeof document === 'undefined') return;

    const handleAnchorClick = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      if (!(event.target instanceof Element)) return;
      const anchor = event.target.closest<HTMLAnchorElement>('a[href^="#"]');
      if (!anchor) return;

      const rawHash = anchor.getAttribute('href') ?? '';
      if (rawHash.length <= 1) return;

      const targetId = rawHash.slice(1);
      const targetEl = document.getElementById(targetId);
      if (!targetEl) return;

      event.preventDefault();
      targetEl.scrollIntoView({
        behavior: reduceMotion ? 'auto' : 'smooth',
        block: 'start',
      });
    };

    document.addEventListener('click', handleAnchorClick);
    return () => document.removeEventListener('click', handleAnchorClick);
  }, [reduceMotion]);

  return <>{children}</>;
}

export interface ScrollRevealProps extends HTMLAttributes<HTMLElement> {
  children: ReactNode;
  as?: ElementType;
  /** Stagger delay in milliseconds (kept subtle for 60fps choreography). */
  delayMs?: number;
  /** Vertical reveal offset in pixels (animates strictly transform & opacity). */
  distance?: number;
  /** Duration in milliseconds. */
  durationMs?: number;
  /** IntersectionObserver threshold. */
  threshold?: number;
}

/**
 * Lightweight GPU-accelerated IntersectionObserver scroll-reveal component.
 * Animates strictly `transform` (translate3d) and `opacity` with
 * `cubic-bezier(0.22, 1, 0.36, 1)`, honoring `prefers-reduced-motion`.
 */
export function ScrollReveal({
  children,
  as: Component = 'div',
  className = '',
  delayMs = 0,
  distance = 18,
  durationMs = 620,
  threshold = 0.08,
  style,
  ...rest
}: ScrollRevealProps) {
  const reduceMotion = usePrefersReducedMotion();
  const ref = useRef<HTMLElement | null>(null);
  const [visible, setVisible] = useState(() => {
    if (typeof window === 'undefined') return true;
    if (typeof IntersectionObserver === 'undefined') return true;
    return reduceMotion;
  });
  const [settled, setSettled] = useState(() => reduceMotion);

  useEffect(() => {
    if (reduceMotion) {
      setVisible(true);
      setSettled(true);
      return;
    }

    const node = ref.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      setSettled(true);
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting || entry.boundingClientRect.top < window.innerHeight * 0.96) {
            setVisible(true);
            observer.disconnect();
            break;
          }
        }
      },
      {
        rootMargin: '0px 0px -4% 0px',
        threshold,
      },
    );

    observer.observe(node);

    // Ensure above-the-fold items never remain invisible if IO fires late.
    const rafId = window.requestAnimationFrame(() => {
      const rect = node.getBoundingClientRect();
      if (rect.top < window.innerHeight * 0.98 && rect.bottom > 0) {
        setVisible(true);
        observer.disconnect();
      }
    });

    return () => {
      window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [reduceMotion, threshold]);

  const effectiveStyle = reduceMotion
    ? style
    : {
        ...style,
        opacity: visible ? 1 : 0,
        transform: visible ? 'translate3d(0, 0, 0)' : `translate3d(0, ${distance}px, 0)`,
        transitionProperty: 'transform, opacity',
        transitionDuration: `${durationMs}ms`,
        transitionTimingFunction: FLUID_EASE,
        transitionDelay: visible && delayMs > 0 ? `${delayMs}ms` : '0ms',
        willChange: settled ? 'auto' : 'transform, opacity',
      };

  return (
    <Component
      ref={ref}
      className={className}
      style={effectiveStyle}
      onTransitionEnd={(event: React.TransitionEvent<HTMLElement>) => {
        if (event.target === event.currentTarget && visible) {
          setSettled(true);
        }
        rest.onTransitionEnd?.(event);
      }}
      {...rest}
    >
      {children}
    </Component>
  );
}

export interface ParallaxVisualProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
  /** Subtle parallax multiplier (e.g., 0.06 to 0.12). */
  speed?: number;
  /** Maximum vertical displacement in pixels to prevent clipping. */
  maxOffset?: number;
}

/**
 * Zero-re-render, rAF-throttled scroll parallax container.
 * Updates `translate3d` directly on the DOM node for 60fps smoothness.
 */
export function ParallaxVisual({
  children,
  className = '',
  speed = 0.06,
  maxOffset = 16,
  style,
  ...rest
}: ParallaxVisualProps) {
  const reduceMotion = usePrefersReducedMotion();
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    if (reduceMotion || typeof window === 'undefined') {
      el.style.transform = '';
      return;
    }

    let rafId = 0;

    const update = () => {
      rafId = 0;
      const rect = el.getBoundingClientRect();
      const vh = window.innerHeight || 800;
      if (rect.bottom < -120 || rect.top > vh + 120) return;

      const elementCenter = rect.top + rect.height * 0.5;
      const viewportCenter = vh * 0.5;
      const delta = (viewportCenter - elementCenter) * speed;
      const clamped = Math.max(-maxOffset, Math.min(maxOffset, delta));
      el.style.transform = `translate3d(0, ${clamped.toFixed(2)}px, 0)`;
    };

    const onScroll = () => {
      if (rafId !== 0) return;
      rafId = window.requestAnimationFrame(update);
    };

    update();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });

    return () => {
      if (rafId !== 0) window.cancelAnimationFrame(rafId);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      el.style.transform = '';
    };
  }, [maxOffset, reduceMotion, speed]);

  return (
    <div
      ref={containerRef}
      className={className}
      style={{
        ...style,
        willChange: reduceMotion ? 'auto' : 'transform',
      }}
      {...rest}
    >
      {children}
    </div>
  );
}
