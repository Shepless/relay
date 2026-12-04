import { useEffect, useState, type ReactNode } from 'react';
import type { Work } from '../../../src/shared/contracts/dashboard';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import { Button } from '../kit';
import { Markdown } from '../Markdown';
import type { InboxRow } from '../next/Needs';
import { NEED_KINDS, type NeedKind } from '../../../src/shared/needs';
import { hueOf, initialsOf } from '../projects';
import { ACTION_WORD, actionOf, agoOf, cellOf, linksOf, progressOf, tagOf, type ActionKind, type QuestionAsk, type SliceEntry } from './model';
import type { DeckAsk } from '../next/Needs';
import { QuestionCard, QuestionDrawer, type QuestionOf } from './Questions';
import { workingLine } from './Slices';

/** One thing the owner has to do: of which kind, about what, why, and the buttons that do it right there. */
export interface HomeAction {
  key: string;
  kind: ActionKind;
  /** Its pill's word, when the kind's own word would not say it ("Couldn't settle", "Suggestion"). */
  word?: string;
  /** Where it belongs, small: "M4 · 02", or the milestone. */
  where: string;
  title: string;
  why: string;
  /** A quiet one (Dismiss) is the kit's small quiet button, never the main one, and says on hover what it does. */
  buttons: { label: string; primary?: boolean; quiet?: boolean; title?: string; run(): void }[];
  /** More to read, folded under what it says: a release's notes, or the output of one that failed. */
  fold?: { title: string; text: string };
  open?(): void;
  /**
   * A question: a small card, the whole of it in the side drawer, answered there (`QuestionCard`, `QuestionDrawer`).
   * In place of `why` and `buttons`.
   */
  ask?: QuestionAsk;
  /** Several questions of one agent's, asked together: one card, one deck in the drawer, sent together. */
  deck?: DeckAsk;
}

/** The order the kinds are shown in: what is stuck first, then what has stopped, then what an agent waits on (`NEED_KINDS`). */
const ORDER: ActionKind[] = NEED_KINDS;

/**
 * Everything that needs the owner as one list of actions (the owner, 2026-11-27: "Actions required"), from the one
 * list of what needs them: each slice that waits for them (it failed, or its own job asks them something), then the
 * rest (work an earlier version left that could not be merged, a usage limit that stopped work, a chat's question).
 * The buttons are the ones its own page has.
 */
