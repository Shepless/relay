import type { ReactNode } from 'react';
import type { JobView } from '../../../src/shared/contracts/jobView';
import type { SliceEvent } from '../../../src/shared/contracts/slices';
import type { Bridge } from '../bridge';
import { Button } from '../Button';
import { ActionBar } from '../inside';
import { JobGit } from '../next/GitPanel';
import type { InboxRow } from '../next/Needs';
import { SpecText } from '../next/Spec';
import { useQuery } from '../query';
import { KIND_WORD, PHASES, PHASE_MEANS, PHASE_NAME, agentsOf, agoOf, checksOf, inGroup, lineOf, onTheWay, reachedAt, standingOf, tasksFor, timelineOf, type Phase, type SliceEntry } from './model';

export type SliceTab = 'overview' | 'phases' | 'plan' | 'evidence' | 'revisions' | 'git';
export const SLICE_TABS: [SliceTab, string][] = [['overview', 'Overview'], ['phases', 'Phases'], ['plan', 'Plan'], ['evidence', 'Evidence'], ['revisions', 'Revisions'], ['git', 'Git']];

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
}

const sentence = (text: string) => (text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}` : '');
const TICK = (
  <svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5 12.5l4.2 4.2L19 7" />
  </svg>
);

/** The small round mark of a step, a task or a check: done, under way, failed, not yet, or a number. */
export function Dot({ of, children }: { of: 'ok' | 'wk' | 'bd' | 'no' | 'num'; children?: ReactNode }) {
  const word = { ok: 'Done', wk: 'Under way', bd: 'Failed', no: 'Not yet', num: '' }[of];
  return (
    <span className={`rl-st rl-st-${of}`} {...(word ? { role: 'img', 'aria-label': word, title: word } : { 'aria-hidden': true })}>
      {of === 'ok' ? TICK : of === 'bd' ? '!' : children}
    </span>
  );
}

/** A slice's number in its square (an agent's or a chat's initial in a round one). */
export function Num({ children, bad, big, round }: { children: ReactNode; bad?: boolean; big?: boolean; round?: boolean }) {
  return <span className={`rl-ico${bad ? ' rl-bad' : ''}${big ? ' rl-big' : ''}${round ? ' rl-round' : ''}`}>{children}</span>;
}

const badgeOf = (phase: Phase, needs: boolean) => (phase === 'failed' ? ' rl-b-bad' : phase === 'done' ? ' rl-b-done' : needs ? ' rl-b-needs' : '');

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
      <span className={`rl-sub${standing.tone === 'bad' ? ' rl-bad-text' : ''}`}>{detailOf(entry)}</span>
      <span className="rl-ago">{entry.at ? agoOf(entry.at, now) : ''}</span>
    </button>
  );
}

/** A slice's line without the word its chip already says: what it waits for, why it failed, where it was merged. */
function detailOf(entry: SliceEntry): string {
  const line = lineOf(entry.slice);
  const rest = line.includes(' · ') ? line.slice(line.indexOf(' · ') + 3) : '';
  return /^(to agree|agreed, ready to build|ready to build)$/i.test(rest) ? (entry.group === 'next' ? 'Ready to build' : '') : rest ? `${rest.charAt(0).toUpperCase()}${rest.slice(1)}` : '';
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

function Waiting({ entry, act, onTab }: { entry: SliceEntry; act: SliceActions; onTab(tab: SliceTab): void }) {
  const { slice, phase, milestone } = entry;
  const chat = slice.chatId ?? slice.sessionId;
  const into = slice.record?.mergedInto ?? milestone.record?.branch ?? "its milestone's branch";
  const chatButton = chat ? <Button onClick={() => act.openChat(chat)}>Open its chat</Button> : null;
  const unmet = (slice.checks ?? []).filter((check) => check.status === 'not-met' || check.status === 'unknown');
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

function Overview({ entry, act, onTab, history, job }: { entry: SliceEntry; act: SliceActions; onTab(tab: SliceTab): void; history: SliceEvent[]; job: JobView | undefined }) {
  const { slice, milestone, phase } = entry;
  const tasks = tasksFor(slice, job);
  const checks = checksOf(slice);
  // Work complete: its plan's tasks (or, when its plan lists none, what its job handed out); with neither, the phases it has passed
  const reached = phase === 'failed' ? 0 : PHASES.indexOf(phase);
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
      <Waiting entry={entry} act={act} onTab={onTab} />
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
  const at = PHASES.indexOf(phase === 'failed' ? (stoppedAt as Exclude<Phase, 'failed'>) : phase);
  const reached = reachedAt(history);
  return (
    <div className="rl-stack">
      {PHASES.map((name, index) => {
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
      <p className="rl-muted">Your own review of the outcome, between Code Review and Merging, is not part of Relay yet. Until it is, the reviewers' approval is what merges a slice.</p>
    </div>
  );
}

/** The Plan tab: the outcome, the checks written before any code with where each stands, the tasks, and the plan as written. */
function PlanTab({ bridge, entry, act, job }: { bridge: Bridge; entry: SliceEntry; act: SliceActions; job: JobView | undefined }) {
  const { slice, phase } = entry;
  const checks = slice.checks ?? [];
  const counted = checksOf(slice);
  const tasks = (slice.tasks ?? []).length ? tasksFor(slice, job) : [];
  const toAgree = phase === 'plan' && slice.hasSpec && (slice.status === 'draft' || slice.status === 'drifted');
  if (!slice.hasSpec) {
    return <p className="rl-muted">Its plan is not written yet.</p>;
  }
  return (
    <>
      <div className="rl-mini">
        <div className="rl-h">
          <span>Outcome</span>
        </div>
        <span className="rl-outcome">{slice.outcome ?? 'Its plan does not say, in a sentence, what it is for.'}</span>
      </div>
      <div className="rl-h rl-h-row">
        <span>Checks · written before any code</span>
        <b className={counted.ruled && counted.met === counted.total ? 'rl-ok-text' : ''}>{counted.ruled ? `${counted.met} of ${counted.total} met` : slice.status === 'draft' ? 'not agreed yet' : slice.status === 'drifted' ? 'changed since they were agreed' : 'agreed'}</b>
      </div>
      <div className="rl-stack">
        {checks.map((check) => (
          <div key={check.id} className="rl-check">
            <Dot of={check.status === 'met' ? 'ok' : check.status === 'not-met' ? 'bd' : 'no'} />
            <span>{check.text}</span>
            <span className="rl-k">
              {check.kind ? KIND_WORD[check.kind] : 'Judged by the reviewers'}
              {check.status === 'met' && check.evidence.length ? ` · shown by ${check.evidence.slice(0, 2).join(', ')}${check.evidence.length > 2 ? ` and ${check.evidence.length - 2} more` : ''}` : ''}
              {check.status && check.status !== 'met' && check.why ? ` · ${check.why}` : ''}
            </span>
          </div>
        ))}
        {!checks.length ? <p className="rl-muted">Its plan lists no checks. They go under "## Acceptance" in its file.</p> : null}
      </div>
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

const EVIDENCE_KIND = { tests: 'Tests run by Relay', review: 'Ruled in code review', shown: 'Shown by the agent' } as const;

function EvidenceRow({ item, act, now }: { item: NonNullable<SliceEntry['slice']['evidence']>[number]; act: SliceActions; now: number }) {
  return (
    <div className={`rl-ev${item.current ? '' : ' rl-ev-old'}`}>
      <Dot of={item.result === 'passed' ? 'ok' : item.result === 'failed' ? 'bd' : 'no'} />
      <span className="rl-ev-main">
        <span>{item.kind === 'review' && item.result === 'passed' ? 'Met.' : item.text || (item.result === 'passed' ? 'Passed.' : 'Not shown.')}</span>
        {item.files.length ? (
          <span className="rl-ev-files">
            {item.files.map((file) => (
              <button type="button" key={file} className="rl-ev-file" title="Open this file" onClick={() => act.openFile(file)}>
                <code>{file}</code>
              </button>
            ))}
          </span>
        ) : null}
        <span className="rl-k">
          {[item.by || 'Relay', item.kind === 'tests' ? '' : EVIDENCE_KIND[item.kind], agoOf(item.at, now)].filter(Boolean).join(' · ')}
        </span>
      </span>
      <span className={`rl-chip ${item.current ? 'rl-chip-agreed' : 'rl-chip-quiet'}`}>{item.current ? 'On this code' : 'Older code'}</span>
    </div>
  );
}

/**
 * Evidence: everything recorded for the slice, with the code it was recorded on. First the runs of the
 * tests Relay made, then each check with what was shown for it. Evidence from older code is kept, and
 * marked: it does not count.
 */
function EvidenceTab({ entry, act, now }: { entry: SliceEntry; act: SliceActions; now: number }) {
  const { slice, phase } = entry;
  const evidence = [...(slice.evidence ?? [])].reverse();
  const ended = !!slice.record && (phase === 'done' || phase === 'failed');
  if (!evidence.length) {
    return (
      <div className="rl-stack">
        <p className="rl-muted">{phase === 'plan' ? 'No evidence yet: nothing has been built to check.' : slice.record ? 'No evidence was recorded for it. Evidence is kept from this version of Relay on; what there is from before is in its receipt.' : 'No evidence yet.'}</p>
        {ended ? (
          <div className="rl-row">
            <Button onClick={() => act.openFile(receiptOf(slice.specPath))}>Open its receipt</Button>
          </div>
        ) : null}
      </div>
    );
  }
  const tests = evidence.filter((item) => item.checkId === null);
  const checks = slice.checks ?? [];
  // (evidence for a check the plan no longer lists is still shown, under its id)
  const stray = [...new Set(evidence.filter((item) => item.checkId !== null && !checks.some((check) => check.id === item.checkId)).map((item) => item.checkId as string))];
  return (
    <div className="rl-stack">
      <p className="rl-muted">Everything recorded for this slice, newest first. Only evidence on the code as it is now counts; evidence from older code is kept and marked.</p>
      {tests.length ? (
        <>
          <div className="rl-h rl-h-row">
            <span>{EVIDENCE_KIND.tests} · for the slice as a whole</span>
            <b>{tests.length}</b>
          </div>
          {tests.map((item) => (
            <EvidenceRow key={item.id} item={item} act={act} now={now} />
          ))}
        </>
      ) : null}
      {[...checks.map((check) => ({ id: check.id, text: check.text, status: check.status })), ...stray.map((id) => ({ id, text: `A check the plan no longer lists (${id})`, status: null }))].map((check) => {
        const own = evidence.filter((item) => item.checkId === check.id);
        return (
          <div key={check.id} className="rl-stack">
            <div className="rl-h rl-h-row rl-ev-check">
              <Dot of={check.status === 'met' ? 'ok' : check.status === 'not-met' ? 'bd' : 'no'} />
              <span>{check.text}</span>
              <b>{own.length || ''}</b>
            </div>
            {own.map((item) => (
              <EvidenceRow key={item.id} item={item} act={act} now={now} />
            ))}
            {!own.length ? <p className="rl-none">Nothing recorded for it yet.</p> : null}
          </div>
        );
      })}
    </div>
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
            <dd>Not part of Relay yet: an approved revision is merged by itself</dd>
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
        <span className={`rl-badge${badgeOf(phase, entry.group === 'needs')}`}>{PHASE_NAME[phase]}</span>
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
            {id === 'evidence' && slice.evidence?.length ? `${slice.evidence.length} ` : id === 'revisions' && slice.revisions?.length ? `${slice.revisions.length} ` : ''}
            {label}
          </button>
        ))}
      </div>
      {tab === 'overview' ? <Overview entry={entry} act={act} onTab={onTab} history={history} job={job} /> : null}
      {tab === 'phases' ? <Phases entry={entry} history={history} now={now} /> : null}
      {tab === 'plan' ? <PlanTab bridge={bridge} entry={entry} act={act} job={job} /> : null}
      {tab === 'evidence' ? <EvidenceTab entry={entry} act={act} now={now} /> : null}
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
          <div key={task.key} className="rl-task">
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
