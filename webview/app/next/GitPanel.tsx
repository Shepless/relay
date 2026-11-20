import type { GitAction, GitActivityView, GitJob, GitLeftover, GitPreview } from '../../../src/shared/contracts/git';
import type { Plan, PlanSlice } from '../../../src/shared/contracts/plan';
import type { Bridge } from '../bridge';
import { Button } from '../Button';
import type { useFeedback } from '../feedback';
import { useQuery } from '../query';
import type { InboxRow } from './Home';
import { PanelSection, type PanelSubject } from './SidePanel';
import { Mark, type Status } from './status';

/** What the git screen's buttons do: each one request to the host. */
export interface GitActions {
  compare(stash: string): void;
  drop(stash: string): void;
  removeCopy(worktreeId: string): void;
  open(): void;
}

/** This project's git activity and leftovers, kept fresh: re-read when Relay records something, and every few seconds (a stash can be made or dropped outside Relay). */
export function useGit(bridge: Bridge): GitActivityView | undefined {
  return useQuery(bridge, async () => {
    const answer = await bridge.host('host.git.get', {});
    return answer.ok ? answer.value : undefined;
  }, { tables: ['git_actions', 'worktrees'], everyMs: 5000 }).value;
}

/** The buttons, as requests to the host, each saying how it went. */
export function gitActions(bridge: Bridge, tell: (answer: Parameters<ReturnType<typeof useFeedback>['tell']>[0], done?: string) => unknown, open: () => void): GitActions {
  return {
    compare: (stash) => void bridge.host('host.git.compare', { stash }).then((answer) => tell(answer, 'Opened beside the chat.')),
    drop: (stash) => void bridge.host('host.git.drop', { stash }).then((answer) => tell(answer, 'Dropped.')),
    removeCopy: (worktreeId) => void bridge.host('host.git.removeCopy', { worktreeId }).then((answer) => tell(answer, 'Removed.')),
    open,
  };
}

const TIME = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const DAY = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' });

/** A day's heading: "Today", "Yesterday", or the date. */
export function dayOf(at: number, now: number): string {
  const start = (time: number) => new Date(new Date(time).toDateString()).getTime();
  const days = Math.round((start(now) - start(at)) / 86_400_000);
  return days === 0 ? 'Today' : days === 1 ? 'Yesterday' : DAY.format(at);
}

/** Actions grouped by day, newest first. */
export function byDay(actions: GitAction[], now: number): { day: string; actions: GitAction[] }[] {
  const groups: { day: string; actions: GitAction[] }[] = [];
  for (const action of actions) {
    const day = dayOf(action.at, now);
    const last = groups.at(-1);
    if (last?.day === day) {
      last.actions.push(action);
    } else {
      groups.push({ day, actions: [action] });
    }
  }
  return groups;
}

const statusOf = (action: GitAction): Status => (action.outcome === 'failed' ? 'prob' : action.outcome === 'note' ? 'idle' : 'done');

/** What is left behind that the user has to decide about (what was certainly safe has already gone by itself). */
export function needsDeciding(view: GitActivityView | undefined): GitLeftover[] {
  return (view?.leftovers ?? []).filter((left) => left.kind === 'stash' ? left.differs.length > 0 : true);
}

/** Home's rows for what Relay left behind: a stash of the user's changes that differs from their files now. */
export function gitNeedsRows(view: GitActivityView | undefined, act: GitActions): InboxRow[] {
  return needsDeciding(view)
    .filter((left) => left.kind === 'stash')
    .map((left) => ({
      key: `git:${left.id}`,
      status: 'needs' as const,
      title: 'An older set of your changes is in git\'s stash',
      meta: `Left from adding a job's work at ${TIME.format(left.at)}. ${left.differs.length} of its ${left.files.length} file${left.files.length === 1 ? '' : 's'} differ from yours now.`,
      actions: [
        { label: 'Compare', run: () => act.compare(left.id) },
        { label: 'Drop it', run: () => act.drop(left.id) },
      ],
      open: act.open,
    }));
}

