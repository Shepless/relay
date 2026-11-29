import { sliceTarget } from '../../../src/shared/contracts/product';
import type { Running } from '../next/RunControl';
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import type { Work, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { ActivityEntry, ActivityKind, ActivityPart, Failure, SentBack, SliceEvent, SliceKnowledge } from '../../../src/shared/contracts/slices';
import type { Bridge, HostResult } from '../bridge';
import { useView } from '../views';
import { Button } from '../Button';
import { ActionBar, PageTitle } from '../inside';
import { About, BarActions, Box, Changes, CheckBadge, Choices, Code, ConfirmDialog, Delta, Empty, Facts, FileRow, Hint, Label, Mark, PaneBar, Row, Spinner, Switch } from '../kit';
import type { SliceChanges } from '../../../src/shared/contracts/git';
import { JobGit } from '../next/GitPanel';
import { Markdown } from '../Markdown';
import { Chevron, Panel, useHolding } from '../kit/Panel';
import type { InboxRow } from '../next/Needs';
import { useQuery } from '../query';
import { Icon, useClock } from '../ui';
import { LINK_WORD, PHASE_MEANS, PHASE_NAME, pathFor, tagOf, detailOf, agoOf, checksOf, inGroup, lineOf, linksOf, reachedAt, standingOf, type Phase, type SliceEntry, type Step } from './model';
import { dayOf } from './Sections';

/** A slice's page has these views: what waits on the owner with its plan, what shows its checks are met, what it changed, what happened to it, where its work is in git, and the knowledge its agents were given. */
export type SliceTab = 'overview' | 'evidence' | 'changes' | 'activity' | 'git' | 'knowledge';
export const SLICE_TABS: [SliceTab, string][] = [['overview', 'Overview'], ['evidence', 'Evidence'], ['changes', 'Changes'], ['activity', 'Activity'], ['git', 'Git'], ['knowledge', 'Knowledge']];

/** What can be done about a slice from its page. Each is one request. */
export interface SliceActions {
  /** Agrees the plan as it stands. It does not start a build. */
  agree(specPath: string): void;
  retry(specPath: string): void;
  openChat(sessionId: string): void;
  /** Opens a file in Relay's viewer; at 'history': which slices and agents changed it, when and why. */
  openFile(path: string, at?: 'history'): void;
  openAgent(name: string): void;
  /** Opens a knowledge topic's page. */
  openTopic?(name: string): void;
  /** Deletes the slice, after asking once. */
  remove(specPath: string): void;
  /** The owner's own review of a slice that waits for it: approve the outcome (it is merged), or ask for changes in their words. */
  approve(specPath: string): void;
  requestChanges(specPath: string, text: string): void;
  /** "Fix it with Lead": a failed slice is handed to the agent in charge with everything known about it, then tried again by itself. */
  fix?(specPath: string): void;
  /** The owner settles a failure that was theirs to settle (allow the tests); then it is tried again. */
  settle?(specPath: string, action: 'switch' | 'allow'): void;
  /** "Let Lead re-plan the slice": its check and its builder could not settle it; Lead rewrites its plan and it is built again. */
  replan?(specPath: string): void;
  /** Running the product, for a slice the owner reviews: what can be run and what is running, with start, stop and open. */
  run?: Running;
  /** "Review plan": a chat with the agent in charge about this slice's plan, to talk it through or change it. */
  refine?(specPath: string): void;
  /** The owner's own uncommitted changes are in the way: kept aside, its work merged, and theirs put back on top. */
  setAside?(specPath: string): void;
  /** Builds it now if it can be, else queues it to start by itself as soon as it can (Build when ready). */
  buildWhenReady?(specPath: string): void;
  /** Takes it out of the queue. */
  unqueue?(specPath: string): void;
  /** Stops its build, after asking: its work is kept, and building it again carries on from there. */
  stop?(specPath: string): void;
  /** The owner's notes on lines of its change, sent together; resolves once sent (true) or refused. */
  notes?(specPath: string, text: string): Promise<boolean>;
  /** The owner opened a done slice: its dot on Home clears. */
  seen?(specPath: string): void;
  /** Revert a done slice: a new slice that takes its changes out; with `restore`, the owner's data from before it goes back too. */
  revert?(specPath: string, restore: boolean): void;
  /** Request changes on a done slice: a new slice in its milestone, with the owner's words as its brief, built at once. */
  changeDone?(specPath: string, text: string): void;
}

/**
 * A failure, for a slice or a milestone: never a line and a Retry alone. What failed, what Relay had an agent try
 * first (in the agent's words, the cause first), the output folded away, and buttons that name what they do: the
 * one thing only the owner can do when it is theirs to settle, otherwise "Fix it with Lead" and "Try again" with
 * what trying again runs.
 */
export function FailureCard({ reason, failure, children, onAgain, onFix, onSettle, onCommit, onReplan, onStop, more }: { reason: string; failure: Failure | null | undefined; /** What else there is to say, under the reason. */ children?: ReactNode; onAgain(): void; onFix?(): void; onSettle?(action: 'switch' | 'allow'): void; /** "Commit first", or keeping the owner's changes aside. */ onCommit?: { label: string; title: string; run(): void }; /** Its check and its builder could not settle it: Lead re-plans it, or it is stopped (D.2). */ onReplan?(): void; onStop?(): void; /** Other buttons, after its own. */ more?: ReactNode }) {
  const owner = failure?.owner ?? null;
  const yours = owner === 'commit' && onCommit;
  // (after two rounds of checking: the owner's choice between a new plan and stopping, never a reading of the code)
  const settle = owner === 'settle';
  const tried = settle ? (failure?.sides ?? []).flatMap((side) => [{ agent: `${side.reviewer} still wants`, said: side.wants }, ...(side.says ? [{ agent: `${side.builder} says`, said: side.says }] : [])]) : (failure?.tried ?? []);
  return (
    <section className={`k-box${yours ? '' : settle ? ' k-box-needs' : ' k-box-bad'} rl-failure`}>
      <div className="k-line">
        <span className={`k-chip k-chip-accent ${yours || settle ? 'k-chip-needs' : 'k-chip-bad'}`}>{yours ? 'Commit first' : settle ? 'Needs you' : 'Failed'}</span>
        {settle ? <span className="k-hint">after 2 rounds of checking</span> : null}
      </div>
      <h3>{sentence(reason)}</h3>
      {children}
      {tried.length ? (
        <div className="rl-tried">
          <div className="k-label">
            <span>{settle ? 'Where they stand' : 'What Relay tried first'}</span>
          </div>
          {tried.map((tried, index) => (
            <div key={index} className="rl-tried-row">
              <b>{tried.agent}</b>
              <Markdown text={tried.said} />
            </div>
          ))}
        </div>
      ) : null}
      {failure?.output ? (
        <details className="k-fold">
          <summary>
            <b>The output</b>
            <span className="rl-muted">the end of what failed</span>
          </summary>
          <pre className="rl-out">{failure.output}</pre>
        </details>
      ) : null}
      <div className="k-line">
        {settle ? (
          <>
            <Button variant="primary" title="Lead gets the slice, the findings and both sides, rewrites its plan as a new revision, and the slice is built again from there" onClick={onReplan}>
              Let Lead re-plan the slice
            </Button>
            <Button title="Marks it stopped; its copy is kept until you delete the slice" onClick={onStop}>
              Stop the slice
            </Button>
          </>
        ) : owner === 'switch' && onSettle && failure?.branch ? (
          <Button variant="primary" title={`Switches your project to ${failure.branch}, then merges it again`} onClick={() => onSettle('switch')}>
            Switch back to {failure.branch}
          </Button>
        ) : yours ? (
          <Button variant="primary" title={onCommit.title} onClick={onCommit.run}>
            {onCommit.label}
          </Button>
        ) : owner === 'allow' && onSettle ? (
          <Button variant="primary" title="Allows Relay to run this project's tests from now on, then tries again" onClick={() => onSettle('allow')}>
            Allow the tests and try again
          </Button>
        ) : owner === 'rebuild' ? (
          <Button variant="primary" onClick={onAgain}>
            Build it again
          </Button>
        ) : onFix ? (
          <Button variant="primary" title="Opens a chat with Lead that already has what failed, the output and what was tried. When Lead has finished, it is tried again by itself" onClick={onFix}>
            Fix it with Lead
          </Button>
        ) : null}
        {owner !== 'rebuild' && !settle ? (
          <Button variant={owner || onFix ? 'secondary' : 'primary'} title={failure?.again} onClick={onAgain}>
            Try again
          </Button>
        ) : null}
        {more}
      </div>
      {failure?.again && owner !== 'rebuild' ? <p className="rl-muted">{failure.again}</p> : null}
    </section>
  );
}

/**
 * The owner's own review of an outcome, for a slice or a milestone: what is asked of them, then Approve, or
 * "Ask for changes" with their own words. They judge what it does from the evidence; nobody asks them to read code.
 */
/**
 * The owner's own words on what should change, then Send (the review card's Ask for changes, and a done slice's
 * Request changes): nothing is sent while the box is empty, and Cancel closes it.
 */
export function WordsBox({ send, hint, onSend, onCancel }: { /** Its button's words. */ send: string; /** One line on what sending does. */ hint?: string; onSend(text: string): void; onCancel(): void }) {
  const [text, setText] = useState('');
  return (
    <>
      <textarea className="rl-review-text" aria-label="What should change" placeholder="What should change? Say it in your own words." rows={4} value={text} autoFocus onChange={(event) => setText(event.target.value)} />
      {hint ? <Hint>{hint}</Hint> : null}
      <div className="k-line">
        <Button variant="primary" disabled={!text.trim()} onClick={() => onSend(text.trim())}>
          {send}
        </Button>
        <Button onClick={onCancel}>Cancel</Button>
      </div>
    </>
  );
}

export function ReviewCard({ title, children, approve, onApprove, onChanges, sendTo, more, first }: { /** What comes before Approve: a way to look at it first. */ first?: ReactNode; title: string; children?: ReactNode; /** The Approve button's words. */ approve: string; onApprove(): void; onChanges(text: string): void; /** Who the owner's words go to. */ sendTo: string; more?: ReactNode }) {
  const [asking, setAsking] = useState(false);
  return (
    <section className="k-box rl-review">
      <div className="k-line">
        <span className="k-chip k-chip-needs">Ready for your review</span>
      </div>
      <h3>{title}</h3>
      {children}
      {asking ? (
        <WordsBox send={`Send to ${sendTo}`} onSend={(text) => (onChanges(text), setAsking(false))} onCancel={() => setAsking(false)} />
      ) : (
        <div className="k-line">
          {first}
          <Button variant="primary" onClick={onApprove}>
            {approve}
          </Button>
          <Button onClick={() => setAsking(true)}>Ask for changes</Button>
          {more}
        </div>
      )}
    </section>
  );
}

/**
 * Looking at something before deciding on it, wherever the owner is asked to approve: a slice (Relay runs its own
 * copy, its milestone so far with this slice on top, since it is merged nowhere yet) or a milestone (its work so
 * far). On a copy of the owner's content. The button, and the line that says what is running. EVERY review box
 * takes its run from here: a place that asks for approval and offers no way to look first is a gap.
 */
export function runToReview(run: Running | undefined, key: string, it: { /** "slice" or "milestone". */ kind: string; /** "slice 10", "this milestone". */ name: string; /** What its button's hover says it runs. */ runs: string; /** When it stops by itself. */ stops: string }): { button: ReactNode; line: ReactNode } | undefined {
  const view = run?.view;
  if (!run || !view?.recipe || !view.targets.some((target) => target.key === key)) {
    return undefined;
  }
  // (read from the app's one running state, the same one Home's Run is drawn from: a click there shows here, and a click here shows there)
  const { now } = run;
  const mine = now.target === key ? { ...(view.run?.target === key ? view.run : { url: null, reason: null, copied: false }), state: now.state } : undefined;
  const live = mine?.state === 'running';
  // (a start or a stop is under way, of this slice or of what was running before it: said, and nothing else can be asked meanwhile)
  const moving = now.state === 'starting' || now.state === 'stopping' ? now.state : undefined;
  const other = !mine && now.state === 'running';
  return {
    button: moving ? (
      <Button disabled>
        <Spinner /> {moving === 'starting' && mine ? 'Starting…' : moving === 'stopping' && mine ? 'Stopping…' : 'Stopping what was running…'}
      </Button>
    ) : live ? (
      <>
        {mine?.url ? (
          <Button to onClick={run.open}>
            Open it
          </Button>
        ) : null}
        <Button onClick={run.stop}>Stop running it</Button>
      </>
    ) : (
      <Button icon="play" title={`${it.runs}${other ? ' What is running now is stopped first.' : ''}`} onClick={() => run.start(key)}>
        Run this {it.kind}
      </Button>
    ),
    line: mine && mine.state !== 'stopped' ? (
      <p className="k-line">
        {mine.state === 'starting' || mine.state === 'stopping' ? <Spinner /> : <Mark of={mine.state === 'running' ? 'done' : 'bad'} />}
        <span className="k-hint">
          {mine.state === 'starting' ? `Starting this ${it.kind}. It can take a moment…` : mine.state === 'stopping' ? 'Stopping it…' : mine.state === 'failed' ? `It did not start: ${mine.reason ?? 'no reason was given'}. The log is on Home, under Run.` : `Running ${it.name}${mine.url ? ` at ${mine.url}` : ''} · not in your project yet · ${mine.copied ? 'on a copy of your data' : 'starting empty'}. ${it.stops}`}
        </span>
      </p>
    ) : null,
  };
}

/** The review of a slice that waits for the owner: its outcome, how its checks stand, and the two things they can say. */
function SliceReview({ entry, act, onEvidence }: { entry: SliceEntry; act: SliceActions; /** Shown where the evidence is not already on the page. */ onEvidence?(): void }) {
  const { slice } = entry;
  const checks = checksOf(slice);
  const revision = (slice.revisions ?? []).at(-1)?.n ?? 1;
  const shown = runToReview(act.run, sliceTarget(slice.specPath), { kind: 'slice', name: `slice ${entry.n}`, runs: 'Runs this slice from its own copy, on a copy of your data: it is not in your project yet.', stops: 'It stops when you approve or ask for changes.' });
  return (
    <ReviewCard
      title="Does it do what you asked?"
      approve={`Approve R${revision}`}
      onApprove={() => act.approve(slice.specPath)}
      onChanges={(text) => act.requestChanges(slice.specPath, text)}
      sendTo="its builder"
      first={shown?.button}
      more={onEvidence ? <Button variant="link" onClick={onEvidence}>See the evidence</Button> : null}
    >
      {/* (on Evidence the checks are just below) */}
      {slice.outcome && onEvidence ? <p className="rl-outcome">{slice.outcome}</p> : null}
      {shown?.line}
      <p className="rl-muted">
        {checks.total ? `${checks.met} of ${checks.total} checks met. ` : ''}Approving puts it into your project. Asking for changes sends it back to Build with your words.
      </p>
      {/* (said before it is run, not only once it runs: what is entered there is not kept) */}
      <p className="rl-muted">This runs on a copy of your data. What you enter here won’t be kept.</p>
    </ReviewCard>
  );
}

const sentence = (text: string) => (text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}` : '');
const TICK = (
  <svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5 12.5l4.2 4.2L19 7" />
  </svg>
);

/**
 * The small round mark of a step, a task or a check: done, under way, failed, not yet, or a number. The same
 * shapes as the Roadmap's marks (see `Mark`): a green tick, a blue turning ring, a red cross, a grey ring.
 */
export function Dot({ of, children }: { of: 'ok' | 'wk' | 'bd' | 'no' | 'num'; children?: ReactNode }) {
  const word = { ok: 'Done', wk: 'Under way', bd: 'Failed', no: 'Not yet', num: '' }[of];
  return (
    <span className={`rl-st rl-st-${of}`} {...(word ? { role: 'img', 'aria-label': word, title: word } : { 'aria-hidden': true })}>
      {of === 'ok' ? TICK : of === 'bd' ? <Icon name="close" /> : of === 'wk' ? <i className="k-spin" /> : children}
    </span>
  );
}

/** A slice's number in its square (an agent's or a chat's initial in a round one). */
export function Num({ children, bad, big, round }: { children: ReactNode; bad?: boolean; big?: boolean; round?: boolean }) {
  return <span className={`rl-ico${bad ? ' rl-bad' : ''}${big ? ' rl-big' : ''}${round ? ' rl-round' : ''}`}>{children}</span>;
}


/** How something in a list stands, as its mark: a coloured dot, or a spinner while it is worked on (the approved design). */
export function StatusDot({ tone }: { tone: string }) {
  return tone === 'work' ? <span className="k-spin rl-dot" aria-hidden="true" /> : <span className={`rl-dot rl-dot-${tone}`} aria-hidden="true" />;
}

/**
 * A slice as an item of a list (the approved design): how it stands as a coloured dot, its title and how long ago
 * it moved, then one quiet line: its milestone, and what is happening or how it stands in words.
 */
export function SliceItem({ entry, current, onPick, now }: { entry: SliceEntry; current?: boolean; onPick(specPath: string): void; now: number }) {
  const standing = standingOf(entry);
  const said = entry.question && entry.phase !== 'done' ? entry.question.title : detailOf(entry);
  return (
    <button type="button" className={`rl-item rl-item-slice rl-is-${standing.tone}`} aria-current={current ? 'true' : undefined} onClick={() => onPick(entry.slice.specPath)} title={`${standing.word}: ${entry.slice.title}`}>
      <StatusDot tone={standing.tone} />
      <b>{entry.slice.title}</b>
      <span className="rl-ago">{entry.at ? agoOf(entry.at, now) : ''}</span>
      <span className={`rl-sub${standing.tone === 'bad' ? ' rl-bad-text' : ''}`}>
        {tagOf(entry.milestone.id)} · {said ? `${standing.word.toLowerCase()}, ${said}` : standing.word}
      </span>
    </button>
  );
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Who in a chat is at work, and on what, in a line: the first agent working, deepest first ("Coder: Editing src/a.ts"). */
export function workingLine(node: WorkNode): string | undefined {
  for (const child of node.children) {
    const deeper = workingLine(child);
    if (deeper) {
      return deeper;
    }
  }
  return node.state === 'working' || node.state === 'starting' ? `${node.agent}: ${node.activity || 'working'}` : undefined;
}

/** A plain chat with an agent at work, on Home beside the slices being built: its name, who is at work and on what. */
export function ChatItem({ work, current, onPick, now }: { work: Work; current?: boolean; onPick(sessionId: string): void; now: number }) {
  return (
    <button type="button" className="rl-item rl-item-slice rl-is-work" aria-current={current ? 'true' : undefined} onClick={() => onPick(work.sessionId)}>
      <StatusDot tone="work" />
      <b>{work.title}</b>
      <span className="rl-ago">{agoOf(work.startedAt, now)}</span>
      <span className="rl-sub">Chat · {workingLine(work.root) ?? `${work.root.agent}: working`}</span>
    </button>
  );
}

/** The groups of Home, by the name each is remembered under. Up next and Done start closed. */
export const HOME_CLOSED = ['home:next', 'home:done'];

/**
 * Home: Run the product, then what needs the owner, what is being worked on, what can be started and what is
 * done, each a panel that opens and closes (see Panel). Other things that need the owner (a question in a chat, a
 * milestone waiting on "commit first") are under "Needs you" too: it is the one list of what waits on them.
 */
export function SliceList({ entries, selected, onPick, closed, onToggle, top, others, need, onNeed, onNewChat, now: given, empty, chats = [], chat, onChat }: { /** Plain chats with an agent at work: under Active, beside the slices being built (the one rule chatsAtWork). */ chats?: Work[]; /** The chat open beside the list. */ chat?: string; onChat?(sessionId: string): void;  entries: SliceEntry[]; /** New chat, in the heading (left out when the layout already has one above). */ onNewChat?(): void; selected: string | undefined; onPick(specPath: string): void; /** The panels that are closed, by name ("home:done"); left out, Up next and Done are. */ closed?: ReadonlySet<string>; onToggle?(id: string): void; top?: ReactNode; others: InboxRow[]; /** The other thing that needs the owner which is open in the middle, by its key. */ need?: string; onNeed?(key: string): void; /** The time now; left out, the shared clock's (`useClock`). */ now?: number; empty?: ReactNode }) {
  const now = useClock(given);
  const needs = inGroup(entries, 'needs');
  const active = inGroup(entries, 'active');
  const next = inGroup(entries, 'next');
  const done = inGroup(entries, 'done');
  const doneTimes = done.map((entry) => entry.at).filter((at): at is number => !!at);
  const [own, setOwn] = useState<ReadonlySet<string>>(() => new Set(HOME_CLOSED));
  const shut = closed ?? own;
  const toggle = (id: string) => (onToggle ? onToggle(id) : setOwn((current) => new Set(current.has(id) ? [...current].filter((other) => other !== id) : [...current, id])));
  // (a group is opened for the slice that is open beside the list, so it can be seen there; it can still be closed)
  const holding = useHolding(need ? undefined : selected);
  const holds = (list: SliceEntry[]) => !need && list.some((entry) => entry.slice.specPath === selected);
  const isOpen = (id: string, list: SliceEntry[]) => holding.isOpen(id, shut.has(id), holds(list));
  const item = (entry: SliceEntry) => <SliceItem key={entry.slice.specPath} entry={entry} current={!need && entry.slice.specPath === selected} onPick={onPick} now={now} />;
  const problems = others.filter((row) => row.status === 'prob').length;
  const group = (id: string, title: string, ring: 'needs' | 'work' | 'next' | 'done', list: SliceEntry[], hint: string, none: string, more?: ReactNode) => (
    <Panel plain title={title} open={isOpen(id, list)} onToggle={() => holding.toggle(id, shut.has(id), holds(list), () => toggle(id))} hint={hint}>
      {list.map(item)}
      {more}
      {!list.length && !more ? <p className="k-empty">{none}</p> : null}
    </Panel>
  );
  return (
    <>
      <PaneBar
        title="Home"
        action={
          onNewChat ? (
            <Button icon="add" onClick={onNewChat}>
              New chat
            </Button>
          ) : null
        }
      />
      {top}
      {empty}
      {group(
        'home:needs',
        'Needs you',
        'needs',
        needs,
        [...(needs.length + others.length - problems ? [`${needs.length + others.length - problems} to decide`] : []), ...(problems ? [plural(problems, 'problem')] : [])].join(' · ') || 'none',
        'Nothing needs you.',
        // (each is one plain item: what it says in full, and what can be done about it, open in the middle)
        others.length
          ? others.map((row) => (
              <button type="button" key={row.key} className="rl-item rl-item-need" aria-current={need === row.key ? 'true' : undefined} onClick={() => onNeed?.(row.key)}>
                <StatusDot tone={row.status === 'prob' ? 'bad' : 'needs'} />
                <b>{row.title}</b>
                <span className="rl-ago" />
                {row.meta ? <span className="rl-sub">{row.meta}</span> : null}
              </button>
            ))
          : undefined,
      )}
      {group(
        'home:active',
        'Working',
        'work',
        active,
        active.length + chats.length ? `${active.length + chats.length} at work` : 'nothing at work',
        'Nothing is being worked on.',
        chats.length ? chats.map((work) => <ChatItem key={work.sessionId} work={work} current={chat === work.sessionId} onPick={(id) => onChat?.(id)} now={now} />) : undefined,
      )}
      {next.length ? group('home:next', 'Up next', 'next', next, `${next.length} ready`, '') : null}
      {/* (a slice ticked off before Relay kept a record of each has no time: the line says how many instead) */}
      {done.length ? group('home:done', 'Done', 'done', done, doneTimes.length ? `last one ${agoOf(Math.max(...doneTimes), now)}` : `${done.length} ${done.length === 1 ? 'slice' : 'slices'}`, '') : null}
    </>
  );
}

/** Something that needs the owner and is not a slice, open in the middle: what it says, whole, and every answer. */
export function NeedPage({ bridge, row }: { bridge: Bridge; row: InboxRow }) {
  const bad = row.status === 'prob';
  // (the list is given a short form of a question; here it is read whole, from the chat it was asked in)
  const asked = useAsked(bridge, row.chat);
  return (
    <>
      <PageTitle>{row.title}</PageTitle>
      <ActionBar>
        <BarActions actions={[row.open ? { label: 'Open its chat', run: row.open } : null]} />
      </ActionBar>
      <About chip={<span className={`k-chip k-chip-lg k-chip-accent ${bad ? 'k-chip-bad' : 'k-chip-needs'}`}>{bad ? 'Problem' : 'Needs you'}</span>} />
      <section className={`k-box${bad ? ' k-box-bad' : ''}`}>
        {asked || row.meta ? <p className="rl-need-text">{asked || row.meta}</p> : null}
        <div className="rl-answers">
          {row.actions.map((action, index) => (
            <Button key={action.label} variant={index === 0 ? 'primary' : 'secondary'} size="lg" onClick={action.run}>
              {action.label}
            </Button>
          ))}
        </div>
      </section>
    </>
  );
}

/** What is known of a slice beyond its record: when it reached each of its steps. */
export function useSlice(bridge: Bridge, entry: SliceEntry | undefined): { history: SliceEvent[] } {
  const specPath = entry?.slice.specPath;
  // (kept current by the host: see src/plan/views.ts)
  const history = useView<SliceEvent[]>(bridge, specPath ? `history:${specPath}` : 'none');
  return { history: history ?? [] };
}

/** A question as it was asked, whole: the lists are given a short form of it. Read from the chat it was asked in. */
function useAsked(bridge: Bridge, chat: { sessionId: string; questionId: string | null } | undefined): string | null {
  return (
    useQuery(
      bridge,
      async () => {
        if (!chat?.questionId) {
          return null;
        }
        // (the one item, by the question's id, which is its item's: not the whole chat for one line of it)
        const answer = await bridge.request('session.item', { sessionId: chat.sessionId, itemId: chat.questionId });
        return answer.ok && answer.value.kind === 'question' && typeof answer.value.payload.title === 'string' ? answer.value.payload.title : null;
      },
      { key: [chat?.sessionId, chat?.questionId] },
    ).value ?? null
  );
}

/** A slice whose job asks the owner something: the question, whole, and its answers. Nothing else is asked of them until it is answered. */
function SliceQuestion({ bridge, entry }: { bridge: Bridge; entry: SliceEntry }) {
  const question = entry.question as NonNullable<SliceEntry['question']>;
  const asked = useAsked(bridge, question.chat);
  return (
    <>
      <h2 className="rl-s">Waiting on you</h2>
      <section className="k-box rl-review">
        <div className="k-line">
          <span className="k-chip k-chip-needs">Waits for your answer</span>
        </div>
        <h3>{question.title}</h3>
        {asked || question.meta ? <p className="rl-need-text">{asked || question.meta}</p> : null}
        <div className="rl-answers">
          {question.actions.map((action, index) => (
            <Button key={action.label} variant={index === 0 ? 'primary' : 'secondary'} size="lg" onClick={action.run}>
              {action.label}
            </Button>
          ))}
        </div>
        <p className="rl-muted">
          {entry.phase === 'failed' ? 'Its build stopped on this question. Answering it is all there is to do: the agent in charge carries the build on with your answer.' : 'Its build waits on this question, and carries on with your answer.'}
          {question.open ? (
            <>
              {' '}
              <Button variant="link" onClick={question.open}>
                Open its chat
              </Button>
            </>
          ) : null}
        </p>
      </section>
    </>
  );
}

function Waiting({ bridge, entry, act, onTab, reverted }: { bridge: Bridge; entry: SliceEntry; act: SliceActions; onTab(tab: SliceTab): void; /** A slice reverts it (being built, or in): its Revert is not offered again. */ reverted?: boolean }) {
  const { slice, phase } = entry;
  // (the chat of whoever works on it, or last had something to show: the engine's one rule, `workChat`. None: no button)
  const work = slice.record?.workChat ?? null;
  const chatButton = work ? <Button title={`Opens ${work.agent}'s chat`} onClick={() => act.openChat(work.sessionId)}>Open its work</Button> : null;
  const unmet = (slice.checks ?? []).filter((check) => check.status === 'not-met' || check.status === 'unknown');
  // (asked something by its own job: that comes before anything its record says, even "failed")
  if (entry.question && phase !== 'done') {
    return <SliceQuestion bridge={bridge} entry={entry} />;
  }
  if (phase === 'yours') {
    return (
      <>
        <h2 className="rl-s">Waiting on you</h2>
        <SliceReview entry={entry} act={act} onEvidence={() => onTab('evidence')} />
      </>
    );
  }
  if (phase === 'failed') {
    return (
      <>
        <h2 className="rl-s">Waiting on you</h2>
        <FailureCard
          reason={slice.record?.reason ?? 'it could not be finished'}
          failure={slice.record?.failure}
          onAgain={() => act.retry(slice.specPath)}
          onFix={act.fix ? () => act.fix?.(slice.specPath) : undefined}
          onSettle={act.settle ? (action) => act.settle?.(slice.specPath, action) : undefined}
          onCommit={act.setAside ? { label: 'Keep my changes aside and merge it', title: 'Your uncommitted changes are kept in git\'s stash, its work is merged, and its chat puts yours back on top', run: () => act.setAside?.(slice.specPath) } : undefined}
          onReplan={() => act.replan?.(slice.specPath)}
          onStop={() => act.stop?.(slice.specPath)}
          more={chatButton}
        >
          {unmet.length ? (
            <p className="rl-muted">
              {unmet.length === 1 ? 'One of its checks is not met' : `${unmet.length} of its checks are not met`}: {unmet.slice(0, 3).map((check) => `"${check.text}"`).join(', ')}
              {unmet.length > 3 ? ` and ${unmet.length - 3} more` : ''}.
            </p>
          ) : null}
          {slice.record?.retry === 'merge' ? <p className="rl-muted">Its work is approved and kept.</p> : null}
        </FailureCard>
      </>
    );
  }
  if (phase === 'stopped') {
    return (
      <section className="k-box">
        <h3>Stopped by you</h3>
        <p className="rl-muted">Its work so far is kept in its own copy. Building it again carries on from there.</p>
      </section>
    );
  }
  if (phase === 'plan') {
    if (entry.group === 'needs') {
      // (its one button, Agree the plan, is in the page's bar: one main button a page)
      return (
        <Box tone="needs" title="Waiting on you: agree its plan">
          <p className="rl-muted">
            {slice.status === 'drifted' ? 'It changed after it was agreed. ' : ''}Are its checks the right ones? Agreeing does not start anything: you start the build from the Roadmap. To change it first, use Review plan.
          </p>
        </Box>
      );
    }
    if (entry.group === 'next') {
      return (
        <section className="k-box">
          <h3>Ready to build</h3>
          <p className="rl-muted">Its plan is agreed and nothing it needs is still to come. Start it with Build, on its row in the Roadmap. From there it is built on its own branch, tested, reviewed and merged by itself.</p>
        </section>
      );
    }
    // (one that waits for another slice or its turn: nothing is said here (the owner, 2026-11-27))
    return !slice.hasSpec ? (
      <section className="k-box">
        <div className="k-line">
          <Dot of="no" />
          <b>Its plan is not written yet.</b>
        </div>
        <span className="rl-muted">Nothing is waiting on you.</span>
      </section>
    ) : null;
  }
  if (phase === 'done') {
    // (what it does now, its proof and where it is: the done card)
    return <DoneCard bridge={bridge} entry={entry} act={act} reverted={reverted} />;
  }
  if (entry.group === 'needs') {
    // (approved, and merging by itself is turned off)
    return (
      <>
        <h2 className="rl-s">Waiting on you</h2>
        <section className="k-box">
          <h3>Approved, and not merged</h3>
          <p className="rl-muted">Merging by itself is turned off in Relay's settings, so approved work waits. Turn it on and this is merged at once.</p>
        </section>
      </>
    );
  }
  // (being built, tested, reviewed or merged: nothing is said here, the steps above the tabs say it (the owner, 2026-11-27))
  return null;
}

