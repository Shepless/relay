import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Recipe } from '../../shared/contracts/core';
import type { RuntimeLog } from '../store/StoreCore';
import { cloneTree, removeTree, type CloneHow } from './clone';
import { MANIFESTS, parts } from './recipe';

/** The folders an install fills, by name, in each part of a project. */
const INSTALLED = ['node_modules', '.venv', 'venv'];
/** The keys kept for a project: the most recently used. */
const KEEP = 5;

/**
 * Installed packages, kept by what they were installed for (docs/plans/relay-core.md, rule 4: each copy is
 * self-contained, and ready at once). A copy's packages are a function of its **dependency key**: its lockfiles and
 * manifests, the Node version, and the recipe's install commands (`keyOf`). The first copy with a key installs (the
 * baseline's, so a project's first slice never does) and its installed folders are kept here, under Relay's own
 * folder; every later copy with that key gets them by a copy-on-write clone (`cloneTree`) and runs no install. A
 * copy remembers the key its packages are for (`installedIn`), in its own git folder, so it is known at any time
 * whether what is installed in it still fits its files.
 */
export class InstallCache {
  /** For tests: the ways a clone may be made (the fallbacks, where the volume cannot clone). */
  ways: readonly CloneHow[] = ['clone', 'links', 'copy'];

  constructor(
    private readonly home: string | undefined,
    private readonly log: RuntimeLog,
  ) {}

  /** A copy's dependency key, from its own files as they are now. */
  keyOf(copy: string, recipe: Pick<Recipe, 'install'>): string {
    const hash = createHash('sha1');
    for (const part of parts(copy)) {
      for (const name of MANIFESTS) {
        const file = path.join(copy, part, name);
        if (fs.existsSync(file) && fs.statSync(file).isFile()) {
          hash.update(`${part}/${name}\0`).update(fs.readFileSync(file)).update('\0');
        }
      }
    }
    hash.update(`node ${process.version}\0`).update(recipe.install.join('\n'));
    return hash.digest('hex').slice(0, 24);
  }

  private dir(project: string, key?: string): string {
    const slug = `${path.basename(project).replace(/[^A-Za-z0-9._-]/g, '-')}-${createHash('sha256').update(project).digest('hex').slice(0, 8)}`;
    return path.join(this.home as string, '.install-cache', slug, ...(key ? [key] : []));
  }

  private entry(project: string, key: string): { folders: string[] } | undefined {
    if (!this.home) {
      return undefined;
    }
    try {
      const said = JSON.parse(fs.readFileSync(path.join(this.dir(project, key), 'folders.json'), 'utf8')) as { folders?: unknown };
      return Array.isArray(said.folders) ? { folders: said.folders.filter((folder): folder is string => typeof folder === 'string') } : undefined;
    } catch {
      return undefined;
    }
  }

  /** Whether the packages for a key are kept. */
  has(project: string, key: string): boolean {
    return !!this.entry(project, key);
  }

