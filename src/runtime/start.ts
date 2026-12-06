import * as nodePath from 'node:path';
import type { Session } from '../shared/contracts/journal';
import { titleFrom, titleFromSummary } from '../shared/title';
import { inside } from './browser/agentBrowser';
import type { ReconcileReport } from './processes/ProcessRegistry';
import { carryOnAfterRestart } from './restart';
import type { RuntimeHost } from './runtimeHost';
import { settleIfJobEnded } from './sliceEnd';
import { closeFinishedJobs } from './housekeeping';
import { withdrawStaleQuestions, withdrawOrphanCards } from './openQuestions';
import { slowTask, storeTaskDeps } from './slowTask';

/** How the runtime starts (`Runtime.start`), and whose store, chats and copies it holds. */
export async function start(rt: RuntimeHost): Promise<ReconcileReport> {
  await rt.toolServer.start();
  // (background work below is named in the log when it holds the engine: `engine.slow_task`)
  const slow = storeTaskDeps(rt.core);
  // Usage limits that are no longer current are dropped: a store from before that rule kept a refusal for ever
  rt.usage.prune();
  // Nothing half-done survives a restart (docs/how-relay-works.md, "No stale state"): a release left releasing is
  // failed, a refresh left under way is cut short, and a failure no one is reading any more is not "being read"
  rt.releases.recover();
  rt.product.recover(Object.keys(rt.projectState.all()).filter((key) => key.startsWith('refreshed:')).map((key) => key.slice('refreshed:'.length)));
  // Chats from before chats had titles are named after what was first asked in them, once
  for (const session of rt.journal.listSessions()) {
    if (typeof session.runner?.autoTitle !== 'string') {
      // (what the user first asked; for a chat Relay started itself, or a helper's, what it was first told)
      const messages = rt.journal.listItems(session.id).filter((item) => item.kind === 'user_message');
      const asked = messages.find((item) => !item.payload.source) ?? messages[0];
      const title = typeof asked?.payload.text === 'string' ? titleFrom(asked.payload.text) : '';
      if (title) {
        rt.journal.setRunnerInfo(session.id, { runner: { ...(session.runner ?? {}), autoTitle: title } }, true);
      }
    }
    // (and who began each chat from before that was kept: the owner, when its first message was theirs)
    const marked = rt.journal.getSession(session.id) ?? session;
    if (typeof marked.runner?.byOwner !== 'boolean') {
      const first = rt.journal.listItems(session.id).find((item) => item.kind === 'user_message');
      if (first) {
        rt.journal.setRunnerInfo(session.id, { runner: { ...(marked.runner ?? {}), byOwner: !first.payload.source } }, true);
      }
    }
    // (and chats from before they were named by their first summary are named by it, once)
    const fresh = rt.journal.getSession(session.id) ?? session;
    // (looked at once: a chat with no summary yet is named when its first one is written, by the session manager)
    if (!fresh.parentSessionId && typeof fresh.runner?.namedBySummary !== 'boolean') {
      const summary = rt.journal.listItems(session.id).find((item) => item.kind === 'summary');
      const named = typeof summary?.payload.text === 'string' ? titleFromSummary(summary.payload.text) : undefined;
      rt.journal.setRunnerInfo(session.id, { runner: { ...(fresh.runner ?? {}), ...(named ? { autoTitle: named } : {}), namedBySummary: !!named } }, true);
    }
  }
  const report = await rt.processes.reconcile((sessionId) => !!rt.journal.getSession(sessionId));
  // What a restart carries on starts agents and runners by itself. A quiet start (RELAY_NO_PROBE=1, a throwaway
  // copy for a screenshot) holds all of it, as it was, until the owner's first message (`liftQuiet`): its store may
  // be a copy of the owner's, whose chats name the owner's real agent conversations (2026-11-30: a quiet copy sent
  // "you were cut off" into them, and started a build). Held, not ended: nothing is marked cut off that was not
  // A store copied from another Relay home (its chats, its copies and its processes are that Relay's) is held the same
  // way, for the whole run: nothing is carried on, built, merged or released by itself here (2026-12-01)
  rt.othersStore = !ownStore(rt);
  if (rt.othersStore) {
    rt.core.log.warn('runtime.store_of_another_home', { home: rt.relayHome });
    rt.health.note({ kind: 'other_home_store', severity: 'warning', what: 'This project\'s store was made by another Relay (another RELAY_HOME): Relay carries on and starts nothing by itself here, and never ends, continues or removes what that Relay started.', count: 1, ids: [] }, rt.now());
  }
  rt.held = rt.quietStart || rt.othersStore;
  if (rt.held) {
    rt.core.log.info('runtime.held_quiet', {});
  } else {
    await carryOnAfterRestart(rt);
  }
  // (jobs left open from before jobs were closed when over)
  closeFinishedJobs(rt);
  // Slices are brought in step with what was carried on or cut off, and approved work that was never
  // merged (the window closed first) is merged now
  rt.sliceRecords.start();
  // (questions left open by slices that are stopped, merged or back to Planned: withdrawn, as a stop does now)
  withdrawStaleQuestions(rt);
  withdrawOrphanCards(rt);
  // The new core's slices: each one not merged is looked at, and its next step done (again, when it was cut short)
  if (!rt.held) {
    rt.pipeline.start();
  }
  // A helper that fails or is cut off after its job ended, or whose job ends after it failed, is left as it is at once
  rt.core.onChange((event) => {
    if (event.table === 'sessions' && event.sessionId) {
      settleIfJobEnded(rt, event.sessionId);
    } else if (event.table === 'runs' && event.op === 'update' && rt.orchestration.getRun(event.id)?.state !== 'active') {
      for (const dispatch of rt.orchestration.listRunDispatches(event.id)) {
        if (dispatch.sessionId) {
          settleIfJobEnded(rt, dispatch.sessionId);
        }
      }
    }
  });
  // Relay's own files written by a job are added the moment that job comes to rest
  rt.core.onChange((event) => {
    if (event.table === 'sessions' || event.table === 'turns' || event.table === 'dispatches' || event.table === 'runs' || event.table === 'slices' || event.table === 'milestones') {
      rt.relaySoon ??= setTimeout(() => ((rt.relaySoon = undefined), void slowTask('relay.folder', () => rt.keepRelayFolder(), slow).catch(() => undefined)), 3000);
      rt.relaySoon.unref?.();
    }
  });
  void rt.keepRelayFolder().catch(() => undefined);
  rt.milestones.start();
  // (the new core: a baseline that is due is run, now and every hour)
  if (!rt.held) {
    rt.newCore.start();
  }
  // (prune old exited process rows so the table stays bounded across long-lived stores)
  rt.orchestration.pruneExitedProcesses(rt.core.clock.now() - 7 * 24 * 60 * 60_000);
  // (every project with a run record or run recipe is looked at again: it may have been started or stopped while Relay was closed)
  const knownProjects = [
    ...new Set([
      ...rt.openProjects(),
      ...rt.core.all<{ project: string }>('SELECT DISTINCT project FROM slices').map((row) => row.project),
      ...rt.planRows.projects(),
    ]),
  ];
  void rt.product.lookAgainAll(knownProjects).catch(() => undefined);
  // The full test run is timed while the project is idle, now and then (D.6): never in a slice's way
  const time = () => {
    if (rt.startsNothing) {
      return;
    }
    for (const { project } of rt.core.all<{ project: string }>('SELECT DISTINCT project FROM slices')) {
      void rt.fullRuns.consider(project).catch(() => undefined);
    }
  };
  rt.fullRunTimer = setInterval(() => slowTask('fullRuns.consider', time, slow), 10 * 60_000);
  rt.fullRunTimer.unref?.();
  // A milestone whose last slice is merged has its release prepared: looked at when a slice or plan moves, and now
  const releases = (rt.releaseAll = () => {
    if (rt.held) {
      return;
    }
    void slowTask('releases.sync', () => {
      const projects = new Set<string>([
        ...rt.core.all<{ project: string }>('SELECT DISTINCT project FROM slices').map((row) => row.project),
        ...rt.planRows.projects(),
      ]);
      return Promise.all([...projects].map((project) => rt.releases.sync(project).catch(() => undefined)));
    }, slow);
  });
  rt.core.onChange((event) => {
    if ((event.table === 'slices' || event.table === 'plan') && !rt.stopping) {
      clearTimeout(rt.releaseSoon);
      rt.releaseSoon = setTimeout(releases, 400);
      rt.releaseSoon.unref?.();
    }
  });
  releases();
  // Pull requests Relay opened are looked at every few minutes while it runs
  if (!rt.held) {
    rt.pullRequests.start();
  }
  // Work a usage limit stopped is carried on when the limit starts again
  rt.limitTimer = setInterval(() => void slowTask('limits.carryOn', () => rt.carryOnWhenLimitsReset(), slow).catch(() => undefined), 60_000);
  rt.limitTimer.unref?.();
  return report;
}