/**
 * A done slice's card, at the top of its Overview (Part E; the signed-off mock-up, screen B): what was asked (its
 * plan's Outcome, beside what it does now so the two can be compared), what it does now, its proof, where it is,
 * and its files, each opening its change. Read from the engine's one reading (`delivered`); nothing worked out here.
 */
function DoneCard({ bridge, entry, act, reverted }: { bridge: Bridge; entry: SliceEntry; act: SliceActions; reverted?: boolean }) {
  const { slice, milestone } = entry;
  const [asking, setAsking] = useState(false);
  const [reverting, setReverting] = useState(false);
  const delivered = slice.delivered;
  const changes = useView<SliceChanges | null>(bridge, `changes:${slice.specPath}`);
  const files = changes?.from === 'merge' ? changes.files : [];
  const rows: [string, ReactNode][] = [
    ...(slice.outcome ? [['Asked', slice.outcome] as [string, ReactNode]] : []),
    ...(delivered?.doesNow ? [['Does now', delivered.doesNow] as [string, ReactNode]] : []),
    ...(delivered?.proof ? [['Proof', delivered.proof] as [string, ReactNode]] : []),
    ...(delivered ? [['Where', delivered.where] as [string, ReactNode]] : []),
  ];
  return (
    <section className="k-box rl-done" aria-label="Done">
      <Facts rows={rows} />
      {files.length ? (
        <>
          <Label>Files</Label>
          <div className="k-files">
            {files.map((file) => (
              <FileRow key={file.path} oneLine path={file.path} added={file.binary ? null : file.added} removed={file.binary ? null : file.removed} from={file.from ?? undefined} status={file.status === 'added' ? 'added' : file.status === 'removed' ? 'deleted' : 'modified'} title="Open its change" onClick={() => act.openFile(file.path)} />
            ))}
          </div>
        </>
      ) : null}
      {asking ? (
        // (Request changes: the owner says what should change first; only Send passes it on)
        <WordsBox send="Send" hint={`It becomes a new slice in ${milestone.title}, built straight away.`} onSend={(text) => (act.changeDone?.(slice.specPath, text), setAsking(false))} onCancel={() => setAsking(false)} />
      ) : act.changeDone || act.revert ? (
        <div className="k-line">
          {act.changeDone ? <Button onClick={() => setAsking(true)}>Request changes</Button> : null}
          {/* (while a revert of it is being built, or once it is in, it is not offered again) */}
          {/* (a revert is not offered on a revert: Request changes is the way to change it) */}
          {act.revert && !reverted && !slice.reverts ? <Button onClick={() => setReverting(true)}>Revert</Button> : null}
        </div>
      ) : null}
      {reverting ? <RevertDialog title={slice.title} restoreAt={delivered?.restore?.at ?? null} onAnswer={(yes, data) => (setReverting(false), yes ? act.revert?.(slice.specPath, data) : undefined)} /> : null}
    </section>
  );
}

