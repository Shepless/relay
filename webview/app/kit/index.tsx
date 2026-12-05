import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

/**
 * Relay's kit: the one set of pieces every screen is built from. Each has one look, set in kit.css from one set
 * of sizes and colours. A screen that needs a box, a row, a badge, a tab, a field or a heading takes it from
 * here; it does not style its own. The gallery (Gallery.tsx) shows every piece in every state.
 */
export { Panel, Chevron, usePanels, useHolding } from './Panel';
export { Button, IconButton } from './Button';
export { ConfirmDialog, AskDialog, PickDialog, Notices, NOTICE_MS } from './Dialog';
export { Changes, notesText, noteKey } from './Changes';
export { SlideOver } from './SlideOver';
export { ListDetail, ListDetailRow, type ListDetailProps } from './ListDetail';
export { KindMark, KIND_MARKS, type MarkKind } from './Kind';
export { ChatCard, NowLine, openDetail, type CardRow, type DetailRoutes, type DetailTarget } from './Detail';
export { StepGroups, StepGroup, GoHead } from './Timeline';
export { RelayNote, coded } from './Note';
export { said, StepMark, StepRows, StepRow, StepSub, StepClock, FoundList, FoundRow, Segmented, DidNote } from './Steps';
export { MemoryMeter, MemoryRing, memoryPercent } from './Memory';
import { Button, IconButton } from './Button';
import { CHECK_WORD, type CheckSize } from '../../../src/shared/contracts/slices';

/** How something stands. The same few everywhere: it needs the owner, is being worked on, is done, went wrong, or none of these. */
export type Tone = 'needs' | 'work' | 'done' | 'bad' | 'quiet' | 'accent';

/** How something stands, as one coloured word. The only badge there is. */
export function Chip({ tone = 'quiet', spin, big, children }: { tone?: Tone; /** Work is under way: a spinner before the word. */ spin?: boolean; /** At the top of a page. */ big?: boolean; children: ReactNode }) {
  return (
    <span className={`k-chip${tone === 'quiet' ? '' : ` k-chip-${tone}`}${big ? ' k-chip-lg' : ''}`}>
      {spin ? <Spinner /> : null}
      {children}
    </span>
  );
}

/** What each size of check is, said on the badge's hover. */
const CHECK_MEANS: Record<CheckSize, string> = {
  small: 'one quick look at its evidence, by one reviewer',
  normal: 'its reviewers read the change',
  ui: 'its reviewers read the change, and UIDesigner looks at the screens',
  risky: 'every reviewer its path rules name, and a second opinion, thinking hard',
};

/**
 * How big a slice's check is (`riskOf`, given as the slice's `checkSize`): its own badge, outlined and never in a
 * state's colour, with a bar for each step up. The same on the Board's cards, the Roadmap's boxes and the slice's page.
 */
export function CheckBadge({ size }: { size: CheckSize }) {
  const steps = (Object.keys(CHECK_WORD) as CheckSize[]).indexOf(size) + 1;
  return (
    <span className={`k-check k-check-${size}`} title={`${CHECK_WORD[size]} check: ${CHECK_MEANS[size]}`}>
      <span className="k-check-bars" aria-hidden="true">
        {[1, 2, 3, 4].map((n) => (
          <i key={n} className={n <= steps ? 'on' : undefined} />
        ))}
      </span>
      {CHECK_WORD[size]} check
    </span>
  );
}

/** How something stands, as a small round sign: beside a panel's title, in a legend. */
export function Mark({ of }: { of: 'needs' | 'work' | 'done' | 'bad' | 'next' }) {
  return <span className={`k-mark k-mark-${of}`} aria-hidden="true" />;
}

/** Work under way. */
export function Spinner({ label }: { label?: string }) {
  return <span className="k-spin" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : 'true'} />;
}

/** The square that names a thing: a slice's number, an agent's initial (round), a milestone's letters (big). */
export function Tile({ tone, round, big, children }: { tone?: 'done' | 'bad' | 'needs'; round?: boolean; big?: boolean; children: ReactNode }) {
  return <span className={`k-tile${tone ? ` k-tile-${tone}` : ''}${round ? ' k-tile-round' : ''}${big ? ' k-tile-big' : ''}`}>{children}</span>;
}

