import { useState, type ReactNode } from 'react';
import type { JobView } from '../../../src/shared/contracts/jobView';
import type { Failure, SentBack, SliceEvent } from '../../../src/shared/contracts/slices';
import type { Bridge } from '../bridge';
import { Button } from '../Button';
import { ActionBar, PageTitle } from '../inside';
import { About, BarActions, PaneBar } from '../kit';
import { JobGit } from '../next/GitPanel';
import { Markdown } from '../Markdown';
import { Chevron, Panel } from '../kit/Panel';
import type { InboxRow } from '../next/Needs';
import { SpecText } from '../next/Spec';
import { useQuery } from '../query';
import { Icon } from '../ui';
import { PHASE_MEANS, PHASE_NAME, pathFor, detailOf, agentsOf, agoOf, checksOf, inGroup, lineOf, onTheWay, reachedAt, standingOf, tasksFor, timelineOf, type Phase, type SliceEntry } from './model';

export type SliceTab = 'overview' | 'plan' | 'history';
export const SLICE_TABS: [SliceTab, string][] = [['overview', 'Overview'], ['plan', 'Plan & Evidence'], ['history', 'History']];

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
  /** "Fix it with Lead": a failed slice is handed to the agent in charge with everything known about it, then tried again by itself. */
  fix?(specPath: string): void;
  /** The owner settles a failure that was theirs to settle (allow the tests); then it is tried again. */
  settle?(specPath: string, action: 'switch' | 'allow'): void;
  /** The owner's own uncommitted changes are in the way: kept aside, its work merged, and theirs put back on top. */
  setAside?(specPath: string): void;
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
export function ReviewCard({ title, children, approve, onApprove, onChanges, sendTo, more }: { title: string; children?: ReactNode; /** The Approve button's words. */ approve: string; onApprove(): void; onChanges(text: string): void; /** Who the owner's words go to. */ sendTo: string; more?: ReactNode }) {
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

export const badgeOf = (phase: Phase, needs: boolean) => (phase === 'failed' ? ' k-chip-bad' : phase === 'done' ? ' k-chip-done' : needs ? ' k-chip-needs' : '');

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
      <span className={`k-chip k-chip-${standing.tone}`}>
        {standing.tone === 'work' ? <span className="k-spin" aria-hidden="true" /> : null}
        {standing.word}
      </span>
      <span className={`rl-sub${standing.tone === 'bad' ? ' rl-bad-text' : ''}`}>{entry.question && entry.phase !== 'done' ? entry.question.title : detailOf(entry)}</span>
      <span className="rl-ago">{entry.at ? agoOf(entry.at, now) : ''}</span>
    </button>
  );
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What a closed group of slices holds, in a few words: "1 building · 1 testing". */
function tally(entries: SliceEntry[], more: string[] = []): string {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const word = standingOf(entry).word.toLowerCase();
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return [...[...counts].map(([word, n]) => `${n} ${word}`), ...more].join(' · ') || 'none';
}

/** The groups of Home, by the name each is remembered under. Up next and Done start closed. */
export const HOME_CLOSED = ['home:next', 'home:done'];

/**
 * Home: Run the product, then what needs the owner, what is being worked on, what can be started and what is
 * done, each a panel that opens and closes (see Panel). Other things that need the owner (a question in a chat, a
 * milestone waiting on "commit first") are under "Needs you" too: it is the one list of what waits on them.
 */
