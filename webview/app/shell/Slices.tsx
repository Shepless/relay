import { sliceTarget } from '../../../src/shared/contracts/product';
import type { Running } from '../next/RunControl';
import { useState, type ReactNode } from 'react';
import type { JobView } from '../../../src/shared/contracts/jobView';
import type { Work, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { Failure, SentBack, SliceEvent, SliceKnowledge } from '../../../src/shared/contracts/slices';
import type { Bridge, HostResult } from '../bridge';
import { useView } from '../views';
import { Button } from '../Button';
import { ActionBar, PageTitle } from '../inside';
import { About, BarActions, Box, Changes, Code, Empty, Facts, Hint, Label, Mark, PaneBar, Row, Spinner } from '../kit';
import type { SliceChanges } from '../../../src/shared/contracts/git';
import { JobGit } from '../next/GitPanel';
import { Markdown } from '../Markdown';
import { Chevron, Panel, useHolding } from '../kit/Panel';
import type { InboxRow } from '../next/Needs';
import { useQuery } from '../query';
import { Icon } from '../ui';
import { PHASE_MEANS, PHASE_NAME, pathFor, detailOf, agentsOf, agoOf, checksOf, inGroup, lineOf, reachedAt, revisionStories, standingOf, tasksFor, timelineOf, type Phase, type SliceEntry } from './model';

/** A slice's page has these views: what waits on the owner with its plan, what shows its checks are met, what happened to it, where its work is in git, and the knowledge its agents were given. */
export type SliceTab = 'overview' | 'evidence' | 'changes' | 'history' | 'git' | 'knowledge';
export const SLICE_TABS: [SliceTab, string][] = [['overview', 'Overview'], ['evidence', 'Evidence'], ['changes', 'Changes'], ['history', 'History'], ['git', 'Git'], ['knowledge', 'Knowledge']];

/** What can be done about a slice from its page. Each is one request. */
export interface SliceActions {
  /** Agrees the plan as it stands. It does not start a build. */
  agree(specPath: string): void;
  retry(specPath: string): void;
  openChat(sessionId: string): void;
  openFile(path: string): void;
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
  /** Running the product, for a slice the owner reviews: what can be run and what is running, with start, stop and open. */
  run?: Running;
  /** "Review plan": a chat with the agent in charge about this slice's plan, to talk it through or change it. */
  refine?(specPath: string): void;
  /** The owner's own uncommitted changes are in the way: kept aside, its work merged, and theirs put back on top. */
  setAside?(specPath: string): void;
  /** The owner's notes on lines of its change, sent together; resolves once sent (true) or refused. */
  notes?(specPath: string, text: string): Promise<boolean>;
}

/**
 * A failure, for a slice or a milestone: never a line and a Retry alone. What failed, what Relay had an agent try
 * first (in the agent's words, the cause first), the output folded away, and buttons that name what they do: the
 * one thing only the owner can do when it is theirs to settle, otherwise "Fix it with Lead" and "Try again" with
 * what trying again runs.
 */
export function FailureCard({ reason, failure, children, onAgain, onFix, onSettle, onCommit, more }: { reason: string; failure: Failure | null | undefined; /** What else there is to say, under the reason. */ children?: ReactNode; onAgain(): void; onFix?(): void; onSettle?(action: 'switch' | 'allow'): void; /** "Commit first", or keeping the owner's changes aside. */ onCommit?: { label: string; title: string; run(): void }; /** Other buttons, after its own. */ more?: ReactNode }) {
  const owner = failure?.owner ?? null;
  const yours = owner === 'commit' && onCommit;
  return (
    <section className={`k-box${yours ? '' : ' k-box-bad'} rl-failure`}>
      <div className="k-line">
        <span className={`k-chip k-chip-accent ${yours ? 'k-chip-needs' : 'k-chip-bad'}`}>{yours ? 'Commit first' : 'Failed'}</span>
      </div>
      <h3>{sentence(reason)}</h3>
      {children}
      {failure?.tried.length ? (
        <div className="rl-tried">
          <div className="k-label">
            <span>What Relay tried first</span>
          </div>
          {failure.tried.map((tried, index) => (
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
        {owner === 'switch' && onSettle && failure?.branch ? (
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
        {owner !== 'rebuild' ? (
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
export function ReviewCard({ title, children, approve, onApprove, onChanges, sendTo, more, first }: { /** What comes before Approve: a way to look at it first. */ first?: ReactNode; title: string; children?: ReactNode; /** The Approve button's words. */ approve: string; onApprove(): void; onChanges(text: string): void; /** Who the owner's words go to. */ sendTo: string; more?: ReactNode }) {
  const [asking, setAsking] = useState(false);
  const [text, setText] = useState('');
  return (
    <section className="k-box rl-review">
      <div className="k-line">
        <span className="k-chip k-chip-needs">Ready for your review</span>
      </div>
      <h3>{title}</h3>
      {children}
      {asking ? (
        <>
          <textarea className="rl-review-text" aria-label="What should change" placeholder="What should change? Say it in your own words." rows={4} value={text} autoFocus onChange={(event) => setText(event.target.value)} />
          <div className="k-line">
            <Button variant="primary" disabled={!text.trim()} onClick={() => (onChanges(text.trim()), setAsking(false), setText(''))}>
              Send to {sendTo}
            </Button>
            <Button onClick={() => setAsking(false)}>Cancel</Button>
          </div>
        </>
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
          {mine.state === 'starting' ? `Starting this ${it.kind}. It can take a moment…` : mine.state === 'stopping' ? 'Stopping it…' : mine.state === 'failed' ? `It did not start: ${mine.reason ?? 'no reason was given'}. The log is on Home, under Run.` : `Running ${it.name}${mine.url ? ` at ${mine.url}` : ''} · not merged yet · ${mine.copied ? 'on a copy of your content' : 'starting empty'}. ${it.stops}`}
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
  const shown = runToReview(act.run, sliceTarget(slice.specPath), { kind: 'slice', name: `slice ${entry.n}`, runs: 'Runs this slice from its own copy, on a copy of your content: it is not merged anywhere yet.', stops: 'It stops when you approve or ask for changes.' });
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
        {checks.total ? `${checks.met} of ${checks.total} checks met. ` : ''}Approving merges it. Asking for changes sends it back to Build with your words.
      </p>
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


/** The receipt of a slice: one per slice, beside the project's other reports. */
export function receiptOf(specPath: string): string {
  return `.relay/reports/slice-${(specPath.split('/').pop() ?? '').replace(/\.md$/i, '')}.md`;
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
        {entry.milestone.id} · {said ? `${standing.word.toLowerCase()}, ${said}` : standing.word}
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
export function SliceList({ entries, selected, onPick, closed, onToggle, top, others, need, onNeed, onNewChat, now, empty, chats = [], chat, onChat }: { /** Plain chats with an agent at work: under Active, beside the slices being built (the one rule chatsAtWork). */ chats?: Work[]; /** The chat open beside the list. */ chat?: string; onChat?(sessionId: string): void;  entries: SliceEntry[]; /** New chat, in the heading (left out when the layout already has one above). */ onNewChat?(): void; selected: string | undefined; onPick(specPath: string): void; /** The panels that are closed, by name ("home:done"); left out, Up next and Done are. */ closed?: ReadonlySet<string>; onToggle?(id: string): void; top?: ReactNode; others: InboxRow[]; /** The other thing that needs the owner which is open in the middle, by its key. */ need?: string; onNeed?(key: string): void; now: number; empty?: ReactNode }) {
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
  const asked = useQuery(bridge, async () => {
    if (!row.chat?.questionId) {
      return null;
    }
    const answer = await bridge.request('session.transcript', { sessionId: row.chat.sessionId });
    const item = answer.ok ? answer.value.items.find((candidate) => candidate.kind === 'question' && candidate.payload.questionId === row.chat?.questionId) : undefined;
    return typeof item?.payload.title === 'string' ? item.payload.title : null;
  }, { key: [row.chat?.sessionId, row.chat?.questionId] }).value;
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
      {/* (work to add: what it changed, its commits, and what it would do to your own uncommitted files, as on a slice's Git tab) */}
      {row.job ? <JobGit bridge={bridge} runId={row.job} now={Date.now()} /> : null}
    </>
  );
}

/** What is known of a slice beyond its record: what happened to it, and the job building it. */
export function useSlice(bridge: Bridge, entry: SliceEntry | undefined): { history: SliceEvent[]; job: JobView | undefined } {
  const specPath = entry?.slice.specPath;
  const runId = entry?.slice.record?.runId ?? entry?.slice.runId ?? null;
  // (kept current by the host: see src/plan/views.ts)
  const history = useView<SliceEvent[]>(bridge, specPath ? `history:${specPath}` : 'none');
  const job = useView<JobView | null>(bridge, runId ? `job:${runId}` : 'none');
  return { history: history ?? [], job: job ?? undefined };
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
        const answer = await bridge.request('session.transcript', { sessionId: chat.sessionId });
        const item = answer.ok ? answer.value.items.find((candidate) => candidate.kind === 'question' && candidate.payload.questionId === chat.questionId) : undefined;
        return typeof item?.payload.title === 'string' ? item.payload.title : null;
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

function Waiting({ bridge, entry, act, onTab }: { bridge: Bridge; entry: SliceEntry; act: SliceActions; onTab(tab: SliceTab): void }) {
  const { slice, phase, milestone } = entry;
  const chat = slice.chatId ?? slice.sessionId;
  const into = slice.record?.mergedInto ?? milestone.record?.branch ?? "its milestone's branch";
  const chatButton = chat ? <Button onClick={() => act.openChat(chat)}>Open its chat</Button> : null;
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
          more={
            <>
              {chatButton}
              <Button variant="link" onClick={() => act.openFile(receiptOf(slice.specPath))}>
                Its receipt
              </Button>
            </>
          }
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
    return (
      <section className="k-box">
        <div className="k-line">
          <Dot of="no" />
          <b>{!slice.hasSpec ? 'Its plan is not written yet.' : slice.blockedOn.length ? `Waits for ${slice.blockedOn.join(', ')}.` : 'Waits its turn.'}</b>
        </div>
        <span className="rl-muted">Nothing is waiting on you.</span>
      </section>
    );
  }
  if (phase === 'done') {
    return (
      <section className="k-box">
        <div className="k-line">
          <Dot of="ok" />
          <b>
            Done.{' '}
            {slice.record?.mergeCommit ? (
              <>
                Merged into <code>{into}</code> as <code>{slice.record.mergeCommit}</code>.
              </>
            ) : (
              'Merged.'
            )}
          </b>
        </div>
        {slice.record ? (
          <div className="k-line">
            <Button variant="link" onClick={() => act.openFile(receiptOf(slice.specPath))}>
              Open its receipt
            </Button>
          </div>
        ) : null}
      </section>
    );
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
  const detail = slice.record?.detail ?? '';
  return (
    <section className="k-box">
      <div className="k-line">
        <span className="k-spin" aria-hidden="true" />
        <b>{phase === 'merging' ? <>Merging into <code>{into}</code>{detail ? `: ${detail}` : ''}</> : phase === 'test' ? sentence(detail || 'tests running') : phase === 'review' ? sentence(detail || 'the reviewers are reading the code') : sentence(detail && detail !== 'starting' ? `Being built, ${detail}` : 'Being built')}</b>
      </div>
      <span className="rl-muted">Nothing is waiting on you. {phase === 'build' ? 'Next, by itself: the tests, then the code review.' : phase === 'test' ? 'Next, by itself: the reviewers read the code.' : phase === 'review' ? 'Next, by itself: merged the moment it is approved.' : 'Brought up to date and tested first.'}</span>
    </section>
  );
}

/** Overview: what waits on the owner (or how it stands), what sent it back while it is worked on, and its plan as written. */
function Overview({ bridge, entry, act, onTab }: { bridge: Bridge; entry: SliceEntry; act: SliceActions; onTab(tab: SliceTab): void }) {
  const { slice, phase } = entry;
  return (
    <>
      <Waiting bridge={bridge} entry={entry} act={act} onTab={onTab} />
      {/* (while it is worked on: each time it was sent back, and what for. Once done, that is in its History) */}
      {phase !== 'done' ? <SentBackList entry={entry} /> : null}
      {/* (the plan as lists: its checks, its tasks and where it fits; the whole file one click away. It is changed by talking to Lead: "Review plan", in the bar) */}
      {slice.hasSpec ? <PlanLists entry={entry} act={act} /> : <p className="k-empty">Its plan is not written yet.</p>}
    </>
  );
}

/** How many checks the Overview lists before "Show all". */
const CHECKS_SHOWN = 6;
const PROOF: Record<string, string> = { tests: 'Proof: tests', product: 'Proof: in the product', hand: 'Proof: by hand' };

/**
 * A slice's plan as lists (the approved design): its checks, the first few with the rest behind "Show all", how each
 * stands; its tasks; what it needs first and what it unlocks; then the whole plan file, opened in Relay's viewer.
 */
function PlanLists({ entry, act }: { entry: SliceEntry; act: SliceActions }) {
  const { slice, milestone } = entry;
  const [all, setAll] = useState(false);
  const checks = slice.checks ?? [];
  const shown = all ? checks : checks.slice(0, CHECKS_SHOWN);
  const titleOf = (specPath: string) => milestone.slices.find((other) => other.specPath === specPath)?.title ?? specPath.split('/').pop();
  const needs = slice.needs.map((specPath) => ({ title: titleOf(specPath), done: !slice.blockedOn.includes(titleOf(specPath) ?? '') }));
  const tasks = slice.tasks ?? [];
  return (
    <>
      <Label end={checks.length ? <span className="rl-muted">{checks.length}, written before any code</span> : undefined}>Checks</Label>
      <div className="rl-plist">
        {shown.map((check, index) => (
          <div key={check.id} className="rl-pitem">
            <StatusDot tone={check.status === 'met' ? 'done' : check.status === 'not-met' ? 'bad' : 'open'} />
            <span>
              {index + 1}. <Inline text={check.text} />
              {check.kind ? <span className="rl-sub">{PROOF[check.kind]}</span> : null}
            </span>
          </div>
        ))}
        {!checks.length ? <p className="k-empty">Its plan lists no checks.</p> : null}
        {checks.length > CHECKS_SHOWN ? (
          <button type="button" className="rl-pitem rl-pmore" onClick={() => setAll(!all)}>
            {all ? 'Show fewer' : `Show all ${checks.length} checks`}
          </button>
        ) : null}
      </div>
      {tasks.length ? (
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
      {needs.length || slice.unlocks.length ? (
        <>
          <Label>Where it fits</Label>
          <div className="rl-plist">
            {needs.map((need) => (
              <div key={need.title} className="rl-pitem">
                <StatusDot tone={need.done ? 'done' : 'open'} />
                <span>
                  Needs {need.title} first<span className="rl-sub">{need.done ? 'It is in.' : 'Not in yet: this waits for it.'}</span>
                </span>
              </div>
            ))}
            {slice.unlocks.length ? (
              <div className="rl-pitem">
                <StatusDot tone="open" />
                <span>Unlocks {slice.unlocks.map(titleOf).join(', ')}</span>
              </div>
            ) : null}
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
  const at = path.indexOf(phase === 'failed' ? (stoppedAt as Exclude<Phase, 'failed'>) : phase);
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
        const state = phase === 'done' || index < at ? 'past' : index !== at ? (sentBack ? 'back' : 'ahead') : phase === 'failed' ? 'bad' : name === 'yours' || (name === 'plan' && entry.group === 'needs') ? 'you' : 'now';
        const when = name === 'plan' ? undefined : reached[name];
        return (
          <li key={name} className={`rl-step rl-step-${state}`} aria-current={index === at && phase !== 'done' ? 'step' : undefined} title={`${PHASE_MEANS[name]}.${when && index <= at ? ` Reached ${agoOf(when, now)}.` : ''}${state === 'bad' ? ' It stopped here.' : ''}${sentBack ? ` It sent the slice back to be fixed${when ? ` ${agoOf(when, now)}` : ''}, and comes round again after the fix.` : ''}`}>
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
                    {!card.now.length && card.status === 'not-met' && card.why ? ` · ${card.why}` : ''}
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
            <Button onClick={() => act.openFile(receiptOf(slice.specPath))}>Open its receipt</Button>
          </div>
        ) : null}
      </div>
    </>
  );
}

/**
 * History: the slice's story one revision at a time, newest first. Each is a timeline, oldest step first: built,
 * tested, reviewed, sent back and what for, put up, the owner's review, merged.
 */
function RevisionsTab({ entry, history, now }: { entry: SliceEntry; history: SliceEvent[]; now: number }) {
  const stories = revisionStories(entry.slice.revisions ?? [], history, entry.slice.record?.sentBack ?? []);
  if (!stories.length) {
    return <p className="rl-muted">Nothing has happened to it yet.</p>;
  }
  return (
    <div className="k-stack">
      {stories.map((story) => (
        <Panel
          key={story.n ?? 'next'}
          title={story.n === null ? 'Next revision · being worked on, not put up yet' : `R${story.n} · ${story.current ? 'current' : `replaced by R${story.n + 1}`}`}
          open
          bar={
            <>
              {story.commit ? <code className="k-code">{story.commit}</code> : null}
              <span className="rl-ago">{agoOf(story.at, now)}</span>
            </>
          }
        >
          <div className="rl-story">
          {story.steps.map((step, index) => (
            <div key={step.key} className="rl-tl">
              <Dot of={step.tone === 'bad' ? 'bd' : step.tone === 'ok' ? 'ok' : 'num'}>{index + 1}</Dot>
              <b>{step.title}</b>
              <span className="rl-w">{agoOf(step.at, now)}</span>
              {step.detail ? <span className="rl-d">{step.detail}</span> : null}
              {step.words?.map((reviewer, at) => (
                <details key={`${reviewer.agent}-${at}`} className="k-fold rl-d">
                  <summary>
                    <b>{reviewer.agent}</b>
                    <span className="rl-muted">{reviewer.said ? 'what it asked for' : 'what it asked for was not kept'}</span>
                  </summary>
                  {reviewer.said ? <Markdown text={reviewer.said} /> : <p className="rl-muted">It was reviewed before Relay kept what reviewers say. Its words are in its chat in this job.</p>}
                </details>
              ))}
            </div>
          ))}
          {/* (put up and waiting for the owner: said as where its story stands now) */}
          {story.current && entry.phase === 'yours' ? (
            <div className="rl-tl">
              <Dot of="no" />
              <b>Waits for your review</b>
              <span className="rl-w" />
            </div>
          ) : null}
          </div>
        </Panel>
      ))}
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
        send={go && act.notes ? { label: go.label, to: go.to, run: (text) => void act.notes?.(specPath, text).then((sent) => sent && keep({})) } : undefined}
      />
    </>
  );
}

/** The slice page: where it is, its title and its one line, and its tabs. */
export function SlicePage({ bridge, entry, tab, onTab, act, history, now }: { bridge: Bridge; entry: SliceEntry; tab: SliceTab; onTab(tab: SliceTab): void; act: SliceActions; history: SliceEvent[]; job: JobView | undefined; now: number }) {
  const { slice, milestone, phase } = entry;
  const chat = slice.chatId ?? slice.sessionId;
  const runId = slice.copyRunId ?? slice.record?.runId ?? null;
  const stands = standingOf(entry);
  return (
    <>
      <PageTitle>{slice.title}</PageTitle>
      {/* (its buttons are all in the bar, on every tab: its chat, the plan to agree when there is one; what is rare or cannot be undone under More) */}
      <ActionBar>
        <BarActions
          actions={[
            // (always there: a chat with Lead about this slice's plan, to talk it through or have it changed)
            slice.hasSpec && act.refine ? { label: 'Review plan', icon: 'comment-discussion', title: 'Opens a chat with Lead about this plan: talk it through, or say what you want changed', run: () => act.refine?.(slice.specPath) } : null,
            chat ? { label: 'Open its chat', run: () => act.openChat(chat) } : null,
            // (a failed slice whose plan was changed since, by Review plan or Fix it with Lead, is agreed here too: Try again builds it only once it is)
            (phase === 'plan' || phase === 'failed') && slice.hasSpec && (slice.status === 'draft' || slice.status === 'drifted') && { label: 'Agree the plan', primary: true, title: 'Agrees its outcome and its checks. It does not start a build', run: () => act.agree(slice.specPath) },
            (phase === 'done' || phase === 'failed') && !!slice.record && { label: 'Its receipt', rare: true, run: () => act.openFile(receiptOf(slice.specPath)) },
            (phase === 'plan' || phase === 'failed' || phase === 'done') && { label: 'Delete', danger: true, title: 'Removes its plan and its line in its milestone, after asking once', run: () => act.remove(slice.specPath) },
          ]}
        />
      </ActionBar>
      <About
        // (where it belongs, then how it stands in the same word and colour as its row in every list: one reading, standingOf)
        where={
          <>
            {milestone.title} · slice {entry.n} {milestone.record ? <code className="k-code">{milestone.record.branch}</code> : null} {slice.record?.mergeCommit ? <code className="k-code">{slice.record.mergeCommit}</code> : null}
          </>
        }
        chip={<span className={`k-chip${stands.tone === 'quiet' ? '' : ` k-chip-${stands.tone}`}`}>{stands.word}</span>}
        heading={slice.title}
      >
        {slice.outcome || lineOf(slice)}
      </About>
      <Steps entry={entry} history={history} now={now} />
      <div className="k-tabs" role="tablist">
        {SLICE_TABS.map(([id, label]) => (
          <button type="button" key={id} role="tab" className="k-tab" aria-selected={tab === id} onClick={() => onTab(id)}>
            {label}
          </button>
        ))}
      </div>
      {tab === 'overview' ? <Overview bridge={bridge} entry={entry} act={act} onTab={onTab} /> : null}
      {tab === 'evidence' ? <EvidenceTab entry={entry} act={act} now={now} /> : null}
      {tab === 'changes' ? <ChangesTab bridge={bridge} entry={entry} act={act} /> : null}
      {/* (History: its story, one revision at a time, each a panel) */}
      {tab === 'history' ? (
        <div className="k-stack">
          <RevisionsTab entry={entry} history={history} now={now} />
        </div>
      ) : null}
      {tab === 'knowledge' ? <KnowledgeTab bridge={bridge} entry={entry} act={act} now={now} /> : null}
      {/* (Git: where it merges, then where its work is in git, each part a panel) */}
      {tab === 'git' ? (
        <div className="k-stack">
          <Panel title="Where it merges" open>
            <div className="git-body">
              <Facts
                rows={[
                  ['Merges into', milestone.record ? <><Code>{milestone.record.branch}</Code>, then <Code>{milestone.record.baseBranch ?? 'your branch'}</Code> with the milestone</> : "Its milestone's branch, made when its first slice starts"],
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

/** Beside a slice: the agents on it, what its job handed out, and what happened to it. */
export function SliceSide({ entry, history, job, now, onAgent }: { entry: SliceEntry; history: SliceEvent[]; job: JobView | undefined; now: number; /** An agent of the job is picked: its chat in this job, when it has one. */ onAgent(name: string, sessionId: string | null): void }) {
  const agents = agentsOf(job);
  const tasks = tasksFor(entry.slice, job);
  const timeline = timelineOf(history);
  return (
    <>
      <section>
        <div className="k-label">
          <span>Agents</span>
          <b>{agents.length || ''}</b>
        </div>
        {agents.map((agent) => (
          <button type="button" key={agent.name} className="rl-ag" title={agent.sessionId ? `Open ${agent.name}'s chat in this job` : `Open ${agent.name}`} onClick={() => onAgent(agent.name, agent.sessionId)}>
            <Num round>{agent.name.charAt(0)}</Num>
            <b>{agent.name}</b>
            {agent.working ? <span className="k-spin" aria-label="At work" /> : <span />}
            <span className="rl-sub">{agent.line}</span>
          </button>
        ))}
        {!agents.length ? <p className="k-empty">{entry.phase === 'plan' ? 'None yet: it has not been started.' : 'Its job is no longer kept.'}</p> : null}
      </section>
      {/* (the steps under the title say how far it is; tasks are listed only when its plan has its own) */}
      {(entry.slice.tasks ?? []).length ? (
        <section>
          <div className="k-label">
            <span>Tasks</span>
            <b>{tasks.length ? `${tasks.filter((task) => task.state === 'done').length} / ${tasks.length}` : ''}</b>
          </div>
          {tasks.map((task) => (
            <div key={task.key} className="rl-task" title={task.full}>
              <span>
                {task.title}
                {task.who ? <span className="rl-muted"> · {task.who}</span> : null}
              </span>
              <Dot of={task.state === 'done' ? 'ok' : task.state === 'work' ? 'wk' : task.state === 'failed' ? 'bd' : 'no'} />
            </div>
          ))}
          {!tasks.length ? <p className="k-empty">Nothing has been handed out yet.</p> : null}
        </section>
    ) : null}
      <section>
        <div className="k-label">
          <span>Timeline</span>
        </div>
        {timeline.map((item, index) => (
          <div key={item.key} className="rl-tl">
            <Dot of={item.tone === 'bad' ? 'bd' : item.tone === 'ok' ? 'ok' : 'num'}>{timeline.length - index}</Dot>
            <b>{item.title}</b>
            <span className="rl-w">{agoOf(item.at, now)}</span>
            {item.detail ? <span className="rl-d">{item.detail}</span> : null}
          </div>
        ))}
        {!timeline.length ? <p className="k-empty">{entry.phase === 'plan' ? 'Nothing has happened yet.' : 'What happened before Relay kept a history is not recorded.'}</p> : null}
      </section>
    </>
  );
}
