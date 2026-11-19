import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { FileChange } from '../../shared/contracts/changes';
import { relativeInside } from '../../shared/contracts/changes';
import type { GitRunner } from '../git/Git';
import type { LogFacts, RuntimeLog } from '../store/StoreCore';

/**
 * What a run changed, read from git (brief, section 10.1). A snapshot is a git tree of the folder
 * as it is on disk, tracked and untracked files alike, built in a scratch index so the user's own
 * index and working files are never touched. Two snapshots give a diff. There is no file watching
 * and no attribution: a diff is between two states of one folder.
 */
export class Changes {
  constructor(
    private readonly git: GitRunner,
    private readonly log: RuntimeLog,
  ) {}

  /** The folder's state as a tree id; undefined when it is not inside a git work tree or git fails. */
  async snapshot(folder: string, facts: LogFacts = {}): Promise<string | undefined> {
    return this.withIndex(folder, undefined, async (env) => {
      const add = await this.git.run(folder, ['add', '-A', '--', '.'], { env });
      if (add.code !== 0) {
        return undefined;
      }
      const tree = await this.git.run(folder, await this.writeTreeArgs(folder), { env });
      return tree.code === 0 ? tree.stdout.trim() : undefined;
    }).then((tree) => {
      if (!tree) {
        this.log.info('changes.no_snapshot', facts);
      }
      return tree;
    });
  }

  /** Keeps a snapshot from being pruned by git's garbage collection, under a ref of Relay's own. */
  async pin(folder: string, name: string, tree: string): Promise<void> {
    const commit = await this.git.run(folder, ['commit-tree', tree, '-m', 'relay snapshot'], {
      env: { GIT_AUTHOR_NAME: 'Relay', GIT_AUTHOR_EMAIL: 'relay@localhost', GIT_COMMITTER_NAME: 'Relay', GIT_COMMITTER_EMAIL: 'relay@localhost' },
    });
    if (commit.code === 0) {
      await this.git.run(folder, ['update-ref', `refs/relay/${name}`, commit.stdout.trim()]);
    }
  }

  async unpin(folder: string, name: string): Promise<void> {
    await this.git.run(folder, ['update-ref', '-d', `refs/relay/${name}`]);
  }

  /** The files that differ between two snapshots, with line counts. */
  async diff(folder: string, from: string, to: string): Promise<FileChange[]> {
    if (from === to) {
      return [];
    }
    const [status, counts] = await Promise.all([
      this.git.run(folder, ['diff-tree', '-r', '--no-renames', '--name-status', '-z', from, to]),
      this.git.run(folder, ['diff-tree', '-r', '--no-renames', '--numstat', '-z', from, to]),
    ]);
    if (status.code !== 0 || counts.code !== 0) {
      return [];
    }
    const lines = new Map<string, { added: number | null; removed: number | null }>();
    for (const record of counts.stdout.split('\0')) {
      const match = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(record);
      if (match) {
        lines.set(match[3], { added: match[1] === '-' ? null : Number(match[1]), removed: match[2] === '-' ? null : Number(match[2]) });
      }
    }
    const fields = status.stdout.split('\0');
    const changes: FileChange[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const file = fields[i + 1];
      const count = lines.get(file) ?? { added: null, removed: null };
      changes.push({ path: file, status: fields[i] === 'A' ? 'added' : fields[i] === 'D' ? 'deleted' : 'modified', ...count });
    }
    return changes.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** A file's text as it was in a snapshot; undefined when the snapshot does not have it. */
  async fileAt(folder: string, tree: string, file: string): Promise<string | undefined> {
    const inside = relativeInside(folder, file);
    if (!inside) {
      return undefined;
    }
    const shown = await this.git.run(folder, ['cat-file', 'blob', `${tree}:${inside}`]);
    return shown.code === 0 ? shown.stdout : undefined;
  }

  /**
   * Undo: puts one file back as it was in the snapshot (removing it when the snapshot does not have
   * it). Refused for a path outside the folder. The user's index is not touched.
   */
  async restoreFile(folder: string, tree: string, file: string): Promise<boolean> {
    const inside = relativeInside(folder, file);
    if (!inside) {
      return false;
    }
    const known = await this.git.run(folder, ['cat-file', '-e', `${tree}:${inside}`]);
    if (known.code !== 0) {
      await fs.promises.rm(path.join(folder, inside), { force: true });
      return true;
    }
    const done = await this.withIndex(folder, tree, async (env) => (await this.git.run(folder, ['checkout-index', '-f', '--', inside], { env })).code === 0);
    return done === true;
  }

  /** Keep: a new snapshot equal to `tree` except that one file is as it is on disk now. */
  async keepFile(folder: string, tree: string, file: string): Promise<string | undefined> {
    const inside = relativeInside(folder, file);
    if (!inside) {
      return undefined;
    }
    return this.withIndex(folder, tree, async (env) => {
      const add = await this.git.run(folder, ['add', '-A', '--', inside], { env });
      if (add.code !== 0) {
        return undefined;
      }
      const written = await this.git.run(folder, await this.writeTreeArgs(folder), { env });
      return written.code === 0 ? written.stdout.trim() : undefined;
    });
  }

  private async writeTreeArgs(folder: string): Promise<string[]> {
    const prefix = await this.prefix(folder);
    return prefix ? ['write-tree', `--prefix=${prefix}`] : ['write-tree'];
  }

  /** The folder's path inside its repository ('' at the top), as `write-tree --prefix` wants it. */
  private async prefix(folder: string): Promise<string> {
    const shown = await this.git.run(folder, ['rev-parse', '--show-prefix']);
    return shown.code === 0 ? shown.stdout.trim() : '';
  }

  /** Runs `work` with a scratch index, started from `tree` (or from HEAD, or empty in a repository without commits). */
  private async withIndex<T>(folder: string, tree: string | undefined, work: (env: Record<string, string>) => Promise<T | undefined>): Promise<T | undefined> {
    const inside = await this.git.run(folder, ['rev-parse', '--is-inside-work-tree']);
    if (inside.code !== 0 || inside.stdout.trim() !== 'true') {
      return undefined;
    }
    const scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'relay-index-'));
    const env = { GIT_INDEX_FILE: path.join(scratch, 'index') };
    try {
      if (tree) {
        const prefix = await this.prefix(folder);
        const read = await this.git.run(folder, prefix ? ['read-tree', `--prefix=${prefix}`, tree] : ['read-tree', tree], { env });
        if (read.code !== 0) {
          return undefined;
        }
      } else {
        // Starting from HEAD makes `add` cheap: only what differs is hashed
        await this.git.run(folder, ['read-tree', 'HEAD'], { env });
      }
      return await work(env);
    } finally {
      await fs.promises.rm(scratch, { recursive: true, force: true });
    }
  }
}
