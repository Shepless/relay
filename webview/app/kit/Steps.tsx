import { Fragment, type ReactNode } from 'react';
import { Button } from './Button';

/**
 * The pieces of adding a project (the owner, 2026-11-30, docs/design/mockups/add-project.html): step rows, the list
 * of what Relay found, a two-way choice, and the note "What Relay did".
 *
 * The step rows (`StepRows`, `StepRow`, `StepSub`, `StepMark`, `StepClock`; classes `run-step…` in app.css) are THE
 * one way a thing done step by step is drawn: adding a project's look and check, and the Run page's start
 * (`StartStep` in webview/app/shell/Product.tsx, run-starting.html), which puts its services inside its step.
 */

/** A sentence as written: what is in `backticks` is code, what is in **stars** stands out. */
export function said(text: string): ReactNode {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/);
  return parts.length === 1
    ? text
    : parts.map((part, index) =>
        part.startsWith('`') && part.endsWith('`') && part.length > 1 ? (
          <code key={index} className="k-code">
            {part.slice(1, -1)}
          </code>
        ) : part.startsWith('**') && part.endsWith('**') && part.length > 3 ? (
          <b key={index}>{part.slice(2, -2)}</b>
        ) : (
          <Fragment key={index}>{part}</Fragment>
        ),
      );
}

/** How a step stands, as its mark: a tick, a cross, a spinner, or a ring still ahead. */
export function StepMark({ state }: { state: 'ahead' | 'now' | 'done' | 'bad' }) {
  return state === 'done' ? (
    <span className="run-ico run-ico-done">
      <span className="codicon codicon-check" aria-hidden="true" />
    </span>
  ) : state === 'bad' ? (
    <span className="run-ico run-ico-bad">
      <span className="codicon codicon-close" aria-hidden="true" />
    </span>
  ) : state === 'now' ? (
    <span className="run-ico">
      <span className="k-spin" aria-hidden="true" />
    </span>
  ) : (
    <span className="run-ico run-ico-ahead" />
  );
}

/** A list of steps, one row each. */
export function StepRows({ label, children }: { label: string; children: ReactNode }) {
  return (
    <ol className="run-steps" aria-label={label}>
      {children}
    </ol>
  );
}

/** One step: its mark, its name (with the command it runs), its own time, and under it what it did or its latest line. */
export function StepRow({ state, name, shown, time, children }: { state: 'ahead' | 'now' | 'done' | 'bad'; name: string; /** Its short command, beside its name (the Run page's `ProductStep.shown`). */ shown?: string | null; time: string; children?: ReactNode }) {
  return (
    <li className={`run-step run-step-${state}`}>
      <StepMark state={state} />
      <span className="run-step-name">
        {name}
        {shown ? <code className="k-code">{shown}</code> : null}
      </span>
      <span className="run-step-time">{time}</span>
      {children}
    </li>
  );
}

/** Under a step: what it did, the latest line of its output, and while it is under way, what it is doing. */
export function StepSub({ text, line, wait }: { text?: string | null; line?: string | null; wait?: string | null }) {
  return (
    <>
      {text || line ? (
        <div className="run-step-sub">
          {text ? said(text) : null}
          {line ? (
            <span className="run-line" title={line}>
              {line}
            </span>
          ) : null}
        </div>
      ) : null}
      {wait ? (
        <div className="run-step-sub">
          <span className="run-wait">
            <span className="k-spin" aria-hidden="true" />
            {wait}
          </span>
        </div>
      ) : null}
    </>
  );
}

/** The clock of a page under way, beside its name: "0:24 looking · reads only"; "0:12 last start took 0:40". */
export function StepClock({ time, more }: { time: string; more?: string }) {
  return (
    <span className="k-line">
      <span className="k-spin" aria-hidden="true" />
      <span className="run-clock">{time}</span>
      {more ? <span className="rl-muted">{more}</span> : null}
    </span>
  );
}

const WORD = { found: ['done', 'Found'], guessed: ['needs', 'Guessed'], needs: ['bad', 'Needs you'] } as const;

/** What Relay found, one row each. */
export function FoundList({ children }: { children: ReactNode }) {
  return (
    <ol className="add-list" aria-label="What Relay found">
      {children}
    </ol>
  );
}

/** One thing found: its word (Found, Guessed, Needs you), what it is in plain sentences, why it is a guess, and a control only where one is needed. */
export function FoundRow({ state, title, text, why, actions, more }: { state: 'found' | 'guessed' | 'needs'; title: string; text: string[]; why?: string | null; actions?: ReactNode; /** Under it, the width of the row: its edit. */ more?: ReactNode }) {
  return (
    <li className="add-item">
      <span className={`k-chip k-chip-${WORD[state][0]}`}>{WORD[state][1]}</span>
      <div className="add-what">
        <b>{title}</b>
        {text.map((paragraph, index) => (
          <p key={index}>{said(paragraph)}</p>
        ))}
        {why ? <p className="add-why">{said(why)}</p> : null}
      </div>
      <div className="add-do">{actions}</div>
      {more}
    </li>
  );
}

/** A choice of two, side by side ("Bring it in", "Leave it out"). */
export function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { value: T; label: string }[]; onChange(value: T): void }) {
  return (
    <span className="add-seg" role="group" aria-label={label}>
      {options.map((option) => (
        <button key={option.value} type="button" aria-pressed={option.value === value} onClick={() => onChange(option.value)}>
          {option.label}
        </button>
      ))}
    </span>
  );
}

/**
 * The note of what Relay did (adding a project, step 5): its head and when, each thing it did with a tick (or a
 * spinner while it is still under way), and the one next step with what it does. Once the button is pressed, it
 * gives way to what was chosen.
 */
export function DidNote({ head, when, lines, action, hint, chose, onAct }: { head: string; when: string; lines: { text: string; working: boolean }[]; action?: { id: string; label: string }; hint?: string; /** The button chosen, once it was. */ chose?: string; onAct?(id: string): void }) {
  return (
    <section className="add-did" aria-label={head}>
      <div className="add-did-head">
        <b>{head}</b>
        <span>{when}</span>
      </div>
      <ul>
        {lines.map((line, index) => (
          <li key={index}>
            <StepMark state={line.working ? 'now' : 'done'} />
            <span>{said(line.text)}</span>
          </li>
        ))}
      </ul>
      {chose ? (
        <div className="k-ev k-ev-done">
          <i aria-hidden="true" />
          <span>
            You chose <b>{chose}</b>.
          </span>
        </div>
      ) : action ? (
        <div className="add-did-do">
          <Button variant="primary" size="sm" title={hint || undefined} onClick={() => onAct?.(action.id)}>
            {action.label}
          </Button>
          {hint ? <span className="rl-muted">{hint}</span> : null}
        </div>
      ) : null}
    </section>
  );
}
