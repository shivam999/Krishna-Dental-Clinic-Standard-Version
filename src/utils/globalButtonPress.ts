const MIN_PRESS_IN_MS = 120;
const PRESS_ANIMATION_MS = 400;

const BUTTON_TARGET_SELECTOR = [
  'button:not(:disabled):not([data-custom-press="true"]):not([role="option"])',
  'a:not(.skip-link):not([data-custom-press="true"])',
  '[role="button"]:not([aria-disabled="true"]):not([data-custom-press="true"])',
].join(', ');

function isLightTheme(): boolean {
  return document.documentElement.dataset.theme === 'light';
}

function hasButtonSurface(el: HTMLElement): boolean {
  const styles = window.getComputedStyle(el);
  const hasBg =
    styles.backgroundColor !== 'rgba(0, 0, 0, 0)' && styles.backgroundColor !== 'transparent';
  const hasBorder = parseFloat(styles.borderTopWidth) > 0;
  return hasBg || hasBorder;
}

const PRESS_CLEANUP_TIMERS = new WeakMap<HTMLElement, number>();

function resolveAnimationClass(el: HTMLElement): string {
  if (el.classList.contains('social-btn-interactive')) {
    return isLightTheme() && !el.classList.contains('social-btn-hero')
      ? 'social-btn-pressing-light'
      : 'social-btn-pressing-dark';
  }
  return hasButtonSurface(el) ? 'site-btn-pressing' : 'site-btn-pressing-text';
}

function playPressAnimation(el: HTMLElement): void {
  const animClass = resolveAnimationClass(el);
  const previousTimer = PRESS_CLEANUP_TIMERS.get(el);
  if (previousTimer !== undefined) window.clearTimeout(previousTimer);

  el.classList.remove(
    'site-press-in',
    'site-press-in-subtle',
    'site-btn-pressing',
    'site-btn-pressing-text',
    'social-btn-pressing-dark',
    'social-btn-pressing-light',
  );
  // Force reflow so rapid consecutive clicks restart the animation cleanly
  void el.offsetWidth;
  el.classList.add(animClass);

  const timer = window.setTimeout(() => {
    PRESS_CLEANUP_TIMERS.delete(el);
    el.classList.remove(animClass);
  }, PRESS_ANIMATION_MS + 40);
  PRESS_CLEANUP_TIMERS.set(el, timer);
}

function installGlobalClickPress(): () => void {
  const handleClickCapture = (event: MouseEvent) => {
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

    const rawTarget = event.target;
    if (!(rawTarget instanceof Element)) return;

    const target = rawTarget.closest<HTMLElement>(BUTTON_TARGET_SELECTOR);
    if (!target) return;

    if (!event.isTrusted) return;
    if (target.getAttribute('aria-disabled') === 'true') return;
    if (prefersReducedMotion()) return;

    // Trigger visual press rebound without intercepting or delaying native navigation
    playPressAnimation(target);
  };

  document.addEventListener('click', handleClickCapture, true);
  return () => {
    document.removeEventListener('click', handleClickCapture, true);
  };
}

const PRESS_TARGET_SELECTOR = [
  'button:not(:disabled)',
  'a:not(.skip-link)',
  '[role="button"]:not([aria-disabled="true"])',
  '[role="option"]:not([aria-disabled="true"])',
].join(', ');

const PRESS_CLASS = 'site-press-in';
const PRESS_SUBTLE_CLASS = 'site-press-in-subtle';

interface ActivePressState {
  el: HTMLElement;
  className: string;
  startedAt: number;
  releaseTimer: number | null;
}

