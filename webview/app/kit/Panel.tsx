import { useEffect, useState, type ReactNode } from 'react';

/** The chevron of everything that opens and closes: always on the left, pointing right when closed and down when open. */
export function Chevron({ open }: { open: boolean }) {
  return <span className={`codicon codicon-chevron-${open ? 'down' : 'right'} k-chev`} aria-hidden="true" />;
}

/**
 * The one panel that opens and closes, wherever a list has groups: Home's "Needs you" and "Active", a milestone
 * on the Roadmap, the groups of agents. A bordered box whose header is its top edge and whose items are rows
 * inside it, so it is always clear what belongs to what.
 *
 * The header is the same everywhere: the chevron, a status mark, then the title. A group's title is a quiet
 * heading ("Needs you"); a thing's own name, which opens its page, reads as a name, two lines at most, with how
 * far it is on a line under it (a milestone's bar). It carries no count. Closed, it says in a few words what is inside.
 * The whole header opens and closes it, unless its title opens a page of its own (`onTitle`): then the chevron does.
 */
export function Panel({ title, mark, open, onToggle, hint, bar, onTitle, current, plain, children }: { /** A group in a list pane: no box, its rows straight on the base under a quiet heading, what is inside always said (the approved design). */ plain?: boolean; title: string; mark?: ReactNode; open: boolean; /** Left out, it is always open and has no chevron. */ onToggle?(): void; /** What is inside, in a few words, shown while it is closed. */ hint?: ReactNode; /** How far it is, after the title. */ bar?: ReactNode; /** The title opens a page of its own. */ onTitle?(): void; /** Its own page is the one open beside the list. */ current?: boolean; children?: ReactNode }) {
  const says = (!open || plain) && hint ? <span className="k-ph-hint">{hint}</span> : null;
  return (
    <section className={`k-panel${plain ? ' k-panel-plain' : ''}${current ? ' k-panel-current' : ''}`} aria-label={title} data-open={open}>
      <div className="k-ph">
        {onTitle || !onToggle ? (
          <>
            {onToggle ? (
              <button type="button" className="k-ph-toggle" aria-expanded={open} aria-label={open ? `Close ${title}` : `Open ${title}`} title={open ? 'Hide what is in it' : 'Show what is in it'} onClick={onToggle}>
                <Chevron open={open} />
                {mark}
              </button>
            ) : (
              mark
            )}
            {onTitle ? (
              // (a thing's own name, which may be long: read as a name, two lines at most, with how far it is under it)
              <div className="k-ph-main">
                <button type="button" className="k-ph-title k-ph-link k-ph-name" aria-current={current ? 'true' : undefined} title={`Open ${title}`} onClick={onTitle}>
                  {title}
                </button>
                {bar || says ? (
                  <div className="k-ph-meta">
                    {bar}
                    {says}
                  </div>
                ) : null}
              </div>
            ) : (
              <>
                <span className="k-ph-title">{title}</span>
                {bar}
                {says}
              </>
            )}
          </>
        ) : (
          <button type="button" className="k-ph-toggle k-ph-whole" aria-expanded={open} title={open ? 'Hide what is in it' : 'Show what is in it'} onClick={onToggle}>
            <Chevron open={open} />
            {mark}
            <span className="k-ph-title">{title}</span>
            {bar}
            {says}
          </button>
        )}
      </div>
      {open ? <div className="k-pb">{children}</div> : null}
    </section>
  );
}

const KEY = 'relay.panels.closed';

/**
 * Which panels are closed, by a name each has ("home:done", "agents:Idle"), remembered for the next time the list
 * is shown and, where the browser keeps it, the next time Relay is opened. `closedAtFirst` are those that start closed.
 */
export function usePanels(closedAtFirst: string[] = []): { closed: ReadonlySet<string>; toggle(id: string): void; open(id: string): void } {
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => {
    try {
      const kept = JSON.parse(localStorage.getItem(KEY) ?? 'null') as unknown;
      if (Array.isArray(kept)) {
        return new Set(kept.filter((id): id is string => typeof id === 'string'));
      }
    } catch {
      // (nothing kept, or it cannot be read here: the defaults)
    }
    return new Set(closedAtFirst);
  });
  useEffect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify([...closed]));
    } catch {
      // (not kept here: it still holds while Relay is open)
    }
  }, [closed]);
  return {
    closed,
    toggle: (id) => setClosed((current) => new Set(current.has(id) ? [...current].filter((other) => other !== id) : [...current, id])),
    open: (id) => setClosed((current) => (current.has(id) ? new Set([...current].filter((other) => other !== id)) : current)),
  };
}

/**
 * A closed panel that holds what is open beside the list is opened for it, so the thing can be seen where it
 * lives. It is not held open: closing it works, and it stays closed until something else in it is opened.
 * `selected` is what is open beside the list.
 */
export function useHolding(selected: string | undefined): { isOpen(id: string, closed: boolean, holds: boolean): boolean; toggle(id: string, closed: boolean, holds: boolean, flip: () => void): void } {
  // (the panel the owner closed over what it holds, and for which thing: opening something else forgets it)
  const [letGo, setLetGo] = useState<string | undefined>();
  const key = (id: string) => `${id}\n${selected ?? ''}`;
  const isOpen = (id: string, closed: boolean, holds: boolean) => !closed || (holds && letGo !== key(id));
  return {
    isOpen,
    toggle: (id, closed, holds, flip) => {
      if (isOpen(id, closed, holds)) {
        if (!closed) {
          flip();
        }
        if (holds) {
          setLetGo(key(id));
        }
      } else {
        flip();
        setLetGo(undefined);
      }
    },
  };
}