/**
 * Revert's one question (stage 5, screen D), in the app's own dialog: what it does, and, when Relay backed the owner's
 * data up as it added the slice, whether to put that back too, "No" chosen. Its button is the main colour, not red:
 * nothing is thrown away, the revert is a new slice.
 */
export function RevertDialog({ title, restoreAt, onAnswer }: { title: string; /** When the backup from just before the slice was added was made; null: there is none. */ restoreAt: number | null; onAnswer(yes: boolean, restore: boolean): void }) {
  const [restore, setRestore] = useState<'no' | 'yes'>('no');
  return (
    <ConfirmDialog message={`Revert ${title}?`} detail="This makes a new slice that removes its changes from your project." action="Revert" wide={restoreAt !== null} onAnswer={(yes) => onAnswer(yes, restoreAt !== null && restore === 'yes')}>
      {restoreAt !== null ? (
        <>
          <Label>Also restore your data from before this slice?</Label>
          <Choices<'no' | 'yes'>
            label="Also restore your data from before this slice?"
            value={restore}
            onChange={setRestore}
            options={[
              { value: 'no', title: 'No, keep my data as it is', means: 'Your data stays as it is now.' },
              { value: 'yes', title: 'Yes, restore it', means: `Your data goes back to the backup made at ${new Date(restoreAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}, just before this slice was added. Anything you changed since then is lost.` },
            ]}
          />
        </>
      ) : null}
    </ConfirmDialog>
  );
}

