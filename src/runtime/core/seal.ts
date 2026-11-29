import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FileChange } from '../../shared/contracts/changes';
import type { Changes } from '../changes/Changes';
import type { GitRunner } from '../git/Git';
import { NO_HOOKS } from './folder';

/**
 * No agent writes in the project folder under the new core (docs/plans/relay-core.md, rule 1): a chat whose folder
 * is the project folder only looks there, whoever it is (Lead, a helper, a chat with a builder). The AI tool is set
 * to read only, and its requests to change files are refused; what really holds it is this check after each reply.
 *
 * A file is put back when all three are so: it changed during the reply, it now differs from what is merged (so it
 * is not a slice Relay merged during the reply), and one of the reply's own steps named it. Put back as it was
 * before the reply; or, when a merge moved the folder during the reply, as the merge left it. A file that changed
 * but that no step named is left alone: Relay cannot tell it from another tool's work in the folder, and the next
 * merge commits it as a change made outside Relay, and says so.
 */
export type FolderWatch = (input: { before: string; files: FileChange[]; steps: string[] }) => Promise<{ back: string[]; left: FileChange[] }>;

/** Whether a reply's steps (each as its JSON text) named this file: by its full path, or by its path from the folder. */
export function stepsNamed(steps: string[], folder: string, file: string): boolean {
  const root = folder.replace(/\\/g, '/').replace(/\/+$/, '');
  const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const relative = new RegExp(`(^|["'\\s=:(]|\\./)${escaped}($|["'\\s),:;])`);
  return steps.some((step) => step.includes(`${root}/${file}`) || relative.test(step));
}

/** Called before a reply in the project folder; what it returns is called after it. */
export async function watchFolder(git: GitRunner, changes: Changes, folder: string): Promise<FolderWatch> {
  const headBefore = (await git.run(folder, ['rev-parse', '-q', '--verify', 'HEAD'])).stdout.trim();
  return async ({ before, files, steps }) => {
    const head = (await git.run(folder, ['rev-parse', '-q', '--verify', 'HEAD'])).stdout.trim();
    const back: string[] = [];
    const left: FileChange[] = [];
    for (const file of files) {
      // (as what is merged has it: not anybody's change, a slice merged while the agent replied)
      const differs = (await git.run(folder, ['status', '--porcelain', '--untracked-files=all', '--', file.path])).stdout.trim() !== '';
      if (!differs) {
        continue;
      }
      if (!stepsNamed(steps, folder, file.path)) {
        left.push(file);
        continue;
      }
      let done: boolean;
      if (head && head !== headBefore) {
        if ((await git.run(folder, ['cat-file', '-e', `HEAD:./${file.path}`])).code === 0) {
          done = (await git.run(folder, [...NO_HOOKS, 'checkout', '-q', 'HEAD', '--', file.path])).code === 0;
        } else {
          fs.rmSync(path.join(folder, file.path), { force: true });
          done = true;
        }
      } else {
        done = await changes.restoreFile(folder, before, file.path);
      }
      if (done) {
        back.push(file.path);
      } else {
        left.push(file);
      }
    }
    return { back, left };
  };
}
