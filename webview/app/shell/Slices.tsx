import { Fragment, useEffect, useState, type ReactNode } from 'react';
import type { Work, WorkNode } from '../../../src/shared/contracts/dashboard';
import { CHECK_WORD, type TokenSum, type ActivityEntry, type ActivityKind, type ActivityPart, type Failure, type SentBack, type SliceEvent, type SliceKnowledge, type SliceStep } from '../../../src/shared/contracts/slices';
import type { Bridge, HostResult } from '../bridge';
import { useView } from '../views';
import { Button } from '../Button';
import { ActionBar, PageTitle } from '../inside';
import { About, BarActions, Changes, ChatCard, CheckBadge, Choices, Code, ConfirmDialog, Delta, Disclosure, Empty, Facts, FileRow, GoHead, Hint, KeyValue, Label, NowLine, PaneBar, Row, Spinner, StepGroup, StepGroups, Switch } from '../kit';
import type { SliceChanges } from '../../../src/shared/contracts/git';
import { JobGit } from '../next/GitPanel';
import { Markdown } from '../Markdown';
import { Chevron, Panel, useHolding } from '../kit/Panel';
import type { InboxRow } from '../next/Needs';
import { useQuery } from '../query';
import { Icon, useClock } from '../ui';
import { LINK_WORD, PHASE_MEANS, PHASES, stepName, stepOf, tagOf, detailOf, agoOf, checksOf, inGroup, lineOf, linksOf, reachedAt, standingOf, type Phase, type SliceEntry, type Step } from './model';
import { dayOf } from './Sections';
import { lastedSaid, tookSaid } from '../../../src/shared/core';

/**
 * A slice's page has these views: what happened to it, step by step (Steps: it took the Activity tab's place, which
 * showed the same events), what waits on the owner with its plan, what shows its checks are met, what it changed,
 * where its work is in git, and the knowledge its agents were given.
 */
export type SliceTab = 'steps' | 'overview' | 'evidence' | 'changes' | 'git' | 'knowledge';
// (Overview first, then Steps: the owner, 2026-11-30. A caller may still open it on Steps, as a slice's card in a chat does)
export const SLICE_TABS: [SliceTab, string][] = [['overview', 'Overview'], ['steps', 'Steps'], ['evidence', 'Evidence'], ['changes', 'Changes'], ['git', 'Git'], ['knowledge', 'Knowledge']];

/**
 * Whether a slice has an Evidence tab: only one built on the old path (its record has no `core`), and one not built yet
 * in a project that is not on the new core. A slice of the new core is proved by its reviewers' verdict and Relay's own
 * runs of the tests (both on its Steps), so it has no Evidence tab: its checks, each with how it stands
 * (`checkStandingOf`), are on its Overview (decided for the owner 2026-11-30, docs/plans/relay-core.md).
 */
export const hasEvidenceTab = (slice: SliceEntry['slice'], coreProject?: boolean): boolean => (slice.record ? !slice.record.core : !coreProject);

/** The tabs a slice's page shows, in order. */
export const sliceTabsOf = (slice: SliceEntry['slice'], coreProject?: boolean): [SliceTab, string][] => SLICE_TABS.filter(([id]) => id !== 'evidence' || hasEvidenceTab(slice, coreProject));
/** A count of tokens, short: `950`, `477k`, `17.0M`, `1.2B`. */
export function tokenCount(n: number): string {
  const whole = Math.max(0, Math.round(n));
  if (whole < 1000) {
    return String(whole);
  }
  if (Math.round(whole / 1000) < 1000) {
    return `${Math.round(whole / 1000)}k`;
  }
  return whole < 999_950_000 ? `${(whole / 1e6).toFixed(1)}M` : `${(whole / 1e9).toFixed(1)}B`;
}

/** A slice's total spend, as one quiet phrase ("17.0M tokens"). */
export const tokensSaid = (sum: Pick<TokenSum, 'total'>): string => `${tokenCount(sum.total)} tokens`;

/** What a spend is made of: "12.0M in (10.0M from cache) · 400k out". */
export const tokenSplit = (sum: TokenSum): string => `${tokenCount(sum.input)} in${sum.cacheRead ? ` (${tokenCount(sum.cacheRead)} from cache)` : ''} · ${tokenCount(sum.output)} out`;

/** The step of a slice's timeline each step of its strip opens. */
const STRIP_STEP: Record<Step, SliceStep['step']> = { plan: 'plan', build: 'build', test: 'test', review: 'check', done: 'merge' };