export function homeActions(
  entries: SliceEntry[],
  others: InboxRow[],
  act: { fix?(specPath: string): void; /** Takes the slice out of the roadmap, after asking once. */ drop?(specPath: string): void; retry(specPath: string): void; open(specPath: string): void; replan?(specPath: string): void; stop?(specPath: string): void; /** Its builder did not build it, on purpose: back to Planned. */ putBack?(specPath: string): void },
): HomeAction[] {
  const out: HomeAction[] = [];
  for (const entry of entries) {
    const kind = actionOf(entry);
    if (!kind) {
      continue;
    }
    const { slice } = entry;
    const base = { key: `slice:${slice.specPath}`, kind, where: `${tagOf(entry.milestone)} · ${entry.n}`, title: slice.title, open: () => act.open(slice.specPath) };
    const sides = slice.record?.failure?.owner === 'settle' ? (slice.record.failure.sides ?? []) : undefined;
    if (kind === 'question' && sides && !entry.question) {
      // (two rounds of checking could not settle it: what each side says, and the owner's choice of a new plan or stopping)
      const said = sides.map((side) => `${side.reviewer} still wants: ${sentence(side.wants)}${side.says ? ` ${side.builder} says: ${sentence(side.says)}` : ''}`).join(' ');
      out.push({ ...base, word: 'Couldn’t settle', why: `Two rounds of checking weren’t enough.${said ? ` ${said}` : ''}`, buttons: [{ label: 'Let Lead re-plan the slice', primary: true, run: () => act.replan?.(slice.specPath) }, { label: 'Stop the slice', run: () => act.stop?.(slice.specPath) }] });
    } else if (kind === 'question' && entry.question) {
      const { question } = entry;
      // (a question is a card, answered in the drawer; several at once are one card and one deck. Filed under its slice:
      // "Open the slice" opens it)
      out.push(question.ask ? { ...base, why: '', buttons: [], ask: question.ask } : question.deckAsk ? { ...base, why: '', buttons: [], deck: question.deckAsk } : { ...base, ...(question.deck ? { open: question.open ?? base.open } : {}), why: question.deck ? (question.meta ?? '') : question.title, buttons: question.actions.map((button, index) => ({ label: button.label, primary: index === 0 && !button.quiet, quiet: button.quiet, title: button.title, run: button.run })) });
    } else if (slice.record?.failure?.owner === 'closed') {
      // (its pull request was closed without being merged: the owner's choice, each button naming what it does)
      out.push({ ...base, word: 'Pull request closed', why: sentence(slice.record.reason ?? 'Its pull request was closed without being merged'), buttons: [{ label: 'Build it again', primary: true, run: () => act.retry(slice.specPath) }, ...(act.drop ? [{ label: 'Drop the slice', run: () => act.drop?.(slice.specPath) }] : [])] });
    } else if (slice.record?.failure?.owner === 'declined') {
      // (its builder did not build it, on purpose, and said why: its words, and the owner's two named choices)
      out.push({ ...base, word: 'Not built', why: sentence(slice.record.reason ?? 'Its builder did not build it, on purpose'), buttons: [...(act.putBack ? [{ label: 'Put it back to Planned', primary: true, run: () => act.putBack?.(slice.specPath) }] : []), { label: 'Build it again', primary: !act.putBack, run: () => act.retry(slice.specPath) }] });
    } else if (slice.record?.failure?.owner === 'replan') {
      // (its check was still not satisfied after its rounds and a re-plan: the owner's choice, the button naming what it does)
      out.push({ ...base, why: sentence(slice.record.reason ?? 'Its check is still not satisfied'), buttons: [{ label: 'Build it again from a new plan', primary: true, run: () => act.retry(slice.specPath) }] });
    } else {
      const found = slice.record?.failure?.tried[0];
      out.push({ ...base, why: `${sentence(slice.record?.reason ?? 'It could not be finished')}${found ? ` ${found.agent} looked first: ${sentence(found.said)}` : ''}`, buttons: [...(act.fix ? [{ label: 'Fix it with Lead', primary: true, run: () => act.fix?.(slice.specPath) }] : []), { label: 'Try again', primary: !act.fix, run: () => act.retry(slice.specPath) }] });
    }
  }
  for (const row of others) {
    // (a chat's row is a problem, 'prob', exactly when it was cut off or has one: a failure by chatNeedKind, red, never a question)
    const kind: ActionKind = row.key.startsWith('milestone:') ? 'failed' : row.key.startsWith('limit:') ? 'limit' : row.key.startsWith('release:') ? 'release' : row.status === 'prob' ? 'failed' : 'question';
    // (a question of a chat's is named by its chat, and answered on its card like a slice's)
    out.push({ key: row.key, kind, where: row.key.startsWith('milestone:') || kind === 'release' ? 'Milestone' : kind === 'limit' ? 'AI tool' : 'Chat', ...(row.fold ? { fold: row.fold } : {}), ...(kind === 'release' && row.status === 'prob' ? { word: 'Release failed' } : {}), title: row.ask || row.deck ? (row.chatTitle ?? row.title) : row.title, why: row.ask || row.deckAsk ? '' : (row.meta ?? ''), buttons: row.ask || row.deckAsk ? [] : row.actions.map((button, index) => ({ label: button.label, primary: index === 0 && !button.quiet, quiet: button.quiet, title: button.title, run: button.run })), open: row.open, ...(row.ask ? { ask: row.ask } : row.deckAsk ? { deck: row.deckAsk } : {}) });
  }
  return out.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
}

