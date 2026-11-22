import type { ReactNode } from 'react';
import type { GitAction, GitActivityView, GitJob, GitLeftover } from '../../../src/shared/contracts/git';
import type { Bridge } from '../bridge';
import { Button } from '../Button';
import { Code, Delta, Empty, Facts, FileRow, Hint, Panel } from '../kit';
import type { useFeedback } from '../feedback';
import { useQuery } from '../query';
import { PanelSection, type PanelSubject } from './SidePanel';
import { Mark, type Status } from './status';

/** What the git screen's buttons do: each one request to the host. */
export interface GitActions {
  compare(stash: string): void;
  drop(stash: string): void;
  removeCopy(worktreeId: string): void;
  /** Adds a job's work, still in its own copy, to the project: brought up to date and tested first. */
  addCopy(runId: string): void;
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
    addCopy: (runId) =>
      void bridge.request('run.land', { runId }).then((answer) => {
        const result = answer.ok ? (answer.value as { state?: string; text?: string; files?: string[] }) : undefined;
        const added = result?.state === 'added' || result?.state === 'nothing';
        tell(added || !result ? answer : { ok: false, error: { code: 'failed', issues: [`It was not added${result.files?.length ? ` because of ${result.files.join(', ')}` : ''}. ${result.text ?? ''}`.trim()] } }, 'Added to your project.');
      }),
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

/** What Relay left behind with git, for the owner to decide: a stash of their changes, a job's copy that still holds work. */
export function leftBehind(view: GitActivityView, act: GitActions): ReactNode {
  const left = view.leftovers;
  return left.length ? (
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
                      {item.kind === 'copy' ? '.' : ''}
                    </span>
                    {item.kind === 'copy' && item.files.length ? (
                      <span className="git-left-files">
                        {item.files.slice(0, 8).map((file) => (
                          <code key={file}>{file}</code>
                        ))}
                        {item.files.length > 8 ? <span className="sp-note">and {item.files.length - 8} more</span> : null}
                      </span>
                    ) : null}
                    <span className="git-left-acts">
                      {item.kind === 'stash' ? (
                        <>
                          <Button variant="primary" onClick={() => act.compare(item.id)}>
                            Compare
                          </Button>
                          <Button onClick={() => act.drop(item.id)}>Drop</Button>
                        </>
                      ) : (
                        <>
                          {item.runId && item.files.length ? (
                            <Button variant="primary" title="Brought up to date with your project and tested first" onClick={() => act.addCopy(item.runId as string)}>
                              Add its work to the project
                            </Button>
                          ) : null}
                          <Button onClick={() => act.removeCopy(item.id)}>{item.files.length ? 'Throw its work away' : 'Remove the copy'}</Button>
                        </>
                      )}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </PanelSection>
        ) : null;
}

/** Everything Relay did with git, by day, each step tagged with where it happened. */
export function gitLog(view: GitActivityView, now: number): ReactNode {
  return view.actions.length ? (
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
                      <span className={`k-chip git-${action.place}`}>{action.place === 'checkout' ? 'your checkout' : 'job copy'}</span>
                      {action.detail ? <span className="git-detail">{action.detail}</span> : null}
                    </span>
                  </li>
                ))}
              </ol>
            </PanelSection>
          ))
        ) : (
          <p className="lane-empty">Relay has done nothing with git in this project yet.</p>
        );
}

/** Git as one subject: what was left behind, then everything Relay did, by day. */
export function gitSubject(view: GitActivityView | undefined, act: GitActions, now: number): PanelSubject {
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
        {leftBehind(view, act)}
        {gitLog(view, now)}
        <p className="sp-note">Relay never commits your own work, and never pushes.</p>
      </>
    ),
  };
}

/**
 * A job's git in its side panel: its own copy, its work, what its tests passed on, a dry run of adding
 * it to your project, and what Relay did. Kept fresh while the panel is open.
 */
export function JobGit({ bridge, runId, now }: { bridge: Pick<Bridge, 'host'>; runId: string; now: number }) {
  const job = useQuery(bridge as Bridge, async () => {
    const answer = await bridge.host('host.git.job', { runId });
    return answer.ok ? (answer.value ?? null) : undefined;
  }, { tables: ['git_actions', 'worktrees', 'checks'], everyMs: 4000 }).value;
  return job ? <JobGitSections job={job} now={now} show={(file) => void bridge.host('host.git.showOverlap', { worktreeId: job.worktreeId, path: file })} /> : null;
}

