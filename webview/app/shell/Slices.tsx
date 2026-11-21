import { useState, type ReactNode } from 'react';
import type { JobView } from '../../../src/shared/contracts/jobView';
import type { SliceEvent } from '../../../src/shared/contracts/slices';
import type { Bridge } from '../bridge';
import { Button } from '../Button';
import { ActionBar } from '../inside';
import { JobGit } from '../next/GitPanel';
import type { InboxRow } from '../next/Needs';
import { SpecText } from '../next/Spec';
import { useQuery } from '../query';
import { Icon } from '../ui';
import { PHASES, PHASE_MEANS, PHASE_NAME, pathFor, detailOf, agentsOf, agoOf, checksOf, inGroup, lineOf, onTheWay, reachedAt, standingOf, tasksFor, timelineOf, type Phase, type SliceEntry } from './model';

export type SliceTab = 'overview' | 'phases' | 'plan' | 'revisions' | 'git';
export const SLICE_TABS: [SliceTab, string][] = [['overview', 'Overview'], ['phases', 'Phases'], ['plan', 'Plan & Evidence'], ['revisions', 'Revisions'], ['git', 'Git']];

/** What can be done about a slice from its page. Each is one request. */
export interface SliceActions {
  /** Agrees the plan as it stands. It does not start a build. */
  agree(specPath: string): void;
  retry(specPath: string): void;
  openChat(sessionId: string): void;
  openFile(path: string): void;
  openAgent(name: string): void;
  /** Deletes the slice, after asking once. */
  remove(specPath: string): void;
  /** The owner's own review of a slice that waits for it: approve the outcome (it is merged), or ask for changes in their words. */
  approve(specPath: string): void;
  requestChanges(specPath: string, text: string): void;
}

/**
 * The owner's own review of an outcome, for a slice or a milestone: what is asked of them, then Approve, or
 * "Ask for changes" with their own words. They judge what it does from the evidence; nobody asks them to read code.
 */