/** Library › Git in the side panel: what was left behind, then everything Relay did, by day. */
export function gitSubject(view: GitActivityView | undefined, act: GitActions, now: number): PanelSubject {
  const left = view?.leftovers ?? [];
  return {
    kind: view?.branch ? `Git · ${view.branch}` : 'Git',
    title: 'Git activity',
    status: needsDeciding(view).length ? 'needs' : 'done',
    actions: [],
    body: !view ? (
      <p className="lane-empty">Loading…</p>
    ) : !view.repoRoot ? (
      <p className="lane-empty">This project is not in git, so Relay does nothing with git here.</p>
    ) : (
      <>
        {left.length ? (
          <PanelSection title={`Left behind · ${left.length}`}>
            <div className="git-left">
              {left.map((item) => (
                <div key={item.id} className="git-left-row">
                  <Mark of={item.kind === 'stash' && !item.differs.length ? 'done' : 'needs'} />
                  <div className="git-left-main">
                    <b>{item.title}</b>
                    <span className="sp-note">
                      {TIME.format(item.at)} · {item.text}
                      {item.differs.length ? `: ${item.differs.slice(0, 3).join(', ')}${item.differs.length > 3 ? '…' : ''}` : ''}
                    </span>
                    <span className="git-left-acts">
                      {item.kind === 'stash' ? (
                        <>
                          <Button variant="primary" onClick={() => act.compare(item.id)}>
                            Compare
                          </Button>
                          <Button onClick={() => act.drop(item.id)}>Drop</Button>
                        </>
                      ) : (
                        <Button onClick={() => act.removeCopy(item.id)}>Remove copy and branch</Button>
                      )}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </PanelSection>
        ) : null}
        {view.actions.length ? (
          byDay(view.actions, now).map((group) => (
            <PanelSection key={group.day} title={group.day}>
              <ol className="git-events">
                {group.actions.map((action) => (
                  <li key={action.id} className="git-event">
                    <span className="git-when">{TIME.format(action.at)}</span>
                    <Mark of={statusOf(action)} />
                    <span className="git-what">
                      {action.text}
                      {action.ref ? <code className="git-ref">{action.ref.length === 40 ? action.ref.slice(0, 7) : action.ref}</code> : null}
                      <span className={`git-tag git-${action.place}`}>{action.place === 'checkout' ? 'your checkout' : 'job copy'}</span>
                      {action.detail ? <span className="git-detail">{action.detail}</span> : null}
                    </span>
                  </li>
                ))}
              </ol>
            </PanelSection>
          ))
        ) : (
          <p className="lane-empty">Relay has done nothing with git in this project yet.</p>
        )}
        <p className="sp-note">Relay never commits your own work, and never pushes.</p>
      </>
    ),
  };
}

/** For each job under way, what adding it would do to your uncommitted edits: a dry run, every few seconds (the owner's choice: it is fast). */
export function usePreviews(bridge: Bridge): GitPreview[] {
  return (
    useQuery(bridge, async () => {
      const answer = await bridge.host('host.git.preview', {});
      return answer.ok ? answer.value : undefined;
    }, { tables: ['worktrees', 'git_actions'], everyMs: 4000 }).value ?? []
  );
}

const files = (paths: string[]) => `${paths.slice(0, 2).join(', ')}${paths.length > 2 ? ` and ${paths.length - 2} more` : ''}`;

/** The slice whose job's copy a preview is of. */
export function sliceOfRun(plan: Plan | undefined, runId: string | null): PlanSlice | undefined {
  return runId ? plan?.milestones.flatMap((milestone) => milestone.slices).find((slice) => slice.copyRunId === runId || slice.runId === runId) : undefined;
}

/**
 * Home's heads-up, before adding goes wrong: a job under way changes the same lines as your uncommitted
 * edits. Says which of your files combine cleanly (put back on top when it is added) and which overlap,
 * with the one step to take. Not for a slice whose card already says it could not be added.
 */
export function overlapRows(previews: GitPreview[], plan: Plan | undefined, act: { combine(specPath: string): void; show(worktreeId: string, path: string): void; openSlice(specPath: string): void }): InboxRow[] {
  const rows: InboxRow[] = [];
  for (const preview of previews) {
    const overlaps = preview.yours.filter((file) => file.state === 'overlaps').map((file) => file.path);
    if (!overlaps.length) {
      continue;
    }
    const combines = preview.yours.filter((file) => file.state === 'combines').map((file) => file.path);
    const slice = sliceOfRun(plan, preview.runId);
    const landing = slice?.landing?.state;
    if (landing && landing !== 'waiting') {
      continue;
    }
    const waiting = landing === 'waiting';
    const shown = preview.yours.filter((file) => file.state !== 'same').length;
    rows.push({
      key: `overlap:${preview.worktreeId}`,
      status: 'needs',
      title: `Your edits overlap ${slice ? slice.title : "a job's work"}`,
      meta: `It also changes ${shown} file${shown === 1 ? '' : 's'} you have edited and not committed. ${combines.length ? `${combines.length === 1 ? 'One combines' : `${combines.length} combine`} cleanly: Relay puts yours back on top when it adds it. ` : ''}In ${files(overlaps)} you both changed the same lines.${waiting ? '' : ' It is still being built: you are asked how to combine them when it is added.'}`,
      actions: [...(waiting && slice ? [{ label: 'Add and combine my changes', run: () => act.combine(slice.specPath) }] : []), { label: 'Show the overlap', run: () => act.show(preview.worktreeId, overlaps[0]) }],
      open: slice ? () => act.openSlice(slice.specPath) : undefined,
    });
  }
  return rows;
}

/**
 * A job's git in its side panel: its own copy, its work, what its tests passed on, a dry run of adding
 * it to your project, and what Relay did. Kept fresh while the panel is open.
 */
export function JobGit({ bridge, runId, now, folded }: { bridge: Pick<Bridge, 'host'>; runId: string; now: number; /** On the slice page: what changed and the checks are shown, the rest is under "Git details", closed until asked for. */ folded?: boolean }) {
  const job = useQuery(bridge as Bridge, async () => {
    const answer = await bridge.host('host.git.job', { runId });
    return answer.ok ? (answer.value ?? null) : undefined;
  }, { tables: ['git_actions', 'worktrees', 'checks'], everyMs: 4000 }).value;
  return job ? <JobGitSections job={job} now={now} folded={folded} show={(file) => void bridge.host('host.git.showOverlap', { worktreeId: job.worktreeId, path: file })} /> : null;
}

/** The sections, from one job's git (separate, so they can be drawn from data alone). */
export function JobGitSections({ job, now, show, folded }: { job: GitJob; now: number; show?(file: string): void; folded?: boolean }) {
  const combines = job.preview.filter((file) => file.state === 'combines');
  const overlaps = job.preview.filter((file) => file.state === 'overlaps');
  const same = job.preview.filter((file) => file.state === 'same');
  const copy = (
    <>
      <PanelSection title="Its own copy">
        <dl className="git-kv">
          <dt>Branch</dt>
          <dd>
            <code>{job.branch}</code>
          </dd>
          <dt>Folder</dt>
          <dd>
            <code>{job.path}</code>
          </dd>
          <dt>Started from</dt>
          <dd>
            <code>{job.startedFrom.sha}</code> {job.startedFrom.subject}
          </dd>
          <dt>Your branch</dt>
          <dd>
            {job.yourBranch ? <code>{job.yourBranch}</code> : 'no branch checked out'}: {job.behind ? `${job.behind} new commit${job.behind === 1 ? '' : 's'} since; brought in and tested again before adding` : 'no new commits since'}
          </dd>
        </dl>
      </PanelSection>
    </>
  );
  const rest = (
    <>
      <PanelSection title="Adding it to your project">
        <p className="sp-note">
          One merge commit on {job.yourBranch ? <code>{job.yourBranch}</code> : 'your branch'}. Checked against your uncommitted edits just now; nothing was touched.
        </p>
        {job.preview.length ? (
          <ul className="git-preview">
            {combines.length ? (
              <li>
                <Mark of="done" />
                <span>
                  {combines.length} file{combines.length === 1 ? '' : 's'} you edited <span className="sp-note">combine cleanly; yours go back on top</span>
                </span>
              </li>
            ) : null}
            {same.length ? (
              <li>
                <Mark of="done" />
                <span>
                  {same.length} file{same.length === 1 ? '' : 's'} <span className="sp-note">already the same as the job's</span>
                </span>
              </li>
            ) : null}
            {overlaps.map((file) => (
              <li key={file.path}>
                <Mark of="needs" />
                <span>
                  <code>{file.path}</code> <span className="sp-note">you both changed the same lines</span>
                  {show ? (
                    <>
                      {' '}
                      <Button variant="link" onClick={() => show(file.path)}>
                        Compare
                      </Button>
                    </>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="sp-note">None of your uncommitted edits are in its files.</p>
        )}
      </PanelSection>
      {job.actions.length ? (
        <PanelSection title="What Relay did with git">
          <ol className="git-events">
            {job.actions.map((action) => (
              <li key={action.id} className="git-event">
                <span className="git-when">{dayOf(action.at, now) === 'Today' ? TIME.format(action.at) : dayOf(action.at, now)}</span>
                <Mark of={statusOf(action)} />
                <span className="git-what">
                  {action.text}
                  {action.ref ? <code className="git-ref">{action.ref.length === 40 ? action.ref.slice(0, 7) : action.ref}</code> : null}
                  {action.detail ? <span className="git-detail">{action.detail}</span> : null}
                </span>
              </li>
            ))}
          </ol>
        </PanelSection>
      ) : null}
    </>
  );
  return (
    <>
      {folded ? null : copy}
      <PanelSection title={folded ? `What changed · ${job.files.length} file${job.files.length === 1 ? '' : 's'}` : `Its work · ${job.commits.length} commit${job.commits.length === 1 ? '' : 's'} · ${job.files.length} file${job.files.length === 1 ? '' : 's'}`}>
        {job.commits.length ? (
          <ul className="git-commits">
            {job.commits.map((commit) => (
              <li key={commit.sha}>
                <code className="git-ref">{commit.sha}</code> {commit.subject} <span className="sp-note">· {commit.author}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {job.uncommitted ? <p className="sp-note">{job.uncommitted} file{job.uncommitted === 1 ? '' : 's'} not committed yet: Relay commits them in its copy before adding.</p> : null}
        <ul className="git-files">
          {job.files.slice(0, 12).map((file) => (
            <li key={file.path}>
              <code>{file.path}</code>
              <span className="sp-note">{file.added === null ? 'new or binary' : `+${file.added} −${file.removed}`}</span>
            </li>
          ))}
          {job.files.length > 12 ? <li className="sp-note">and {job.files.length - 12} more</li> : null}
          {job.links.map((link) => (
            <li key={link} className="sp-note">
              <code>{link}</code> · a link Relay made, left out
            </li>
          ))}
        </ul>
      </PanelSection>
      <PanelSection title={folded ? 'Checks' : 'Tested'}>
        {job.tested ? (
          <span className="git-tested">
            <Mark of={job.tested.passed ? 'done' : 'prob'} /> <code>{job.tested.command}</code> {job.tested.passed ? 'passed' : 'failed'} at {TIME.format(job.tested.at)} on exactly these files <span className="sp-note">(snapshot <code>{job.tested.stamp.slice(0, 7)}</code>). Any change since means testing again before adding.</span>
          </span>
        ) : (
          <span className="sp-note">Not tested yet. Relay runs the tests on exactly what goes in, before adding it.</span>
        )}
      </PanelSection>
      {folded ? (
        <details className="sp-fold">
          <summary>Git details</summary>
          {copy}
          {rest}
        </details>
      ) : (
        rest
      )}
    </>
  );
}

/** Home's "Your project": the branch, what you have changed, jobs to add and their copies, and Relay's last git action. */
export function ProjectCard({ view, jobsToAdd, open }: { view: GitActivityView | undefined; jobsToAdd: number; open(): void }) {
  if (!view?.repoRoot) {
    return null;
  }
  const last = view.actions[0];
  return (
    <section className="lane-next project-card" aria-label="Your project">
      <h3>Your project</h3>
      <div className="pc-body">
        <div className="pc-branch">
          <code>{view.branch ?? 'no branch checked out'}</code>
        </div>
        <div className="pc-stats">
          <div>
            <b>{view.changed ?? 0}</b>
            <span>file{view.changed === 1 ? '' : 's'} you changed</span>
          </div>
          <div>
            <b>{jobsToAdd}</b>
            <span>job{jobsToAdd === 1 ? '' : 's'} to add</span>
          </div>
          <div>
            <b>{view.copies ?? 0}</b>
            <span>job cop{view.copies === 1 ? 'y' : 'ies'}</span>
          </div>
        </div>
        {last ? (
          <div className="pc-last">
            <Mark of={statusOf(last)} />
            <span>
              Last, at {TIME.format(last.at)}: {last.text}
            </span>
          </div>
        ) : null}
        <Button variant="link" onClick={open}>
          Everything Relay did with git →
        </Button>
      </div>
    </section>
  );
}