/**
 * Where a job's work is in git, each part a panel: its own copy, its work (its commits, then each file with its
 * name first and what changed in green and red), how it goes into the project, and what Relay did with git for it.
 * Whether its tests passed is not here: that is its Evidence.
 */
export function JobGitSections({ job, now, show }: { job: GitJob; now: number; show?(file: string): void }) {
  const combines = job.preview.filter((file) => file.state === 'combines');
  const overlaps = job.preview.filter((file) => file.state === 'overlaps');
  const same = job.preview.filter((file) => file.state === 'same');
  const added = job.files.reduce((sum, file) => sum + (file.added ?? 0), 0);
  const removed = job.files.reduce((sum, file) => sum + (file.removed ?? 0), 0);
  return (
    <>
      <Panel title="Its own copy" open>
        <div className="git-body">
          <Facts
            rows={[
              ['Branch', <Code key="b">{job.branch}</Code>],
              ['Folder', <Code key="f">{job.path}</Code>],
              ['Started from', <><Code>{job.startedFrom.sha}</Code> {job.startedFrom.subject}</>],
              ['Your branch', <>{job.yourBranch ? <Code>{job.yourBranch}</Code> : 'no branch checked out'}: {job.behind ? `${job.behind} new commit${job.behind === 1 ? '' : 's'} since; brought in and tested again before adding` : 'no new commits since'}</>],
            ]}
          />
        </div>
      </Panel>
      <Panel title={`Its work · ${job.commits.length} commit${job.commits.length === 1 ? '' : 's'} · ${job.files.length} file${job.files.length === 1 ? '' : 's'}`} open bar={job.files.length ? <Delta added={added} removed={removed} /> : null}>
        {job.commits.map((commit) => (
          <div key={commit.sha} className="k-file">
            <span className="codicon codicon-git-commit" aria-hidden="true" />
            <span className="k-file-name" title={commit.subject}>
              {commit.subject}
            </span>
            <Code>{commit.sha}</Code>
            <span className="k-file-dir">{commit.author}</span>
          </div>
        ))}
        {job.files.slice(0, 12).map((file) => {
          const where = movedFrom(file.path);
          return <FileRow key={file.path} path={where.path} from={where.from} added={file.added ?? 0} removed={file.removed ?? 0} />;
        })}
        {job.uncommitted || job.files.length > 12 || job.links.length ? (
          <div className="git-body">
            {job.files.length > 12 ? <Hint>and {job.files.length - 12} more files</Hint> : null}
            {job.uncommitted ? <Hint>{job.uncommitted} file{job.uncommitted === 1 ? '' : 's'} not committed yet: Relay commits them in its copy before adding.</Hint> : null}
            {job.links.map((link) => (
              <Hint key={link}>
                <Code>{link}</Code> · a link Relay made, left out
              </Hint>
            ))}
          </div>
        ) : null}
        {!job.commits.length && !job.files.length ? <Empty>Nothing has been changed in it yet.</Empty> : null}
      </Panel>
      <Panel title="Adding it to your project" open>
        <div className="git-body">
          <Hint>
            One merge commit on {job.yourBranch ? <Code>{job.yourBranch}</Code> : 'your branch'}. Checked against your uncommitted edits just now; nothing was touched.
          </Hint>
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
                    <Code>{file.path}</Code> <span className="sp-note">you both changed the same lines</span>
                    {show ? (
                      <>
                        {' '}
                        <Button size="sm" onClick={() => show(file.path)}>
                          Compare
                        </Button>
                      </>
                    ) : null}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <Hint>None of your uncommitted edits are in its files.</Hint>
          )}
        </div>
      </Panel>
      {job.actions.length ? (
        <Panel title="What Relay did with git" open>
          <div className="git-body">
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
          </div>
        </Panel>
      ) : null}
    </>
  );
}

/** A path as git writes a move ("a/{old => new}/b", or "old => new"): where the file is now, and where it was. */
export function movedFrom(path: string): { path: string; from?: string } {
  const braced = /^(.*)\{(.*) => (.*)\}(.*)$/.exec(path);
  const tidy = (text: string) => text.replace(/\/\/+/g, '/');
  if (braced) {
    return { path: tidy(`${braced[1]}${braced[3]}${braced[4]}`), from: tidy(`${braced[1]}${braced[2]}${braced[4]}`) };
  }
  const plain = /^(.+) => (.+)$/.exec(path);
  return plain ? { path: plain[2], from: plain[1] } : { path };
}
