import type { GitAction, GitActivityView, GitLeftover } from '../../../src/shared/contracts/git';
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