/** One thing set apart: plain, waiting on the owner, or a problem. `tight` in the left column. */
export function Box({ tone = 'plain', tight, title, children }: { tone?: 'plain' | 'needs' | 'bad'; tight?: boolean; title?: string; children?: ReactNode }) {
  return (
    <section className={`k-box${tone === 'plain' ? '' : ` k-box-${tone}`}${tight ? ' k-box-tight' : ''}`}>
      {title ? <h3>{title}</h3> : null}
      {children}
    </section>
  );
}

/** One thing in a list: what names it, its name, when, a line under it (how it stands, what there is to add), and at most one button. */
export function Row({ lead, title, when, sub, end, current, onClick }: { lead?: ReactNode; title: ReactNode; when?: string; sub?: ReactNode; /** One button, at its right. */ end?: ReactNode; current?: boolean; onClick?(): void }) {
  const inside = (
    <>
      {lead ?? <span />}
      <span className="k-row-title">{title}</span>
      {end ? <span className="k-row-end">{end}</span> : <span className="k-row-when">{when ?? ''}</span>}
      {sub ? <span className="k-row-sub">{sub}</span> : null}
    </>
  );
  // (with a button of its own at its right, it cannot itself be a button)
  return onClick && !end ? (
    <button type="button" className="k-row" aria-current={current ? 'true' : undefined} onClick={onClick}>
      {inside}
    </button>
  ) : (
    <div className="k-row" aria-current={current ? 'true' : undefined}>
      {inside}
    </div>
  );
}

/** The views of one thing. */
export function Tabs<T extends string>({ tabs, value, onChange, label }: { tabs: { id: T; label: string; n?: number }[]; value: T; onChange(id: T): void; label?: string }) {
  return (
    <div className="k-tabs" role="tablist" aria-label={label}>
      {tabs.map((tab) => (
        <button type="button" key={tab.id} role="tab" className="k-tab" aria-selected={tab.id === value} onClick={() => onChange(tab.id)}>
          {tab.label}
          {tab.n !== undefined ? <span className="k-tab-n">{tab.n}</span> : null}
        </button>
      ))}
    </div>
  );
}

/** The quiet heading over a run of things, with anything that belongs at its right (a count that matters, a link). */
export function Label({ children, end }: { children: ReactNode; end?: ReactNode }) {
  return (
    <div className="k-label">
      <span>{children}</span>
      {end ? <span>{end}</span> : null}
    </div>
  );
}

/** A setting or a choice, with its name and a line of help. `inline` puts its name beside it. */
export function Field({ name, help, inline, children }: { name: string; help?: string; inline?: boolean; children: ReactNode }) {
  return (
    <label className={`k-field${inline ? ' k-field-inline' : ''}`}>
      <span className="k-field-name">{name}</span>
      {children}
      {help ? <span className="k-field-help">{help}</span> : null}
    </label>
  );
}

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

/** On or off, for a setting: a switch, never a pair of choices (the approved design). */
export function Switch({ on, onChange, label }: { on: boolean; onChange(on: boolean): void; label: string }) {
  return <button type="button" role="switch" className="k-switch" aria-checked={on} aria-label={label} title={label} onClick={() => onChange(!on)} />;
}

/**
 * Settings, as the approved design draws them: one bordered group, each setting a row with its name and a line of
 * help on the left and its one control on the right (a Switch, a Select, a button). Each setting is its own row,
 * so different settings never run together as one list.
 */
export function Settings({ children }: { children: ReactNode }) {
  return <div className="k-settings">{children}</div>;
}
export function Setting({ name, help, children }: { name: string; help?: string; children: ReactNode }) {
  return (
    <div className="k-setting">
      <div className="k-setting-says">
        <b>{name}</b>
        {help ? <span>{help}</span> : null}
      </div>
      {children}
    </div>
  );
}

/** A line of text to type. */
export function TextInput({ value, onChange, placeholder, label }: { value: string; onChange(value: string): void; placeholder?: string; label?: string }) {
  return <input className="k-input" type="text" value={value} placeholder={placeholder} aria-label={label} onChange={(event) => onChange(event.target.value)} />;
}

/** One of a few choices, each with what it means. */
export function Choices<T extends string>({ value, options, onChange, label }: { value: T; options: { value: T; title: string; means: string }[]; onChange(value: T): void; label: string }) {
  return (
    <div className="k-stack" role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <button type="button" key={option.value} role="radio" className="k-choice" aria-checked={option.value === value} onClick={() => onChange(option.value)}>
          <span className="k-choice-dot" aria-hidden="true" />
          <b>{option.title}</b>
          <span>{option.means}</span>
        </button>
      ))}
    </div>
  );
}