  /** Where a copy's git keeps what is the copy's own (a worktree's folder inside the project's `.git`). */
  private gitDirOf(copy: string): string | undefined {
    try {
      const dot = path.join(copy, '.git');
      if (fs.statSync(dot).isDirectory()) {
        return dot;
      }
      const said = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dot, 'utf8'))?.[1]?.trim();
      return said ? path.resolve(copy, said) : undefined;
    } catch {
      return undefined;
    }
  }

  /** The key the packages installed in a copy are for; undefined when nothing was installed in it by Relay. */
  installedIn(copy: string): string | undefined {
    const dir = this.gitDirOf(copy);
    try {
      return dir ? fs.readFileSync(path.join(dir, 'relay-deps'), 'utf8').trim() || undefined : undefined;
    } catch {
      return undefined;
    }
  }

  installed(copy: string, key: string): void {
    const dir = this.gitDirOf(copy);
    if (dir) {
      fs.writeFileSync(path.join(dir, 'relay-deps'), key);
    }
  }

  /** How a copy was made ready, kept with the copy (in its own git folder) so it is still known after Relay restarts. */
  readied(copy: string, how: unknown): void {
    const dir = this.gitDirOf(copy);
    try {
      if (dir) {
        fs.writeFileSync(path.join(dir, 'relay-ready.json'), JSON.stringify(how));
      }
    } catch {
      // (only a measurement: a copy whose git folder cannot be written still builds)
    }
  }

  readiedOf(copy: string): unknown {
    const dir = this.gitDirOf(copy);
    try {
      return dir ? JSON.parse(fs.readFileSync(path.join(dir, 'relay-ready.json'), 'utf8')) : undefined;
    } catch {
      return undefined;
    }
  }

  /** The installed folders a copy has now: in each of its parts, the ones an install fills. */
  private foldersIn(copy: string): string[] {
    return parts(copy).flatMap((part) =>
      INSTALLED.map((name) => path.posix.join(part, name)).filter((folder) => {
        try {
          return fs.lstatSync(path.join(copy, folder)).isDirectory();
        } catch {
          return false;
        }
      }),
    );
  }

  /**
   * Gives a copy the packages kept for a key, by clone: what it had installed is taken out first. Returns how they
   * were copied, or undefined when they are not kept (or could not be copied: the copy is then installed as usual).
   */
  async restore(project: string, key: string, copy: string): Promise<CloneHow | undefined> {
    const entry = this.entry(project, key);
    if (!entry) {
      return undefined;
    }
    const from = this.dir(project, key);
    try {
      // (each part's folder at the same time, and each taken out by one command: a copy is ready in the time the
      // slowest of them takes, not their sum, and not a turn of the engine for every folder inside)
      await Promise.all([...new Set([...this.foldersIn(copy), ...entry.folders])].map((folder) => removeTree(path.join(copy, folder))));
      const made = await Promise.all(entry.folders.map((folder, index) => cloneTree(path.join(from, `f${index}`), path.join(copy, folder), this.ways)));
      const how: CloneHow = made.includes('copy') ? 'copy' : made.includes('links') ? 'links' : 'clone';
      // (used now: it is among the ones kept)
      const now = new Date();
      await fs.promises.utimes(path.join(from, 'folders.json'), now, now).catch(() => undefined);
      return how;
    } catch (error) {
      this.log.warn('install_cache.restore_failed', { project, key, message: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }

  /**
   * Keeps what an install left in a copy, under its key. Nothing is kept when the install filled no folder Relay
   * knows of (such a project installs in each copy, as before). The five most recently used keys of a project stay.
   */
  async save(project: string, key: string, copy: string): Promise<number> {
    if (!this.home || this.has(project, key)) {
      return 0;
    }
    const folders = this.foldersIn(copy);
    if (!folders.length) {
      return 0;
    }
    const to = this.dir(project, key);
    try {
      await removeTree(to);
      await fs.promises.mkdir(to, { recursive: true });
      await Promise.all(folders.map((folder, index) => cloneTree(path.join(copy, folder), path.join(to, `f${index}`), this.ways)));
      // (written last: a keeping cut short is no entry at all)
      await fs.promises.writeFile(path.join(to, 'folders.json'), JSON.stringify({ folders, madeAt: Date.now() }));
      await this.prune(project);
      return folders.length;
    } catch (error) {
      await fs.promises.rm(to, { recursive: true, force: true }).catch(() => undefined);
      this.log.warn('install_cache.save_failed', { project, key, message: error instanceof Error ? error.message : String(error) });
      return 0;
    }
  }

  /** The keys kept for a project, most recently used first. */
  keys(project: string): string[] {
    if (!this.home) {
      return [];
    }
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir(project));
    } catch {
      return [];
    }
    const used = (key: string) => {
      try {
        return fs.statSync(path.join(this.dir(project, key), 'folders.json')).mtimeMs;
      } catch {
        return 0;
      }
    };
    return names
      .map((key) => ({ key, at: used(key) }))
      .sort((a, b) => b.at - a.at)
      .map((entry) => entry.key);
  }

  private async prune(project: string): Promise<void> {
    for (const key of this.keys(project).slice(KEEP)) {
      await removeTree(this.dir(project, key)).catch(() => undefined);
    }
  }
}