function prefersReducedMotion(): boolean {
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

function resolvePressClass(el: HTMLElement): string {
  if (el.getAttribute('role') === 'option') {
    return PRESS_SUBTLE_CLASS;
  }

  const rect = el.getBoundingClientRect();
  if (rect.width > 280 || rect.height > 96) {
    return PRESS_SUBTLE_CLASS;
  }

  const styles = window.getComputedStyle(el);
  const hasBg =
    styles.backgroundColor !== 'rgba(0, 0, 0, 0)' && styles.backgroundColor !== 'transparent';
  const hasBorder = parseFloat(styles.borderTopWidth) > 0;

  return hasBg || hasBorder ? PRESS_CLASS : PRESS_SUBTLE_CLASS;
}

function installPointerPressEffect(): () => void {
  const activeMap = new Map<HTMLElement, ActivePressState>();

  const clearImmediate = (el: HTMLElement) => {
    const state = activeMap.get(el);
    if (!state) return;
    if (state.releaseTimer !== null) {
      window.clearTimeout(state.releaseTimer);
    }
    el.classList.remove(PRESS_CLASS, PRESS_SUBTLE_CLASS);
    activeMap.delete(el);
  };

  const beginPress = (el: HTMLElement) => {
    if (prefersReducedMotion()) return;
    if (el.dataset.sitePressing === '1') return;

    const existing = activeMap.get(el);
    if (existing) {
      if (existing.releaseTimer !== null) {
        window.clearTimeout(existing.releaseTimer);
        existing.releaseTimer = null;
      }
      existing.startedAt = performance.now();
      return;
    }

    const className = resolvePressClass(el);
    el.classList.add(className);
    activeMap.set(el, {
      el,
      className,
      startedAt: performance.now(),
      releaseTimer: null,
    });
  };

  const endPress = (el: HTMLElement, immediate = false) => {
    const state = activeMap.get(el);
    if (!state) return;

    if (state.releaseTimer !== null) {
      window.clearTimeout(state.releaseTimer);
      state.releaseTimer = null;
    }

    const elapsed = performance.now() - state.startedAt;
    const remaining = immediate ? 0 : Math.max(0, MIN_PRESS_IN_MS - elapsed);

    if (remaining <= 8) {
      clearImmediate(el);
      return;
    }

    state.releaseTimer = window.setTimeout(() => {
      clearImmediate(el);
    }, remaining);
  };

  const releaseAll = (immediate = false) => {
    for (const el of Array.from(activeMap.keys())) {
      endPress(el, immediate);
    }
  };

  const handlePointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || !event.isPrimary) return;
    if (!(event.target instanceof Element)) return;

    const target = event.target.closest<HTMLElement>(PRESS_TARGET_SELECTOR);
    if (!target) return;

    beginPress(target);
  };

  const handlePointerUp = () => {
    releaseAll(true);
  };

  const handlePointerCancel = () => {
    releaseAll(true);
  };

  const handlePointerOut = (event: PointerEvent) => {
    if (!(event.target instanceof Element)) return;
    const target = event.target.closest<HTMLElement>(PRESS_TARGET_SELECTOR);
    if (!target || !activeMap.has(target)) return;

    const related = event.relatedTarget;
    if (related instanceof Node && target.contains(related)) return;

    endPress(target, true);
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.repeat) return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (!(event.target instanceof Element)) return;

    const target = event.target.closest<HTMLElement>(PRESS_TARGET_SELECTOR);
    if (!target) return;

    beginPress(target);
    endPress(target, false);
  };

  const handleWindowBlur = () => {
    releaseAll(true);
  };

  document.addEventListener('pointerdown', handlePointerDown, true);
  window.addEventListener('pointerup', handlePointerUp, true);
  window.addEventListener('pointercancel', handlePointerCancel, true);
  document.addEventListener('pointerout', handlePointerOut, true);
  document.addEventListener('keydown', handleKeyDown, true);
  window.addEventListener('blur', handleWindowBlur);

  return () => {
    document.removeEventListener('pointerdown', handlePointerDown, true);
    window.removeEventListener('pointerup', handlePointerUp, true);
    window.removeEventListener('pointercancel', handlePointerCancel, true);
    document.removeEventListener('pointerout', handlePointerOut, true);
    document.removeEventListener('keydown', handleKeyDown, true);
    window.removeEventListener('blur', handleWindowBlur);
    releaseAll(true);
  };
}

/** Installs smooth press-in & rebound-out choreography across both dark and light designs. */
export function installGlobalButtonPressEffect(): () => void {
  const removePointer = installPointerPressEffect();
  const removeClick = installGlobalClickPress();
  return () => {
    removePointer();
    removeClick();
  };
}
