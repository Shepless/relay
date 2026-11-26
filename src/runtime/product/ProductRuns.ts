import * as fs from 'node:fs';
import * as path from 'node:path';
import { MAIN_TARGET, sliceTarget, runRecipeSchema, type ProductRun, type ProductView, type RunRecipe, type RunTarget } from '../../shared/contracts/product';
import { relativeInside } from '../../shared/contracts/changes';
import type { CommandRunner } from '../commands/CommandRunner';
import type { Milestones } from '../slices/Milestones';
import type { SliceRecords } from '../slices/SliceRecords';
import type { RuntimeLog, StoreCore } from '../store/StoreCore';
import type { Worktrees } from '../worktrees/Worktrees';
import { recordsRoot } from '../records';

/** How long starting or stopping the product may take. */
const RUN_MS = 10 * 60_000;

interface Row extends ProductRun {
  project: string;
  folder: string;
  log: string | null;
}

export interface ProductRunsDeps {
  core: StoreCore;
  commands: CommandRunner;
  log: RuntimeLog;
  worktrees: () => Worktrees | undefined;
  milestones: () => Milestones;
  slices: () => SliceRecords;
}

/**
 * Runs the product for the owner to test, from the recipe kept with the project. One thing runs at a
 * time per project: the project as it is (main), or a milestone's work so far, from the milestone's
 * own worktree (so each slice shows up in the running product as it is merged, where the product
 * reloads itself). A milestone's trial run works on a copy of the owner's content, taken when it is
 * started, so unfinished work cannot damage the real content. A slice that waits for the owner's review can
 * be run too, from its own copy, the same way: it is how they look at it before it is merged anywhere.
 */
export class ProductRuns {
  /** One start or stop at a time per project. */
  private readonly busy = new Map<string, Promise<unknown>>();
  /** The projects whose product is being started or stopped right now, by this Relay. */
  private readonly working = new Set<string>();

  constructor(private readonly deps: ProductRunsDeps) {}

  /** The project's run recipe, or why there is none to use. */
  recipe(project: string): { recipe: RunRecipe | null; problem: string | null } {
    const file = path.join(recordsRoot(project), 'run.json');
    if (!fs.existsSync(file)) {
      return { recipe: null, problem: null };
    }
    try {
      const parsed = runRecipeSchema.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')));
      return parsed.success ? { recipe: parsed.data, problem: null } : { recipe: null, problem: '.relay/run.json does not say how to start and stop the product (it needs "start" and "stop").' };
    } catch {
      return { recipe: null, problem: '.relay/run.json cannot be read.' };
    }
  }

  /** What can be run: main, and every milestone that has work in a worktree of its own. */
  targets(project: string): RunTarget[] {
    const worktrees = this.deps.worktrees();
    const open = this.deps
      .milestones()
      .list(project)
      .filter((milestone) => milestone.state !== 'done' && milestone.worktreeId && worktrees?.get(milestone.worktreeId)?.state === 'ready');
    // A slice the owner is asked to review, with its work still in its own copy: looked at before it is merged
    const waiting = this.deps
      .slices()
      .list(project)
      .filter((slice) => slice.state === 'awaiting' && this.copyOf(slice.runId));
    return [
      { key: MAIN_TARGET, title: 'main (what is merged)', kind: 'main' as const },
      ...open.map((milestone) => ({ key: milestone.key, title: `${milestone.title} (in progress)`, kind: 'milestone' as const })),
      ...waiting.map((slice) => ({ key: sliceTarget(slice.specPath), title: `${path.posix.basename(slice.specPath, '.md')} (your review)`, kind: 'slice' as const, specPath: slice.specPath })),
    ];
  }

  view(project: string): ProductView {
    let row = this.row(project);
    // Left as starting or stopping by a Relay that was closed in the middle of it: nothing is doing that now, so it is not said to be
    if (row && (row.state === 'starting' || row.state === 'stopping') && !this.working.has(project)) {
      row = { ...row, state: row.state === 'starting' ? 'failed' : 'stopped', reason: row.state === 'starting' ? 'Relay was closed while it was starting' : null };
    }
    return { ...this.recipe(project), targets: this.targets(project), run: row ? { target: row.target, state: row.state, url: row.url, reason: row.reason, copied: row.copied, startedAt: row.startedAt } : null };
  }

