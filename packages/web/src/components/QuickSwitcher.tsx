import * as DialogPrimitive from '@radix-ui/react-dialog';
import { Fragment, useCallback, useEffect, useId, useState, type KeyboardEvent } from 'react';
import { navigate } from '../layouts/nav';
import type { TypedViewEntry } from '../transport/react';
import { cn } from '../ui/cn';
import { Separator } from '../ui/separator';
import { AttentionCount, Monogram } from './relay/Badge';
import { Skeleton } from './relay/Extras';
import { Icon } from './relay/Icon';
import { buildQuickSwitcherItems, filterQuickSwitcherItems, type QuickSwitcherSource } from './quick-switcher-items';
import { OwnerSurface } from './relay/OwnerSurface';

const OTHER_DIALOG = '[role="dialog"], [role="alertdialog"]';

/** Cmd/Ctrl+K toggles; it never opens over another dialog (this one is closed then, so it cannot match itself). */
function useToggleShortcut(open: boolean, setOpen: (open: boolean) => void): void {
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.repeat || event.defaultPrevented) return;
      if (event.key.toLowerCase() !== 'k' || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (!open && document.querySelector(OTHER_DIALOG) !== null) return;
      event.preventDefault();
      setOpen(!open);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, setOpen]);
}

/** The Cmd/Ctrl+K quick switcher: type to narrow, arrows to move, Enter to go. Navigation only; fed by views the app already follows. */
export function QuickSwitcher({ open, onOpenChange, offline, unreadProjects, ...source }: QuickSwitcherSource & {
  readonly open: boolean;
  readonly offline: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The projects view before the first successful read. */
  readonly unreadProjects: TypedViewEntry<'projects'> | null;
}) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const listId = useId();
  // Every open/close path (Esc, outside click, shortcut, pick) goes through here so a reopen starts fresh.
  const change = useCallback((next: boolean) => {
    onOpenChange(next);
    setQuery('');
    setIndex(0);
  }, [onOpenChange]);
  useToggleShortcut(open, change);
  const places = open ? buildQuickSwitcherItems(source) : [];
  const items = filterQuickSwitcherItems(offline ? places.filter(item => item.id !== 'update' && !item.id.startsWith('settings:')) : places, query);
  const active = Math.min(index, items.length - 1);
  const activeId = items[active] === undefined ? undefined : `${listId}:${items[active].id}`;
  useEffect(() => {
    if (open && activeId !== undefined) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, activeId]);
  const go = (href: string) => {
    change(false);
    navigate(href);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const last = items.length - 1;
    const move = { ArrowDown: active >= last ? 0 : active + 1, ArrowUp: active <= 0 ? last : active - 1, Home: 0, End: last }[event.key];
    if (move !== undefined && last >= 0) {
      event.preventDefault();
      setIndex(move);
    } else if (event.key === 'Enter' && items[active] !== undefined) {
      event.preventDefault();
      go(items[active].href);
    }
  };
  return (
    <DialogPrimitive.Root open={open} onOpenChange={change}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="motion-fade fixed inset-0 z-50 bg-black/50" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          className="motion-fade fixed top-[15vh] left-1/2 z-50 flex max-h-[70vh] w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 flex-col overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-2xl outline-none"
        >
          <DialogPrimitive.Title className="sr-only">Quick switcher</DialogPrimitive.Title>
          <div className="flex items-center gap-2 px-3">
            <Icon name="search" className="text-muted-foreground" />
            <input
              role="combobox"
              aria-expanded
              aria-controls={listId}
              aria-activedescendant={activeId}
              aria-label="Go to"
              autoComplete="off"
              placeholder="Go to…"
              className="h-11 w-full bg-transparent text-base md:text-sm outline-none placeholder:text-muted-foreground"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setIndex(0);
              }}
              onKeyDown={onKeyDown}
            />
          </div>
          <Separator />
          <ProjectListFeedback view={unreadProjects} empty={source.projects.length === 0} />
          <div role="listbox" id={listId} aria-label="Places" className="min-h-0 overflow-y-auto p-1.5">
            {items.length === 0 && unreadProjects === null && <p role="status" className="px-2 py-6 text-center text-sm text-muted-foreground">No matching places</p>}
            {items.map((item, at) => (
              <Fragment key={item.id}>
                {item.group !== items[at - 1]?.group && <p className="px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground">{item.group}</p>}
                <div
                  role="option"
                  id={`${listId}:${item.id}`}
                  aria-selected={at === active}
                  className={cn('flex h-11 md:h-9 cursor-pointer items-center gap-2 rounded-md px-2 text-sm', at === active && 'bg-accent text-accent-foreground')}
                  onMouseMove={() => setIndex(at)}
                  onClick={() => go(item.href)}
                >
                  {item.project === undefined
                    ? <Icon name={item.icon} className="text-muted-foreground" />
                    : <Monogram name={item.label} iconUrl={item.project.iconUrl} />}
                  <span className="flex-1 truncate">{item.label}</span>
                  {item.attention && <AttentionCount attention={item.attention} />}
                </div>
              </Fragment>
            ))}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function ProjectListFeedback({ view, empty }: { readonly view: TypedViewEntry<'projects'> | null; readonly empty: boolean }) {
  const row = 'px-3 py-2 text-sm text-muted-foreground';
  if (view?.status === 'loading') {
    return <div role="status" className={row}><span className="sr-only">Loading projects…</span><Skeleton className="my-1 h-3 w-32" /></div>;
  }
  if (view?.status === 'error') return <OwnerSurface variant="inline" className="mx-3 my-2" prefix="Couldn’t load projects" failure={view.failure} />;
  return empty ? <p role="status" className={row}>No projects yet</p> : null;
}
