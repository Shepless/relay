import { SIDE_REQUESTS } from '../../shared/contracts/slices';
import type { MilestoneRelease } from '../../shared/contracts/plan';
import { milestoneAllMerged } from '../core/sliceLog';
import { releaseNotes, noteGroup, type NoteSlice } from './notes';
import { dryRun, findRecipe, nextVersion, runsLine, versionStands, type DryRun, type ReleaseRecipe, type SavedRecipe } from './recipe';
import { release as releaseOf } from './releaseRun';
import type { ReleaseRecord, ReleasesDeps } from './releasesTypes';

/** Why a release cut off by Relay closing is failed. */
export const CLOSED_WHILE_RELEASING = 'Relay was closed while it was releasing.';

export type { ReleaseRecord, ReleasesDeps, ReleaseState } from './releasesTypes';

const COLUMNS = `id, project, milestone, title, state, version, notes, runs, not_yet AS notYet, slices_json AS slicesJson, output, found, safe, already, commit_id AS "commit",
  created_at AS createdAt, updated_at AS updatedAt, released_at AS releasedAt`;
const RECIPE_KEY = (project: string) => `release.recipe:${project}`;

/**
 * Release is the last step of the pipeline (docs/plans/relay-core.md, rule 7). When a milestone's last slice is
 * merged its release is prepared: the notes, the version it would be, and what the project's recipe will run. It
 * is then "Ready to release": the owner's go is the final approval, unless they chose "Release by itself". A
 * release runs the recipe in the project's folder, at what is merged. One that fails is read by an agent first, and
 * what was already done (a tag made, a push that did not happen) is found before it is ever tried again.
 */
export class Releases {
  private readonly running = new Set<Promise<unknown>>();
  private readonly lines = new Map<string, Promise<unknown>>();

  constructor(readonly deps: ReleasesDeps) {}

  /** Resolves when no release is being prepared or run. For tests and shutdown. */
  async quiet(): Promise<void> {
    while (this.running.size) {
      await Promise.all([...this.running]);
    }
  }

  private track<T>(work: Promise<T>): Promise<T> {
    const tracked = work.finally(() => this.running.delete(tracked));
    this.running.add(tracked);
    return tracked;
  }

  /** One thing at a time in a project: preparing, releasing. */
  inLine<T>(project: string, work: () => Promise<T>): Promise<T> {
    const next = (this.lines.get(project) ?? Promise.resolve()).then(work, work);
    this.lines.set(project, next.catch(() => undefined));
    return this.track(next);
  }

  /** How the project is released, as the owner settled it; undefined while they have not. */
  recipe(project: string): SavedRecipe | undefined {
    return this.deps.state.get<SavedRecipe>(RECIPE_KEY(project));
  }

  /** How the project looks to be released, found without asking (`findRecipe`). */
  suggest(project: string): Promise<{ recipe: ReleaseRecipe; why: string } | undefined> {
    return findRecipe(this.deps.git, project);
  }

  /**
   * Saves how the project is released, with a dry run of it: what can be proven without publishing. "Not released"
   * drops what was ready: such a project never shows a release.
   */
  async saveRecipe(project: string, recipe: ReleaseRecipe, from: string): Promise<DryRun> {
    const version = recipe.kind === 'tag' || recipe.kind === 'registry' ? await nextVersion(this.deps.git, project, false) : null;
    const proved = await dryRun(this.deps.git, project, recipe, version);
    const { core } = this.deps;
    // (the saved recipe and the releases it drops are one write)
    core.transaction(() => {
      this.deps.state.set(RECIPE_KEY(project), { recipe, from, savedAt: core.clock.now(), proved } satisfies SavedRecipe);
      if (recipe.kind === 'none') {
        core.run("DELETE FROM releases WHERE project = ? AND state IN ('ready', 'failed')", project);
        core.emit({ table: 'milestones', op: 'update', id: project });
      } else {
        // (what was prepared with another recipe says what the new one runs)
        core.run("DELETE FROM releases WHERE project = ? AND state = 'ready'", project);
      }
    });
    this.deps.log.info('release.recipe_saved', { kind: recipe.kind, problems: proved.problems.length });
    if (recipe.kind !== 'none') {
      await this.sync(project);
    }
    return proved;
  }

  private row(found: (Omit<ReleaseRecord, 'slices' | 'notYet' | 'safe'> & { slicesJson: string; notYet: number; safe: number | null }) | undefined): ReleaseRecord | undefined {
    if (!found) {
      return undefined;
    }
    const { slicesJson, ...rest } = found;
    return { ...rest, notYet: !!found.notYet, safe: found.safe === null ? null : !!found.safe, slices: JSON.parse(slicesJson) as string[] };
  }