  /** The output of the last start or stop, to read when it failed. */
  logOf(project: string): string {
    return this.row(project)?.log ?? '';
  }

  /** Starts the product from a target. Whatever was running for the project is stopped first. */
  start(project: string, target: string): Promise<ProductView> {
    return this.inTurn(project, async () => {
      const { recipe, problem } = this.recipe(project);
      if (!recipe) {
        this.save(project, { target, folder: project, state: 'failed', url: null, reason: problem ?? 'Relay does not know how to run this project yet.', log: null, copied: false });
        return this.view(project);
      }
      const folder = this.folderOf(project, target);
      if (!folder) {
        this.save(project, { target, folder: project, state: 'failed', url: recipe.url ?? null, reason: target.startsWith('slice:') ? 'That slice has no work to run: it is merged, or being built again.' : 'That milestone has no work to run: it is merged, or not started.', log: null, copied: false });
        return this.view(project);
      }
      await this.stopNow(project, recipe);
      // A trial run (a milestone's, a slice's): on a copy of the owner's content, never the real thing
      const copied = folder !== project && this.copyContent(project, folder, recipe.content ?? []);
      this.save(project, { target, folder, state: 'starting', url: recipe.url ?? null, reason: null, log: null, copied });
      this.deps.log.info('product.starting', { target: target === MAIN_TARGET ? MAIN_TARGET : target.startsWith('slice:') ? 'slice' : 'milestone' });
      const result = await this.deps.commands.run({ cwd: folder, command: recipe.start, timeoutMs: RUN_MS });
      const failed = result.code !== 0;
      this.save(project, {
        target,
        folder,
        state: failed ? 'failed' : 'running',
        url: recipe.url ?? null,
        reason: failed ? (result.timedOut ? 'it did not start within ten minutes' : lastLine(result.tail) || `its start command ended with exit code ${result.code ?? 'none'}`) : null,
        log: result.tail,
        copied,
      });
      this.deps.log.info('product.started', { ok: !failed, code: result.code, timedOut: result.timedOut });
      return this.view(project);
    });
  }

  /** Stops what is running for the project. */
  /** Stops the product wherever it runs from this folder (a copy about to be removed), with its own stop command. */
  async stopIfFrom(folder: string): Promise<void> {
    const rows = this.deps.core.all<{ project: string; folder: string; state: string }>('SELECT project, folder, state FROM product_runs');
    for (const row of rows.filter((one) => path.resolve(one.folder) === path.resolve(folder) && (one.state === 'running' || one.state === 'starting'))) {
      await this.stop(row.project);
    }
  }

  stop(project: string): Promise<ProductView> {
    return this.inTurn(project, async () => {
      const { recipe } = this.recipe(project);
      if (recipe) {
        await this.stopNow(project, recipe);
      }
      return this.view(project);
    });
  }

  /** Stops what is running when it is this target: a slice that was approved or sent back is no longer what is shown. */
  stopIf(project: string, target: string): Promise<ProductView> {
    const row = this.row(project);
    return row?.target === target && (row.state === 'running' || row.state === 'starting') ? this.stop(project) : Promise.resolve(this.view(project));
  }

  /** The ready copy a job's work is in, when it has one. */
  private copyOf(runId: string | null): string | undefined {
    return runId ? this.deps.worktrees()?.list().find((worktree) => worktree.runId === runId && worktree.state === 'ready')?.path : undefined;
  }

  private async stopNow(project: string, recipe: RunRecipe): Promise<void> {
    const row = this.row(project);
    if (!row || (row.state !== 'running' && row.state !== 'starting' && row.state !== 'failed')) {
      return;
    }
    // (said while its stop command runs: stopping can take a while, and a Start that waits on it would look like nothing happened)
    if (row.state !== 'failed') {
      this.save(project, { target: row.target, folder: row.folder, state: 'stopping', url: row.url, reason: null, log: row.log, copied: row.copied });
    }
    // (a failed start may have left part of it up: stopped all the same; its folder may be gone with its milestone)
    const result = fs.existsSync(row.folder) ? await this.deps.commands.run({ cwd: row.folder, command: recipe.stop, timeoutMs: RUN_MS }) : { code: 0, tail: '', timedOut: false };
    this.save(project, { target: row.target, folder: row.folder, state: 'stopped', url: row.url, reason: null, log: result.tail || row.log, copied: row.copied });
    this.deps.log.info('product.stopped', { code: result.code });
  }