/** Overview: what waits on the owner (or how it stands), what sent it back while it is worked on, and its plan as written. */
function Overview({ bridge, entry, act, onTab, reverted }: { bridge: Bridge; entry: SliceEntry; act: SliceActions; onTab(tab: SliceTab): void; reverted?: boolean }) {
  const { slice, phase } = entry;
  return (
    <>
      <Waiting bridge={bridge} entry={entry} act={act} onTab={onTab} reverted={reverted} />
      {/* (while it is worked on: each time it was sent back, and what for. Once done, that is in its History) */}
      {phase !== 'done' ? <SentBackList entry={entry} /> : null}
      {/* (the plan as lists: its checks, its tasks and where it fits; the whole file one click away. It is changed by talking to Lead: "Review plan", in the bar) */}
      {slice.hasSpec ? <PlanLists entry={entry} act={act} /> : <p className="k-empty">Its plan is not written yet.</p>}
    </>
  );
}

/**
 * A slice's plan as lists: its tasks, then the whole plan file, opened in Relay's viewer. Its checks are on
 * Evidence, and what it needs first and unlocks is not shown here (the owner, 2026-11-26 and 27).
 */
function PlanLists({ entry, act }: { entry: SliceEntry; act: SliceActions }) {
  const { slice } = entry;
  const tasks = slice.tasks ?? [];
  return (
    <>
      {/* (its checks are on Evidence, with how each stands and what shows it) */}
      {/* (its tasks are its builder's working notes: once it is done they say nothing to the owner) */}
      {tasks.length && entry.phase !== 'done' ? (
        <>
          <Label>Tasks</Label>
          <div className="rl-plist">
            {tasks.map((task, index) => (
              <div key={index} className="rl-pitem">
                <StatusDot tone={task.done ? 'done' : 'open'} />
                <span>
                  <Inline text={task.text} />
                </span>
              </div>
            ))}
          </div>
        </>
      ) : null}
      <div className="rl-plist">
        <button type="button" className="rl-pitem rl-pgo" onClick={() => act.openFile(slice.specPath)}>
          <Icon name="file" />
          <span>
            The whole plan<span className="rl-sub">{slice.specFile}: its goal, its rules, what must not change and how to check</span>
          </span>
          <span className="rl-muted">Open ›</span>
        </button>
      </div>
    </>
  );
}

const said = (time: SentBack, phase: Phase): { text: string; tone: string } =>
  time.state === 'fixed' ? { text: `Fixed in try ${time.n + 1}`, tone: ' k-chip-done' } : time.state === 'left' ? { text: 'Not fixed', tone: ' k-chip-bad' } : phase === 'build' ? { text: 'Being fixed', tone: '' } : { text: 'Fixed, being checked again', tone: '' };

const namesOf = (time: SentBack) => {
  const names = [...new Set(time.by.map((reviewer) => reviewer.agent))];
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : (names[0] ?? 'The review');
};

/**
 * Each time a slice went back to its builder instead of forward, newest first: which try it ended, who sent it back,
 * what each reviewer asked for in its own words, and whether that is fixed. Nothing when it never was.
 */
