import { useEffect, useRef, useState, type KeyboardEvent } from 'react';

/**
 * A pick from a list, in the app's own look (the owner, 2026-11-27): a quiet field with its choice and a chevron;
 * opened, its choices in a list of the theme's colours (never the system's grey menu), the current one ticked. Up and
 * Down move, Enter picks, Escape or a click anywhere else closes it. The list sits on the window, so nothing it is
 * inside cuts it off, and opens upwards when there is no room below.
 */
export interface SelectOption {
  value: string;
  label: string;
  /** A word or two under it, smaller. */
  hint?: string;
}
export function Select({ value, options, onChange, label, disabled, id, className, title }: { value: string; options: SelectOption[]; onChange(value: string): void; label?: string; disabled?: boolean; id?: string; className?: string; title?: string }) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [at, setAt] = useState<{ left: number; top?: number; bottom?: number; minWidth: number } | null>(null);
  const box = useRef<HTMLSpanElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const current = options.find((option) => option.value === value);
  useEffect(() => {
    if (!open) {
      return;
    }
    const away = (event: PointerEvent) => (box.current?.contains(event.target as Node) || list.current?.contains(event.target as Node) ? undefined : setOpen(false));
    // (the page moving under it would leave it floating where the field was)
    const moved = (event: Event) => (list.current?.contains(event.target as Node) ? undefined : setOpen(false));
    window.addEventListener('pointerdown', away, true);
    window.addEventListener('scroll', moved, true);
    window.addEventListener('resize', moved);
    return () => (window.removeEventListener('pointerdown', away, true), window.removeEventListener('scroll', moved, true), window.removeEventListener('resize', moved));
  }, [open]);
  useEffect(() => {
    if (open) {
      list.current?.querySelector<HTMLElement>(`[data-i="${active}"]`)?.scrollIntoView({ block: 'nearest' });
    }
  }, [open, active]);
  const show = () => {
    const edge = box.current?.getBoundingClientRect();
    if (!edge) {
      return;
    }
    const below = window.innerHeight - edge.bottom;
    const up = below < 260 && edge.top > below;
    setAt(up ? { left: edge.left, bottom: window.innerHeight - edge.top + 4, minWidth: edge.width } : { left: edge.left, top: edge.bottom + 4, minWidth: edge.width });
    setActive(Math.max(0, options.findIndex((option) => option.value === value)));
    setOpen(true);
  };
  const pick = (index: number) => {
    const option = options[index];
    setOpen(false);
    if (option && option.value !== value) {
      onChange(option.value);
    }
  };
  const onKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        return show();
      }
      setActive((was) => Math.min(options.length - 1, Math.max(0, was + (event.key === 'ArrowDown' ? 1 : -1))));
    } else if ((event.key === 'Enter' || event.key === ' ') && open) {
      event.preventDefault();
      pick(active);
    } else if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    } else if (event.key === 'Tab') {
      setOpen(false);
    }
  };
  return (
    <span className={`k-select${className ? ` ${className}` : ''}`} ref={box}>
      <button type="button" id={id} className="k-select-btn" aria-haspopup="listbox" aria-expanded={open} aria-label={label} title={title} disabled={disabled} onClick={() => (open ? setOpen(false) : show())} onKeyDown={onKey}>
        <span className="k-select-value">{current?.label ?? value}</span>
        <svg className="k-select-chev" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      </button>
      {/* (its choices are always there, hidden until it opens: what it offers can be read by anything that reads the page) */}
      {
        <ul className="k-select-list" role="listbox" aria-label={label} ref={list} hidden={!open || !at} style={open && at ? { left: at.left, top: at.top, bottom: at.bottom, minWidth: at.minWidth } : undefined}>
          {options.map((option, index) => (
            <li
              key={option.value}
              data-i={index}
              role="option"
              aria-selected={option.value === value}
              className={`k-select-item${index === active ? ' k-select-active' : ''}`}
              onMouseEnter={() => setActive(index)}
              onMouseDown={(event) => (event.preventDefault(), pick(index))}
            >
              <span className="k-select-tick" aria-hidden="true">
                {option.value === value ? '✓' : ''}
              </span>
              <span>
                {option.label}
                {option.hint ? <small>{option.hint}</small> : null}
              </span>
            </li>
          ))}
        </ul>
      }
    </span>
  );
}