  get(project: string, milestone: string): ReleaseRecord | undefined {
    return this.row(this.deps.core.get(`SELECT ${COLUMNS} FROM releases WHERE project = ? AND milestone = ?`, project, milestone));
  }

  list(project: string): ReleaseRecord[] {
    return this.deps.core.all<Parameters<Releases['row']>[0]>(`SELECT ${COLUMNS} FROM releases WHERE project = ? ORDER BY created_at, rowid`, project).map((found) => this.row(found) as ReleaseRecord);
  }

  /** A milestone's release as the screens are given it, on the plan's milestone. */
  view(project: string, milestone: string): MilestoneRelease | null {
    const record = this.get(project, milestone);
    return record ? { state: record.state, version: record.version, notes: record.notes, runs: record.runs, notYet: record.notYet, found: record.found, safe: record.safe, already: record.already, output: record.output, releasedAt: record.releasedAt } : null;
  }

  set(record: ReleaseRecord, fields: Partial<Pick<ReleaseRecord, 'state' | 'version' | 'notes' | 'runs' | 'notYet' | 'output' | 'found' | 'safe' | 'already' | 'commit' | 'releasedAt'>>): ReleaseRecord {
    const next = { ...record, ...fields };
    const { core } = this.deps;
    core.run(
      'UPDATE releases SET state = ?, version = ?, notes = ?, runs = ?, not_yet = ?, output = ?, found = ?, safe = ?, already = ?, commit_id = ?, released_at = ?, updated_at = ? WHERE id = ?',
      next.state, next.version, next.notes, next.runs, next.notYet ? 1 : 0, next.output, next.found, next.safe === null ? null : next.safe ? 1 : 0, next.already, next.commit, next.releasedAt, core.clock.now(), record.id,
    );
    core.emit({ table: 'milestones', op: 'update', id: record.id });
    return this.get(record.project, record.milestone) as ReleaseRecord;
  }

  /**
   * Brings a project's releases in step with its roadmap: a milestone whose every slice is merged has its release
   * prepared (once; again when a slice was merged into it after it was released); one that has a slice still to
   * come has none waiting. A project with no recipe yet, or that is not released, has none. Safe to call at any time.
   */
  sync(project: string): Promise<void> {
    return this.inLine(project, async () => {
      const recipe = this.recipe(project)?.recipe;
      const milestones = (this.deps.roadmap(project) ?? []).filter((milestone) => milestone.key !== SIDE_REQUESTS.id);
      if (!recipe || recipe.kind === 'none') {
        // (no recipe now: a release left ready or failed on a milestone given a slice since still goes)
        this.deps.core.transaction(() => {
          for (const milestone of milestones.filter((one) => this.unmerged(project, one.key).length)) {
            this.dropWaiting(this.get(project, milestone.key));
          }
        });
        return;
      }
      const tags = this.deps.tagOf(project, milestones.map((milestone) => milestone.key));
      for (const milestone of milestones) {
        const slices = milestone.slices.map((specPath) => ({ specPath, merged: this.deps.slice(project, specPath) }));
        // (the one rule for "its last slice is merged", whichever way its slices were built: `milestoneAllMerged`)
        const complete = milestoneAllMerged(slices.map((slice) => (slice.merged ? 'merged' : 'planned')));
        const record = this.get(project, milestone.key);
        if (!complete) {
          // (a slice was added to it since: it is not ready as it stands)
          this.dropWaiting(record);
          continue;
        }
        const holds = milestone.slices;
        const fresh = holds.filter((specPath) => !record?.slices.includes(specPath));
        if (record?.state === 'ready' && !fresh.length) {
          await this.standing(project, record, recipe);
        }
        if (record && (record.state !== 'released' || !fresh.length) && (record.state !== 'ready' || !fresh.length)) {
          continue;
        }
        // (released before, and given more since: only what is new is in the next release's notes)
        const inIt = record?.state === 'released' ? fresh : holds;
        const notes = inIt.map((specPath) => this.deps.slice(project, specPath) as NoteSlice);
        const title = `${tags.get(milestone.key) ?? milestone.key} · ${milestone.title}`;
        const version = recipe.kind === 'tag' || recipe.kind === 'registry' ? await nextVersion(this.deps.git, project, notes.some((slice) => noteGroup(slice) === 'New')) : null;
        const made = { title, version, notes: releaseNotes(title, notes), runs: await runsLine(this.deps.git, project, recipe, version) };
        const { core } = this.deps;
        const now = core.clock.now();
        if (record) {
          core.run("UPDATE releases SET state = 'ready', title = ?, version = ?, notes = ?, runs = ?, not_yet = 0, slices_json = ?, output = NULL, found = NULL, safe = NULL, already = NULL, updated_at = ? WHERE id = ?", made.title, made.version, made.notes, made.runs, JSON.stringify(holds), now, record.id);
        } else {
          core.run("INSERT INTO releases (id, project, milestone, title, state, version, notes, runs, slices_json, created_at, updated_at) VALUES (?, ?, ?, ?, 'ready', ?, ?, ?, ?, ?, ?)", core.ids.next(), project, milestone.key, made.title, made.version, made.notes, made.runs, JSON.stringify(holds), now, now);
        }
        core.emit({ table: 'milestones', op: record ? 'update' : 'insert', id: record?.id ?? milestone.key });
        this.deps.log.info('release.ready', { milestone: milestone.key, slices: holds.length });
        // The owner trusts Relay to: released now, and said afterwards
        if (this.deps.byItself(project)) {
          void this.release(project, milestone.key, true).catch(() => undefined);
        }
      }
    });
  }

