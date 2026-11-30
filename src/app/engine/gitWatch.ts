import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Tells when what git holds for a project changes, from outside Relay as from inside (a commit, a branch switched, a
 * stash made in a terminal): a watch on its `.git` folder's HEAD and refs, said once for a burst of changes. The git
 * views are made again then, instead of every few seconds while shown (the owner's morning, docs/plans/performance.md).
 * Nothing is watched when the project is not in git; returns what stops the watch.
 */
export function watchGit(project: string, changed: () => void, settleMs = 300): () => void {
  const dir = path.join(project, '.git');
  const watchers: fs.FSWatcher[] = [];
  let soon: ReturnType<typeof setTimeout> | undefined;
  const tell = () => {
    soon ??= setTimeout(() => ((soon = undefined), changed()), settleMs);
    soon.unref?.();
  };
  const watch = (target: string, recursive: boolean, only?: (name: string) => boolean) => {
    try {
      const watcher = fs.watch(target, { recursive, persistent: false }, (_event, name) => {
        if (!only || (name && only(String(name)))) {
          tell();
        }
      });
      watcher.on('error', () => undefined);
      watchers.push(watcher);
    } catch {
      // (not there, or not watchable: the views' backstop looks every 30 s)
    }
  };
  if (fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    // (HEAD, the index of stashes and the packed refs are files in .git itself; the refs are a folder of their own)
    watch(dir, false, (name) => name === 'HEAD' || name === 'packed-refs' || name === 'ORIG_HEAD' || name === 'MERGE_HEAD');
    watch(path.join(dir, 'refs'), true);
    watch(path.join(dir, 'logs'), true, (name) => name.includes('stash'));
  }
  return () => {
    clearTimeout(soon);
    watchers.splice(0).forEach((watcher) => watcher.close());
  };
}