export function SentBackList({ entry, now }: { entry: SliceEntry; now?: number }) {
  const times = [...(entry.slice.record?.sentBack ?? [])].reverse();
  if (!times.length) {
    return null;
  }
  return (
    <div className="k-stack">
      <div className="k-label">
        <span>Sent back</span>
        <b>{times.length === 1 ? 'once' : `${times.length} times`}</b>
      </div>
      {times.map((time) => {
        const state = said(time, entry.phase);
        return (
          <section key={`${time.at}-${time.n}`} className="k-box rl-sent">
            <div className="k-line">
              <span className="k-chip k-chip-accent">Try {time.n}</span>
              <b>{time.why === 'tests' ? 'The tests failed' : `${namesOf(time)} asked for changes`}</b>
              <span className="k-grow" />
              <span className={`k-chip k-chip-accent${state.tone}`}>{state.text}</span>
              {now ? <span className="rl-ago">{agoOf(time.at, now)}</span> : null}
            </div>
            {time.why === 'tests' ? (
              <p className="rl-muted">
                {time.command ? <><code>{time.command}</code> did not pass. </> : null}Its builder was given the end of the output and asked to fix it.
              </p>
            ) : (
              time.by.map((reviewer, index) => (
                <details key={`${reviewer.agent}-${index}`} className="k-fold" open={time.state === 'fixing' && time.by.length === 1}>
                  <summary>
                    <b>{reviewer.agent}</b>
                    <span className="rl-muted">{reviewer.said ? 'what it asked for' : 'what it asked for was not kept'}</span>
                  </summary>
                  {reviewer.said ? <Markdown text={reviewer.said} /> : <p className="rl-muted">It was reviewed before Relay kept what reviewers say. Its words are in its chat in this job.</p>}
                </details>
              ))
            )}
          </section>
        );
      })}
    </div>
  );
}

/**
 * Where a slice is, as a row of steps under its title: those behind it ticked, the one it is in marked (turning
 * while agents work, amber when it waits for the owner, red where it stopped), those ahead plain.
 */
export function Steps({ entry, history, now }: { entry: SliceEntry; history: SliceEvent[]; now: number }) {
  const { phase, slice } = entry;
  // (a failed slice stopped while merging when its approved work is still there to merge again; otherwise while building or testing)
  const stoppedAt: Phase = slice.record?.retry === 'merge' ? 'merging' : history.some((event) => event.state === 'reviewing') ? 'review' : history.some((event) => event.state === 'checking') ? 'test' : 'build';
  // (the owner's own review is a step of its path when they review each slice, or when this slice went through it)
  const reviewed = entry.reviewed || phase === 'yours' || history.some((event) => event.state === 'awaiting');
  const path = pathFor(reviewed);
  const at = path.indexOf(phase === 'failed' || phase === 'stopped' ? (stoppedAt as Step) : phase);
  const reached = reachedAt(history);
  // (sent back and not yet through again: the step that sent it back says so, and which try this is stands beside the steps)
  const back = slice.record?.sentBack?.at(-1);
  const sender: Phase | undefined = back?.state === 'fixing' ? (back.why === 'tests' ? 'test' : 'review') : undefined;
  const tries = slice.record?.tries;
  const again = tries && tries.n > 1 && (phase === 'build' || phase === 'test' || phase === 'review');
  return (
    <ol className="rl-steps" aria-label="Where it is">
      {path.map((name, index) => {
        const sentBack = name === sender && index > at && phase !== 'failed';
        const state = phase === 'done' || index < at ? 'past' : index !== at ? (sentBack ? 'back' : 'ahead') : phase === 'failed' ? 'bad' : phase === 'stopped' ? 'stopped' : name === 'yours' || (name === 'plan' && entry.group === 'needs') ? 'you' : 'now';
        const when = name === 'plan' ? undefined : reached[name];
        return (
          <li key={name} className={`rl-step rl-step-${state}`} aria-current={index === at && phase !== 'done' ? 'step' : undefined} title={`${PHASE_MEANS[name]}${/[.?!]$/.test(PHASE_MEANS[name]) ? '' : '.'}${when && index <= at ? ` Reached ${agoOf(when, now)}.` : ''}${state === 'bad' ? ' It stopped here.' : state === 'stopped' ? ' You stopped it here; its work is kept.' : ''}${sentBack ? ` It sent the slice back to be fixed${when ? ` ${agoOf(when, now)}` : ''}, and comes round again after the fix.` : ''}`}>
            {state === 'now' && name !== 'plan' ? <StatusDot tone="work" /> : sentBack ? <Icon name="debug-step-back" /> : <StatusDot tone={state === 'past' ? 'done' : state === 'you' ? 'needs' : state === 'bad' ? 'bad' : state === 'now' ? 'accent' : 'quiet'} />}
            {PHASE_NAME[name]}
            {sentBack ? <span className="rl-step-note">sent it back</span> : null}
          </li>
        );
      })}
      {again ? (
        <li className="rl-step rl-step-try" title={`It was sent back ${tries.n === 2 ? 'once' : `${tries.n - 1} times`}. It gets ${tries.of} tries before Relay stops and asks.`}>
          Try {tries.n} of {tries.of}
        </li>
      ) : null}
    </ol>
  );
}

/** Evidence: each check the plan lists, how it stands, and what shows it. The owner's own review is asked above it when it waits for them. */
function EvidenceTab({ entry, act, now }: { entry: SliceEntry; act: SliceActions; now: number }) {
  const { slice, phase } = entry;
  if (!slice.hasSpec) {
    return <p className="rl-muted">Its plan is not written yet, so it has no checks.</p>;
  }
  return (
    <>
      {/* (waiting for the owner's review: what is asked of them, above the evidence they judge it from) */}
      {phase === 'yours' ? <SliceReview entry={entry} act={act} /> : null}
      {/* (each check once: what it asks, how it stands, and what shows it) */}
      <Checks entry={entry} act={act} now={now} />
    </>
  );
}

/** A sentence with the code in it set as code: what agents write between backticks. */
export function Inline({ text }: { text: string }) {
  const parts = text.split('`');
  // (an odd backtick left open is left as written)
  if (parts.length < 3 || parts.length % 2 === 0) {
    return <>{text}</>;
  }
  return <>{parts.map((part, index) => (index % 2 ? <code key={index}>{part}</code> : part))}</>;
}

type Evidence = NonNullable<SliceEntry['slice']['evidence']>[number];

/** How one check stands, from its ruling and from what was recorded for it on the code as it is now. */
export function checkStanding(status: 'met' | 'not-met' | 'unknown' | null | undefined, evidence: Evidence[]): { word: string; tone: 'done' | 'bad' | 'work' | 'quiet' } {
  if (status === 'met') {
    return { word: 'Met', tone: 'done' };
  }
  if (status === 'not-met') {
    return { word: 'Not met', tone: 'bad' };
  }
  const now = evidence.filter((item) => item.current);
  if (now.some((item) => item.result === 'failed')) {
    return { word: 'Shown not to hold', tone: 'bad' };
  }
  // (what its builder showed is not a ruling: it is met when the code review says so)
  if (now.some((item) => item.result === 'passed')) {
    // (ruled on, and no reviewer could check it: it stays as its builder showed it)
    return status === 'unknown' ? { word: 'Shown by its builder · no reviewer checked it', tone: 'work' } : { word: 'Shown · waits for code review', tone: 'work' };
  }
  return status === 'unknown' ? { word: 'No reviewer checked it', tone: 'quiet' } : { word: 'Nothing shown yet', tone: 'quiet' };
}

/** One thing recorded for a check, as a line: who, what it showed, the files to open, when. */
function EvidenceLine({ item, act, now }: { item: Evidence; act: SliceActions; now: number }) {
  const who = item.kind === 'review' ? `${item.by || 'A reviewer'} ruled, in code review` : item.kind === 'tests' ? 'Relay ran the tests' : `${item.by || 'An agent'} showed`;
  const said = item.kind === 'review' ? (item.result === 'passed' ? 'It is met.' : item.text || 'It is not shown to be met.') : item.text;
  return (
    <div className="rl-evl">
      <Dot of={item.result === 'passed' ? 'ok' : item.result === 'failed' ? 'bd' : 'no'} />
      <span className="rl-evl-main">
        <span className="rl-evl-who">
          {who} · {agoOf(item.at, now)}
        </span>
        <span>
          <Inline text={said} />
        </span>
        {item.files.length ? (
          <span className="rl-ev-files">
            {item.files.map((file) => (
              <button type="button" key={file} className="rl-ev-file" title="Open this file" onClick={() => act.openFile(file)}>
                <code>{file}</code>
              </button>
            ))}
          </span>
        ) : null}
      </span>
    </div>
  );
}

/** Evidence from code that has since changed: kept, folded away, and not counted. */
function Older({ items, act, now }: { items: Evidence[]; act: SliceActions; now: number }) {
  return items.length ? (
    <details className="k-fold rl-ev-older">
      <summary>
        {items.length} from older code: kept, not counted
      </summary>
      {items.map((item) => (
        <EvidenceLine key={item.id} item={item} act={act} now={now} />
      ))}
    </details>
  ) : null;
}

/**
 * A slice's checks, once: what each asks, and (from the moment something is built) how it stands and
 * what shows it, on the code as it is now. With them, the run of the tests Relay made on that code.
 * Evidence from older code is folded under each.
 */