/** What can be done about a slice from its page. Each is one request. */
export interface SliceActions {
  retry(specPath: string): void;
  openChat(sessionId: string): void;
  /** Opens a file in Relay's viewer; at 'history': which slices and agents changed it, when and why. */
  openFile(path: string, at?: 'history'): void;
  openAgent(name: string): void;
  /** Opens a knowledge topic's page. */
  openTopic?(name: string): void;
  /** Deletes the slice, after asking once. */
  remove(specPath: string): void;
  /** "Fix it with Lead": a failed slice is handed to the agent in charge with everything known about it, then tried again by itself. */
  fix?(specPath: string): void;
  /** The owner settles a failure that was theirs to settle (allow the tests); then it is tried again. */
  settle?(specPath: string, action: 'switch' | 'allow'): void;
  /** "Let Lead re-plan the slice": its check and its builder could not settle it; Lead rewrites its plan and it is built again. */
  replan?(specPath: string): void;
  /** "Review plan": a chat with the agent in charge about this slice's plan, to talk it through or change it. */
  refine?(specPath: string): void;
  /** The owner's own uncommitted changes are in the way: kept aside, its work merged, and theirs put back on top. */
  setAside?(specPath: string): void;
  /** Builds it now if it can be, else queues it to start by itself as soon as it can (Build when ready). */
  buildWhenReady?(specPath: string): void;
  /** Takes it out of the queue. */
  unqueue?(specPath: string): void;
  /** Stops its build, after asking: its work is kept, and building it again carries on from there. Resolves false if cancelled or failed. */
  stop?(specPath: string): void | Promise<boolean>;
  /** Its builder did not build it, on purpose: it goes back to Planned, its copy removed. */
  putBack?(specPath: string): void;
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
export function FailureCard({ reason, failure, children, onAgain, onFix, onSettle, onCommit, onReplan, onStop, onDrop, onPutBack, more }: { /** Takes the slice out of the roadmap, after asking once: offered where its pull request was closed. */ onDrop?(): void; /** Its builder did not build it, on purpose: back to Planned. */ onPutBack?(): void; reason: string; failure: Failure | null | undefined; /** What else there is to say, under the reason. */ children?: ReactNode; onAgain(): void; onFix?(): void; onSettle?(action: 'switch' | 'allow'): void; /** "Commit first", or keeping the owner's changes aside. */ onCommit?: { label: string; title: string; run(): void }; /** Its check and its builder could not settle it: Lead re-plans it, or it is stopped (D.2). */ onReplan?(): void; onStop?(): void; /** Other buttons, after its own. */ more?: ReactNode }) {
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
        ) : owner === 'replan' ? (
          <Button variant="primary" title={failure?.again} onClick={onAgain}>
            Build it again from a new plan
          </Button>
        ) : owner === 'declined' ? (
          <>
            {onPutBack ? <Button variant="primary" title="Stops its job and removes its copy: it waits, unbuilt, to be built from its plan" onClick={onPutBack}>Put it back to Planned</Button> : null}
            <Button variant={onPutBack ? 'secondary' : 'primary'} title={failure?.again} onClick={onAgain}>
              Build it again
            </Button>
          </>
        ) : owner === 'rebuild' || owner === 'closed' ? (
          <>
            <Button variant="primary" onClick={onAgain}>
              Build it again
            </Button>
            {owner === 'closed' && onDrop ? <Button onClick={onDrop}>Drop the slice</Button> : null}
          </>
        ) : onFix ? (
          <Button variant="primary" title="Opens a chat with Lead that already has what failed, the output and what was tried. When Lead has finished, it is tried again by itself" onClick={onFix}>
            Fix it with Lead
          </Button>
        ) : null}
        {owner !== 'rebuild' && owner !== 'closed' && owner !== 'replan' && owner !== 'declined' && !settle ? (
          <Button variant={owner || onFix ? 'secondary' : 'primary'} title={failure?.again} onClick={onAgain}>
            Try again
          </Button>
        ) : null}
        {more}
      </div>
      {failure?.again && owner !== 'rebuild' && owner !== 'closed' && owner !== 'replan' && owner !== 'declined' ? <p className="rl-muted">{failure.again}</p> : null}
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
        {tagOf(entry.milestone)} · {said ? `${standing.word.toLowerCase()}, ${said}` : standing.word}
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

