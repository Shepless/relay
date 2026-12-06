import { useState, type ReactNode } from 'react';
import { Button, IconButton } from './Button';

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
