import type { RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { isDeepStrictEqual } from 'node:util';
import {
  activeBuilds, activeMilestoneWorktrees, emptyDiff, milestoneCopyPath, readMilestoneDiff, readSliceDiff, readWorkingDiff, sliceBuild, type DiffPlaces,
} from '../git/diff';
import { RepoWatcher } from '../git/watcher';
import type { Worktrees } from '../git/worktrees';
import type { ViewSources } from './hub';

type Diff = RpcOutput<'git.diff'>;
type Target = { readonly sliceId?: string | undefined; readonly milestoneId?: string | undefined };

/** Every live checkout a target can name, besides the primary one. */
const targets = (conn: SqlConnection) => ({ worktrees: activeBuilds(conn), milestoneWorktrees: activeMilestoneWorktrees(conn) });

/** The live lists, or none when they cannot be read: a failed read of one target must still say which targets exist. */
function liveTargets(conn: SqlConnection): Partial<ReturnType<typeof targets>> {
  try {
    return targets(conn);
  } catch (error) {
    console.error('relay-engine: listing live worktrees failed', error);
    return {};
  }
}

function checkoutPath(places: DiffPlaces, { sliceId, milestoneId }: Target): string | undefined {
  if (sliceId) return sliceBuild(places, sliceId).build?.path;
  return milestoneId ? milestoneCopyPath(places.conn, milestoneId) : places.repoDir;
}

// A primary read carries the lists already; the others add them so the menu can tell which targets have a checkout.
async function readTarget(places: DiffPlaces, { sliceId, milestoneId }: Target): Promise<Diff> {
  if (sliceId) return { ...await readSliceDiff(places, sliceId), ...targets(places.conn) };
  if (milestoneId) return { ...await readMilestoneDiff(places, milestoneId, undefined, true), ...targets(places.conn) };
  return readWorkingDiff(places, undefined, true);
}

export function liveSource(
  conn: SqlConnection, worktrees: Worktrees, repoDir: string, drain: AbortSignal, track: (call: Promise<void>) => Promise<void>,
): NonNullable<ViewSources['source']> {
  return (target) => ({
    follow(publish) {
      const stop = new AbortController();
      const places = { conn, worktrees, repoDir, signal: stop.signal };
      let watcher: RepoWatcher | undefined;
      let path: string | undefined;
      let previous: RpcOutput<'git.diff'> | undefined;
      let reading = false;
      let pending = false;
      let failed = false;

      async function read() {
        const next = checkoutPath(places, target);
        if (next !== path) {
          watcher?.close();
          path = next;
          if (path) {
            watcher = new RepoWatcher(worktrees.events);
            await watcher.start(path);
          }
        }
        stop.signal.throwIfAborted();
        return readTarget(places, target);
      }

      // One in-flight read and one trailing refresh, even during a burst of lifecycle events.
      async function refresh(): Promise<void> {
        reading = true;
        try {
          do {
            pending = false;
            failed = false;
            const value = await read().catch((error: unknown) => {
              failed = true;
              if (!stop.signal.aborted) console.error('relay-engine: reading Source failed', error);
              // Says why, so that a failed read is never taken for a checkout without changes.
              const readError = error instanceof Error ? error.message : String(error);
              return { ...emptyDiff('none', null, null), ...liveTargets(conn), readError };
            });
            if (!stop.signal.aborted && !isDeepStrictEqual(previous, value)) {
              previous = value;
              publish(value);
            }
          } while (pending && !stop.signal.aborted);
        } finally {
          reading = false;
        }
      }

      function invalidate(): void {
        if (reading) pending = true;
        else void track(refresh()).catch((error: unknown) => console.error('relay-engine: publishing Source failed', error));
      }
      const off = worktrees.events.on(event => {
        if (event.type === 'branch.moved' || event.type === 'worktree.changed' || event.path === path) invalidate();
      });
      function close(): void {
        off();
        drain.removeEventListener('abort', close);
        stop.abort();
        watcher?.close();
      }
      drain.addEventListener('abort', close, { once: true });
      invalidate();
      return {
        close,
        onSubscribe() {
          // Joining an active read already shares its result. A failed snapshot needs a new read even without a repo event.
          if (failed && !reading && !stop.signal.aborted) invalidate();
        },
      };
    },
  });
}
