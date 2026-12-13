import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon, type IconName } from './Icons';

export interface SelectOption {
  value: string;
  label: string;
  /** Optional subtitle / raw ID shown in dropdown & included in search matching. */
  hint?: string;
  /** Optional section header name. */
  group?: string | null;
  disabled?: boolean;
  dot?: 'online' | 'offline';
}

export interface SelectMenuProps {
  value: string;
  options: readonly SelectOption[];
  onChange: (value: string) => void;
  /** Override text shown on the closed trigger button (e.g. `思考 · 高` or `移动到…`). */
  displayLabel?: string;
  placeholder?: string;
  /** Search input: true = always, false = never, 'auto' (default) = when options >= 7. */
  searchable?: boolean | 'auto';
  searchPlaceholder?: string;
  /** Optional extra control placed right next to the search box (e.g. refresh models button). */
  headerAction?: ReactNode;
  variant?: 'input' | 'ghost' | 'chip';
  leadingIcon?: IconName;
  leadingDot?: 'online' | 'offline';
  disabled?: boolean;
  title?: string;
  'aria-label'?: string;
  className?: string;
  menuWidth?: number;
  'data-filter'?: string;
  'data-action'?: string;
}

interface MenuCoords {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
}

function matchesQuery(opt: SelectOption, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = `${opt.label} ${opt.value} ${opt.hint ?? ''} ${opt.group ?? ''}`.toLowerCase();
  return q.split(/\s+/).every((tok) => hay.includes(tok));
}

