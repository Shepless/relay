import type { ReactNode } from 'react';
import type { Said } from '../feedback';
import { Mark, type Status } from './status';

/** One thing shown as a page of its own: its kind, title, status, actions and sections (Git, Usage). */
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
