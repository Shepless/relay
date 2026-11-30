import type { ReactNode } from 'react';

/**
 * A slice's timeline by its steps (docs/design/mockups/slice-timeline.html, the drawer's Steps tab): one box, a group
 * for each step. A group's head is one line, its name (with "·2" when the step it is in has gone round more than
 * once), the step in a few words and when it began; a click folds or unfolds it. What the groups hold is the
 * Activity's own lines (`k-tl`), under a head for each go at the step (`GoHead`).
 */
export function StepGroups({ children }: { children: ReactNode }) {
  return (
    <div className="k-steps" role="list" aria-label="Its steps">
      {children}
    </div>
  );
}

export function StepGroup({ id, name, count, sum, when, now, open, onToggle, children }: { id?: string; name: string; /** Times it has gone round: shown on the step it is in, from 2. */ count: number; sum: string; when: string; /** The step it is in now. */ now: boolean; open: boolean; onToggle(): void; children: ReactNode }) {
  return (
    <section className={`k-sg${now ? ' k-sg-now' : ''}`} role="listitem" id={id}>
      <button type="button" className="k-sg-head" aria-expanded={open} onClick={onToggle}>
        {now ? <span className="k-spin rl-dot" aria-hidden="true" /> : <span className="rl-dot rl-dot-done" aria-hidden="true" />}
        <span className="k-sg-name">
          {name}
          {now && count > 1 ? <span className="k-stepn"> ·{count}</span> : null}
        </span>
        {sum ? <span className="k-sg-sum">· {sum}</span> : null}
        <span className="k-sg-when">{when}</span>
        <svg className="k-sg-chev" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </button>
      {open ? <div className="k-sg-body">{children}</div> : null}
    </section>
  );
}

/** The head of one go at a step: "Try 2", then when, how long, and why ("16:37 · 11 min · sent back by Check, round 1"). */
export function GoHead({ head, more }: { head: string; more?: string }) {
  return (
    <div className="k-try">
      {head}
      {more ? <span>{more}</span> : null}
    </div>
  );
}