/**
 * The copy of the project a chat works in (`<relay home>/worktrees/<project>/<copy>`), when it works in one and no
 * other live chat works there: a browser left to launchd inside it is then this chat's (`ProcessRegistry.closeSession`).
 */
export function copyOnlyOf(rt: RuntimeHost, sessionId: string): string | undefined {
  const cwd = rt.journal.getSession(sessionId)?.cwd;
  if (!cwd || !rt.copiesHome || !inside(cwd, rt.copiesHome)) {
    return undefined;
  }
  const [project, copy] = nodePath.relative(nodePath.resolve(rt.copiesHome), nodePath.resolve(cwd)).split(nodePath.sep);
  if (!project || !copy) {
    return undefined;
  }
  const folder = nodePath.join(rt.copiesHome, project, copy);
  const shared = rt.journal.listSessions().some((other) => other.id !== sessionId && rt.sessions.isLive(other.id) && !!other.cwd && inside(other.cwd, folder));
  return shared ? undefined : folder;
}

/**
 * Whether this store is this Relay home's. Marked with the home that first opened it from this version on
 * (`relay.home`); a store from before is this home's unless every copy it records was made outside this home's copies
 * (a store copied from another home, as a throwaway Relay was given on 2026-12-01). Marked when it is this home's.
 */