  /** The record with a version that still stands (`versionStands`); else one worked out again, saved with its runs line. */
  async standing(project: string, record: ReleaseRecord, saved: ReleaseRecipe): Promise<ReleaseRecord> {
    const { git } = this.deps;
    if ((saved.kind !== 'tag' && saved.kind !== 'registry') || (await versionStands(git, project, record.version, record.state === 'failed' && !!record.already))) {
      return record;
    }
    const version = await nextVersion(git, project, /^## New$/m.test(record.notes));
    return this.set(record, { version, runs: await runsLine(git, project, saved, version) });
  }

  /** Forgets a milestone's release when the milestone itself is removed. */
  forget(project: string, milestone: string): void {
    const record = this.get(project, milestone);
    if (!record) {
      return;
    }
    this.deps.core.run('DELETE FROM releases WHERE project = ? AND milestone = ?', project, milestone);
    this.deps.core.emit({ table: 'milestones', op: 'update', id: record.id });
    this.deps.log.info('release.forgotten', { milestone });
  }

  /** A release ready or failed on a milestone that is not complete as it stands: it no longer waits, and goes. */
  dropWaiting(record: ReleaseRecord | undefined): void {
    if (record?.state === 'ready' || record?.state === 'failed') {
      this.deps.core.run('DELETE FROM releases WHERE id = ?', record.id);
      this.deps.core.emit({ table: 'milestones', op: 'update', id: record.id });
    }
  }

  /** The slices of a milestone not merged, as the roadmap stands now: none when it may be released. */
  unmerged(project: string, milestone: string): string[] {
    const slices = (this.deps.roadmap(project) ?? []).find((one) => one.key === milestone)?.slices ?? [];
    return slices.length ? slices.filter((specPath) => !this.deps.slice(project, specPath)) : ['(none planned)'];
  }

  /**
   * At the engine's start: a release left `releasing` was cut off by Relay closing. Nothing is running it now, so it is
   * failed, with that reason; trying it again first looks for what it already did (`release`).
   */
  recover(): number {
    const { core } = this.deps;
    return core.transaction(() => {
      const cut = core.all<{ id: string }>("SELECT id FROM releases WHERE state = 'releasing'");
      for (const { id } of cut) {
        core.run("UPDATE releases SET state = 'failed', found = ?, safe = NULL, updated_at = ? WHERE id = ?", CLOSED_WHILE_RELEASING, core.clock.now(), id);
        core.emit({ table: 'milestones', op: 'update', id });
      }
      return cut.length;
    });
  }

  /** "Not yet": it stays ready, and is quiet. Its milestone's page still offers Release. */
  notYet(project: string, milestone: string): boolean {
    const record = this.get(project, milestone);
    if (!record || (record.state !== 'ready' && record.state !== 'failed')) {
      return false;
    }
    this.set(record, { notYet: true });
    return true;
  }

  /** Releases a milestone that is ready, or tries again one whose release failed (`releaseRun.ts`). Says why it could not be, or null. */
  release(project: string, milestone: string, byItself = false): Promise<string | null> {
    return releaseOf(this, project, milestone, byItself);
  }
}