  /** The folder a target runs from: the project itself, a milestone's own worktree, or the copy a slice was built in. */
  private folderOf(project: string, target: string): string | undefined {
    if (target === MAIN_TARGET) {
      return project;
    }
    if (target.startsWith('slice:')) {
      const slice = this.deps.slices().list(project).find((candidate) => sliceTarget(candidate.specPath) === target);
      return slice?.state === 'awaiting' ? this.copyOf(slice.runId) : undefined;
    }
    const milestone = this.deps.milestones().get(project, target);
    const worktree = milestone?.worktreeId ? this.deps.worktrees()?.get(milestone.worktreeId) : undefined;
    return worktree?.state === 'ready' ? worktree.path : undefined;
  }

  /** Copies the owner's content into the trial run's folder. True when there was content to copy and it was. */
  private copyContent(project: string, folder: string, content: string[]): boolean {
    let copied = false;
    for (const entry of content) {
      const inside = relativeInside(project, entry);
      const from = inside && path.join(project, inside);
      if (!inside || !from || !fs.existsSync(from)) {
        continue;
      }
      const to = path.join(folder, inside);
      // (never through a link: a folder of the copy linked to the project would make this the owner's own file,
      // and the line below would delete it. Where it really is must be inside the copy)
      if (!insideForReal(folder, to)) {
        this.deps.log.warn('product.copy_linked', { entry: inside });
        continue;
      }
      try {
        fs.rmSync(to, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.cpSync(from, to, { recursive: true });
        copied = true;
      } catch {
        this.deps.log.warn('product.copy_failed', {});
      }
    }
    return copied;
  }

  private row(project: string): Row | undefined {
    const row = this.deps.core.get<Omit<Row, 'copied'> & { copied: number }>('SELECT project, target, folder, state, url, reason, log, copied, started_at AS startedAt FROM product_runs WHERE project = ?', project);
    return row && { ...row, copied: !!row.copied };
  }

  private save(project: string, run: Omit<Row, 'project' | 'startedAt'>): void {
    const { core } = this.deps;
    core.run(
      'INSERT INTO product_runs (project, target, folder, state, url, reason, log, copied, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project) DO UPDATE SET target = excluded.target, folder = excluded.folder, state = excluded.state, url = excluded.url, reason = excluded.reason, log = excluded.log, copied = excluded.copied, started_at = excluded.started_at',
      project,
      run.target,
      run.folder,
      run.state,
      run.url,
      run.reason,
      run.log,
      run.copied ? 1 : 0,
      core.clock.now(),
    );
    core.emit({ table: 'product_runs', op: 'update', id: project });
  }

  private inTurn<T>(project: string, work: () => Promise<T>): Promise<T> {
    const run = async () => {
      this.working.add(project);
      try {
        return await work();
      } finally {
        this.working.delete(project);
      }
    };
    const next = (this.busy.get(project) ?? Promise.resolve()).then(run, run);
    this.busy.set(
      project,
      next.catch(() => undefined),
    );
    return next;
  }
}

/** The last line a command printed that says something: why it failed, usually. */
function lastLine(tail: string): string {
  const line = tail
    .split('\n')
    .map((text) => text.trim())
    .filter(Boolean)
    .at(-1);
  return line ? line.slice(0, 200).replace(/\.$/, '') : '';
}

/** Whether `file` really is inside `folder` once links are followed: its nearest existing folder is resolved. */
export function insideForReal(folder: string, file: string): boolean {
  let at = path.dirname(file);
  while (!fs.existsSync(at) && path.dirname(at) !== at) {
    at = path.dirname(at);
  }
  const real = (target: string) => {
    try {
      return fs.realpathSync(target);
    } catch {
      return path.resolve(target);
    }
  };
  // (the file itself may be a link too)
  const own = fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink() ? real(file) : path.join(real(at), path.relative(at, file));
  const root = real(folder);
  return own === root || own.startsWith(root + path.sep);
}
