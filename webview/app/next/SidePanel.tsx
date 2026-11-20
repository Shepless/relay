import { useEffect, useState, type ReactNode } from 'react';
import { Feedback, type Said } from '../feedback';
import { Icon } from '../ui';
import { Mark, type Status } from './status';

/** One thing to show in the side panel: a job, a slice, an agent, a file, a knowledge topic. */
export interface PanelSubject {
  /** What kind of thing it is, in words ("Slice · M1", "Agent", "Job"). */
  kind: string;
  title: string;
  status: Status;
  /** Its actions, the main one first (it is drawn as the primary button). */
  actions: { label: string; icon?: string; run(): void; danger?: boolean }[];
  /** What it is and what happened, in sections. */
  body: ReactNode;
  /** How the last action went. */
  said?: Said;
}

/** The side panel's state: what is open, and how to open and close it. */
export function usePanel(): { subject: PanelSubject | undefined; open(subject: PanelSubject): void; close(): void } {
  const [subject, setSubject] = useState<PanelSubject | undefined>();
  return { subject, open: setSubject, close: () => setSubject(undefined) };
}

/**
 * The one side panel, for every thing Relay shows: its kind and title with its status, its actions (the
 * main one first), then what it is and what happened. Slides over the screen it was opened from.
 */
export function SidePanel({ subject, onClose }: { subject: PanelSubject | undefined; onClose(): void }) {
  useEffect(() => {
    const escape = (event: KeyboardEvent) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [onClose]);
  return (
    <section className={`side-panel${subject ? ' open' : ''}`} aria-label="Details" aria-hidden={!subject}>
      {subject ? (
        <>
          <header className="sp-head">
            <Mark of={subject.status} />
            <div className="sp-titles">
              <div className="sp-kind">{subject.kind}</div>
              <h3>{subject.title}</h3>
            </div>
            <button type="button" className="icon-btn sp-close" aria-label="Close this panel" title="Close this panel (Esc)" onClick={onClose}>
              <Icon name="close" />
            </button>
          </header>
          {subject.actions.length ? (
            <div className="sp-actions">
              {subject.actions.map((action, index) => (
                <button type="button" key={action.label} className={`btn sm${index === 0 && !action.danger ? ' primary' : ''}${action.danger ? ' danger' : ''}`} onClick={action.run}>
                  {action.icon ? <Icon name={action.icon} /> : null} {action.label}
                </button>
              ))}
            </div>
          ) : null}
          <Feedback said={subject.said} />
          <div className="sp-body">{subject.body}</div>
        </>
      ) : null}
    </section>
  );
}

/** A section of the side panel's body. */
export function PanelSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="sp-section">
      <h5>{title}</h5>
      {children}
    </section>
  );
}

/** What happened, in order: a line each, with its mark and time. */
export function Timeline({ entries }: { entries: { status: Status; text: ReactNode; when?: string }[] }) {
  return (
    <ol className="timeline-next">
      {entries.map((entry, index) => (
        <li key={index}>
          <Mark of={entry.status} />
          <span className="tln-text">{entry.text}</span>
          {entry.when ? <span className="tln-when">{entry.when}</span> : null}
        </li>
      ))}
    </ol>
  );
}
