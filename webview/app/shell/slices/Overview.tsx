import type { ReactNode } from 'react';
import { CHECK_WORD, type SentBack, type SliceEvent, type SliceStep } from '../../../../src/shared/contracts/slices';
import type { Bridge } from '../../bridge';
import { Code, Disclosure, KeyValue, Label } from '../../kit';
import { Markdown } from '../../Markdown';
import { Icon } from '../../ui';
import { PHASE_MEANS, PHASES, stepName, stepOf, agoOf, reachedAt, type Phase, type SliceEntry, type Step } from '../model';
import type { SliceActions } from '../Slices';
import { Waiting } from './NeedPage';
import { StatusDot } from './SliceList';
import { Inline, checkStandingOf, checksCounted } from './Evidence';

/** The step of a slice's timeline each step of its strip opens. */
const STRIP_STEP: Record<Step, SliceStep['step']> = { plan: 'plan', build: 'build', test: 'test', review: 'check', done: 'merge' };

/** Overview: what waits on the owner (or how it stands), what sent it back while it is worked on, its plan as written, and technical details behind More details. */
export function Overview({ bridge, entry, act, now, reverted, checks }: { bridge: Bridge; entry: SliceEntry; act: SliceActions; now: number; reverted?: boolean; /** Its checks are shown here (a slice with no Evidence tab, `hasEvidenceTab`). */ checks?: boolean }) {
  const { slice, milestone, phase } = entry;
  const details: [string, ReactNode][] = [
    ['Check size', slice.checkSize ? `${CHECK_WORD[slice.checkSize]} check` : 'Not sized'],
    ['Depends on', slice.needs.length ? (slice.blockedOn.length ? `${slice.blockedOn.join(', ')} (waiting)` : `${slice.needs.length} slice${slice.needs.length === 1 ? '' : 's'} (done)`) : 'Nothing'],
    ['Branch', milestone.record?.branch ? <Code>{milestone.record.branch}</Code> : 'Direct to your branch'],
    ['Started', slice.record?.createdAt ? agoOf(slice.record.createdAt, now) : 'Not yet'],
    ...(slice.record?.mergedAt ? [['Merged', `${agoOf(slice.record.mergedAt, now)}${slice.record.mergeCommit ? ` · ${slice.record.mergeCommit}` : ''}`] as [string, ReactNode]] : []),
    ...(slice.record?.pullRequest?.url ? [['Pull request', <Code>{slice.record.pullRequest.url.replace(/^https?:\/\//, '')}</Code>] as [string, ReactNode]] : []),
    ['Plan file', <Code>{slice.specPath}</Code>],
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