const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`;

/** A project as Home names it: its square, its name, its folder. */
export interface ProjectTag {
  id: string;
  name: string;
  root?: string;
}

/** A project's square: its two letters in its own colour, the same everywhere. */
export function ProjectMark({ project, size }: { project: ProjectTag; size?: 'sm' | 'lg' }) {
  return (
    <span className={`k-pmark k-pmark-${hueOf(project.id)}${size ? ` k-pmark-${size}` : ''}`} aria-hidden="true">
      {initialsOf(project.name)}
    </span>
  );
}

/**
 * What needs the owner in a project, as a dot for each kind there is, in that kind's colour (the owner, 2026-11-27;
 * the kinds as they are since 2026-11-29): red for a failure, violet for a usage limit that stopped work, yellow for
 * a question. With `counts`, how many beside each.
 */
export function NeedDots({ kinds, counts }: { kinds?: Partial<Record<NeedKind, number>>; counts?: boolean }) {
  const present = NEED_KINDS.filter((kind) => (kinds?.[kind] ?? 0) > 0);
  if (!present.length) {
    return null;
  }
  return (
    <span className="k-ndots" title={present.map((kind) => `${kinds?.[kind]} ${ACTION_WORD[kind].toLowerCase()}`).join(', ')}>
      {present.map((kind) => (
        <span key={kind} className={`k-ndot k-act-${kind}`}>
          <i aria-hidden="true" />
          {counts ? kinds?.[kind] : null}
        </span>
      ))}
    </span>
  );
}

/** How many actions there are of each kind. */
export const kindsOf = (actions: { kind: NeedKind }[]): Partial<Record<NeedKind, number>> => actions.reduce<Partial<Record<NeedKind, number>>>((count, action) => ({ ...count, [action.kind]: (count[action.kind] ?? 0) + 1 }), {});

/** The heading of one part of the Project page (or of Home across projects), its count beside it, and a link at its end. */
export function Part({ title, count, needs, link, children }: { title: string; count?: number; needs?: boolean; link?: { label: string; run(): void }; children: ReactNode }) {
  return (
    <section className="k-hpart" aria-label={title}>
      <h2 className="k-hpart-head">
        {title}
        {count !== undefined ? <span className={`k-hpart-n${needs && count ? ' k-hpart-needs' : ''}`}>{count}</span> : null}
        {link ? (
          <button type="button" className="k-hpart-link" onClick={link.run}>
            {link.label} →
          </button>
        ) : null}
      </h2>
      {children}
    </section>
  );
}

/** What an answered card is kept hidden by: its card, and the question in it (its id, or for a deck every one of its ids). */
export const sentKeyOf = (action: HomeAction & { project?: ProjectTag }): string =>
  `${action.project?.id ?? ''}:${action.key}#${action.ask?.id ?? action.deck?.questions.map((one) => one.id).join(',') ?? action.ask?.at ?? ''}`;

/** A question as its card and drawer show it: filed under its slice ("M1 · 02") or under "Chat", by the one rule (`asksOfSlices`). */
export const questionOf = (action: HomeAction & { project?: ProjectTag }): QuestionOf | undefined =>
  action.kind === 'question' && (action.ask || action.deck) ? { key: action.key, where: action.where, title: action.title, from: action.key.startsWith('slice:') ? 'slice' : 'chat', ...(action.ask ? { ask: action.ask } : {}), ...(action.deck ? { deck: action.deck } : {}), ...(action.project ? { project: action.project } : {}), ...(action.open ? { open: action.open } : {}) } : undefined;

/**
 * Actions required, as cards: each in its kind's colour, with its buttons at its foot (and its project, on Home across
 * projects). A question is a small card of one height; a click opens the whole of it in the side drawer, where it is
 * answered, and once it is the card is gone.
 */
