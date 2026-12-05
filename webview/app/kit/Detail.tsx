import { useState, type ReactNode } from 'react';
import type { SliceNow } from '../../../src/shared/contracts/slices';
import { nowLine } from '../../../src/shared/core';

/**
 * What can be opened to see its detail. A file is looked at in the Viewer; everything else in the one side drawer
 * (`SlideOver`), the one place its detail lives (the owner, 2026-11-30: never a modal or a popup for it).
 */
export type DetailTarget =
  | { kind: 'slice'; specPath: string; tab?: 'steps' | 'overview' | 'evidence' | 'changes' | 'git' | 'knowledge' | 'usage' }
  | { kind: 'milestone'; id: string }
  | { kind: 'job'; runId: string }
  | { kind: 'topic'; name: string }
  | { kind: 'file'; path: string; cwd?: string; line?: number; sessionId?: string };

/** Where detail can go: the drawer, or (a file) the Viewer. */
export interface DetailRoutes {
  drawer(target: Exclude<DetailTarget, { kind: 'file' }>): void;
  viewer(target: Extract<DetailTarget, { kind: 'file' }>): void;
}

/**
 * The one rule for opening the detail of anything: a file goes to the Viewer, everything else to the drawer. Screens
 * call this (through what their host hands them), never a dialog of their own.
 */
export function openDetail(target: DetailTarget, routes: DetailRoutes): void {
  if (target.kind === 'file') {
    routes.viewer(target);
  } else {
    routes.drawer(target);
  }
}

/** One row under a card's fold: a single line, cut with "…"; its own click shows the whole of it. */
export interface CardRow {
  key: string;
  text: ReactNode;
  /** How it stands, at its end (a word in a colour), when it has one. */
  word?: string;
  tone?: 'done' | 'work' | 'needs' | 'bad' | 'quiet';
}

/**
 * A large thing linked from a chat (a slice, a milestone, a release, a run), as the chat shows it: compact by default,
 * the same for every kind (the owner, 2026-11-30). What it shows folded is decided here and nowhere else:
 *
 * - one header line: its status word, where it belongs, and its title, cut with "…" (a click opens its detail in the
 *   drawer: everything else about it is there, so nothing here is said twice);
 * - its live strip of steps, on the same line when there is room, else on the next;
 * - where it is now, in one line of a fixed height under them (`now`, a `NowLine`), when it has one;
 * - one quiet line for the rest (`fold.label`, "4 checks · not built yet ›"), unfolded in place: a line per row, and
 *   anything else it holds (`fold.more`).
 */
export function ChatCard(props: ChatCardProps) {
  const [open, setOpen] = useState(props.fold?.open ?? false);
  const [whole, setWhole] = useState<ReadonlySet<string>>(new Set());
  return <ChatCardView {...props} open={open} whole={whole} onFold={setOpen} onRow={(key) => setWhole((was) => rowToggled(was, key))} />;
}

export interface ChatCardProps {
  label: string;
  chip: ReactNode;
  where: ReactNode;
  title: string;
  strip?: ReactNode;
  /** Where it is now, in one line under its strip (`NowLine`). */
  now?: ReactNode;
  fold?: { label: string; rows: CardRow[]; more?: ReactNode; open?: boolean };
  onOpen(): void;
}

/**
 * Where a slice is now, in one line of a fixed height that never wraps (docs/design/mockups/slice-timeline.html):
 * "Now:", the step and what is happening in it, and how long that part has been going. Too long, the words are cut
 * with "…" before the time, never the time. Once merged: "Merged" and how long it took. Its words are `nowSaid`'s
 * (the engine's one rule) and `nowLine`'s; its hover is the whole of it, with whole paths. The slice's card in a chat,
 * its drawer and its page show it; Home's Working row says the same words.
 */
export function NowLine({ now, at, boxed }: { now: SliceNow; at: number; /** On its own in a box: a merged slice's page, where its strip was. */ boxed?: boolean }) {
  const line = nowLine(now, at);
  return (
    <div className={`k-now${now.done ? ' k-now-done' : now.bad ? ' k-now-bad' : ''}${boxed ? ' k-now-total' : ''}`} title={line.title}>
      <b>{line.head}</b>
      <span className="k-now-t">{line.text}</span>
      {line.time ? <span className="k-now-time">{line.time}</span> : null}
    </div>
  );
}

/** A row shown whole, or back on one line. */
export const rowToggled = (whole: ReadonlySet<string>, key: string): ReadonlySet<string> => (whole.has(key) ? new Set([...whole].filter((one) => one !== key)) : new Set([...whole, key]));

/** `ChatCard` as drawn, from whether it is unfolded and which rows are shown whole. */
export function ChatCardView({ label, chip, where, title, strip, now, fold, onOpen, open, whole, onFold, onRow }: ChatCardProps & { open: boolean; whole: ReadonlySet<string>; onFold(open: boolean): void; onRow(key: string): void }) {
  return (
    <section className="k-ccard" aria-label={label}>
      <div className="k-ccard-top">
        <button type="button" className="k-ccard-head" title={`Open ${title}`} onClick={onOpen}>
          {chip}
          <span className="k-ccard-where">{where}</span>
          <b className="k-ccard-title">{title}</b>
        </button>
        {strip ? <div className="k-ccard-strip">{strip}</div> : null}
      </div>
      {now}
      {fold ? (
        <>
          <button type="button" className="k-ccard-fold" aria-expanded={open} onClick={() => onFold(!open)}>
            <span>{fold.label}</span>
            <span className="k-ccard-chev" aria-hidden="true">
              ›
            </span>
          </button>
          {open ? (
            <div className="k-ccard-body">
              {fold.rows.length ? (
                <ul className="k-ccard-rows">
                  {fold.rows.map((row) => (
                    <li key={row.key} className={`k-ccard-row${whole.has(row.key) ? ' k-ccard-row-whole' : ''}`}>
                      <button type="button" aria-expanded={whole.has(row.key)} title={whole.has(row.key) ? 'Show it on one line' : 'Show all of it'} onClick={() => onRow(row.key)}>
                        <i className={`k-ccard-dot${row.tone ? ` k-ccard-${row.tone}` : ''}`} aria-hidden="true" />
                        <span className="k-ccard-text">{row.text}</span>
                        {row.word ? <span className={`k-ccard-word${row.tone ? ` k-ccard-${row.tone}` : ''}`}>{row.word}</span> : null}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
              {fold.more}
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
