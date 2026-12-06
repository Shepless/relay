import { Fragment, useEffect, useState, type ReactNode } from 'react';
import type { ActivityEntry, ActivityKind, ActivityPart, SliceStep } from '../../../../src/shared/contracts/slices';
import type { SliceChanges } from '../../../../src/shared/contracts/git';
import { lastedSaid, tookSaid } from '../../../../src/shared/core';
import type { Bridge } from '../../bridge';
import { useView } from '../../views';
import { Changes, Delta, GoHead, StepGroup, StepGroups, Switch } from '../../kit';
import { Markdown } from '../../Markdown';
import type { SliceEntry } from '../model';
import { dayOf } from '../Sections';
import type { SliceActions } from '../Slices';
import { CoversList, FindingsList } from './Evidence';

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
export function StepsTab({ bridge, entry, act, now, focus }: { bridge: Bridge; entry: SliceEntry; act: SliceActions; now: number; focus?: { step: SliceStep['step']; n: number } }) {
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
