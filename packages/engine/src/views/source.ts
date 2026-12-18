import type { RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { isDeepStrictEqual } from 'node:util';
import { activeBuilds, emptyDiff, readSliceDiff, readWorkingDiff, sliceBuild } from '../git/diff';
import { RepoWatcher } from '../git/watcher';
import type { Worktrees } from '../git/worktrees';
import type { ViewSources } from './hub';

/** The live build list, or none when it cannot be read: a failed read of one target must still say which targets exist. */
function liveBuilds(conn: SqlConnection): RpcOutput<'git.diff'>['worktrees'] {
  try {
    return activeBuilds(conn);
  } catch (error) {
    console.error('relay-engine: listing live worktrees failed', error);
    return undefined;
  }
}

export function liveSource(
  conn: SqlConnection, worktrees: Worktrees, repoDir: string, drain: AbortSignal, track: (call: Promise<void>) => Promise<void>,
): NonNullable<ViewSources['source']> {
  return ({ sliceId }) => ({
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
        const next = sliceId ? sliceBuild(places, sliceId).build?.path : repoDir;
        if (next !== path) {
          watcher?.close();
          path = next;
          if (path) {
            watcher = new RepoWatcher(worktrees.events);
            await watcher.start(path);
          }
        }
        stop.signal.throwIfAborted();
        // A primary read carries the list already; a slice read adds it so the menu can tell which targets have a checkout.
        return sliceId ? { ...await readSliceDiff(places, sliceId), worktrees: activeBuilds(conn) } : readWorkingDiff(places, undefined, true);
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
              const worktrees = liveBuilds(conn);
              return { ...emptyDiff('none', null, null), ...(worktrees ? { worktrees } : {}) };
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
