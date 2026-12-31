import { useEffect, useRef, type KeyboardEvent } from 'react';
import { Search, X } from 'lucide-react';

interface DropdownSearchBarProps {
  open: boolean;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  onEnter?: () => void;
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
  ariaControls?: string;
  ariaExpanded?: boolean;
  ariaActiveDescendant?: string;
}

export function DropdownSearchBar({
  open,
  value,
  onChange,
  placeholder = 'Type to filter...',
  onEnter,
  onKeyDown,
  ariaControls,
  ariaExpanded,
  ariaActiveDescendant,
}: DropdownSearchBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;

    const rafId = window.requestAnimationFrame(() => {
      const isCoarsePointer =
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(pointer: coarse)').matches;
      if (!isCoarsePointer) {
        inputRef.current?.focus({ preventScroll: true });
      }
    });

    const handleGlobalKeyDown = (event: KeyboardEvent | globalThis.KeyboardEvent) => {
      if (
        document.activeElement !== inputRef.current &&
        event.key.length === 1 &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        const tag = (document.activeElement as HTMLElement | null)?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA') return;
        event.preventDefault();
        onChange(value + event.key);
        inputRef.current?.focus({ preventScroll: true });
      }
    };

    document.addEventListener('keydown', handleGlobalKeyDown, true);
    return () => {
      window.cancelAnimationFrame(rafId);
      document.removeEventListener('keydown', handleGlobalKeyDown, true);
    };
  }, [open, value, onChange]);

  return (
    <div className="shrink-0 p-1.5 border-b border-outline-variant/80 bg-surface-container-lowest">
      <div className="relative flex items-center">
        <Search
          className="w-3.5 h-3.5 absolute left-2.5 text-on-surface-variant pointer-events-none"
          aria-hidden="true"
        />
        <input
          ref={inputRef}
          type="text"
          role={ariaControls ? 'combobox' : undefined}
          aria-autocomplete={ariaControls ? 'list' : undefined}
          aria-expanded={ariaControls ? ariaExpanded : undefined}
          aria-controls={ariaControls}
          aria-activedescendant={ariaActiveDescendant}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            onKeyDown?.(e);
            if (!e.defaultPrevented && e.key === 'Enter' && onEnter) {
              e.preventDefault();
              onEnter();
            }
          }}
          placeholder={placeholder}
          aria-label={placeholder}
          autoComplete="off"
          spellCheck={false}
          className="w-full min-h-11 rounded-xl border border-outline bg-surface-container-low/70 pl-8 pr-11 py-1.5 font-body text-body-sm text-on-surface placeholder:text-on-surface-variant focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-focus-ring focus:border-primary focus:bg-surface-container-lowest"
        />
        {value && (
          <button
            type="button"
            aria-label="Clear filter"
            onClick={() => {
              onChange('');
              inputRef.current?.focus({ preventScroll: true });
            }}
            className="absolute right-0 inline-flex items-center justify-center w-11 h-11 rounded-lg text-on-surface-variant hover:text-on-surface cursor-pointer"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}