function Waiting({ bridge, entry, act, reverted, alertsOnly, skipAlerts }: { bridge: Bridge; entry: SliceEntry; act: SliceActions; /** A slice reverts it (being built, or in): its Revert is not offered again. */ reverted?: boolean; /** Only render alerts (question / failure) above tabs. */ alertsOnly?: boolean; /** Skip alerts already rendered above tabs. */ skipAlerts?: boolean }) {
  const { slice, phase } = entry;
  // (the chat of whoever works on it, or last had something to show: the engine's one rule, `workChat`. None: no button)
  const work = slice.record?.workChat ?? null;
  const chatButton = work ? <Button title={`Opens ${work.agent}'s chat`} onClick={() => act.openChat(work.sessionId)}>Open its work</Button> : null;
  const unmet = (slice.checks ?? []).filter((check) => check.status === 'not-met' || check.status === 'unknown');
  // (asked something by its own job: that comes before anything its record says, even "failed")
  if (entry.question && phase !== 'done') {
    return skipAlerts ? null : <SliceQuestion bridge={bridge} entry={entry} />;
  }
  if (phase === 'failed') {
    return skipAlerts ? null : (
      <>
        <h2 className="rl-s">Waiting on you</h2>
        <FailureCard
          reason={slice.record?.reason ?? 'it could not be finished'}
          failure={slice.record?.failure}
          onAgain={() => act.retry(slice.specPath)}
          onFix={act.fix ? () => act.fix?.(slice.specPath) : undefined}
          onSettle={act.settle ? (action) => act.settle?.(slice.specPath, action) : undefined}
          onCommit={act.setAside ? { label: 'Keep my changes aside and merge it', title: 'Your uncommitted changes are kept aside safely, its work is merged, and its chat puts yours back on top', run: () => act.setAside?.(slice.specPath) } : undefined}
          onReplan={() => act.replan?.(slice.specPath)}
          onStop={() => act.stop?.(slice.specPath)}
          onDrop={() => act.remove(slice.specPath)}
          onPutBack={act.putBack ? () => act.putBack?.(slice.specPath) : undefined}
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
  if (alertsOnly) {
    return null;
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
    if (entry.group === 'next') {
      return (
        <section className="k-box">
          <h3>Ready to build</h3>
          <p className="rl-muted">Its plan is written and nothing it needs is still to come. Start it with Build. From there it is built on its own branch, tested, checked and merged by itself.</p>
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
  // (being built, tested, checked or merged: nothing is said here, the steps above the tabs say it (the owner, 2026-11-27))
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

/** A slice's token spend as rows of More details: the whole, then its build and its check where they were recorded. None, no rows. */
export function tokenRows(tokens: NonNullable<SliceEntry['slice']['record']>['tokens']): [string, ReactNode][] {
  if (!tokens) {
    return [];
  }
  const row = (label: string, sum: TokenSum): [string, ReactNode] => [label, `${tokensSaid(sum)} · ${tokenSplit(sum)}`];
  return [row('Tokens', tokens), ...(tokens.byRole?.build ? [row('Build tokens', tokens.byRole.build)] : []), ...(tokens.byRole?.review ? [row('Check tokens', tokens.byRole.review)] : [])];
}

/** Overview: what waits on the owner (or how it stands), what sent it back while it is worked on, its plan as written, and technical details behind More details. */
function Overview({ bridge, entry, act, now, reverted, checks }: { bridge: Bridge; entry: SliceEntry; act: SliceActions; now: number; reverted?: boolean; /** Its checks are shown here (a slice with no Evidence tab, `hasEvidenceTab`). */ checks?: boolean }) {
  const { slice, milestone, phase } = entry;
  const details: [string, ReactNode][] = [
    ['Check size', slice.checkSize ? `${CHECK_WORD[slice.checkSize]} check` : 'Not sized'],
    ['Depends on', slice.needs.length ? (slice.blockedOn.length ? `${slice.blockedOn.join(', ')} (waiting)` : `${slice.needs.length} slice${slice.needs.length === 1 ? '' : 's'} (done)`) : 'Nothing'],
    ['Branch', milestone.record?.branch ? <Code>{milestone.record.branch}</Code> : 'Direct to your branch'],
    ['Started', slice.record?.createdAt ? agoOf(slice.record.createdAt, now) : 'Not yet'],
    ...(slice.record?.mergedAt ? [['Merged', `${agoOf(slice.record.mergedAt, now)}${slice.record.mergeCommit ? ` · ${slice.record.mergeCommit}` : ''}`] as [string, ReactNode]] : []),
    ...(slice.record?.pullRequest?.url ? [['Pull request', <Code>{slice.record.pullRequest.url.replace(/^https?:\/\//, '')}</Code>] as [string, ReactNode]] : []),
    ['Plan file', <Code>{slice.specPath}</Code>],
    // (what its job spent in tokens, and of that its build and its check: once a reply of it recorded any)
    ...tokenRows(slice.record?.tokens),
  ];
  return (
    <>
      <Waiting bridge={bridge} entry={entry} act={act} reverted={reverted} skipAlerts />
      {/* (while it is worked on: each time it was sent back, and what for. Once done, that is in its History) */}
      {phase !== 'done' ? <SentBackList entry={entry} /> : null}
      {/* (the plan: the whole file one click away, then its checks where they are not on Evidence, then its tasks. It is changed by talking to Lead: "Review plan", in the bar) */}
      {slice.hasSpec ? <PlanLists entry={entry} act={act} checks={checks} /> : <p className="k-empty">Its plan is not written yet.</p>}
      <div>
        <Disclosure label="More details">
          <KeyValue rows={details} />
        </Disclosure>
      </div>
    </>
  );
}

/**
 * A slice's plan: the whole plan file first, opened in Relay's viewer (the owner, 2026-11-30: before the tasks); then,
 * for a slice with no Evidence tab, its checks, each with how it stands; then its tasks, each ticked by the one rule
 * (`tasksDone` in src/shared/tasks.ts). What it needs first and unlocks is not shown here (the owner, 2026-11-26 and 27).
 */
function PlanLists({ entry, act, checks }: { entry: SliceEntry; act: SliceActions; checks?: boolean }) {
  const { slice } = entry;
  const tasks = slice.tasks ?? [];
  const done = tasks.filter((task) => task.done).length;
  return (
    <>
      <div className="rl-plist">
        <button type="button" className="rl-pitem rl-pgo" onClick={() => act.openFile(slice.specPath)}>
          <Icon name="file" />
          <span>
            The whole plan<span className="rl-sub">{slice.specFile}: its goal, its rules, what must not change and how to check</span>
          </span>
          <span className="rl-muted">Open ›</span>
        </button>
      </div>
      {checks ? <CheckList entry={entry} /> : null}
      {tasks.length ? (
        <>
          <Label end={done ? `${done} of ${tasks.length} done` : undefined}>Tasks</Label>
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
    </>
  );
}

/**
 * A slice's checks on its Overview (a slice of the new core, which has no Evidence tab): what each asks and, from the
 * moment it is built, how it stands, by the one rule (`checkStandingOf`, counted by `checksCounted`), with who
 * approved it on its hover. Nothing else is said of a check here: what was found is on its Steps.
 */
function CheckList({ entry }: { entry: SliceEntry }) {
  const { slice } = entry;
  const checks = slice.checks ?? [];
  if (!checks.length) {
    return null;
  }
  const standings = checks.map((check, index) => checkStandingOf(slice, check, index, (slice.evidence ?? []).filter((item) => item.checkId === check.id)));
  const counted = checksCounted(slice, standings);
  return (
    <>
      <div className="k-label">
        <span>Checks</span>
        <b className={counted.all ? 'rl-ok-text' : ''}>{counted.text}</b>
      </div>
      <div className="rl-plist">
        {checks.map((check, index) => {
          const standing = standings[index];
          return (
            <div key={check.id} className="rl-pitem" title={standing.by}>
              <StatusDot tone={!counted.built || standing.tone === 'quiet' ? 'open' : standing.tone} />
              <span>
                <Inline text={check.text} />
              </span>
              {counted.built ? <span className={`k-chip k-chip-${standing.tone}`}>{standing.word}</span> : null}
            </div>
          );
        })}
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
 * Where a slice is, as a row of steps under its title: Plan → Build → Test → Check → Merged. Those behind it ticked,
 * the one it is in marked (turning while agents work, red where it stopped), those ahead plain. No step is the
 * owner's: the last one says "Merging" while Relay adds it to the project, and "Merged" once it is in.
 */
export function Steps({ entry, history, now, onStep }: { entry: SliceEntry; history: SliceEvent[]; now: number; /** Each step is a button that opens that step of its timeline (the drawer). */ onStep?(step: SliceStep['step']): void }) {
  const { phase, slice } = entry;
  // (a failed slice stopped while merging when its approved work is still there to merge again; otherwise while building or testing)
  const stoppedAt: Step = slice.record?.retry === 'merge' ? 'done' : history.some((event) => event.state === 'reviewing') ? 'review' : history.some((event) => event.state === 'checking') ? 'test' : 'build';
  const at = PHASES.indexOf(phase === 'failed' || phase === 'stopped' ? stoppedAt : stepOf(phase));
  const reached = reachedAt(history);
  // (sent back and not yet through again: the step that sent it back says so, and which try this is stands beside the steps)
  const back = slice.record?.sentBack?.at(-1);
  const sender: Step | undefined = back?.state === 'fixing' ? (back.why === 'tests' ? 'test' : 'review') : undefined;
  const tries = slice.record?.tries;
  // (a slice of the new core: how many times the step it is in has gone round is the "·2" on that step, `stepCountOf`,
  // and says the try too; a slice of the old path says its try beside the steps)
  const said = slice.record?.core?.now;
  const count = said && !said.done && said.count > 1 ? said.count : 0;
  const again = !said && tries && tries.n > 1 && (phase === 'build' || phase === 'test' || phase === 'review');
  const goes = (n: number, step: Step) => `${n === 2 ? 'Its second' : n === 3 ? 'Its third' : `Its ${n}th`} ${step === 'done' ? 'round of merging: the merged result failed its tests before' : step === 'review' ? 'round of checking' : step === 'test' ? 'run of the tests' : 'try'}.${(step === 'build' || step === 'test') && tries?.of ? ` It gets ${tries.of} tries before Relay stops and asks.` : ''}`;
  return (
    <ol className="rl-steps" aria-label="Where it is">
      {PHASES.map((name, index) => {
        const sentBack = name === sender && index > at && phase !== 'failed';
        const state = phase === 'done' || index < at ? 'past' : index !== at ? (sentBack ? 'back' : 'ahead') : phase === 'failed' ? 'bad' : phase === 'stopped' ? 'stopped' : 'now';
        // (its last step is reached when its merge began: once it is in, the row is not shown)
        const when = name === 'plan' ? undefined : name === 'done' ? (reached.merging ?? reached.done) : reached[name];
        const counted = index === at && state === 'now' && count ? count : 0;
        const inner = (
          <>
            {state === 'now' && name !== 'plan' ? <StatusDot tone="work" /> : sentBack ? <Icon name="debug-step-back" /> : <StatusDot tone={state === 'past' ? 'done' : state === 'bad' ? 'bad' : state === 'now' ? 'accent' : 'quiet'} />}
            {stepName(name, phase === 'merging' || ((phase === 'failed' || phase === 'stopped') && stoppedAt === 'done'))}
            {counted ? <span className="k-stepn">·{counted}</span> : null}
            {sentBack ? <span className="rl-step-note">sent it back</span> : null}
          </>
        );
        return (
          <li key={name} className={`rl-step rl-step-${state}`} aria-current={index === at && phase !== 'done' ? 'step' : undefined} title={`${PHASE_MEANS[name]}${/[.?!]$/.test(PHASE_MEANS[name]) ? '' : '.'}${when && index <= at ? ` Reached ${agoOf(when, now)}.` : ''}${counted ? ` ${goes(counted, name)}` : ''}${state === 'bad' ? ' It stopped here.' : state === 'stopped' ? ' You stopped it here; its work is kept.' : ''}${sentBack ? ` It sent the slice back to be fixed${when ? ` ${agoOf(when, now)}` : ''}, and comes round again after the fix.` : ''}`}>
            {onStep ? (
              <button type="button" className="k-strip-btn" onClick={() => onStep(STRIP_STEP[name])}>
                {inner}
              </button>
            ) : (
              inner
            )}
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

/** Evidence: each check the plan lists, how it stands, and what shows it. */
function EvidenceTab({ entry, act, now }: { entry: SliceEntry; act: SliceActions; now: number }) {
  if (!entry.slice.hasSpec) {
    return <p className="rl-muted">Its plan is not written yet, so it has no checks.</p>;
  }
  // (each check once: what it asks, how it stands, and what shows it)
  return <Checks entry={entry} act={act} now={now} />;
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

/**
 * How one acceptance check of a slice stands: THE one rule for the slice's page, its drawer and its card in a chat.
 * A slice of the pipeline's (`record.core`) is reviewed as a whole, so each check stands as its check does
 * (`reviewOf` in src/runtime/core/sliceLog.ts): "Checked in code review" once the round its code came from was
 * approved (with who approved it), "Being checked" while it is, "Not met" while a reviewer's finding names it (its
 * id, or "check N"), else "Not checked yet". It is never shown under way once merged. Any other slice: its own ruling
 * and evidence (`checkStanding`).
 */
export function checkStandingOf(slice: SliceEntry['slice'], check: { id: string; status?: 'met' | 'not-met' | 'unknown' | null }, index: number, evidence: Evidence[]): { word: string; tone: 'done' | 'bad' | 'work' | 'quiet'; by?: string } {
  const review = slice.record?.core?.review;
  if (!review) {
    return checkStanding(check.status, evidence);
  }
  if (review.stage === 'approved') {
    return { word: 'Checked in code review', tone: 'done', ...(review.by.length ? { by: `Approved by ${review.by.join(', ')}, in code review` } : {}) };
  }
  if (review.stage === 'unreviewed') {
    return { word: 'Not reviewed', tone: 'quiet' };
  }
  const id = check.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const named = new RegExp(`(^|[^\\w-])${id}($|[^\\w-])|\\bcheck ${index + 1}\\b|#${index + 1}\\b`, 'i');
  if (review.findings.some((finding) => named.test(finding))) {
    return { word: 'Not met', tone: 'bad' };
  }
  return review.stage === 'checking' ? { word: 'Being checked', tone: 'work' } : { word: 'Not checked yet', tone: 'quiet' };
}

/**
 * Whether there is anything to say yet of how a slice's checks stand, and their count as one line: "N of M checked"
 * for a slice of the pipeline's, "N of M met" for any other, counted from `checkStandingOf` (a check counts once it is
 * done). The one reading for its Evidence heading, its drawer and its card in a chat.
 */
export function checksCounted(slice: SliceEntry['slice'], standings: readonly { tone: string }[]): { built: boolean; text: string; all: boolean } {
  const core = slice.record?.core;
  // (before anything is built there is nothing to say of how a check stands; a slice of the pipeline's, from the moment it is building)
  const built = core ? core.state !== 'planned' : (slice.evidence ?? []).length > 0 || checksOf(slice).ruled;
  const met = standings.filter((standing) => standing.tone === 'done').length;
  return { built, text: built ? `${met} of ${standings.length} ${core ? 'checked' : 'met'}` : 'not built yet', all: built && met === standings.length };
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
  const tests = evidence.filter((item) => item.checkId === null);
  const lastRun = tests.find((item) => item.current);
  const checks = slice.checks ?? [];
  // (evidence for a check the plan no longer lists is still shown, under its id)
  const stray = [...new Set(evidence.filter((item) => item.checkId !== null && !checks.some((check) => check.id === item.checkId)).map((item) => item.checkId as string))];
  const cards = [...checks, ...stray.map((id) => ({ id, text: `A check the plan no longer lists (${id})`, kind: null, status: null, why: null, evidence: [] as string[] }))].map((check, index) => {
    const own = evidence.filter((item) => item.checkId === check.id);
    return { ...check, now: own.filter((item) => item.current), older: own.filter((item) => !item.current), standing: checkStandingOf(slice, check, index, own) };
  });
  // (the count, as its card in a chat says it: a slice of the pipeline's "N of M checked", by the one reading of its checks)
  const counted = checksCounted(slice, cards.map((card) => card.standing));
  return (
    <>
      <div className="k-label">
        <span>Checks</span>
        <b className={counted.all ? 'rl-ok-text' : ''}>{counted.text}</b>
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
          const open = (counted.built && card.standing.tone === 'bad') !== toggled.has(card.id);
          return (
            <section key={card.id} className={`rl-evc rl-evc-${counted.built ? card.standing.tone : 'quiet'}`}>
              <button type="button" className="rl-evc-head rl-evc-toggle" aria-expanded={open} title={open ? 'Hide what shows it' : 'Show what shows it'} onClick={() => setToggled((current) => new Set(current.has(card.id) ? [...current].filter((id) => id !== card.id) : [...current, card.id]))}>
                <Chevron open={open} />
                <Dot of={!counted.built ? 'no' : card.standing.tone === 'done' ? 'ok' : card.standing.tone === 'bad' ? 'bd' : card.standing.tone === 'work' ? 'wk' : 'no'} />
                <span className="rl-evc-text">
                  <Inline text={card.text} />
                </span>
                {counted.built ? <span className={`k-chip k-chip-${card.standing.tone}`}>{card.standing.word}</span> : null}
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
                  {card.standing.by ? (
                    <div className="rl-evl">
                      <Dot of="ok" />
                      <span className="rl-evl-main">
                        <span className="rl-evl-who">{card.standing.by}</span>
                      </span>
                    </div>
                  ) : null}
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
  plan: ['checklist', 'quiet', 'Plan'],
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
  clash: ['git-merge', 'needs', 'A clash'],
  working: ['sync', 'work', 'Under way'],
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
 * Steps (docs/design/mockups/slice-timeline.html): what happened to the slice, grouped by its steps (`stepsOf`, the
 * one rule): Plan, Build, Test, Check and Merging, each said in one line, the step it is in open and the others folded.
 * Under a step, a head for each go at it ("Try 2 · 16:37 · 11 min · sent back by Check, round 1"), then the Activity's
 * own lines: each with its agents' initials in their own colours, the kind a small badge on them, how long it took,
 * and what it holds (a test run's output with the failing tests first, a verdict's plain sentence and findings, the
 * files) unfolding in place. What is under way ends its step, turning, and what comes after it is said, quietly. It
 * took the Activity tab's place: the same events, so they are shown once. "Show every step" adds the files read and
 * the commands run behind each line, as the Activity did.
 */
function StepsTab({ bridge, entry, act, now, focus }: { bridge: Bridge; entry: SliceEntry; act: SliceActions; now: number; focus?: { step: SliceStep['step']; n: number } }) {
  const { specPath } = entry.slice;
  const steps = useView<SliceStep[]>(bridge, `steps:${specPath}`);
  const changes = useView<SliceChanges | null>(bridge, `changes:${specPath}`);
  if (steps === undefined) {
    return <p className="k-empty">Reading what happened…</p>;
  }
  if (!steps.length) {
    return <p className="k-empty">{entry.phase === 'plan' ? 'Nothing has happened yet: it has not been built.' : 'What happened before Relay kept a record of it is not recorded.'}</p>;
  }
  return <Timeline steps={steps} files={changes?.files ?? []} act={act} now={now} focus={focus} />;
}

/** The timeline itself, from the slice's steps; `files` are its change as it stands, to open a file's lines from. `focus`: a step to open (a click on the strip), and how many times it was asked. */
export function Timeline({ steps, files, act, now, focus, open: openAtFirst = {}, every: everyAtFirst = false }: { steps: SliceStep[]; files: SliceChanges['files']; act: SliceActions; now: number; focus?: { step: SliceStep['step']; n: number }; /** Steps opened or folded to begin with; the rest as the rule says (the step it is in open). */ open?: Partial<Record<SliceStep['step'], boolean>>; every?: boolean }) {
  const [opened, setOpened] = useState<Partial<Record<SliceStep['step'], boolean>>>(openAtFirst);
  const [every, setEvery] = useState(everyAtFirst);
  useEffect(() => {
    if (focus) {
      setOpened((was) => ({ ...was, [focus.step]: true }));
      document.getElementById(`k-sg-${focus.step}`)?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [focus?.step, focus?.n]);
  const all = steps.flatMap((group) => group.goes.flatMap((go) => go.entries));
  const behind = all.filter((one) => one.kind === 'step').length;
  const line = activityLines(all, files, act, now);
  return (
    <div className="k-stack">
      {behind ? (
        <div className="k-line">
          <Switch on={every} onChange={setEvery} label="Show every step" />
          <span>Show every step</span>
          <span className="k-hint">files read and commands run: {behind} more</span>
        </div>
      ) : null}
      <StepGroups>
        {steps.map((group) => (
          <StepGroup key={group.step} id={`k-sg-${group.step}`} name={group.name} count={group.count} sum={group.sum} when={group.at !== null ? dayOf(group.at, now) : ''} now={group.now} open={opened[group.step] ?? group.now} onToggle={() => setOpened((was) => ({ ...was, [group.step]: !(was[group.step] ?? group.now) }))}>
            {group.goes.map((go, at) => (
              <Fragment key={`${go.head ?? ''}-${at}`}>
                {go.head ? <GoHead head={go.head} more={[go.at !== null ? dayOf(go.at, now) : '', go.took ? tookSaid(go.took) : '', go.why ?? ''].filter(Boolean).join(' · ')} /> : null}
                <div className="k-tl k-tl-a2">{go.entries.filter((one) => every || one.kind !== 'step').map((one, index) => line(one, `${at}-${index}`))}</div>
              </Fragment>
            ))}
          </StepGroup>
        ))}
      </StepGroups>
    </div>
  );
}

/**
 * Activity (stage 3, the signed-off mock-up's A2): what happened to the slice as one timeline, under the names of its
 * steps, one line per entry (from `activityOf`, the one rule). The slice's page shows it grouped by its steps
 * (`Timeline`); this flat form is kept for what lists a slice's entries on their own.
 */
export function Activity({ entries, files, act, now, every: everyAtFirst = false }: { entries: ActivityEntry[]; files: SliceChanges['files']; act: SliceActions; now: number; every?: boolean }) {
  const [every, setEvery] = useState(everyAtFirst);
  const steps = entries.filter((one) => one.kind === 'step').length;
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
  const line = activityLines(entries, files, act, now);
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

/**
 * How each line of a slice's Activity is drawn, wherever its lines are shown: its agents' initials in their own
 * colours (in the order they first appear among `entries`; Relay and You their own), the kind a small badge on them
 * (turning while it is under way), its words, how long it took, and when; what it holds unfolds from it. A line of
 * what comes next is quiet, with no one's name and no time.
 */
function activityLines(entries: ActivityEntry[], changed: SliceChanges['files'], act: SliceActions, now: number): (one: ActivityEntry, key: string) => ReactNode {
  const hues = new Map<string, string>();
  for (const one of entries) {
    for (const actor of one.actors) {
      if (actor.name !== 'Relay' && actor.name !== 'You' && !hues.has(actor.name)) {
        hues.set(actor.name, `k-tl-c${(hues.size % 4) + 1}`);
      }
    }
  }
  const hue = (name: string) => (name === 'Relay' ? 'k-tl-relay' : name === 'You' ? 'k-tl-you' : (hues.get(name) ?? 'k-tl-c1'));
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
    // (what a check found, or what tests prove the checks: drawn as reviewers' words are, each a chip and its words. Its
    // plain sentence, or the plan as it was, comes first)
    const listed = detail.covers?.length ? <CoversList covers={detail.covers} /> : detail.findings?.length ? <FindingsList findings={detail.findings} who={one.kind === 'built' ? undefined : one.actors[0]?.name} /> : null;
    if (listed || detail.files?.length) {
      return (
        <>
          {detail.text ? (
            <div className="k-tl-md">
              <Markdown text={detail.text} />
            </div>
          ) : null}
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
  return (one: ActivityEntry, key: string) => {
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
    const badge = (
      <span className={`k-tl-badge k-tl-${tone}`}>
        {one.live ? <span className="k-spin" aria-hidden="true" /> : <span className={`codicon codicon-${mark}`} aria-hidden="true" />}
      </span>
    );
    const chips = one.ahead ? (
      <span className="k-tl-chips" aria-hidden="true">
        <span className="k-tl-chip">{one.actors[0]?.name.charAt(0)}</span>
      </span>
    ) : (
      <span className="k-tl-chips" role="img" aria-label={label} title={label}>
        {one.actors.map((actor, at) => (
          <span key={`${actor.name}-${at}`} className={`k-tl-chip ${hue(actor.name)}`}>
            {actor.name.charAt(0)}
            {at === one.actors.length - 1 ? badge : null}
          </span>
        ))}
      </span>
    );
    const words = (
      <span className="k-tl-text">
        {one.ahead ? null : (
          <>
            {whoAll(one)}{' '}
          </>
        )}
        {one.parts.map((part, at) => (
          <Part key={at} part={part} />
        ))}
      </span>
    );
    // (how long it took, before when; one under way counts from when it began)
    const end = (
      <>
        {one.live ? <span className="k-tl-took">{lastedSaid(one.at, now)} so far</span> : one.took ? <span className="k-tl-took">{tookSaid(one.took)}</span> : null}
        <span className="k-tl-when">{one.ahead ? '' : dayOf(one.at, now)}</span>
      </>
    );
    const kind = `k-tl-ev${one.live ? ' k-tl-live' : ''}${one.ahead ? ' k-tl-ahead' : ''}`;
    const inside = more(one);
    return inside ? (
      <details key={key} className={kind}>
        <summary className="k-tl-line">
          {chips}
          {words}
          <ChevronLine />
          {end}
        </summary>
        <div className="k-tl-more">{inside}</div>
      </details>
    ) : (
      <div key={key} className={kind}>
        <div className="k-tl-line">
          {chips}
          {words}
          {end}
        </div>
      </div>
    );
  };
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

/**
 * The owner's notes on a slice's change, kept while the window is open, so a tab switch or a new view loses none. Kept
 * by the slice's build (`notesKey`): a slice built again is different code, and notes on the old lines do not carry over.
 */
const drafts = new Map<string, Record<string, string>>();

/** Which build of a slice its line notes are on: its plan's path and the job that built it. */
export const notesKey = (slice: { specPath: string; runId: string | null }): string => `${slice.specPath}#${slice.runId ?? ''}`;

/**
 * Changes: what the slice changed, line by line, from git (Relay's own diff viewer, docs/plans/relay-app.md, A.7):
 * in its copy as it is now while it is built, as merged once it is in. Notes on lines go where the engine says.
 */
function ChangesTab({ bridge, entry, act }: { bridge: Bridge; entry: SliceEntry; act: SliceActions }) {
  const { specPath } = entry.slice;
  const changes = useView<SliceChanges | null>(bridge, `changes:${specPath}`);
  const build = notesKey(entry.slice);
  const [notes, setNotes] = useState<Record<string, string>>(() => drafts.get(build) ?? {});
  const [notesOf, setNotesOf] = useState(build);
  if (notesOf !== build) {
    // (built again while shown: the notes on the old build's lines go)
    setNotesOf(build);
    setNotes(drafts.get(build) ?? {});
  }
  const keep = (next: Record<string, string>) => {
    for (const key of drafts.keys()) {
      if (key.startsWith(`${specPath}#`) && key !== build) {
        drafts.delete(key);
      }
    }
    drafts.set(build, next);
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
 * A slice started from a chat, as its card in the reply (stage 2, B.3), compact as every card in a chat is (the owner,
 * 2026-11-30; `ChatCard` decides what shows folded): how it stands, where it belongs and its title on one line, its
 * live steps, and its checks folded into one line. The header opens the slice in the drawer, where the rest of it is.
 * Change the plan (which stops it first when it is being built) and Stop are under the fold.
 */
export function SliceCard({ entry, act, now: given, onOpen }: { entry: SliceEntry; act: SliceActions; /** The time now; left out, the shared clock's (`useClock`). */ now?: number; onOpen(): void }) {
  const now = useClock(given);
  const { slice, milestone, phase } = entry;
  const stands = standingOf(entry);
  const building = phase === 'build' || phase === 'test' || phase === 'review';
  const checks = slice.checks ?? [];
  const evidence = slice.evidence ?? [];
  const standings = checks.map((check, index) => checkStandingOf(slice, check, index, evidence.filter((item) => item.checkId === check.id)));
  const counted = checksCounted(slice, standings);
  const rows = checks.map((check, index) => ({ key: check.id, text: <Inline text={check.text} />, ...(counted.built ? { word: standings[index].word, tone: standings[index].tone } : {}) }));
  const refine = !!act.refine && phase !== 'done';
  const changePlan = async () => {
    if (building && act.stop) {
      const stopped = await act.stop(slice.specPath);
      if (stopped === false) {
        return;
      }
    }
    act.refine?.(slice.specPath);
  };
  return (
    <ChatCard
      label={slice.title}
      chip={<span className={`k-chip${stands.tone === 'quiet' ? '' : ` k-chip-${stands.tone}`}`}>{stands.word}</span>}
      where={`${tagOf(milestone)} · ${entry.n}`}
      title={slice.title}
      strip={<Steps entry={entry} history={[]} now={now} />}
      // (where it is now, in one line under its strip: the one rule, `nowSaid`, for a slice of the new core)
      now={slice.record?.core?.now ? <NowLine now={slice.record.core.now} at={now} /> : undefined}
      fold={{
        label: `${rows.length} check${rows.length === 1 ? '' : 's'} · ${counted.text}`,
        rows,
        more:
          refine || (building && act.stop) ? (
            <div className="k-line">
              {refine ? <Button onClick={() => void changePlan()}>Change the plan</Button> : null}
              {building && act.stop ? <Button onClick={() => act.stop?.(slice.specPath)}>Stop</Button> : null}
            </div>
          ) : null,
      }}
      onOpen={onOpen}
    />
  );
}

/** The slice page: where it is, its title and its one line, and its tabs. */
export function SlicePage({ bridge, entry, tab: asked, onTab, act, history, now: given, entries = [], onSlice, coreProject }: { bridge: Bridge; entry: SliceEntry; tab: SliceTab; onTab(tab: SliceTab): void; act: SliceActions; history: SliceEvent[]; /** The time now; left out, the shared clock's (`useClock`). */ now?: number; /** Every slice, for the ones it is linked to (stage 5). */ entries?: SliceEntry[]; onSlice?(specPath: string): void; /** Its project is on the new core (`plan.core.on`): a slice of it not built yet has no Evidence tab either. */ coreProject?: boolean }) {
  const now = useClock(given);
  const { slice, milestone, phase } = entry;
  const links = linksOf(entry, entries);
  const work = slice.record?.workChat ?? null;
  const runId = slice.copyRunId ?? slice.record?.runId ?? null;
  const stands = standingOf(entry);
  const said = slice.record?.core?.now ?? null;
  // (its tabs; one asked for that it does not have (Evidence, for a slice of the new core) opens its Overview)
  const tabs = sliceTabsOf(slice, coreProject);
  const tab = tabs.some(([id]) => id === asked) ? asked : 'overview';
  // (a step of the strip clicked: the step of the timeline it opens, and how many times it was asked)
  const [focus, setFocus] = useState<{ step: SliceStep['step']; n: number } | undefined>(undefined);
  // (opening a done slice the owner has not looked at yet clears its dot on Home)
  const unseen = phase === 'done' && slice.delivered?.seen === false;
  useEffect(() => {
    if (unseen) {
      act.seen?.(slice.specPath);
    }
  }, [slice.specPath, unseen]);
  const heading = slice.reverts ? `Revert: ${slice.title.replace(/^Revert\s+/, '')}` : slice.title;
  return (
    <>
      <PageTitle>{`Slice · ${tagOf(milestone)} · ${entry.n}`}</PageTitle>
      {/* (its buttons are all in the bar, on every tab: its chat, Build when it can be built. No More menu (the owner,
          2026-11-28): a build is stopped from the Board or its chat, and a slice is taken out by asking Lead) */}
      <ActionBar>
        <BarActions
          actions={[
            // (a chat with Lead about this slice's plan, to talk it through or have it changed; not once it is done)
            slice.hasSpec && act.refine && phase !== 'done' ? { label: 'Review plan', icon: 'comment-discussion', title: 'Opens a chat with Lead about this plan: talk it through, or say what you want changed', run: () => act.refine?.(slice.specPath) } : null,
            // (the chat of whoever works on it now, else the one that last had something to show; none, no button: `workChat`)
            work ? { label: 'Open its work', title: `Opens ${work.agent}'s chat`, run: () => act.openChat(work.sessionId) } : null,
            // (a written plan, or a stopped build: built now if it can be, else as soon as it can; one already asked for can be taken back)
            (phase === 'plan' || phase === 'stopped') && slice.hasSpec && act.buildWhenReady && !slice.queued && { label: slice.blockedOn.length ? 'Build when ready' : 'Build', primary: true, title: slice.blockedOn.length ? `Starts by itself when ${slice.blockedOn.join(' and ')} ${slice.blockedOn.length > 1 ? 'are' : 'is'} in` : phase === 'stopped' ? 'Carries on from its kept work' : 'Starts it now, or as soon as a build slot frees', run: () => act.buildWhenReady?.(slice.specPath) },
            slice.queued && act.unqueue && { label: 'Take it out of the queue', title: 'It then waits for you to build it', run: () => act.unqueue?.(slice.specPath) },
          ]}
        />
      </ActionBar>
      <About
        // (where it belongs, then status chip, then 22/19px title, then outcome: Approach B header hierarchy)
        where={
          <>
            {milestone.title} · slice {entry.n}
            {slice.checkSize ? <> <CheckBadge size={slice.checkSize} /></> : null}
            {slice.record?.notProven ? ' · not proven by tests' : ''}
            {/* (what it spent, one quiet phrase: what that is made of is a hover away, and under More details) */}
            {slice.record?.tokens ? <> · <span title={tokenSplit(slice.record.tokens)}>{tokensSaid(slice.record.tokens)}</span></> : null}
          </>
        }
        chip={<span className={`k-chip${stands.tone === 'quiet' ? '' : ` k-chip-${stands.tone}`}`}>{stands.word}</span>}
        heading={heading}
        // (the slice it follows or reverts, and those that follow or revert it: a quiet link each, on both pages)
        after={links.map((link) => (
          <Button key={`${link.kind}:${link.entry.slice.specPath}`} to size="sm" className="k-follow" onClick={() => onSlice?.(link.entry.slice.specPath)}>
            {LINK_WORD[link.kind]} {link.entry.n} · {link.entry.slice.title}
          </Button>
        ))}
      >
        {phase === 'done' && slice.delivered ? null : slice.outcome || lineOf(slice)}
      </About>
      {/* (its steps while it is on its way, each opening its step of the timeline, and where it is now in one line under
          them; once done, every one is green and its chip says Done, and one line says how long it took) */}
      {phase === 'done' ? (
        said?.done ? <NowLine now={said} at={now} boxed /> : null
      ) : (
        <>
          <Steps entry={entry} history={history} now={now} onStep={(step) => (onTab('steps'), setFocus((was) => ({ step, n: (was?.n ?? 0) + 1 })))} />
          {said ? (
            <div className="k-now-pad">
              <NowLine now={said} at={now} />
            </div>
          ) : null}
        </>
      )}
      <Waiting bridge={bridge} entry={entry} act={act} alertsOnly />
      <div className="k-tabs" role="tablist">
        {tabs.map(([id, label]) => (
          <button type="button" key={id} role="tab" className="k-tab" aria-selected={tab === id} onClick={() => onTab(id)}>
            {label}
          </button>
        ))}
      </div>
      {tab === 'overview' ? <Overview bridge={bridge} entry={entry} act={act} now={now} reverted={links.some((link) => link.kind === 'revertedBy')} checks={!hasEvidenceTab(slice, coreProject)} /> : null}
      {tab === 'evidence' ? <EvidenceTab entry={entry} act={act} now={now} /> : null}
      {tab === 'changes' ? <ChangesTab bridge={bridge} entry={entry} act={act} /> : null}
      {/* (Steps: what happened to it, grouped by its steps, the one it is in open) */}
      {tab === 'steps' ? <StepsTab bridge={bridge} entry={entry} act={act} now={now} focus={focus} /> : null}
      {tab === 'knowledge' ? <KnowledgeTab bridge={bridge} entry={entry} act={act} now={now} /> : null}
      {/* (Git: where it merges, then where its work is in git, flat hairline rows) */}
      {tab === 'git' ? (
        <div className="k-stack">
          <KeyValue
            rows={[
              // (a milestone branch only for one left by an earlier version: it is brought into the project as it is)
              ['Merges into', milestone.record ? <><Code>{milestone.record.branch}</Code>, then <Code>{milestone.record.baseBranch ?? 'your branch'}</Code></> : 'Your project, once it is proven'],
              ['Merged', slice.record?.mergeCommit ? <>Into <Code>{slice.record.mergedInto ?? 'your branch'}</Code> as <Code>{slice.record.mergeCommit}</Code></> : phase === 'done' ? 'Yes' : 'Not yet'],
            ]}
          />
          {runId ? <JobGit bridge={bridge} runId={runId} now={now} /> : <p className="rl-muted">It has no branch or build copy yet: they are made when it is built.</p>}
        </div>
      ) : null}
    </>
  );
}