export function ActionCards({
  actions,
  projects,
  projectId,
  now,
  openKey,
  onOpenKey,
  sentKeys,
  renderDrawer = true,
}: {
  actions: (HomeAction & { project?: ProjectTag })[];
  projects?: boolean;
  projectId?: string;
  /** The time now (a test, a mock-up); left out, the shared clock's. */
  now?: number;
  /** Controlled open need key (from URL `?need=...`). Omit for uncontrolled local state in standalone tests. */
  openKey?: string | null;
  onOpenKey?(key: string | null, opts?: { replace?: boolean }): void;
  /** Answered question keys hidden optimistically by the parent when `renderDrawer` is false. */
  sentKeys?: readonly string[];
  /** Render the `QuestionDrawer` locally (set false when the shell renders it from URL state). */
  renderDrawer?: boolean;
}) {
  const [asking, setAsking] = useState<string | null>(null);
  const [sent, setSent] = useState<string[]>([]);
  const controlled = openKey !== undefined || onOpenKey !== undefined;
  const activeKey = controlled ? (openKey ?? null) : asking;
  const keyOf = (action: { key: string; project?: ProjectTag }) =>
    action.project ? `${action.project.id}:${action.key}` : action.key;
  const matchesKey = (action: { key: string; project?: ProjectTag }, target: string | null) =>
    Boolean(target) && (keyOf(action) === target || action.key === target);
  // (answered: gone at once, not when the engine next says so. Kept by the question itself, not the card's key, which
  // comes back when the same slice or chat asks again; forgotten as soon as the list no longer has it)
  const answered = actions.map(sentKeyOf);
  const kept = sent.filter((key) => answered.includes(key));
  useEffect(() => {
    if (kept.length !== sent.length) {
      setSent(kept);
    }
  });
  const hidden = new Set([...kept, ...(sentKeys ?? [])]);
  const shown = actions.filter((action) => !hidden.has(sentKeyOf(action)));
  const open = activeKey ? shown.find((action) => matchesKey(action, activeKey)) : undefined;
  const openQuestion = open && questionOf(open);
  const setOpen = (next: string | null, opts?: { replace?: boolean }) => {
    if (onOpenKey) {
      onOpenKey(next, opts);
    } else {
      setAsking(next);
    }
  };
  if (!shown.length) {
    return <p className="k-hempty">Nothing needs you. Relay carries on by itself.</p>;
  }
  return (
    <>
      {renderDrawer && openQuestion && open ? (
        <QuestionDrawer
          key={keyOf(open)}
          question={openQuestion}
          projectId={openQuestion.project?.id ?? projectId}
          now={now}
          onClose={() => setOpen(null)}
          onSent={() => {
            setSent((was) => [...was.filter((key) => answered.includes(key)), sentKeyOf(open)]);
            setOpen(null, { replace: true });
          }}
        />
      ) : null}
      <div className="k-acards">
        {shown.map((action) => {
          const question = questionOf(action);
          return question ? <QuestionCard key={keyOf(action)} question={question} open={matchesKey(action, activeKey)} projects={projects} now={now} onOpen={() => setOpen(keyOf(action))} /> : (
          <article key={`${action.project?.id ?? ''}:${action.key}`} className={`k-acard k-act k-act-${action.kind}`} aria-label={`${action.word ?? ACTION_WORD[action.kind]}: ${action.title}`}>
            <div className="k-acard-head">
              <span className={`k-actpill k-act-${action.kind}`}>{action.word ?? ACTION_WORD[action.kind]}</span>
              {projects && action.project ? (
                <span className="k-acard-proj">
                  <ProjectMark project={action.project} size="sm" />
                  {action.project.name}
                </span>
              ) : null}
              <span className="k-acard-where">{action.where}</span>
            </div>
            {action.open ? (
              <button type="button" className="k-acard-title" onClick={action.open}>
                {action.title}
              </button>
            ) : (
              <b className="k-acard-title">{action.title}</b>
            )}
            {action.why ? <p className="k-acard-why">{action.why}</p> : null}
            {action.fold ? (
              <details className="k-fold">
                <summary>
                  <b>{action.fold.title}</b>
                </summary>
                <Markdown text={action.fold.text} />
              </details>
            ) : null}
            {action.buttons.length ? (
              <div className="k-acard-do">
                {action.buttons.map((button) => (
                  <Button key={button.label} size="sm" variant={button.primary ? 'primary' : button.quiet ? 'quiet' : 'secondary'} title={button.title} onClick={button.run}>
                    {button.label}
                  </Button>
                ))}
              </div>
            ) : null}
          </article>
          );
        })}
      </div>
    </>
  );
}

/** One row of Home's lists: a mark, what it is, a line under it, and when (or a button) at its end. */
function Row({ tone, project, n, title, line, end, says, hover, onOpen }: { tone: string; project?: ProjectTag; n?: string; title: ReactNode; line: ReactNode; end?: ReactNode; /** Its line is a sentence, which may take two lines. */ says?: boolean; /** Its line whole, on its hover. */ hover?: string; onOpen?(): void }) {
  return (
    <div
      className="k-hrow"
      role={onOpen ? 'button' : undefined}
      tabIndex={onOpen ? 0 : undefined}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (onOpen && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          onOpen();
        }
      }}
    >
      <span className={`k-map-dot k-map-dot-${tone}`} aria-hidden="true" />
      <span className="k-hrow-t">
        {project ? <ProjectMark project={project} size="sm" /> : null}
        {n ? <span className="k-hrow-n">{n}</span> : null}
        <span className="k-hrow-tx" title={typeof title === 'string' ? title : undefined}>
          {title}
        </span>
      </span>
      <span className="k-hrow-end">{end}</span>
      <span className={`k-hrow-s${says ? ' k-hrow-says' : ''}`} title={hover}>
        {line}
      </span>
    </div>
  );
}