function Checks({ entry, act, now }: { entry: SliceEntry; act: SliceActions; now: number }) {
  const { slice, phase } = entry;
  /** The checks whose fold was changed by hand: one not met starts open, every other closed. */
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const evidence = [...(slice.evidence ?? [])].reverse();
  const counted = checksOf(slice);
  // (before anything is built there is nothing to say of how a check stands)
  const built = evidence.length > 0 || counted.ruled;
  const tests = evidence.filter((item) => item.checkId === null);
  const lastRun = tests.find((item) => item.current);
  const checks = slice.checks ?? [];
  // (evidence for a check the plan no longer lists is still shown, under its id)
  const stray = [...new Set(evidence.filter((item) => item.checkId !== null && !checks.some((check) => check.id === item.checkId)).map((item) => item.checkId as string))];
  const cards = [...checks, ...stray.map((id) => ({ id, text: `A check the plan no longer lists (${id})`, kind: null, status: null, why: null, evidence: [] as string[] }))].map((check) => {
    const own = evidence.filter((item) => item.checkId === check.id);
    return { ...check, now: own.filter((item) => item.current), older: own.filter((item) => !item.current), standing: checkStanding(check.status, own) };
  });
  const met = cards.filter((card) => card.standing.tone === 'done').length;
  return (
    <>
      <div className="k-label">
        <span>Checks</span>
        <b className={built && met === cards.length ? 'rl-ok-text' : ''}>{built ? `${met} of ${cards.length} met` : slice.status === 'draft' ? 'not agreed yet' : slice.status === 'drifted' ? 'changed since they were agreed' : 'agreed'}</b>
      </div>
      <div className="k-stack">
        {evidence.length ? (
          <div className={`rl-ev-tests${lastRun ? (lastRun.result === 'passed' ? ' rl-ev-pass' : ' rl-ev-fail') : ''}`}>
            <Dot of={lastRun ? (lastRun.result === 'passed' ? 'ok' : 'bd') : 'no'} />
            <span className="rl-evl-main">
              <b>{lastRun ? (lastRun.result === 'passed' ? 'The tests pass on this code' : 'The tests fail on this code') : 'Relay has not run the tests on this code yet'}</b>
              {lastRun ? (
                <span className="rl-evl-who">
                  <Inline text={`\`${lastRun.text.replace(/: /, '`: ')}`} /> · run by Relay {agoOf(lastRun.at, now)}
                </span>
              ) : null}
              <Older items={tests.filter((item) => item !== lastRun)} act={act} now={now} />
            </span>
          </div>
        ) : null}
        {cards.map((card) => {
          // One line each: what it asks and how it stands. What shows it is a click away; one that is not met is open already
          const open = (built && card.standing.tone === 'bad') !== toggled.has(card.id);
          return (
            <section key={card.id} className={`rl-evc rl-evc-${built ? card.standing.tone : 'quiet'}`}>
              <button type="button" className="rl-evc-head rl-evc-toggle" aria-expanded={open} title={open ? 'Hide what shows it' : 'Show what shows it'} onClick={() => setToggled((current) => new Set(current.has(card.id) ? [...current].filter((id) => id !== card.id) : [...current, card.id]))}>
                <Chevron open={open} />
                <Dot of={!built ? 'no' : card.standing.tone === 'done' ? 'ok' : card.standing.tone === 'bad' ? 'bd' : card.standing.tone === 'work' ? 'wk' : 'no'} />
                <span className="rl-evc-text">
                  <Inline text={card.text} />
                </span>
                {built ? <span className={`k-chip k-chip-${card.standing.tone}`}>{card.standing.word}</span> : null}
              </button>
              {open ? (
                <>
                  {/* (how it is to be proved, and, with nothing recorded for it, what its ruling named) */}
                  <span className="rl-k">
                    {card.kind ? { product: 'Proved in the product', tests: 'Proved by tests', hand: 'Proved by hand' }[card.kind] : 'Judged by the reviewers'}
                    {!card.now.length && card.status === 'met' && card.evidence.length ? ` · shown by ${card.evidence.slice(0, 2).join(', ')}${card.evidence.length > 2 ? ` and ${card.evidence.length - 2} more` : ''}` : ''}
                    {/* (a check proved by tests says why it is not, whatever else was shown for it) */}
                    {(!card.now.length || card.kind === 'tests') && card.status === 'not-met' && card.why ? ` · ${card.why}` : ''}
                  </span>
                  {card.now.map((item) => (
                    <EvidenceLine key={item.id} item={item} act={act} now={now} />
                  ))}
                  <Older items={card.older} act={act} now={now} />
                </>
              ) : null}
            </section>
          );
        })}
        {!cards.length ? <p className="rl-muted">Its plan lists no checks. They go under "## Acceptance" in its file.</p> : null}
        {!evidence.length && slice.record && (phase === 'done' || phase === 'failed') ? (
          <div className="k-line">
            <span className="rl-muted">What showed each check was not kept for this slice: it is from before Relay kept evidence.</span>
          </div>
        ) : null}
      </div>
    </>
  );
}

/** What each kind of entry was, said by the badge on its agent's initial: a codicon in Relay's status colours (the signed-off mock-up, A2). */
const ACTIVITY_MARK: Record<ActivityKind, [icon: string, tone: string, label: string]> = {
  plan: ['checklist', 'quiet', 'Plan agreed'],
  handover: ['arrow-right', 'quiet', 'Handed over'],
  built: ['edit', 'work', 'Changes'],
  covers: ['link', 'work', 'Covered by tests'],
  passed: ['beaker', 'done', 'Tests passed'],
  failed: ['error', 'bad', 'Failed'],
  asked: ['request-changes', 'bad', 'Asked for changes'],
  sentback: ['reply', 'bad', 'Sent back'],
  withfixes: ['verified', 'done', 'Approved with small fixes'],
  ruled: ['law', 'done', 'Ruled on a disputed finding'],
  approved: ['check', 'done', 'Approved'],
  yours: ['eye', 'needs', 'Your review'],
  youapproved: ['pass-filled', 'done', 'You approved'],
  youchanges: ['request-changes', 'bad', 'You asked for changes'],
  added: ['git-merge', 'done', 'Added to the project'],
  note: ['info', 'quiet', 'Noted'],
  step: ['circle-small', 'quiet', 'A step'],
};
/** A check's size in a word (D.4). */
/** The steps a try is said with: a check is said with its size and its round, and what comes after it is the slice's, not a try's. */
const TRIED = new Set(['Build', 'Test']);
type Detail = NonNullable<ActivityEntry['detail']>;
/** Each check proved by tests with the tests named for it (stage 4, the mock-up's A): New, Reused, or No test. */
function CoversList({ covers }: { covers: NonNullable<Detail['covers']> }) {
  return (
    <>
      {covers.map((check) => (
        <div key={check.n} className="k-tl-said">
          <div className="k-line">
            <b>Check {check.n}</b>
          </div>
          <div className="k-stack">
            <span>
              <Inline text={check.text} />
            </span>
            {check.tests.length ? (
              check.tests.map((test, at) => (
                <div key={at} className="k-line">
                  <span className={`k-chip${test.reused ? '' : ' k-chip-work'}`}>{test.reused ? 'Reused' : 'New'}</span>
                  <code>{test.test}</code>
                </div>
              ))
            ) : (
              <div className="k-line">
                <span className="k-chip k-chip-bad">No test</span>
              </div>
            )}
          </div>
        </div>
      ))}
    </>
  );
}

/** Points a check raised (stage 4): Must or Small, where, what; the builder's answer and the reviewer's ruling under each. */
function FindingsList({ findings, who }: { findings: NonNullable<Detail['findings']>; /** The reviewer that raised them, when the entry is its. */ who?: string }) {
  return (
    <>
      {findings.map((one, at) => (
        <div key={at} className="k-tl-said">
          <div className="k-line">
            <span className={`k-chip${one.severity === 'must' ? ' k-chip-bad' : ''}`}>{one.severity === 'must' ? 'Must' : 'Small'}</span>
            {one.where ? <code>{one.where}</code> : null}
          </div>
          <div className="k-stack">
            <span>
              <Inline text={one.text} />
            </span>
            {one.answer ? (
              <div className="k-line">
                <b>{one.answer.by}</b>
                <span className={`k-chip ${one.answer.state === 'fixed' ? 'k-chip-done' : 'k-chip-needs'}`}>{one.answer.state === 'fixed' ? 'Fixed' : 'Disputed'}</span>
                {one.answer.why ? (
                  <span>
                    <Inline text={one.answer.why} />
                  </span>
                ) : null}
              </div>
            ) : null}
            {one.ruling ? (
              <div className="k-line">
                <b>{who ?? 'Reviewer'}</b>
                <span className={`k-chip ${one.ruling.state === 'kept' ? 'k-chip-bad' : 'k-chip-done'}`}>{one.ruling.state === 'dropped' ? 'Dropped' : one.ruling.state === 'fixed' ? 'Fixed' : 'Kept'}</span>
                {one.ruling.why ? (
                  <span>
                    <Inline text={one.ruling.why} />
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      ))}
    </>
  );
}

const ChevronLine = () => (
  <svg className="k-chev" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" />
  </svg>
);

/** A piece of an Activity line: words, an agent's name, code, a commit, or the lines it added and removed. */
function Part({ part }: { part: ActivityPart }) {
  return 'words' in part ? <>{part.words}</> : 'name' in part ? <b>{part.name}</b> : 'code' in part ? <code>{part.code}</code> : 'commit' in part ? <code className="k-code">{part.commit}</code> : <Delta added={part.added} removed={part.removed} />;
}

/**
 * Activity (stage 3, the signed-off mock-up's A2): what happened to the slice as one timeline, under the names of its
 * steps, one line per entry (from `activityOf`, the one rule). Each line has its agents' initials in their own
 * colours, the kind a small badge on them; what it holds (a brief, the plan, what the reviewers said, the files with
 * their reasons) unfolds from it. "Show every step" adds the files read and the commands run behind each line.
 */
function ActivityTab({ bridge, entry, act, now }: { bridge: Bridge; entry: SliceEntry; act: SliceActions; now: number }) {
  const { specPath } = entry.slice;
  const entries = useView<ActivityEntry[]>(bridge, `activity:${specPath}`);
  const changes = useView<SliceChanges | null>(bridge, `changes:${specPath}`);
  if (entries === undefined) {
    return <p className="k-empty">Reading what happened…</p>;
  }
  if (!entries.length) {
    return <p className="k-empty">{entry.phase === 'plan' ? 'Nothing has happened yet: it has not been built.' : 'What happened before Relay kept a record of it is not recorded.'}</p>;
  }
  return <Activity entries={entries} files={changes?.files ?? []} act={act} now={now} />;
}

/** The timeline itself, from the slice's Activity entries; `files` are its change as it stands, to open a file's lines from. */
export function Activity({ entries, files: changed, act, now, every: everyAtFirst = false }: { entries: ActivityEntry[]; files: SliceChanges['files']; act: SliceActions; now: number; every?: boolean }) {
  const [every, setEvery] = useState(everyAtFirst);
  const steps = entries.filter((one) => one.kind === 'step').length;
  // (each agent its own colour, in the order they first appear; Relay and You their own)
  const hues = new Map<string, string>();
  for (const one of entries) {
    for (const actor of one.actors) {
      if (actor.name !== 'Relay' && actor.name !== 'You' && !hues.has(actor.name)) {
        hues.set(actor.name, `k-tl-c${(hues.size % 4) + 1}`);
      }
    }
  }
  const hue = (name: string) => (name === 'Relay' ? 'k-tl-relay' : name === 'You' ? 'k-tl-you' : (hues.get(name) ?? 'k-tl-c1'));
  const heading = (one: ActivityEntry) => `${one.step}${one.try > 1 && TRIED.has(one.step) ? ` · try ${one.try}` : ''}`;
  const shown = entries.filter((one) => every || one.kind !== 'step');
  const groups: { heading: string; entries: ActivityEntry[] }[] = [];
  for (const one of shown) {
    const last = groups.at(-1);
    if (last && last.heading === heading(one)) {
      last.entries.push(one);
    } else {
      groups.push({ heading: heading(one), entries: [one] });
    }
  }
  const who = (actor: ActivityEntry['actors'][number]) =>
    actor.sessionId ? (
      <button type="button" className="k-tl-who" title={`Open ${actor.name}'s chat in this job`} onClick={() => act.openChat(actor.sessionId as string)}>
        {actor.name}
      </button>
    ) : (
      <b className="k-tl-who">{actor.name}</b>
    );
  const whoAll = (one: ActivityEntry) => one.actors.map((actor, at) => <Fragment key={`${actor.name}-${at}`}>{at ? ' and ' : ''}{who(actor)}</Fragment>);
  /** The files of an entry, as the kit's Changes without its head: each with its reason (the entry says who). */
  const filesOf = (files: NonNullable<NonNullable<ActivityEntry['detail']>['files']>) => (
    <div data-diffs="">
      <Changes
        head={false}
        files={files.map((file) => ({ ...(changed.find((one) => one.path === file.path) ?? { from: null, status: 'changed' as const, binary: false, big: false, hunks: [] }), path: file.path, added: file.added, removed: file.removed, who: '', why: file.why }))}
        notes={{}}
        onNotes={() => undefined}
        onOpen={(path) => act.openFile(path)}
        onHistory={(path) => act.openFile(path, 'history')}
      />
    </div>
  );
  const more = (one: ActivityEntry): ReactNode => {
    const detail = one.detail;
    if (!detail) {
      return null;
    }
    // (what a check found, or what tests prove the checks: drawn as reviewers' words are, each a chip and its words)
    const listed = detail.covers?.length ? <CoversList covers={detail.covers} /> : detail.findings?.length ? <FindingsList findings={detail.findings} who={one.kind === 'built' ? undefined : one.actors[0]?.name} /> : null;
    if (listed || detail.files?.length) {
      return (
        <>
          {listed}
          {detail.files?.length ? filesOf(detail.files) : null}
        </>
      );
    }
    if (detail.said?.length) {
      return detail.said.map((said, at) => (
        <div key={`${said.agent}-${at}`} className="k-tl-said">
          <b>{said.agent}</b>
          <Markdown text={said.text} />
        </div>
      ));
    }
    return detail.text ? (
      <div className="k-tl-md">
        <Markdown text={detail.text} />
      </div>
    ) : null;
  };
  const line = (one: ActivityEntry, key: string) => {
    if (one.kind === 'step') {
      return (
        <div key={key} className="k-tl-step">
          <span className="k-tl-dot" aria-hidden="true" />
          <span className="k-tl-text">
            {whoAll(one)}{' '}
            {one.parts.map((part, at) => (
              <Part key={at} part={part} />
            ))}
          </span>
        </div>
      );
    }
    const [icon, tone, label] = ACTIVITY_MARK[one.kind];
    // (a failed test run is a beaker, as a passing one is)
    const mark = one.kind === 'failed' && one.parts.some((part) => 'code' in part) ? 'beaker' : icon;
    const chips = (
      <span className="k-tl-chips" role="img" aria-label={label} title={label}>
        {one.actors.map((actor, at) => (
          <span key={`${actor.name}-${at}`} className={`k-tl-chip ${hue(actor.name)}`}>
            {actor.name.charAt(0)}
            {at === one.actors.length - 1 ? (
              <span className={`k-tl-badge k-tl-${tone}`}>
                <span className={`codicon codicon-${mark}`} aria-hidden="true" />
              </span>
            ) : null}
          </span>
        ))}
      </span>
    );
    const words = (
      <span className="k-tl-text">
        {whoAll(one)}{' '}
        {one.parts.map((part, at) => (
          <Part key={at} part={part} />
        ))}
      </span>
    );
    const time = <span className="k-tl-when">{dayOf(one.at, now)}</span>;
    const inside = more(one);
    return inside ? (
      <details key={key} className="k-tl-ev">
        <summary className="k-tl-line">
          {chips}
          {words}
          <ChevronLine />
          {time}
        </summary>
        <div className="k-tl-more">{inside}</div>
      </details>
    ) : (
      <div key={key} className="k-tl-ev">
        <div className="k-tl-line">
          {chips}
          {words}
          {time}
        </div>
      </div>
    );
  };
  return (
    <div className="k-stack">
      {steps ? (
        <div className="k-line">
          <Switch on={every} onChange={setEvery} label="Show every step" />
          <span>Show every step</span>
          <span className="k-hint">files read and commands run: {steps} more</span>
        </div>
      ) : null}
      <div className="k-tl k-tl-a2">
        {groups.map((group, at) => (
          <Fragment key={`${group.heading}-${at}`}>
            <div className="k-label k-tl-head">
              <span>{group.heading}</span>
            </div>
            {group.entries.map((one, index) => line(one, `${at}-${index}`))}
          </Fragment>
        ))}
      </div>
    </div>
  );
}

/** What an agent was doing for the slice when it was given knowledge, in a few words. */
const ROLE_SAYS: Record<SliceKnowledge['role'], string> = { lead: 'in charge of the build', build: 'built it', check: 'checked it', review: 'reviewed it', other: 'helped' };
/** A size in tokens, counted roughly (four characters to a token), as the Knowledge screen counts. */
const tokensOf = (characters: number) => {
  const tokens = Math.round(characters / 4);
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(tokens >= 10_000 ? 0 : 1)}k tokens` : `${tokens} tokens`;
};

/** One agent's share of the knowledge given during a slice's work: the topics it was given, in the order they were. */
export function knowledgeByAgent(given: SliceKnowledge[]): { key: string; agent: string; role: SliceKnowledge['role']; task: string | null; current: boolean; rows: SliceKnowledge[] }[] {
  const groups = new Map<string, { key: string; agent: string; role: SliceKnowledge['role']; task: string | null; current: boolean; rows: SliceKnowledge[] }>();
  for (const row of given) {
    const key = `${row.runId}:${row.sessionId}`;
    const group = groups.get(key) ?? { key, agent: row.agent, role: row.role, task: row.task, current: row.current, rows: [] };
    group.rows.push(row);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/**
 * Knowledge: which topics each agent that worked on the slice was given, whether in full or only the contents
 * page, when, and how large. From the engine's record of what was sent, over every build of the slice.
 */
function KnowledgeTab({ bridge, entry, act, now }: { bridge: Bridge; entry: SliceEntry; act: SliceActions; now: number }) {
  const specPath = entry.slice.specPath;
  const given = useView<HostResult<'host.plan.knowledge'>>(bridge, `given:${specPath}`);
  if (!given) {
    return <Spinner label="Reading what its agents were given" />;
  }
  if (!given.length) {
    return <Empty>{entry.slice.record ? 'No knowledge was given to the agents that worked on this slice.' : 'Nothing yet. Knowledge is given to agents when the slice is built, and what each was given shows here.'}</Empty>;
  }
  const groups = knowledgeByAgent(given);
  const topics = new Set(given.map((row) => row.topic)).size;
  return (
    <div className="k-stack">
      <Hint>
        {topics} topic{topics === 1 ? '' : 's'} given to {groups.length} agent{groups.length === 1 ? '' : 's'}, about {tokensOf(given.reduce((sum, row) => sum + row.characters, 0))} in all.
      </Hint>
      {groups.map((group) => (
        <Panel key={group.key} title={`${group.agent || 'An agent'}, ${ROLE_SAYS[group.role]}${group.current ? '' : ' (an earlier build)'}`} open>
          {group.rows.map((row) => (
            <Row
              key={`${row.topic}:${row.hash}:${row.full}`}
              title={row.title ?? row.topic}
              when={agoOf(row.at, now)}
              sub={`${row.full ? 'In full' : 'Its contents page only'} · ${tokensOf(row.characters)}${row.notResent ? ` · asked for again ${row.notResent === 1 ? 'once' : `${row.notResent} times`}, unchanged, so not sent again` : ''}${row.known === false ? ' · no longer in the project\'s knowledge' : ''}`}
              onClick={row.known !== false && act.openTopic ? () => act.openTopic?.(row.topic) : undefined}
            />
          ))}
        </Panel>
      ))}
    </div>
  );
}

/** The owner's notes on a slice's change, kept while the window is open, so a tab switch or a new view loses none. */
const drafts = new Map<string, Record<string, string>>();

/**
 * Changes: what the slice changed, line by line, from git (Relay's own diff viewer, docs/plans/relay-app.md, A.7):
 * in its copy as it is now while it is built, as merged once it is in. Notes on lines go where the engine says.
 */
function ChangesTab({ bridge, entry, act }: { bridge: Bridge; entry: SliceEntry; act: SliceActions }) {
  const { specPath } = entry.slice;
  const changes = useView<SliceChanges | null>(bridge, `changes:${specPath}`);
  const [notes, setNotes] = useState<Record<string, string>>(() => drafts.get(specPath) ?? {});
  const keep = (next: Record<string, string>) => {
    drafts.set(specPath, next);
    setNotes(next);
  };
  if (changes === undefined) {
    return <p className="k-empty">Reading its changes…</p>;
  }
  if (!changes) {
    return <p className="k-empty">{entry.phase === 'plan' ? 'Nothing is built yet: its changes show here once it is.' : 'Its changes are not to be found: its copy is gone and it was not merged.'}</p>;
  }
  const go = changes.notes;
  return (
    <>
      <p className="rl-muted">
        {changes.from === 'merge' ? (
          <>
            As merged into your project: <code>{changes.base}</code> → <code>{changes.tip}</code>.
          </>
        ) : (
          <>
            In its own copy, as it is now, against where it started (<code>{changes.base}</code>).
          </>
        )}
      </p>
      <Changes
        files={changes.files}
        notes={notes}
        onNotes={keep}
        empty={changes.from === 'copy' ? 'Nothing changed yet: its builder is still reading.' : 'Its merge changed no files.'}
        onOpen={changes.from === 'copy' ? undefined : (file) => act.openFile(file)}
        onHistory={(file) => act.openFile(file, 'history')}
        send={go && act.notes ? { label: go.label, to: go.to, run: (text) => void act.notes?.(specPath, text).then((sent) => sent && keep({})) } : undefined}
      />
    </>
  );
}


/**
 * A slice started from a chat, as its card in the reply (stage 2, B.3; the signed-off mock-up, screen A): how it
 * stands, where it belongs, its steps and its checks, with the two things that can be done from there. Change the
 * plan stops it first when it is being built, and opens the chat with the Lead about its plan.
 */
export function SliceCard({ entry, act, now: given, onOpen }: { entry: SliceEntry; act: SliceActions; /** The time now; left out, the shared clock's (`useClock`). */ now?: number; onOpen(): void }) {
  const now = useClock(given);
  const { slice, milestone, phase } = entry;
  const stands = standingOf(entry);
  const building = phase === 'build' || phase === 'test' || phase === 'review';
  return (
    <section className="k-box rl-slicecard" aria-label={slice.title}>
      <div className="k-line">
        <span className={`k-chip${stands.tone === 'quiet' ? '' : ` k-chip-${stands.tone}`}`}>{stands.word}</span>
        <span className="k-hint">
          {milestone.title} · slice {entry.n}
        </span>
      </div>
      <h3>
        <Button variant="link" onClick={onOpen}>
          {slice.title}
        </Button>
      </h3>
      <Steps entry={entry} history={[]} now={now} />
      <Checks entry={entry} act={act} now={now} />
      {act.refine || (building && act.stop) ? (
        <div className="k-line">
          {act.refine && phase !== 'done' ? <Button onClick={() => (building && act.stop?.(slice.specPath), act.refine?.(slice.specPath))}>Change the plan</Button> : null}
          {building && act.stop ? <Button onClick={() => act.stop?.(slice.specPath)}>Stop</Button> : null}
        </div>
      ) : null}
    </section>
  );
}

/** The slice page: where it is, its title and its one line, and its tabs. */
export function SlicePage({ bridge, entry, tab, onTab, act, history, now: given, entries = [], onSlice }: { bridge: Bridge; entry: SliceEntry; tab: SliceTab; onTab(tab: SliceTab): void; act: SliceActions; history: SliceEvent[]; /** The time now; left out, the shared clock's (`useClock`). */ now?: number; /** Every slice, for the ones it is linked to (stage 5). */ entries?: SliceEntry[]; onSlice?(specPath: string): void }) {
  const now = useClock(given);
  const { slice, milestone, phase } = entry;
  const links = linksOf(entry, entries);
  const work = slice.record?.workChat ?? null;
  const runId = slice.copyRunId ?? slice.record?.runId ?? null;
  const stands = standingOf(entry);
  // (opening a done slice the owner has not looked at yet clears its dot on Home)
  const unseen = phase === 'done' && slice.delivered?.seen === false;
  useEffect(() => {
    if (unseen) {
      act.seen?.(slice.specPath);
    }
  }, [slice.specPath, unseen]);
  return (
    <>
      <PageTitle>{slice.reverts ? `Revert: ${slice.title.replace(/^Revert\s+/, '')}` : slice.title}</PageTitle>
      {/* (its buttons are all in the bar, on every tab: its chat, the plan to agree when there is one. No More menu (the owner,
          2026-11-28): a build is stopped from the Board or its chat, and a slice is taken out by asking Lead) */}
      <ActionBar>
        <BarActions
          actions={[
            // (a chat with Lead about this slice's plan, to talk it through or have it changed; not once it is done)
            slice.hasSpec && act.refine && phase !== 'done' ? { label: 'Review plan', icon: 'comment-discussion', title: 'Opens a chat with Lead about this plan: talk it through, or say what you want changed', run: () => act.refine?.(slice.specPath) } : null,
            // (the chat of whoever works on it now, else the one that last had something to show; none, no button: `workChat`)
            work ? { label: 'Open its work', title: `Opens ${work.agent}'s chat`, run: () => act.openChat(work.sessionId) } : null,
            // (a failed slice whose plan was changed since, by Review plan or Fix it with Lead, is agreed here too: Try again builds it only once it is)
            (phase === 'plan' || phase === 'failed') && slice.hasSpec && (slice.status === 'draft' || slice.status === 'drifted') && { label: 'Agree the plan', primary: true, title: 'Agrees its outcome and its checks. It does not start a build', run: () => act.agree(slice.specPath) },
            // (an agreed plan, or a stopped build: built now if it can be, else as soon as it can; one already asked for can be taken back)
            (phase === 'plan' || phase === 'stopped') && slice.hasSpec && entry.group !== 'needs' && act.buildWhenReady && !slice.queued && { label: slice.blockedOn.length ? 'Build when ready' : 'Build', primary: true, title: slice.blockedOn.length ? `Starts by itself when ${slice.blockedOn.join(' and ')} ${slice.blockedOn.length > 1 ? 'are' : 'is'} in` : phase === 'stopped' ? 'Carries on from its kept work' : 'Starts it now, or as soon as a build slot frees', run: () => act.buildWhenReady?.(slice.specPath) },
            slice.queued && act.unqueue && { label: 'Take it out of the queue', title: 'It then waits for you to build it', run: () => act.unqueue?.(slice.specPath) },
          ]}
        />
      </ActionBar>
      <About
        // (where it belongs, then how it stands in the same word and colour as its row in every list: one reading, standingOf)
        where={
          <>
            {/* (the check's size, as the one badge the Board and the Roadmap show too; a project with no tests says so: decision 9) */}
            {milestone.title} · slice {entry.n}
            {slice.checkSize ? <> <CheckBadge size={slice.checkSize} /></> : null}
            {slice.record?.notProven ? ' · not proven by tests' : ''} {milestone.record ? <code className="k-code">{milestone.record.branch}</code> : null} {slice.record?.mergeCommit ? <code className="k-code">{slice.record.mergeCommit}</code> : null}
          </>
        }
        chip={<span className={`k-chip${stands.tone === 'quiet' ? '' : ` k-chip-${stands.tone}`}`}>{stands.word}</span>}
        // (its name is in the page's bar, which stays in sight: not said again here, the owner 2026-11-29)
        // (the slice it follows or reverts, and those that follow or revert it: a quiet link each, on both pages)
        after={links.map((link) => (
          <Button key={`${link.kind}:${link.entry.slice.specPath}`} to size="sm" className="k-follow" onClick={() => onSlice?.(link.entry.slice.specPath)}>
            {LINK_WORD[link.kind]} {link.entry.n} · {link.entry.slice.title}
          </Button>
        ))}
      >
        {phase === 'done' && slice.delivered ? null : slice.outcome || lineOf(slice)}
      </About>
      {/* (its steps while it is on its way; once done, every one is green and its chip says Done) */}
      {phase === 'done' ? null : <Steps entry={entry} history={history} now={now} />}
      <div className="k-tabs" role="tablist">
        {SLICE_TABS.map(([id, label]) => (
          <button type="button" key={id} role="tab" className="k-tab" aria-selected={tab === id} onClick={() => onTab(id)}>
            {label}
          </button>
        ))}
      </div>
      {tab === 'overview' ? <Overview bridge={bridge} entry={entry} act={act} onTab={onTab} reverted={links.some((link) => link.kind === 'revertedBy')} /> : null}
      {tab === 'evidence' ? <EvidenceTab entry={entry} act={act} now={now} /> : null}
      {tab === 'changes' ? <ChangesTab bridge={bridge} entry={entry} act={act} /> : null}
      {/* (Activity: what happened to it, as one timeline under its steps) */}
      {tab === 'activity' ? <ActivityTab bridge={bridge} entry={entry} act={act} now={now} /> : null}
      {tab === 'knowledge' ? <KnowledgeTab bridge={bridge} entry={entry} act={act} now={now} /> : null}
      {/* (Git: where it merges, then where its work is in git, each part a panel) */}
      {tab === 'git' ? (
        <div className="k-stack">
          <Panel title="Where it merges" open>
            <div className="git-body">
              <Facts
                rows={[
                  // (a milestone branch only for one left by an earlier version: it is brought into the project as it is)
                  ['Merges into', milestone.record ? <><Code>{milestone.record.branch}</Code>, then <Code>{milestone.record.baseBranch ?? 'your branch'}</Code></> : 'Your project, once it is proven'],
                  ['Merged', slice.record?.mergeCommit ? <>Into <Code>{slice.record.mergedInto ?? 'your branch'}</Code> as <Code>{slice.record.mergeCommit}</Code></> : phase === 'done' ? 'Yes' : 'Not yet'],
                ]}
              />
            </div>
          </Panel>
          {runId ? <JobGit bridge={bridge} runId={runId} now={now} /> : <p className="rl-muted">It has no branch or worktree yet: they are made when it is built.</p>}
        </div>
      ) : null}
    </>
  );
}