export function ownStore(rt: RuntimeHost): boolean {
  if (rt.storeOwned !== undefined) {
    return rt.storeOwned;
  }
  const marked = rt.projectState.get<string>('relay.home');
  if (typeof marked === 'string') {
    rt.storeOwned = marked === rt.relayHome;
    return rt.storeOwned;
  }
  const copies = rt.core.all<{ path: string }>('SELECT path FROM worktrees').map((row) => row.path);
  const home = rt.copiesHome;
  rt.storeOwned = !home || !copies.length || copies.some((copy) => inside(copy, home));
  if (rt.storeOwned) {
    rt.projectState.set('relay.home', rt.relayHome);
  }
  return rt.storeOwned;
}

/** Whether a chat is this Relay home's: marked so as its runner started, else as its store is (`ownStore`). */
export function ownsChat(rt: RuntimeHost, session: Session): boolean {
  const home = session.runner?.home;
  return typeof home === 'string' ? home === rt.relayHome : ownStore(rt);
}

/** Whether a folder is inside a copy this store records that was made outside this home's copies: another Relay's. */
export function inOthersCopy(rt: RuntimeHost, folder: string): boolean {
  const home = rt.copiesHome;
  return !!home && rt.core.all<{ path: string }>('SELECT path FROM worktrees').some((row) => !inside(row.path, home) && inside(folder, row.path));
}

/** Whether a folder is inside this project's copies: the folders its copies were made in, removed ones too. */
export function inOwnCopy(rt: RuntimeHost, folder: string): boolean {
  const homes = new Set(rt.core.all<{ path: string }>('SELECT path FROM worktrees').map((row) => nodePath.dirname(row.path)));
  return [...homes].some((home) => !!rt.copiesHome && inside(home, rt.copiesHome) && inside(folder, home));
}
