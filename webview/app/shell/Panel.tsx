import { useEffect, useState, type ReactNode } from 'react';

/** The chevron of everything that opens and closes: always on the left, pointing right when closed and down when open. */
export function Chevron({ open }: { open: boolean }) {
  return <span className={`codicon codicon-chevron-${open ? 'down' : 'right'} rl-chev`} aria-hidden="true" />;
}

/**
 * The one panel that opens and closes, wherever a list has groups: Home's "Needs you" and "Active", a milestone
 * on the Roadmap, the groups of agents. A bordered box whose header is its top edge and whose items are rows
 * inside it, so it is always clear what belongs to what.
 *
 * The header is the same everywhere: the chevron, a status mark, the title as a quiet heading, then anything that
 * says how far it is (a milestone's bar). It carries no count. Closed, it says in a few words what is inside.
 * The whole header opens and closes it, unless its title opens a page of its own (`onTitle`): then the chevron does.
 */
export function Panel({ title, mark, open, onToggle, hint, bar, onTitle, current, children }: { title: string; mark?: ReactNode; open: boolean; /** Left out, it is always open and has no chevron. */ onToggle?(): void; /** What is inside, in a few words, shown while it is closed. */ hint?: ReactNode; /** How far it is, after the title. */ bar?: ReactNode; /** The title opens a page of its own. */ onTitle?(): void; /** Its own page is the one open beside the list. */ current?: boolean; children?: ReactNode }) {
  const says = !open && hint ? <span className="rl-ph-hint">{hint}</span> : null;
  return (
    <section className={`rl-panel${current ? ' rl-panel-current' : ''}`} aria-label={title} data-open={open}>
      <div className="rl-ph">
        {onTitle || !onToggle ? (
          <>
            {onToggle ? (
              <button type="button" className="rl-ph-toggle" aria-expanded={open} aria-label={open ? `Close ${title}` : `Open ${title}`} title={open ? 'Hide what is in it' : 'Show what is in it'} onClick={onToggle}>
                <Chevron open={open} />
                {mark}
              </button>
            ) : (
              mark
            )}
            {onTitle ? (
              <button type="button" className="rl-ph-title rl-ph-link" aria-current={current ? 'true' : undefined} title={`Open ${title}`} onClick={onTitle}>
                {title}
              </button>
            ) : (
              <span className="rl-ph-title">{title}</span>
            )}
            {bar}
            {says}
          </>
        ) : (
          <button type="button" className="rl-ph-toggle rl-ph-whole" aria-expanded={open} title={open ? 'Hide what is in it' : 'Show what is in it'} onClick={onToggle}>
            <Chevron open={open} />
            {mark}
            <span className="rl-ph-title">{title}</span>
            {bar}
            {says}
          </button>
        )}
      </div>
      {open ? <div className="rl-pb">{children}</div> : null}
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