/** Detail kept out of the way inside a page: what it is, a few words on it, and the detail when opened. */
export function Fold({ title, hint, open, children }: { title: string; hint?: string; open?: boolean; children: ReactNode }) {
  return (
    <details className="k-fold" open={open}>
      <summary>
        <b>{title}</b>
        {hint ? <span>{hint}</span> : null}
      </summary>
      {children}
    </details>
  );
}

/** There is nothing here, said in a line. */
export function Empty({ children }: { children: ReactNode }) {
  return <p className="k-empty">{children}</p>;
}

/** Small print under something. */
export function Hint({ children }: { children: ReactNode }) {
  return <p className="k-hint">{children}</p>;
}

/** Things with the same few facts each. A column of numbers is set to the right (`num`). */
export function Table({ columns, rows }: { columns: { title: string; num?: boolean }[]; rows: { key: string; cells: ReactNode[] }[] }) {
  return (
    <div className="k-table-wrap">
      <table className="k-table">
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column.title} className={column.num ? 'k-num' : undefined}>
                {column.title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key}>
              {row.cells.map((cell, index) => (
                <td key={index} className={columns[index]?.num ? 'k-num' : undefined}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A name and its value, down a page. */
export function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="k-facts">
      {rows.map(([name, value]) => (
        <div key={name} style={{ display: 'contents' }}>
          <dt>{name}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Spatial Focus key-value list (`k-kv`). */
export function KeyValue({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="k-kv">
      {rows.map(([name, value]) => (
        <div key={name} style={{ display: 'contents' }}>
          <dt>{name}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Filter chip (`k-fchip`) for Roadmap/Board/Log toolbars. */
export function FilterChip({ active, count, onClick, children }: { active?: boolean; count?: number; onClick(): void; children: ReactNode }) {
  return (
    <button type="button" className="k-fchip" aria-pressed={!!active} onClick={onClick}>
      <span>{children}</span>
      {count !== undefined ? <span className="k-fchip-n">{count}</span> : null}
    </button>
  );
}

/** Disclosure trigger (`k-disc`) that reveals secondary details on demand. */
export function Disclosure({ open: controlledOpen, defaultOpen = false, onToggle, label, openLabel, children }: { open?: boolean; defaultOpen?: boolean; onToggle?(next: boolean): void; label: string; openLabel?: string; children?: ReactNode }) {
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : internalOpen;
  const toggle = () => {
    const next = !open;
    if (!isControlled) {
      setInternalOpen(next);
    }
    onToggle?.(next);
  };
  return (
    <>
      <button type="button" className="k-disc" aria-expanded={open} onClick={toggle}>
        <svg className="k-disc-ic" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <span>{open && openLabel ? openLabel : label}</span>
      </button>
      {open ? children : null}
    </>
  );
}

/** Spatial Focus segmented control (`k-seg`). */
export function SegControl<T extends string>({ label, value, options, onChange, full }: { label: string; value: T; options: { value: T; label: string }[]; onChange(value: T): void; full?: boolean }) {
  return (
    <span className={`k-seg${full ? ' k-seg-full' : ''}`} role="group" aria-label={label}>
      {options.map((option) => (
        <button key={option.value} type="button" aria-pressed={option.value === value} onClick={() => onChange(option.value)}>
          {option.label}
        </button>
      ))}
    </span>
  );
}

/**
 * The bar at the top of a pane. All three panes have the same one: the same height and surface, the name on the
 * left, what can be done on the right, and it stays put while what is under it scrolls. This is the left and the
 * right pane's (the list's name with its one "new" button; what the context pane shows). The middle pane's is
 * `PageBar`, filled by the page that is open.
 */
export function PaneBar({ title, action }: { title: string; action?: ReactNode }) {
  return (
    <header className="k-pagebar">
      <h2>{title}</h2>
      {action}
    </header>
  );
}

/** The heading of a list in the left column, with its one button: the left pane's bar. */
export const ListHead = PaneBar;

/** Something a page can do, for its bar. */
export interface BarAction {
  label: string;
  /** What it does. A promise given back shows the button as working until it settles. */
  run(): unknown;
  /** The one main thing: filled, and last. */
  primary?: boolean;
  /** It cannot be undone. Never beside the main button: under More, unless it is all there is. */
  danger?: boolean;
  /** Rare: under More, however much room there is. */
  rare?: boolean;
  icon?: string;
  title?: string;
  disabled?: boolean;
}

/**
 * How a page's actions are split between buttons and More. At most two have words, the main one last; what is
 * rare or cannot be undone is under More. More is never the only thing in a bar, and never holds one harmless
 * thing while there is room for it as a button.
 */
export function splitActions(actions: (BarAction | false | null | undefined)[]): { shown: BarAction[]; more: BarAction[] } {
  const all = actions.filter((action): action is BarAction => !!action);
  const plain = all.filter((action) => !action.rare && !action.danger);
  const main = plain.filter((action) => action.primary).slice(0, 1);
  const rest = plain.filter((action) => !main.includes(action));
  // (the main thing last; one other before it, or two others when there is no main thing)
  const shown = [...rest.slice(0, 2 - main.length), ...main];
  const more = all.filter((action) => !shown.includes(action));
  // More is never the only thing in a bar: with nothing else shown, the first thing that can be undone is a button
  // (or the one thing there is, whatever it is)
  if (!shown.length && more.length) {
    const first = more.find((action) => !action.danger) ?? (more.length === 1 ? more[0] : undefined);
    return first ? { shown: [first], more: more.filter((action) => action !== first) } : { shown, more };
  }
  // One thing left over and room for it: a button, unless it cannot be undone (that is never beside another button)
  return more.length === 1 && shown.length < 2 && !more[0].danger ? { shown: [more[0], ...shown], more: [] } : { shown, more };
}

/** A page's actions, laid out for its bar by the one rule (see `splitActions`). */
export function BarActions({ actions }: { actions: (BarAction | false | null | undefined)[] }) {
  const { shown, more } = splitActions(actions);
  return (
    <>
      <Menu items={more.map((action) => ({ label: action.label, danger: action.danger, title: action.title, disabled: action.disabled, run: action.run }))} />
      {shown.map((action) => (
        <Button key={action.label} variant={action.primary ? 'primary' : action.danger ? 'danger' : 'secondary'} icon={action.icon} title={action.title} disabled={action.disabled} onClick={action.run}>
          {action.label}
        </Button>
      ))}
    </>
  );
}

/** How far something is: a bar, with what it counts for anything that reads the page aloud. */
export function Bar({ value, of, tone, says }: { value: number; of: number; tone?: 'bad' | 'needs'; says: string }) {
  return (
    <span className={`k-bar${tone ? ` k-bar-${tone}` : ''}`} role="img" aria-label={says} title={says}>
      <i style={{ width: `${of ? Math.min(100, Math.round((value / of) * 100)) : 0}%` }} />
    </span>
  );
}

/** Things side by side. */
export function Line({ children }: { children: ReactNode }) {
  return <div className="k-line">{children}</div>;
}

/** Things one under another. */
export function Stack({ children }: { children: ReactNode }) {
  return <div className="k-stack">{children}</div>;
}

/** A short thing a machine wrote: a commit, a branch, a command. */
export function Code({ children }: { children: ReactNode }) {
  return <code className="k-code">{children}</code>;
}

/** Lines added and taken away. Always green and red; a side with none is faint. */
export function Delta({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="k-delta" role="img" aria-label={`${added} lines added, ${removed} removed`}>
      <span className={`k-delta-add${added ? '' : ' k-delta-none'}`}>+{added}</span>
      <span className={`k-delta-del${removed ? '' : ' k-delta-none'}`}>−{removed}</span>
    </span>
  );
}

/**
 * One changed file: its name, what changed, and its folder quietly under it. A path is never wrapped over
 * several lines. A file that was moved says where from; one added or deleted says so by its icon (and a deleted
 * one is struck through); a file whose lines cannot be counted (a picture) says "binary". `end` is buttons of its
 * own beside it (Keep, Undo), outside what a click on the row opens.
 */
export function FileRow({ path, added, removed, from, status, onClick, title, end, oneLine }: { path: string; added: number | null; removed: number | null; /** Where it was, when it was moved or renamed. */ from?: string; status?: 'added' | 'deleted' | 'modified'; onClick?(): void; title?: string; end?: ReactNode; /** One line: its whole path, then its lines (a summary of files whose full list is elsewhere). */ oneLine?: boolean }) {
  const cut = path.lastIndexOf('/');
  const binary = added === null || removed === null;
  const icon = from ? 'arrow-right' : status === 'deleted' || (!status && !binary && removed && !added) ? 'trash' : status === 'added' || (!status && !binary && !removed && added) ? 'file-add' : 'file';
  const inside = (
    <>
      <span className={`codicon codicon-${icon}`} aria-hidden="true" />
      <span className={`k-file-name${status === 'deleted' ? ' k-file-gone' : ''}`} title={path}>
        {oneLine && cut > 0 ? <span className="k-file-in">{path.slice(0, cut + 1)}</span> : null}
        {path.slice(cut + 1)}
      </span>
      {binary ? <span className="k-delta k-delta-none">binary</span> : <Delta added={added} removed={removed} />}
      {oneLine ? null : <span className="k-file-dir">{from ? `moved from ${from}` : cut > 0 ? path.slice(0, cut) : 'in the project folder'}</span>}
    </>
  );
  const row = onClick ? (
    <button type="button" className={`k-file${oneLine ? ' k-file-one' : ''}`} title={title} onClick={onClick}>
      {inside}
    </button>
  ) : (
    <div className={`k-file${oneLine ? ' k-file-one' : ''}`}>{inside}</div>
  );
  return end ? (
    <div className="k-file-with">
      {row}
      <span className="k-file-end">{end}</span>
    </div>
  ) : (
    row
  );
}

/**
 * The top of whatever is open in the middle, the same on every page, and it stays put while the page scrolls.
 * It holds three things and no more: the way back (when there is one), the name on one line, and what can be
 * done, which changes with the page. At most two buttons have words, the main one last; anything else is under
 * More. How it stands, where it belongs and its tabs are not here: they open the page under it (see About).
 */
export function PageBar({ onBack, title, actions, onMore }: { onBack?(): void; title: string; /** At most two buttons, the main one last. */ actions?: ReactNode; /** What is rare or cannot be undone (Delete) is behind this. */ onMore?(): void }) {
  return (
    <header className="k-pagebar">
      {onBack ? <IconButton icon="arrow-left" label="Back" onClick={onBack} /> : null}
      <h1 title={title}>{title}</h1>
      {onMore ? <IconButton icon="ellipsis" label="More" onClick={onMore} /> : null}
      {actions}
    </header>
  );
}

/**
 * The first thing on a page, under its bar: how it stands and where it belongs on one quiet line, then what it
 * is for in a sentence. It scrolls away with the rest.
 */
export function About({ chip, where, heading, after, children }: { chip?: ReactNode; where?: ReactNode; /** The page's own name, large, under where it belongs (the approved design). */ heading?: string; /** Quiet links after how it stands, on the same line ("Follows 01 · …"). */ after?: ReactNode; children?: ReactNode }) {
  return (
    <div className="k-about">
      {chip || where ? (
        <div className="k-line">
          {/* (under a large name, where it belongs reads first and how it stands follows; else how it stands leads) */}
          {heading ? null : chip}
          {where ? <span className="k-hint">{where}</span> : null}
          {heading ? chip : null}
          {after}
        </div>
      ) : null}
      {heading ? <h1 className="k-heading">{heading}</h1> : null}
      {children ? <p className="k-lede">{children}</p> : null}
    </div>
  );
}

/**
 * More: what is rare or cannot be undone, behind one sign at the left of a page's buttons. Nothing when there is
 * nothing to put in it.
 */
export function Menu({ items, label = 'More' }: { items: ({ label: string; danger?: boolean; title?: string; disabled?: boolean; run(): void } | false | null | undefined)[]; label?: string }) {
  const [open, setOpen] = useState(false);
  const list = items.filter((item): item is { label: string; danger?: boolean; title?: string; disabled?: boolean; run(): void } => !!item);
  if (!list.length) {
    return null;
  }
  return (
    <span className="k-menu" onBlur={(event) => (event.currentTarget.contains(event.relatedTarget as Node | null) ? undefined : setOpen(false))}>
      <IconButton icon="ellipsis" label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} />
      {/* (always there, shown when opened: what it holds can be found by anything that reads the page) */}
      {
        <span className="k-menu-list" role="menu" hidden={!open}>
          {list.map((item) => (
            <button
              type="button"
              key={item.label}
              role="menuitem"
              className={`k-menu-item${item.danger ? ' k-menu-danger' : ''}`}
              title={item.title}
              disabled={item.disabled}
              onClick={() => {
                if (item.disabled) {
                  return;
                }
                setOpen(false);
                item.run();
              }}
            >
              {item.label}
            </button>
          ))}
        </span>
      }
    </span>
  );
}