/** A sentence as written, with what is in `backticks` shown as code (an agent's sentence often names a key or a file). */
export function withCode(text: string): ReactNode {
  const parts = text.split(/`([^`]+)`/);
  return parts.length === 1 ? text : parts.map((part, index) => (index % 2 ? <code key={index} className="k-code">{part}</code> : part));
}

/** What is being worked on now: slices being built, tested, reviewed or merged, and chats with an agent at work. */
export function WorkingRows({ rows, now, empty }: { rows: { project?: ProjectTag; entry?: SliceEntry; chat?: Work; open(): void }[]; now: number; empty: string }) {
  if (!rows.length) {
    return <p className="k-hempty">{empty}</p>;
  }
  return (
    <div className="k-hrows">
      {rows.map(({ project, entry, chat, open }) =>
        entry ? (
          // (its stage, what is being done in it, and how long it has been going: the one rule, progressOf; no "usually
          // takes". A slice of the new core says where it is now in the words of its "Now:" line, `nowSaid`, on one line)
          <Row key={`${project?.id ?? ''}:${entry.slice.specPath}`} tone="work" project={project} n={`${tagOf(entry.milestone)} · ${entry.n}`} title={entry.slice.title} line={progressOf(entry, now).line} end={progressOf(entry, now).lasted} hover={progressOf(entry, now).title} onOpen={open} />
        ) : chat ? (
          <Row key={`${project?.id ?? ''}:${chat.sessionId}`} tone="work" project={project} n="Chat" title={chat.title} line={workingLine(chat.root) ?? `${chat.root.agent}: working`} end={agoOf(chat.startedAt, now)} onOpen={open} />
        ) : null,
      )}
    </div>
  );
}

/**
 * Done in the last seven days, merged last first (Part E; the signed-off mock-up, screen A): each its title, what it
 * does now in one sentence, and when, with a dot before the time until the owner has opened it. Its proof, files
 * and where it is are on its page's done card; the commit is on its page's top line.
 */
export function DoneRows({ rows, now, among }: { rows: { project?: ProjectTag; entry: SliceEntry; open(): void }[]; now: number; /** Every done slice these rows were taken from, when only the latest few are shown: a revert further down still counts. */ among?: SliceEntry[] }) {
  // (a slice taken back out by a revert says so, quietly; a revert's own title leads with a light "Revert:")
  const shown = among ?? rows.map((row) => row.entry);
  if (!rows.length) {
    return <p className="k-hempty">Nothing finished in the last 7 days.</p>;
  }
  return (
    <div className="k-hrows">
      {rows.map(({ project, entry, open }) => {
        const delivered = entry.slice.delivered;
        return (
          <Row
            key={`${project?.id ?? ''}:${entry.slice.specPath}`}
            tone="done"
            project={project}
            n={`${tagOf(entry.milestone)} · ${entry.n}`}
            title={entry.slice.reverts ? <><span className="k-hrow-pre">Revert:</span> {entry.slice.title.replace(/^Revert\s+/, '')}</> : entry.slice.title}
            // (its builder's sentence; a slice done before there was one says what was asked)
            line={withCode(delivered?.doesNow ?? entry.slice.outcome ?? 'Done')}
            says
            end={
              <>
                {linksOf(entry, shown).some((link) => link.kind === 'revertedBy') ? <span className="k-chip">Reverted</span> : null}
                {delivered && !delivered.seen ? <span className="k-hrow-new" title="New: you haven’t opened it yet" /> : null}
                {agoOf(entry.slice.record?.mergedAt ?? entry.at ?? now, now)}
              </>
            }
            onOpen={open}
          />
        );
      })}
    </div>
  );
}

/** A milestone's slices as a bar of squares, one per slice, in the colour of where each stands. */
export function MilestoneBar({ milestone, entries }: { milestone: PlanMilestone; entries: SliceEntry[] }) {
  const own = entries.filter((entry) => entry.milestone.id === milestone.id);
  if (!own.length) {
    return null;
  }
  return (
    <span className="k-mbar" aria-hidden="true">
      {own.map((entry) => (
        <i key={entry.slice.specPath} className={`k-mbar-${cellOf(entry)}`} />
      ))}
    </span>
  );
}