export function SelectMenu({
  value,
  options,
  onChange,
  displayLabel,
  placeholder = '请选择…',
  searchable = 'auto',
  searchPlaceholder = '搜索…',
  headerAction,
  variant = 'input',
  leadingIcon,
  leadingDot,
  disabled = false,
  title,
  'aria-label': ariaLabel,
  className = '',
  menuWidth,
  'data-filter': dataFilter,
  'data-action': dataAction,
}: SelectMenuProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [coords, setCoords] = useState<MenuCoords | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();

  const showSearch = searchable === true || (searchable === 'auto' && options.length >= 7);

  const selectedOption = useMemo(
    () => options.find((o) => o.value === value),
    [options, value],
  );

  const triggerText = displayLabel ?? selectedOption?.label ?? (value || placeholder);

  const filtered = useMemo(
    () => (query.trim() ? options.filter((o) => matchesQuery(o, query)) : [...options]),
    [options, query],
  );

  const groupedSections = useMemo(() => {
    const sections: Array<{ group: string | null; items: Array<{ opt: SelectOption; flatIndex: number }> }> = [];
    const byGroup = new Map<string | null, Array<{ opt: SelectOption; flatIndex: number }>>();
    filtered.forEach((opt, flatIndex) => {
      const g = opt.group ?? null;
      let bucket = byGroup.get(g);
      if (!bucket) {
        bucket = [];
        byGroup.set(g, bucket);
        sections.push({ group: g, items: bucket });
      }
      bucket.push({ opt, flatIndex });
    });
    return sections;
  }, [filtered]);

  const updatePosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const desiredWidth = Math.min(vw - 16, Math.max(menuWidth ?? (showSearch ? 268 : 196), Math.round(rect.width)));
    const left = Math.max(8, Math.min(Math.round(rect.left), vw - desiredWidth - 8));
    const spaceBelow = vh - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    const openUpward = spaceBelow < 240 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(150, Math.min(340, (openUpward ? spaceAbove : spaceBelow) - (showSearch ? 48 : 12)));

    if (openUpward) {
      setCoords({ left, width: desiredWidth, bottom: Math.max(8, Math.round(vh - rect.top + 6)), maxHeight });
    } else {
      setCoords({ left, width: desiredWidth, top: Math.max(8, Math.round(rect.bottom + 6)), maxHeight });
    }
  }, [menuWidth, showSearch]);

  const closeMenu = useCallback(() => {
    setOpen(false);
    setQuery('');
  }, []);

  const openMenu = useCallback(() => {
    if (disabled) return;
    setQuery('');
    const idx = options.findIndex((o) => o.value === value && !o.disabled);
    const firstEnabled = options.findIndex((o) => !o.disabled);
    setActiveIndex(idx >= 0 ? idx : Math.max(0, firstEnabled));
    setOpen(true);
  }, [disabled, options, value]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition, filtered.length]);

  useEffect(() => {
    if (!open) return;
    const focusTarget = showSearch ? searchRef.current : popupRef.current;
    focusTarget?.focus({ preventScroll: true });

    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (triggerRef.current?.contains(t) || popupRef.current?.contains(t)) return;
      closeMenu();
    };
    const onResize = () => updatePosition();
    const onScroll = (e: Event) => {
      if (popupRef.current && e.target instanceof Node && popupRef.current.contains(e.target)) return;
      updatePosition();
    };

    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, showSearch, closeMenu, updatePosition]);

  // Keep activeIndex pointing to an enabled item when search query changes
  useEffect(() => {
    if (!open) return;
    const cur = filtered[activeIndex];
    if (cur && !cur.disabled) return;
    const first = filtered.findIndex((o) => !o.disabled);
    setActiveIndex(Math.max(0, first));
  }, [filtered, activeIndex, open]);

  // Scroll highlighted option into view during keyboard navigation
  useEffect(() => {
    if (!open) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-opt-idx="${activeIndex}"]`);
    row?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, open]);

  const commitOption = (opt: SelectOption) => {
    if (opt.disabled) return;
    onChange(opt.value);
    closeMenu();
  };

  const stepActive = (delta: 1 | -1) => {
    if (filtered.length === 0) return;
    let idx = activeIndex;
    for (let step = 0; step < filtered.length; step++) {
      idx = (idx + delta + filtered.length) % filtered.length;
      if (!filtered[idx]?.disabled) {
        setActiveIndex(idx);
        return;
      }
    }
  };

  const onMenuKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
      triggerRef.current?.focus({ preventScroll: true });
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      stepActive(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      stepActive(-1);
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      const target = filtered[activeIndex];
      if (target && !target.disabled) commitOption(target);
    }
  };

  const baseTriggerCls =
    variant === 'ghost'
      ? 'inline-flex h-8 md:h-7 max-w-[168px] sm:max-w-52 cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-[12.5px] text-subtle outline-none transition-colors hover:bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-50'
      : variant === 'chip'
        ? 'inline-flex h-6 max-w-44 cursor-pointer items-center gap-1 rounded-md bg-active px-2 text-[12px] font-medium text-subtle outline-none transition-colors hover:text-ink disabled:cursor-not-allowed disabled:opacity-50'
        : 'input inline-flex h-8 cursor-pointer items-center justify-between gap-1.5 py-0 text-xs disabled:cursor-not-allowed disabled:opacity-50';

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? listboxId : undefined}
        aria-label={ariaLabel ?? title}
        title={title}
        disabled={disabled}
        data-value={value}
        data-filter={dataFilter}
        data-action={dataAction}
        draggable={false}
        onClick={() => (open ? closeMenu() : openMenu())}
        onKeyDown={(e) => {
          if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            openMenu();
          }
        }}
        className={`${baseTriggerCls} ${open ? 'bg-hover text-ink' : ''} ${className}`}
      >
        {leadingDot && (
          <span
            className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${
              leadingDot === 'online' ? 'bg-emerald-500' : 'bg-zinc-400'
            }`}
          />
        )}
        {leadingIcon && <Icon name={leadingIcon} size={12} className="shrink-0 text-subtle" />}
        <span className="min-w-0 flex-1 truncate text-left">{triggerText}</span>
        <Icon
          name="chevronDown"
          size={12}
          className={`shrink-0 text-faint transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popupRef}
            data-nopear-portal="true"
            tabIndex={-1}
            onKeyDown={onMenuKeyDown}
            style={
              coords
                ? {
                    position: 'fixed',
                    left: coords.left,
                    width: coords.width,
                    ...(coords.top !== undefined ? { top: coords.top } : {}),
                    ...(coords.bottom !== undefined ? { bottom: coords.bottom } : {}),
                  }
                : { position: 'fixed', left: 8, top: 8, width: 240 }
            }
            className="card z-[90] overflow-hidden border border-line-strong/80 bg-elev shadow-xl outline-none"
          >
            {(showSearch || headerAction) && (
              <div className="flex items-center gap-1.5 border-b border-line px-2.5 py-2">
                {showSearch && (
                  <div className="relative flex min-w-0 flex-1 items-center">
                    <Icon name="search" size={13} className="pointer-events-none absolute left-2 text-faint" />
                    <input
                      ref={searchRef}
                      type="text"
                      aria-label={searchPlaceholder}
                      placeholder={searchPlaceholder}
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      className="h-7 w-full rounded-md bg-side pl-7 pr-6 text-xs text-ink outline-none placeholder:text-faint focus:ring-1 focus:ring-accent/50"
                    />
                    {query && (
                      <button
                        type="button"
                        aria-label="清空搜索"
                        onClick={() => {
                          setQuery('');
                          searchRef.current?.focus({ preventScroll: true });
                        }}
                        className="absolute right-1.5 grid h-4 w-4 place-items-center rounded text-faint hover:text-ink"
                      >
                        <Icon name="x" size={11} />
                      </button>
                    )}
                  </div>
                )}
                {headerAction}
              </div>
            )}

            <div
              ref={listRef}
              id={listboxId}
              role="listbox"
              aria-label={ariaLabel ?? title}
              style={{ maxHeight: coords?.maxHeight ?? 280 }}
              className="overflow-y-auto p-1"
            >
              {filtered.length === 0 ? (
                <div className="px-3 py-5 text-center text-xs text-faint">没有匹配的选项</div>
              ) : (
                groupedSections.map((sec, sIdx) => (
                  <div key={sec.group ?? `__g${sIdx}`} className={sIdx > 0 ? 'mt-1 border-t border-line/60 pt-1' : ''}>
                    {sec.group && (
                      <div className="px-2.5 pb-1 pt-1 text-[10.5px] font-semibold uppercase tracking-wide text-faint">
                        {sec.group}
                      </div>
                    )}
                    {sec.items.map(({ opt, flatIndex }) => {
                      const isSelected = opt.value === value;
                      const isHighlighted = flatIndex === activeIndex;
                      return (
                        <button
                          key={`${opt.value}-${flatIndex}`}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          disabled={opt.disabled}
                          data-opt-idx={flatIndex}
                          data-opt-value={opt.value}
                          onMouseEnter={() => {
                            if (!opt.disabled) setActiveIndex(flatIndex);
                          }}
                          onClick={() => commitOption(opt)}
                          className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition-colors ${
                            opt.disabled
                              ? 'cursor-not-allowed opacity-45'
                              : isHighlighted
                                ? 'bg-hover text-ink'
                                : isSelected
                                  ? 'bg-active/60 text-ink'
                                  : 'text-ink/90 hover:bg-hover'
                          }`}
                        >
                          {opt.dot && (
                            <span
                              className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${
                                opt.dot === 'online' ? 'bg-emerald-500' : 'bg-zinc-400'
                              }`}
                            />
                          )}
                          <div className="min-w-0 flex-1">
                            <div className={`truncate ${isSelected ? 'font-medium' : ''}`}>{opt.label}</div>
                            {opt.hint && opt.hint !== opt.label && (
                              <div className="truncate font-mono text-[10.5px] text-faint">{opt.hint}</div>
                            )}
                          </div>
                          {isSelected && <Icon name="check" size={13} className="shrink-0 text-accent" />}
                        </button>
                      );
                    })}
                  </div>
                ))
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
