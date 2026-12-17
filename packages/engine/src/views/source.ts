import type { RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { isDeepStrictEqual } from 'node:util';
import { emptyDiff, readSliceDiff, readWorkingDiff, sliceBuild } from '../git/diff';
import { RepoWatcher } from '../git/watcher';
import type { Worktrees } from '../git/worktrees';
import type { ViewSources } from './hub';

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
        return sliceId ? readSliceDiff(places, sliceId) : readWorkingDiff(places, undefined, true);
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
              return emptyDiff('none', null, null);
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