export function ReviewCard({ title, children, approve, onApprove, onChanges, sendTo, more }: { title: string; children?: ReactNode; /** The Approve button's words. */ approve: string; onApprove(): void; onChanges(text: string): void; /** Who the owner's words go to. */ sendTo: string; more?: ReactNode }) {
  const [asking, setAsking] = useState(false);
  const [text, setText] = useState('');
  return (
    <section className="rl-box rl-review">
      <div className="rl-row">
        <span className="rl-badge rl-b-needs rl-sm">Ready for your review</span>
      </div>
      <h3>{title}</h3>
      {children}
      {asking ? (
        <>
          <textarea className="rl-review-text" aria-label="What should change" placeholder="What should change? Say it in your own words." rows={4} value={text} autoFocus onChange={(event) => setText(event.target.value)} />
          <div className="rl-row">
            <Button variant="primary" disabled={!text.trim()} onClick={() => (onChanges(text.trim()), setAsking(false), setText(''))}>
              Send to {sendTo}
            </Button>
            <Button onClick={() => setAsking(false)}>Cancel</Button>
          </div>
        </>
      ) : (
        <div className="rl-row">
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

/** The review of a slice that waits for the owner: its outcome, how its checks stand, and the two things they can say. */
function SliceReview({ entry, act, onEvidence }: { entry: SliceEntry; act: SliceActions; /** Shown where the evidence is not already on the page. */ onEvidence?(): void }) {
  const { slice } = entry;
  const checks = checksOf(slice);
  const revision = (slice.revisions ?? []).at(-1)?.n ?? 1;
  return (
    <ReviewCard
      title="Does it do what you asked?"
      approve={`Approve R${revision}`}
      onApprove={() => act.approve(slice.specPath)}
      onChanges={(text) => act.requestChanges(slice.specPath, text)}
      sendTo="its builder"
      more={onEvidence ? <Button variant="link" onClick={onEvidence}>See the evidence</Button> : null}
    >
      {/* (on Plan & Evidence the outcome is just below, with the checks) */}
      {slice.outcome && onEvidence ? <p className="rl-outcome">{slice.outcome}</p> : null}
      <p className="rl-muted">
        {checks.total ? `${checks.met} of ${checks.total} checks met. ` : ''}Relay's reviewers approved the code and the tests pass. Approving merges it by itself; asking for changes sends it back to Build with your words. You are not asked to read code.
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
      {of === 'ok' ? TICK : of === 'bd' ? <Icon name="close" /> : of === 'wk' ? <i className="mk-spin" /> : children}
    </span>
  );
}

/** A slice's number in its square (an agent's or a chat's initial in a round one). */
export function Num({ children, bad, big, round }: { children: ReactNode; bad?: boolean; big?: boolean; round?: boolean }) {
  return <span className={`rl-ico${bad ? ' rl-bad' : ''}${big ? ' rl-big' : ''}${round ? ' rl-round' : ''}`}>{children}</span>;
}

export const badgeOf = (phase: Phase, needs: boolean) => (phase === 'failed' ? ' rl-b-bad' : phase === 'done' ? ' rl-b-done' : needs ? ' rl-b-needs' : '');

/** The receipt of a slice: one per slice, beside the project's other reports. */
export function receiptOf(specPath: string): string {
  return `.relay/reports/slice-${(specPath.split('/').pop() ?? '').replace(/\.md$/i, '')}.md`;
}

/**
 * A slice as an item of a list: its number, its title, how it stands as one coloured word (done, failed,
 * building, planned and agreed or not), then its line and how long ago it moved.
 */
export function SliceItem({ entry, current, onPick, now }: { entry: SliceEntry; current?: boolean; onPick(specPath: string): void; now: number }) {
  const standing = standingOf(entry);
  return (
    <button type="button" className={`rl-item rl-item-slice rl-is-${standing.tone}`} aria-current={current ? 'true' : undefined} onClick={() => onPick(entry.slice.specPath)}>
      <Num bad={standing.tone === 'bad'}>{standing.tone === 'done' ? TICK : entry.n}</Num>
      <b>
        {standing.tone === 'done' ? <span className="rl-item-n">{entry.n} </span> : null}
        {entry.slice.title}
      </b>
      <span className={`rl-chip rl-chip-${standing.tone}`}>
        {standing.tone === 'work' ? <span className="rl-spin" aria-hidden="true" /> : null}
        {standing.word}
      </span>
      <span className={`rl-sub${standing.tone === 'bad' ? ' rl-bad-text' : ''}`}>{entry.question && entry.phase !== 'done' ? entry.question.title : detailOf(entry)}</span>
      <span className="rl-ago">{entry.at ? agoOf(entry.at, now) : ''}</span>
    </button>
  );
}

function Group({ title, ring, count }: { title: string; ring: 'needs' | 'work' | 'next' | 'done'; count: number }) {
  return (
    <div className="rl-sec">
      <span className={`rl-ring rl-ring-${ring}`} aria-hidden="true" />
      <span className="rl-grow">{title}</span>
      <span className="rl-c">{count}</span>
    </div>
  );
}

/**
 * Home: Run the product, then what needs the owner, what is being worked on, what can be
 * started and, when asked for, what is done. Other things that need the owner (a question in a chat, a
 * milestone waiting on "commit first") are under "Needs you" too: it is the one list of what waits on them.
 */
export function SliceList({ entries, selected, onPick, showDone, onShowDone, top, others, need, onNeed, onNewChat, now, empty }: { entries: SliceEntry[]; /** New chat, in the heading (left out when the layout already has one above). */ onNewChat?(): void; selected: string | undefined; onPick(specPath: string): void; showDone: boolean; onShowDone(show: boolean): void; top?: ReactNode; others: InboxRow[]; /** The other thing that needs the owner which is open in the middle, by its key. */ need?: string; onNeed?(key: string): void; now: number; empty?: ReactNode }) {
  const needs = inGroup(entries, 'needs');
  const active = inGroup(entries, 'active');
  const next = inGroup(entries, 'next');
  const done = inGroup(entries, 'done');
  const item = (entry: SliceEntry) => <SliceItem key={entry.slice.specPath} entry={entry} current={!need && entry.slice.specPath === selected} onPick={onPick} now={now} />;
  return (
    <>
      <div className="rl-lh">
        <h2>Home</h2>
        {onNewChat ? (
          <Button variant="primary" onClick={onNewChat}>
            New chat
          </Button>
        ) : null}
      </div>
      {top}
      {empty}
      <Group title="Needs you" ring="needs" count={needs.length + others.length} />
      {needs.map(item)}
      {/* (each is one plain item: what it says in full, and what can be done about it, open in the middle) */}
      {others.map((row) => (
        <button type="button" key={row.key} className="rl-item rl-item-need" aria-current={need === row.key ? 'true' : undefined} onClick={() => onNeed?.(row.key)}>
          <Num bad={row.status === 'prob'}>{row.status === 'prob' ? '!' : '?'}</Num>
          <b>{row.title}</b>
          <span className="rl-ago" />
          {row.meta ? <span className="rl-sub">{row.meta}</span> : null}
        </button>
      ))}
      {!needs.length && !others.length ? <p className="rl-none">Nothing needs you.</p> : null}
      <Group title="Active" ring="work" count={active.length} />
      {active.map(item)}
      {!active.length ? <p className="rl-none">Nothing is being built.</p> : null}
      {next.length ? <Group title="Up next" ring="next" count={next.length} /> : null}
      {next.map(item)}
      {showDone ? <Group title="Done" ring="done" count={done.length} /> : null}
      {showDone ? done.map(item) : null}
      <span className="rl-grow" />
      {done.length ? (
        <button type="button" className="rl-btn" onClick={() => onShowDone(!showDone)}>
          {showDone ? 'Hide done' : `Show done · ${done.length}`}
        </button>
      ) : null}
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
      <div className="rl-top">
        <span className={`rl-badge ${bad ? 'rl-b-bad' : 'rl-b-needs'}`}>{bad ? 'Problem' : 'Needs you'}</span>
        <span className="rl-grow" />
        {row.open ? <Button onClick={row.open}>Open its chat</Button> : null}
      </div>
      <div className="rl-head">
        <Num big bad={bad}>
          {bad ? '!' : '?'}
        </Num>
        <div>
          <h1>{row.title}</h1>
        </div>
      </div>
      <section className={`rl-box${bad ? ' rl-box-bad' : ''}`}>
        {asked || row.meta ? <p className="rl-need-text">{asked || row.meta}</p> : null}
        <div className="rl-answers">
          {row.actions.map((action, index) => (
            <Button key={action.label} variant={index === 0 ? 'primary' : 'secondary'} size="md" onClick={action.run}>
              {action.label}
            </Button>
          ))}
        </div>
      </section>
    </>
  );
}

/** What is known of a slice beyond its record: what happened to it, and the job building it. */
export function useSlice(bridge: Bridge, entry: SliceEntry | undefined): { history: SliceEvent[]; job: JobView | undefined } {
  const specPath = entry?.slice.specPath;
  const runId = entry?.slice.record?.runId ?? entry?.slice.runId ?? null;
  const history = useQuery(bridge, async () => {
    if (!specPath) {
      return [];
    }
    const answer = await bridge.host('host.plan.history', { specPath });
    return answer.ok ? answer.value : undefined;
  }, { tables: ['slices'], topics: ['plan'], key: [specPath] }).value;
  const job = useQuery(bridge, async () => {
    if (!runId) {
      return null;
    }
    const answer = await bridge.request('job.view', { runId });
    return answer.ok ? answer.value : null;
  }, { tables: 'all', everyMs: 700, key: [runId] }).value;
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
      <section className="rl-box rl-review">
        <div className="rl-row">
          <span className="rl-badge rl-b-needs rl-sm">Waits for your answer</span>
        </div>
        <h3>{question.title}</h3>
        {asked || question.meta ? <p className="rl-need-text">{asked || question.meta}</p> : null}
        <div className="rl-answers">
          {question.actions.map((action, index) => (
            <Button key={action.label} variant={index === 0 ? 'primary' : 'secondary'} size="md" onClick={action.run}>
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
        <SliceReview entry={entry} act={act} onEvidence={() => onTab('plan')} />
      </>
    );
  }
  if (phase === 'failed') {
    return (
      <>
        <h2 className="rl-s">Waiting on you</h2>
        <section className="rl-box rl-box-bad">
          <div className="rl-row">
            <span className="rl-badge rl-b-bad rl-sm">Failed</span>
          </div>
          <h3>{sentence(slice.record?.reason ?? 'it could not be finished')}</h3>
          {unmet.length ? (
            <p className="rl-muted">
              {unmet.length === 1 ? 'One of its checks is not met' : `${unmet.length} of its checks are not met`}: {unmet.slice(0, 3).map((check) => `"${check.text}"`).join(', ')}
              {unmet.length > 3 ? ` and ${unmet.length - 3} more` : ''}.
            </p>
          ) : null}
          <p className="rl-muted">{slice.record?.retry === 'merge' ? 'Its work is approved and kept. Retry merges the same work again; nothing is built again.' : 'Retry builds it again, with what went wrong told to its builder.'}</p>
          <div className="rl-row">
            <Button variant="primary" onClick={() => act.retry(slice.specPath)}>
              Retry
            </Button>
            {chatButton}
            <Button variant="link" onClick={() => act.openFile(receiptOf(slice.specPath))}>
              Its receipt
            </Button>
          </div>
        </section>
      </>
    );
  }
  if (phase === 'plan') {
    if (entry.group === 'needs') {
      return (
        <>
          <h2 className="rl-s">Waiting on you</h2>
          <section className="rl-box">
            <div className="rl-row">
              <span className="rl-badge rl-b-needs rl-sm">Plan to agree</span>
            </div>
            <h3>Are these the right checks?</h3>
            <p className="rl-muted">
              {slice.acceptance.total ? `${slice.acceptance.total} check${slice.acceptance.total === 1 ? '' : 's'}, written before any code.` : 'Its plan lists no checks yet.'} {slice.status === 'drifted' ? 'It was changed after it was agreed. ' : ''}
              Agreeing does not start anything: you start the build from the Roadmap.
            </p>
            <div className="rl-row">
              <Button variant="primary" onClick={() => act.agree(slice.specPath)}>
                Agree the plan
              </Button>
              <Button onClick={() => onTab('plan')}>Read the plan</Button>
            </div>
          </section>
        </>
      );
    }
    if (entry.group === 'next') {
      return (
        <section className="rl-box">
          <h3>Ready to build</h3>
          <p className="rl-muted">Its plan is agreed and nothing it needs is still to come. Start it with Build, on its row in the Roadmap. From there it is built on its own branch, tested, reviewed and merged by itself.</p>
          <div className="rl-row">
            <Button onClick={() => onTab('plan')}>Read the plan</Button>
          </div>
        </section>
      );
    }
    return (
      <section className="rl-box">
        <div className="rl-row">
          <Dot of="no" />
          <b>{!slice.hasSpec ? 'Its plan is not written yet.' : slice.blockedOn.length ? `Waits for ${slice.blockedOn.join(', ')}.` : 'Waits its turn.'}</b>
        </div>
        <span className="rl-muted">Nothing is waiting on you.</span>
      </section>
    );
  }
  if (phase === 'done') {
    return (
      <section className="rl-box">
        <div className="rl-row">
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
          <div className="rl-row">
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
        <section className="rl-box">
          <h3>Approved, and not merged</h3>
          <p className="rl-muted">Merging by itself is turned off in Relay's settings, so approved work waits. Turn it on and this is merged at once.</p>
        </section>
      </>
    );
  }
  const detail = slice.record?.detail ?? '';
  return (
    <section className="rl-box">
      <div className="rl-row">
        <span className="rl-spin" aria-hidden="true" />
        <b>{phase === 'merging' ? <>Merging into <code>{into}</code>{detail ? `: ${detail}` : ''}</> : phase === 'test' ? sentence(detail || 'tests running') : phase === 'review' ? sentence(detail || 'the reviewers are reading the code') : sentence(detail && detail !== 'starting' ? `Being built, ${detail}` : 'Being built')}</b>
      </div>
      <span className="rl-muted">Nothing is waiting on you. {phase === 'build' ? 'Next, by itself: the tests, then the code review.' : phase === 'test' ? 'Next, by itself: the reviewers read the code.' : phase === 'review' ? 'Next, by itself: merged the moment it is approved.' : 'Brought up to date and tested first.'}</span>
    </section>
  );
}

function Overview({ bridge, entry, act, onTab, history, job }: { bridge: Bridge; entry: SliceEntry; act: SliceActions; onTab(tab: SliceTab): void; history: SliceEvent[]; job: JobView | undefined }) {
  const { slice, milestone, phase } = entry;
  const tasks = tasksFor(slice, job);
  const checks = checksOf(slice);
  // Work complete: its plan's tasks (or, when its plan lists none, what its job handed out); with neither, the phases it has passed
  const reached = phase === 'failed' ? 0 : Math.max(0, pathFor(phase === 'yours').indexOf(phase));
  const [did, of] = phase === 'done' ? [Math.max(tasks.length, 1), Math.max(tasks.length, 1)] : tasks.length ? [tasks.filter((task) => task.state === 'done').length, tasks.length] : [reached, PHASES.length - 1];
  const way = onTheWay(slice, history);
  const branch = milestone.record?.branch;
  return (
    <>
      <div>
        <div className="rl-label">Work complete</div>
        <div className="rl-bar">
          <span>
            {did} / {of}
          </span>
          <div className="rl-track" role="img" aria-label={`${did} of ${of} done`}>
            <i style={{ width: `${of ? Math.round((did / of) * 100) : 0}%` }} />
          </div>
        </div>
      </div>
      <Waiting bridge={bridge} entry={entry} act={act} onTab={onTab} />
      {checks.total && phase !== 'plan' ? (
        <button type="button" className="rl-checksline" onClick={() => onTab('plan')}>
          <Dot of={checks.ruled ? (checks.met === checks.total ? 'ok' : 'no') : 'no'} />
          <span className="rl-grow">{checks.ruled ? `${checks.met} of ${checks.total} checks met` : `${checks.total} check${checks.total === 1 ? '' : 's'}, not ruled on yet: that happens when it is reviewed`}</span>
          <span className="rl-linkish">See the checks</span>
        </button>
      ) : null}
      <h2 className="rl-s">The slice</h2>
      <div className="rl-two">
        <div className="rl-mini">
          <div className="rl-h">
            <span>{phase === 'done' ? 'How it was merged' : 'When it is approved'}</span>
          </div>
          {phase === 'done' ? 'By Relay, after its tests passed and its reviewers approved the code.' : <>Merged into {branch ? <code>{branch}</code> : "its milestone's branch"} by itself. You are not asked to read code: the reviewers do that.</>}
        </div>
        <div className="rl-mini">
          <div className="rl-h">
            <span>On the way here</span>
          </div>
          {way || (phase === 'plan' ? 'Not started.' : 'On its own branch, in its own worktree.')}
        </div>
      </div>
    </>
  );
}

function Phases({ entry, history, now }: { entry: SliceEntry; history: SliceEvent[]; now: number }) {
  const { phase, slice } = entry;
  // (a failed slice stopped while merging when its approved work is still there to merge again; otherwise while building or testing)
  const stoppedAt: Phase = slice.record?.retry === 'merge' ? 'merging' : history.some((event) => event.state === 'reviewing') ? 'review' : history.some((event) => event.state === 'checking') ? 'test' : 'build';
  // (the owner's own review is a step of its path when they review each slice, or when this slice went through it)
  const reviewed = entry.reviewed || phase === 'yours' || history.some((event) => event.state === 'awaiting');
  const path = pathFor(reviewed);
  const at = path.indexOf(phase === 'failed' ? (stoppedAt as Exclude<Phase, 'failed'>) : phase);
  const reached = reachedAt(history);
  return (
    <div className="rl-stack">
      {path.map((name, index) => {
        const mark = phase === 'done' || index < at ? 'ok' : index === at ? (phase === 'failed' ? 'bd' : 'wk') : 'no';
        const when = name === 'plan' ? undefined : reached[name];
        return (
          <div key={name} className="rl-check">
            <Dot of={mark} />
            <span>
              <b>{PHASE_NAME[name]}</b>
              {index === at && phase !== 'done' ? (phase === 'failed' ? ' · it stopped here' : ' · now') : ''}
              {when && index <= at ? <span className="rl-when"> · {agoOf(when, now)}</span> : null}
            </span>
            <span className="rl-k">{PHASE_MEANS[name]}.</span>
          </div>
        );
      })}
      {reviewed ? null : <p className="rl-muted">You are not asked to review each slice: the reviewers' approval is what merges it. To review each one yourself before it is merged, see "When do you approve?" in Settings.</p>}
    </div>
  );
}

/** The Plan tab: the outcome, the checks written before any code with where each stands, the tasks, and the plan as written. */
function PlanTab({ bridge, entry, act, job, now }: { bridge: Bridge; entry: SliceEntry; act: SliceActions; job: JobView | undefined; now: number }) {
  const { slice, phase } = entry;
  const tasks = (slice.tasks ?? []).length ? tasksFor(slice, job) : [];
  const toAgree = phase === 'plan' && slice.hasSpec && (slice.status === 'draft' || slice.status === 'drifted');
  if (!slice.hasSpec) {
    return <p className="rl-muted">Its plan is not written yet.</p>;
  }
  return (
    <>
      {/* (waiting for the owner's review: what is asked of them, above the evidence they judge it from) */}
      {phase === 'yours' ? <SliceReview entry={entry} act={act} /> : null}
      <div className="rl-mini">
        <div className="rl-h">
          <span>Outcome</span>
        </div>
        <span className="rl-outcome">{slice.outcome ?? 'Its plan does not say, in a sentence, what it is for.'}</span>
      </div>
      {/* (each check once: what it asks, how it stands, and what shows it) */}
      <Checks entry={entry} act={act} now={now} />
      {tasks.length ? (
        <>
          <div className="rl-h rl-h-row">
            <span>Tasks</span>
            <b>
              {tasks.filter((task) => task.state === 'done').length} / {tasks.length}
            </b>
          </div>
          <div className="rl-stack">
            {tasks.map((task) => (
              <div key={task.key} className="rl-task rl-task-row">
                <span>{task.title}</span>
                <Dot of={task.state === 'done' ? 'ok' : 'no'} />
              </div>
            ))}
          </div>
        </>
      ) : null}
      {/* (its buttons are in the row at the top of the middle pane, on the right of Back) */}
      <ActionBar>
        {toAgree ? (
          <Button variant="primary" onClick={() => act.agree(slice.specPath)}>
            Agree the plan
          </Button>
        ) : null}
        <Button onClick={() => act.openFile(slice.specPath)}>Open the file</Button>
      </ActionBar>
      {/* (to be agreed: all of it is there to read, without a click) */}
      <details className="rl-fold" open={toAgree}>
        <summary>The plan as written</summary>
        <div className="rl-mini rl-spec">
          <SpecText bridge={bridge} specPath={slice.specPath} />
        </div>
      </details>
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
    <details className="rl-fold rl-ev-older">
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
      <div className="rl-h rl-h-row">
        <span>Checks · written before any code</span>
        <b className={built && met === cards.length ? 'rl-ok-text' : ''}>{built ? `${met} of ${cards.length} met` : slice.status === 'draft' ? 'not agreed yet' : slice.status === 'drifted' ? 'changed since they were agreed' : 'agreed'}</b>
      </div>
      <div className="rl-stack">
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
        {cards.map((card) => (
          <section key={card.id} className={`rl-evc rl-evc-${built ? card.standing.tone : 'quiet'}`}>
            <div className="rl-evc-head">
              <Dot of={!built ? 'no' : card.standing.tone === 'done' ? 'ok' : card.standing.tone === 'bad' ? 'bd' : card.standing.tone === 'work' ? 'wk' : 'no'} />
              <span className="rl-evc-text">
                <Inline text={card.text} />
              </span>
              {built ? <span className={`rl-chip rl-chip-${card.standing.tone}`}>{card.standing.word}</span> : null}
            </div>
            {/* (nothing recorded for it: how it is to be proved, and what its ruling named) */}
            {!card.now.length ? (
              <span className="rl-k">
                {card.kind ? { product: 'Proved in the product', tests: 'Proved by tests', hand: 'Proved by hand' }[card.kind] : 'Judged by the reviewers'}
                {card.status === 'met' && card.evidence.length ? ` · shown by ${card.evidence.slice(0, 2).join(', ')}${card.evidence.length > 2 ? ` and ${card.evidence.length - 2} more` : ''}` : ''}
                {card.status === 'not-met' && card.why ? ` · ${card.why}` : ''}
              </span>
            ) : null}
            {card.now.map((item) => (
              <EvidenceLine key={item.id} item={item} act={act} now={now} />
            ))}
            <Older items={card.older} act={act} now={now} />
          </section>
        ))}
        {!cards.length ? <p className="rl-muted">Its plan lists no checks. They go under "## Acceptance" in its file.</p> : null}
        {!evidence.length && slice.record && (phase === 'done' || phase === 'failed') ? (
          <div className="rl-row">
            <span className="rl-muted">What showed each check was not kept for this slice: it is from before Relay kept evidence.</span>
            <Button onClick={() => act.openFile(receiptOf(slice.specPath))}>Open its receipt</Button>
          </div>
        ) : null}
      </div>
    </>
  );
}

/** Revisions: the code put up at one commit each time the slice's build was approved, newest first. */
function RevisionsTab({ entry, now }: { entry: SliceEntry; now: number }) {
  const revisions = [...(entry.slice.revisions ?? [])].reverse();
  if (!revisions.length) {
    return <p className="rl-muted">No revision yet. One is made each time its build is approved by the reviewers: the code as it is then, at one commit.</p>;
  }
  return (
    <div className="rl-stack">
      {revisions.map((revision) => (
        <section key={revision.n} className="rl-box">
          <div className="rl-row">
            <span className="rl-badge rl-sm">R{revision.n}</span>
            {revision.current ? <b>Current</b> : <span className="rl-muted">Replaced by R{revision.n + 1}</span>}
            <span className="rl-grow" />
            {revision.commit ? <code>{revision.commit}</code> : null}
            <span className="rl-ago">{agoOf(revision.at, now)}</span>
          </div>
          <dl className="rl-kv">
            <dt>Checks</dt>
            <dd>{revision.total ? `${revision.met} of ${revision.total} met when it was put up` : 'Its plan listed no checks'}</dd>
            <dt>Code review</dt>
            <dd>Approved by the reviewers</dd>
            <dt>Your review</dt>
            <dd>{revision.outcome === 'approved' ? `You approved it${revision.outcomeAt ? ` ${agoOf(revision.outcomeAt, now)}` : ''}` : revision.outcome === 'changes' ? `You asked for changes: "${revision.outcomeText ?? ''}"` : revision.current && entry.phase === 'yours' ? 'Waiting for you' : 'Not asked for: it was merged by itself'}</dd>
          </dl>
        </section>
      ))}
    </div>
  );
}

/** The slice page: where it is, its title and its one line, and its tabs. */
export function SlicePage({ bridge, entry, tab, onTab, act, history, job, now }: { bridge: Bridge; entry: SliceEntry; tab: SliceTab; onTab(tab: SliceTab): void; act: SliceActions; history: SliceEvent[]; job: JobView | undefined; now: number }) {
  const { slice, milestone, phase } = entry;
  const chat = slice.chatId ?? slice.sessionId;
  const runId = slice.copyRunId ?? slice.record?.runId ?? null;
  return (
    <>
      <div className="rl-top">
        {/* (asked something by its own job: it says that, not where its record stopped) */}
        <span className={`rl-badge${entry.question && phase !== 'done' ? ' rl-b-needs' : badgeOf(phase, entry.group === 'needs')}`}>{entry.question && phase !== 'done' ? 'Waits for your answer' : PHASE_NAME[phase]}</span>
        {slice.record?.mergeCommit ? <code className="rl-muted">{slice.record.mergeCommit}</code> : null}
        <span className="rl-soft">
          {milestone.title} {milestone.record ? <code className="rl-muted">{milestone.record.branch}</code> : null}
        </span>
        <span className="rl-grow" />
        {chat ? <Button onClick={() => act.openChat(chat)}>Open its chat</Button> : null}
        {phase === 'plan' || phase === 'failed' || phase === 'done' ? (
          <Button variant="link" title="Removes its plan and its line in its milestone, after asking once" onClick={() => act.remove(slice.specPath)}>
            Delete
          </Button>
        ) : null}
      </div>
      <div className="rl-head">
        <Num big bad={phase === 'failed'}>
          {entry.n}
        </Num>
        <div>
          <h1>{slice.title}</h1>
          <p>{slice.outcome || lineOf(slice)}</p>
        </div>
      </div>
      <div className="rl-tabs" role="tablist">
        {SLICE_TABS.map(([id, label]) => (
          <button type="button" key={id} role="tab" className="rl-tab" aria-selected={tab === id} onClick={() => onTab(id)}>
            {id === 'revisions' && slice.revisions?.length ? `${slice.revisions.length} ` : ''}
            {label}
          </button>
        ))}
      </div>
      {tab === 'overview' ? <Overview bridge={bridge} entry={entry} act={act} onTab={onTab} history={history} job={job} /> : null}
      {tab === 'phases' ? <Phases entry={entry} history={history} now={now} /> : null}
      {tab === 'plan' ? <PlanTab bridge={bridge} entry={entry} act={act} job={job} now={now} /> : null}
      {tab === 'revisions' ? <RevisionsTab entry={entry} now={now} /> : null}
      {tab === 'git' ? (
        <div className="rl-stack">
          <dl className="rl-kv">
            <dt>Merges into</dt>
            <dd>{milestone.record ? <><code>{milestone.record.branch}</code>, then <code>{milestone.record.baseBranch ?? 'your branch'}</code> with the milestone</> : "Its milestone's branch, made when its first slice starts"}</dd>
            <dt>Merged</dt>
            <dd>{slice.record?.mergeCommit ? <>Into <code>{slice.record.mergedInto ?? 'your branch'}</code> as <code>{slice.record.mergeCommit}</code></> : phase === 'done' ? 'Yes' : 'Not yet'}</dd>
          </dl>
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
        <div className="rl-h">
          <span>Agents</span>
          <b>{agents.length || ''}</b>
        </div>
        {agents.map((agent) => (
          <button type="button" key={agent.name} className="rl-ag" title={agent.sessionId ? `Open ${agent.name}'s chat in this job` : `Open ${agent.name}`} onClick={() => onAgent(agent.name, agent.sessionId)}>
            <Num round>{agent.name.charAt(0)}</Num>
            <b>{agent.name}</b>
            {agent.working ? <span className="rl-spin" aria-label="At work" /> : <span />}
            <span className="rl-sub">{agent.line}</span>
          </button>
        ))}
        {!agents.length ? <p className="rl-none">{entry.phase === 'plan' ? 'None yet: it has not been started.' : 'Its job is no longer kept.'}</p> : null}
      </section>
      <section>
        <div className="rl-h">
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
        {!tasks.length ? <p className="rl-none">Nothing has been handed out yet.</p> : null}
      </section>
      <section>
        <div className="rl-h">
          <span>Timeline</span>
        </div>
        {timeline.map((item, index) => (
          <div key={item.key} className="rl-tl">
            <Dot of={item.tone === 'bad' ? 'bd' : item.tone === 'ok' ? 'ok' : 'num'}>{timeline.length - index}</Dot>
            <b>{item.title}</b>
            <span className="rl-w">{agoOf(item.at, now)}</span>
            <span className="rl-d">{item.detail}</span>
          </div>
        ))}
        {!timeline.length ? <p className="rl-none">{entry.phase === 'plan' ? 'Nothing has happened yet.' : 'What happened before Relay kept a history is not recorded.'}</p> : null}
      </section>
    </>
  );
}