export function SliceList({ entries, selected, onPick, closed, onToggle, top, others, need, onNeed, onNewChat, now, empty }: { entries: SliceEntry[]; /** New chat, in the heading (left out when the layout already has one above). */ onNewChat?(): void; selected: string | undefined; onPick(specPath: string): void; /** The panels that are closed, by name ("home:done"); left out, Up next and Done are. */ closed?: ReadonlySet<string>; onToggle?(id: string): void; top?: ReactNode; others: InboxRow[]; /** The other thing that needs the owner which is open in the middle, by its key. */ need?: string; onNeed?(key: string): void; now: number; empty?: ReactNode }) {
  const needs = inGroup(entries, 'needs');
  const active = inGroup(entries, 'active');
  const next = inGroup(entries, 'next');
  const done = inGroup(entries, 'done');
  const [own, setOwn] = useState<ReadonlySet<string>>(() => new Set(HOME_CLOSED));
  const shut = closed ?? own;
  const toggle = (id: string) => (onToggle ? onToggle(id) : setOwn((current) => new Set(current.has(id) ? [...current].filter((other) => other !== id) : [...current, id])));
  // (what is open beside the list is always in it: a done slice that is picked shows the done ones)
  const isOpen = (id: string, list: SliceEntry[]) => !shut.has(id) || (!need && list.some((entry) => entry.slice.specPath === selected));
  const item = (entry: SliceEntry) => <SliceItem key={entry.slice.specPath} entry={entry} current={!need && entry.slice.specPath === selected} onPick={onPick} now={now} />;
  const problems = others.filter((row) => row.status === 'prob').length;
  const group = (id: string, title: string, ring: 'needs' | 'work' | 'next' | 'done', list: SliceEntry[], hint: string, none: string, more?: ReactNode) => (
    <Panel title={title} mark={<span className={`k-mark k-mark-${ring}`} aria-hidden="true" />} open={isOpen(id, list)} onToggle={() => toggle(id)} hint={hint}>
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
            <Button variant="primary" onClick={onNewChat}>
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
        tally(needs, [...(others.length - problems ? [`${others.length - problems} to decide`] : []), ...(problems ? [plural(problems, 'problem')] : [])]),
        'Nothing needs you.',
        // (each is one plain item: what it says in full, and what can be done about it, open in the middle)
        others.length
          ? others.map((row) => (
              <button type="button" key={row.key} className="rl-item rl-item-need" aria-current={need === row.key ? 'true' : undefined} onClick={() => onNeed?.(row.key)}>
                <Num bad={row.status === 'prob'}>{row.status === 'prob' ? '!' : '?'}</Num>
                <b>{row.title}</b>
                <span className="rl-ago" />
                {row.meta ? <span className="rl-sub">{row.meta}</span> : null}
              </button>
            ))
          : undefined,
      )}
      {group('home:active', 'Active', 'work', active, tally(active), 'Nothing is being built.')}
      {next.length ? group('home:next', 'Up next', 'next', next, `${next.length} ready to build`, '') : null}
      {done.length ? group('home:done', 'Done', 'done', done, `last one ${agoOf(Math.max(...done.map((entry) => entry.at ?? 0)), now)}`, '') : null}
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
        <SliceReview entry={entry} act={act} onEvidence={() => onTab('plan')} />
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
      return (
        <>
          <h2 className="rl-s">Waiting on you</h2>
          <section className="k-box">
            <div className="k-line">
              <span className="k-chip k-chip-needs">Plan to agree</span>
            </div>
            <h3>Are these the right checks?</h3>
            <p className="rl-muted">
              {slice.acceptance.total ? `${slice.acceptance.total} check${slice.acceptance.total === 1 ? '' : 's'}, written before any code.` : 'Its plan lists no checks yet.'} {slice.status === 'drifted' ? 'It was changed after it was agreed. ' : ''}
              Agreeing does not start anything: you start the build from the Roadmap.
            </p>
            <div className="k-line">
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
        <section className="k-box">
          <h3>Ready to build</h3>
          <p className="rl-muted">Its plan is agreed and nothing it needs is still to come. Start it with Build, on its row in the Roadmap. From there it is built on its own branch, tested, reviewed and merged by itself.</p>
          <div className="k-line">
            <Button onClick={() => onTab('plan')}>Read the plan</Button>
          </div>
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

function Overview({ bridge, entry, act, onTab, history }: { bridge: Bridge; entry: SliceEntry; act: SliceActions; onTab(tab: SliceTab): void; history: SliceEvent[] }) {
  const { slice, phase } = entry;
  const checks = checksOf(slice);
  const way = onTheWay(slice, history);
  return (
    <>
      <Waiting bridge={bridge} entry={entry} act={act} onTab={onTab} />
      {checks.total && phase !== 'plan' ? (
        <button type="button" className="rl-checksline" onClick={() => onTab('plan')}>
          <Dot of={checks.ruled ? (checks.met === checks.total ? 'ok' : 'no') : 'no'} />
          <span className="k-grow">{checks.ruled ? `${checks.met} of ${checks.total} checks met` : `${checks.total} check${checks.total === 1 ? '' : 's'}, not ruled on yet: that happens when it is reviewed`}</span>
          <span className="rl-linkish">See the checks</span>
        </button>
      ) : null}
      {/* (while it is worked on: each time it was sent back, and what for. Once done, that is in its History) */}
      {phase !== 'done' ? <SentBackList entry={entry} /> : null}
      {/* (only what was out of the ordinary on the way here: more than one try, a clash, a retry) */}
      {way ? (
        <div className="rl-mini">
          <div className="k-label">
            <span>On the way here</span>
          </div>
          {way}
        </div>
      ) : null}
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
            {state === 'past' ? TICK : state === 'now' && name !== 'plan' ? <span className="k-spin" aria-hidden="true" /> : state === 'bad' ? <Icon name="close" /> : sentBack ? <Icon name="debug-step-back" /> : null}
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
        <div className="k-label">
          <span>Outcome</span>
        </div>
        <span className="rl-outcome">{slice.outcome ?? 'Its plan does not say, in a sentence, what it is for.'}</span>
      </div>
      {/* (each check once: what it asks, how it stands, and what shows it) */}
      <Checks entry={entry} act={act} now={now} />
      {tasks.length ? (
        <>
          <div className="k-label">
            <span>Tasks</span>
            <b>
              {tasks.filter((task) => task.state === 'done').length} / {tasks.length}
            </b>
          </div>
          <div className="k-stack">
            {tasks.map((task) => (
              <div key={task.key} className="rl-task rl-task-row">
                <span>{task.title}</span>
                <Dot of={task.state === 'done' ? 'ok' : 'no'} />
              </div>
            ))}
          </div>
        </>
      ) : null}
      {/* (to be agreed: all of it is there to read, without a click) */}
      <details className="k-fold" open={toAgree}>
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

/** Revisions: the code put up at one commit each time the slice's build was approved, newest first. */
function RevisionsTab({ entry, now }: { entry: SliceEntry; now: number }) {
  const revisions = [...(entry.slice.revisions ?? [])].reverse();
  if (!revisions.length) {
    return <p className="rl-muted">No revision yet.</p>;
  }
  return (
    <div className="k-stack">
      {revisions.map((revision) => (
        <section key={revision.n} className="k-box">
          <div className="k-line">
            <span className="k-chip k-chip-accent">R{revision.n}</span>
            {revision.current ? <b>Current</b> : <span className="rl-muted">Replaced by R{revision.n + 1}</span>}
            <span className="k-grow" />
            {revision.commit ? <code>{revision.commit}</code> : null}
            <span className="rl-ago">{agoOf(revision.at, now)}</span>
          </div>
          <dl className="k-facts">
            <dt>Checks</dt>
            <dd>{revision.total ? `${revision.met} of ${revision.total} met when it was put up` : 'Its plan listed no checks'}</dd>
            <dt>Code review</dt>
            <dd>Approved by the reviewers{revision.current && (entry.slice.record?.tries?.n ?? 1) > 1 ? ` on try ${entry.slice.record?.tries?.n}, after sending it back` : ''}</dd>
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
      <PageTitle>{slice.title}</PageTitle>
      {/* (its buttons are all in the bar, on every tab: its chat, the plan to agree when there is one; what is rare or cannot be undone under More) */}
      <ActionBar>
        <BarActions
          actions={[
            chat ? { label: 'Open its chat', run: () => act.openChat(chat) } : null,
            phase === 'plan' && slice.hasSpec && (slice.status === 'draft' || slice.status === 'drifted') && { label: 'Agree the plan', primary: true, title: 'Agrees its outcome and its checks. It does not start a build', run: () => act.agree(slice.specPath) },
            slice.hasSpec && { label: 'Open its plan file', rare: true, run: () => act.openFile(slice.specPath) },
            (phase === 'done' || phase === 'failed') && !!slice.record && { label: 'Its receipt', rare: true, run: () => act.openFile(receiptOf(slice.specPath)) },
            (phase === 'plan' || phase === 'failed' || phase === 'done') && { label: 'Delete', danger: true, title: 'Removes its plan and its line in its milestone, after asking once', run: () => act.remove(slice.specPath) },
          ]}
        />
      </ActionBar>
      <About
        // (asked something by its own job: it says that, not where its record stopped)
        chip={<span className={`k-chip k-chip-lg k-chip-accent${entry.question && phase !== 'done' ? ' k-chip-needs' : badgeOf(phase, entry.group === 'needs')}`}>{entry.question && phase !== 'done' ? 'Waits for your answer' : PHASE_NAME[phase]}</span>}
        where={
          <>
            Slice {entry.n} of {milestone.title} {milestone.record ? <code className="k-code">{milestone.record.branch}</code> : null} {slice.record?.mergeCommit ? <code className="k-code">{slice.record.mergeCommit}</code> : null}
          </>
        }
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
      {tab === 'overview' ? <Overview bridge={bridge} entry={entry} act={act} onTab={onTab} history={history} /> : null}
      {tab === 'plan' ? <PlanTab bridge={bridge} entry={entry} act={act} job={job} now={now} /> : null}
      {/* (History: its revisions, then where its work is in git) */}
      {tab === 'history' ? (
        <div className="k-stack">
          <div className="k-label">
            <span>Revisions</span>
            <b>{slice.revisions?.length || ''}</b>
          </div>
          <RevisionsTab entry={entry} now={now} />
          <SentBackList entry={entry} now={now} />
          <div className="k-label">
            <span>Git</span>
          </div>
          <dl className="k-facts">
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
