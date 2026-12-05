import { SIDE_REQUESTS } from '../../shared/contracts/slices';
import type { MilestoneRelease } from '../../shared/contracts/plan';
import type { CommandRunner } from '../commands/CommandRunner';
import { cleanOldImages } from './imageCleanup';
import { milestoneAllMerged } from '../core/sliceLog';
import type { GitRunner } from '../git/Git';
import type { RoadmapMilestone } from '../slices/Milestones';
import type { ProjectState } from '../store/ProjectState';
import type { LogFacts, RuntimeLog, StoreCore } from '../store/StoreCore';
import { releaseNotes, noteGroup, type NoteSlice } from './notes';
import { dryRun, findRecipe, nextVersion, placeOf, registryBuildCommand, registryPushCommand, remoteOf, runsLine, tagStands, versionStands, versionTags, type DryRun, type ReleaseRecipe, type SavedRecipe } from './recipe';

/** Why a release cut off by Relay closing is failed. */
export const CLOSED_WHILE_RELEASING = 'Relay was closed while it was releasing.';

export type ReleaseState = 'ready' | 'releasing' | 'released' | 'failed';

/** A milestone's release, as the store keeps it: one for each milestone, made when its last slice is merged. */
export interface ReleaseRecord {
  id: string;
  project: string;
  milestone: string;
  title: string;
  state: ReleaseState;
  /** The version it would be, or was: known ahead for a tagged release; for a command's, read once it has run. */
  version: string | null;
  notes: string;
  /** What the recipe will run, in one plain line. */
  runs: string;
  /** The owner said "Not yet": it stays ready, quietly, on the milestone's page. */
  notYet: boolean;
  /** The slices it holds (their plans' paths): a slice merged into the milestone after a release makes a new one ready. */
  slices: string[];
  /** A release that failed: the end of what it printed, what Lead found in plain words, whether it is safe to try again, and what was already done. */
  output: string | null;
  found: string | null;
  safe: boolean | null;
  already: string | null;
  commit: string | null;
  createdAt: number;
  updatedAt: number;
  releasedAt: number | null;
}

const COLUMNS = `id, project, milestone, title, state, version, notes, runs, not_yet AS notYet, slices_json AS slicesJson, output, found, safe, already, commit_id AS "commit",
  created_at AS createdAt, updated_at AS updatedAt, released_at AS releasedAt`;
const RECIPE_KEY = (project: string) => `release.recipe:${project}`;
/** How long a release's own command may run. */
const RELEASE_MS = 30 * 60_000;

export interface ReleasesDeps {
  core: StoreCore;
  state: ProjectState;
  git: GitRunner;
  /** Runs the release command in the project's folder, and gives back the end of what it printed. */
  commands: CommandRunner;
  log: RuntimeLog;
  /** The project's roadmap, as its files say it now. */
  roadmap(project: string): RoadmapMilestone[] | undefined;
  /** A milestone's short tag ("M5"). */
  tagOf(project: string, ids: string[]): Map<string, string>;
  /** A merged slice, as the notes need it; undefined while it is not merged. */
  slice(project: string, specPath: string): NoteSlice | undefined;
  /** The owner chose "Release by itself" for this project (off unless they did). */
  byItself(project: string): boolean;
  /** An agent (Lead) reads a failed release's output, in a chat of Relay's own that only looks: its reply. */
  ask?(project: string, text: string): Promise<string | undefined>;
  /** Told when Relay released by itself, or could not: said afterwards, as a note in the project's chat. */
  said?(project: string, id: string, text: string): void;
}

const firstLine = (text: string) => text.trim().split('\n')[0] ?? '';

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

  constructor(private readonly deps: ReleasesDeps) {}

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
  private inLine<T>(project: string, work: () => Promise<T>): Promise<T> {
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
    this.deps.state.set(RECIPE_KEY(project), { recipe, from, savedAt: this.deps.core.clock.now(), proved } satisfies SavedRecipe);
    this.deps.log.info('release.recipe_saved', { kind: recipe.kind, problems: proved.problems.length });
    if (recipe.kind === 'none') {
      this.deps.core.run("DELETE FROM releases WHERE project = ? AND state IN ('ready', 'failed')", project);
      this.deps.core.emit({ table: 'milestones', op: 'update', id: project });
    } else {
      // (what was prepared with another recipe says what the new one runs)
      this.deps.core.run("DELETE FROM releases WHERE project = ? AND state = 'ready'", project);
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

  private set(record: ReleaseRecord, fields: Partial<Pick<ReleaseRecord, 'state' | 'version' | 'notes' | 'runs' | 'notYet' | 'output' | 'found' | 'safe' | 'already' | 'commit' | 'releasedAt'>>): ReleaseRecord {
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
        for (const milestone of milestones.filter((one) => this.unmerged(project, one.key).length)) {
          this.dropWaiting(this.get(project, milestone.key));
        }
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
  private async standing(project: string, record: ReleaseRecord, saved: ReleaseRecipe): Promise<ReleaseRecord> {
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
  private dropWaiting(record: ReleaseRecord | undefined): void {
    if (record?.state === 'ready' || record?.state === 'failed') {
      this.deps.core.run('DELETE FROM releases WHERE id = ?', record.id);
      this.deps.core.emit({ table: 'milestones', op: 'update', id: record.id });
    }
  }

  /** The slices of a milestone not merged, as the roadmap stands now: none when it may be released. */
  private unmerged(project: string, milestone: string): string[] {
    const slices = (this.deps.roadmap(project) ?? []).find((one) => one.key === milestone)?.slices ?? [];
    return slices.length ? slices.filter((specPath) => !this.deps.slice(project, specPath)) : ['(none planned)'];
  }

  /**
   * At the engine's start: a release left `releasing` was cut off by Relay closing. Nothing is running it now, so it is
   * failed, with that reason; trying it again first looks for what it already did (`release`).
   */
  recover(): number {
    const { core } = this.deps;
    const cut = core.all<{ id: string }>("SELECT id FROM releases WHERE state = 'releasing'");
    for (const { id } of cut) {
      core.run("UPDATE releases SET state = 'failed', found = ?, safe = NULL, updated_at = ? WHERE id = ?", CLOSED_WHILE_RELEASING, core.clock.now(), id);
      core.emit({ table: 'milestones', op: 'update', id });
    }
    return cut.length;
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

  /**
   * Releases a milestone that is ready, or tries again one whose release failed: runs the project's recipe in its
   * folder, at what is merged. Before anything runs, what an earlier try already did is looked for (the tag here,
   * the tag on the remote): a tagged release does only what is left, and a command that already made its tag is not
   * run a second time. Says why it could not be, or null.
   */
  release(project: string, milestone: string, byItself = false): Promise<string | null> {
    return this.inLine(project, async () => {
      const saved = this.recipe(project)?.recipe;
      const before = this.get(project, milestone);
      if (!before || (before.state !== 'ready' && before.state !== 'failed')) {
        return 'This milestone is not ready to release.';
      }
      if (!saved || saved.kind === 'none') {
        return 'Relay does not know how this project is released.';
      }
      // (checked again here, from the roadmap as it is now: a slice added since it was prepared is not left out)
      const left = this.unmerged(project, milestone);
      if (left.length) {
        this.dropWaiting(before);
        return `Not every slice of this milestone is merged yet (${left.map((specPath) => specPath.split('/').pop()?.replace(/\.md$/, '') ?? specPath).join(', ')}). It can be released once they are.`;
      }
      const { git, log } = this.deps;
      const remote = await remoteOf(git, project);
      const place = remote ? await placeOf(git, project, remote) : undefined;
      const where = place === 'its remote' ? 'the remote' : place;
      let record = this.set(await this.standing(project, before, saved), { state: 'releasing', notYet: false });
      const failed = async (output: string, already: string | null, extra: LogFacts = {}): Promise<string | null> => {
        const looked = await this.diagnose(project, record, output, already);
        record = this.set(record, { state: 'failed', output: output.slice(-6000), already, ...looked });
        log.warn('release.failed', { milestone, safe: looked.safe, ...extra });
        if (byItself) {
          this.deps.said?.(project, `release-failed:${record.id}:${record.updatedAt}`, `Relay tried to release ${record.title} by itself, and it failed. ${looked.found ?? ''} It is under Needs you.`.replace(/\s+/g, ' '));
        }
        return null;
      };
      const released = async (version: string | null, already: string | null, extra: LogFacts = {}): Promise<string | null> => {
        // (what its tag names, when it has one: Relay may commit its own records to the project just after a release,
        // and then the head is no longer what was released)
        const tagged = version ? await git.run(project, ['rev-parse', '--short', `${version}^{commit}`]) : undefined;
        const commit = firstLine((tagged?.code === 0 ? tagged : await git.run(project, ['rev-parse', '--short', 'HEAD'])).stdout) || null;
        record = this.set(record, { state: 'released', version, releasedAt: this.deps.core.clock.now(), commit, output: null, found: null, safe: null, already });
        log.info('release.released', { milestone, byItself, ...extra });
        if (byItself) {
          this.deps.said?.(project, `released:${record.id}:${record.releasedAt}`, `Relay released ${record.title}${version ? ` as ${version}` : ''} by itself. ${record.runs}`);
        }
        return null;
      };
      if (saved.kind === 'tag') {
        const version = record.version as string;
        const stands = await tagStands(git, project, version, remote);
        if (stands.here && (stands.there || !remote)) {
          return released(version, `The tag ${version} was already ${remote ? `here and on ${where}` : 'made here'}: nothing was left to do.`);
        }
        const already = stands.here ? `The tag ${version} was already made here; only the push to ${where} was left.` : stands.there ? `The tag ${version} was already on ${where}.` : null;
        if (!stands.here) {
          const tagged = await git.run(project, ['tag', '-a', version, '-m', record.notes]);
          if (tagged.code !== 0) {
            return failed(`git tag ${version}\n${tagged.stderr}`, already);
          }
        }
        if (remote) {
          const branch = firstLine((await git.run(project, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout);
          const refs = branch && branch !== 'HEAD' ? [branch, `refs/tags/${version}`] : [`refs/tags/${version}`];
          for (const ref of refs) {
            const pushed = await git.run(project, ['push', remote, ref], { timeoutMs: 120_000 });
            if (pushed.code !== 0) {
              return failed(`git push ${remote} ${ref}\n${pushed.stderr}`, `The tag ${version} was made here. The push to ${where} did not happen.`);
            }
          }
        }
        return released(version, already);
      }
      if (saved.kind === 'registry') {
        const version = record.version as string;
        const releaseEnv = { RELAY_RELEASE_NOTES: record.notes, RELAY_RELEASE_TITLE: record.title, RELAY_RELEASE_VERSION: version };
        const now = () => this.deps.core.clock.now();
        const logPhase = (phase: 'build' | 'git' | 'push', ok: boolean, durationMs: number) => {
          const facts: LogFacts = { milestone, version, phase, ok, durationMs };
          if (ok) {
            log.info('release.phase', facts);
          } else {
            log.warn('release.phase', facts);
          }
        };

        // 1. Build Docker image FIRST (with --build-arg RELAY_VERSION) before creating or pushing any git tag,
        // so failed builds leave git untouched and retries after fix commits tag & publish the fixed tree.
        const releaseStart = now();
        const buildStart = releaseStart;
        const buildRan = await this.deps.commands.run({
          cwd: project,
          command: registryBuildCommand(saved, version, project),
          timeoutMs: RELEASE_MS,
          tailChars: 6000,
          env: releaseEnv,
        });
        const buildEnd = now();
        const buildMs = Math.max(0, buildEnd - buildStart);
        logPhase('build', buildRan.code === 0, buildMs);
        if (buildRan.code !== 0) {
          return failed(
            buildRan.timedOut ? `${buildRan.tail}\n(stopped after 30 minutes)` : buildRan.tail || `Docker build exited with code ${buildRan.code ?? 'none'}.`,
            null,
            { kind: 'registry', version, failedPhase: 'build', buildMs, gitMs: null, pushMs: null, totalMs: Math.max(0, buildEnd - releaseStart) },
          );
        }

        // 2. Tag and push git backup only after Docker build succeeds.
        const gitStart = buildEnd;
        const stands = await tagStands(git, project, version, remote);
        if (!stands.here) {
          const tagged = await git.run(project, ['tag', '-a', version, '-m', record.notes]);
          if (tagged.code !== 0) {
            const gitEnd = now();
            const gitMs = Math.max(0, gitEnd - gitStart);
            logPhase('git', false, gitMs);
            return failed(`git tag ${version}\n${tagged.stderr}`, `Built ${saved.registry}/${saved.image}:${version} locally, but creating git tag ${version} failed.`, { kind: 'registry', version, failedPhase: 'git', buildMs, gitMs, pushMs: null, totalMs: Math.max(0, gitEnd - releaseStart) });
          }
        }
        if (remote && !stands.there) {
          const branch = firstLine((await git.run(project, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout);
          const refs = branch && branch !== 'HEAD' ? [branch, `refs/tags/${version}`] : [`refs/tags/${version}`];
          for (const ref of refs) {
            const pushed = await git.run(project, ['push', remote, ref], { timeoutMs: 120_000 });
            if (pushed.code !== 0) {
              const gitEnd = now();
              const gitMs = Math.max(0, gitEnd - gitStart);
              logPhase('git', false, gitMs);
              return failed(`git push ${remote} ${ref}\n${pushed.stderr}`, `Built ${saved.registry}/${saved.image}:${version} locally and created tag ${version}. The push to ${where} did not happen.`, { kind: 'registry', version, failedPhase: 'git', buildMs, gitMs, pushMs: null, totalMs: Math.max(0, gitEnd - releaseStart) });
            }
          }
        }
        const gitEnd = now();
        const gitMs = Math.max(0, gitEnd - gitStart);
        logPhase('git', true, gitMs);

        // 3. Push the already-built versioned & :latest tags to the local registry.
        const pushRan = await this.deps.commands.run({ cwd: project, command: registryPushCommand(saved, version), timeoutMs: RELEASE_MS, tailChars: 6000, env: releaseEnv });
        const pushEnd = now(), pushMs = Math.max(0, pushEnd - gitEnd);
        logPhase('push', pushRan.code === 0, pushMs);
        const totalMs = Math.max(0, pushEnd - releaseStart);
        if (pushRan.code === 0) {
          await cleanOldImages(this.deps.commands, project, saved, log);
          return released(version, null, { kind: 'registry', version, buildMs, gitMs, pushMs, totalMs });
        }
        const already = `The git tag ${version} is ${remote ? `pushed to ${where}` : 'made here'}, and the image was built locally, but pushing ${saved.registry}/${saved.image}:${version} to the registry failed.`;
        record = this.set(record, { version });
        return failed(
          pushRan.timedOut ? `${pushRan.tail}\n(stopped after 30 minutes)` : pushRan.tail || `Docker push exited with code ${pushRan.code ?? 'none'}.`,
          already,
          { kind: 'registry', version, failedPhase: 'push', buildMs, gitMs, pushMs, totalMs },
        );
      }
      // A command of the project's own. One that already made its tag in an earlier try is not run a second time
      if (before.state === 'failed') {
        const half = await this.halfDone(project, before, remote, where);
        if (half) {
          record = this.set(record, { state: 'failed', already: half, safe: false });
          return `Part of this release already happened. ${half} Running it again could do it twice: ask Lead to finish it.`;
        }
      }
      const tagsBefore = new Set(await versionTags(git, project));
      const ran = await this.deps.commands.run({ cwd: project, command: saved.command, timeoutMs: RELEASE_MS, tailChars: 6000, env: { RELAY_RELEASE_NOTES: record.notes, RELAY_RELEASE_TITLE: record.title } });
      const made = (await versionTags(git, project)).filter((tag) => !tagsBefore.has(tag));
      if (ran.code === 0) {
        return released(made[0] ?? null, null);
      }
      let already: string | null = null;
      if (made.length) {
        const stands = await tagStands(git, project, made[0], remote);
        already = `The tag ${made[0]} was made here${stands.there ? `, and is on ${where}` : remote ? `, but is not on ${where}` : ''}.`;
        record = this.set(record, { version: made[0] });
      }
      return failed(ran.timedOut ? `${ran.tail}\n(stopped after 30 minutes)` : ran.tail || `The command ended with code ${ran.code ?? 'none'} and printed nothing.`, already);
    });
  }

  /** What a failed release of a command's already did, found again now: its tag here, and on the remote. Undefined when nothing of it stands. */
  private async halfDone(project: string, record: ReleaseRecord, remote: string | undefined, where: string | undefined): Promise<string | undefined> {
    if (!record.version) {
      return undefined;
    }
    const stands = await tagStands(this.deps.git, project, record.version, remote);
    if (!stands.here && !stands.there) {
      return undefined;
    }
    return `The tag ${record.version} is ${stands.here && stands.there ? `here and on ${where}` : stands.here ? `here${remote ? `, but not on ${where}` : ''}` : `on ${where}`}.`;
  }

  /**
   * A failed release is read by an agent before the owner is told: what went wrong, in plain words, and whether it
   * is safe to try again. With no agent to read it, that is said, and the output is what there is.
   */
  private async diagnose(project: string, record: ReleaseRecord, output: string, already: string | null): Promise<{ found: string; safe: boolean | null }> {
    const asked = await this.deps
      .ask?.(
        project,
        [
          `Releasing "${record.title}" of this project failed. ${record.runs}`,
          already ? `What Relay found was already done: ${already}` : '',
          'Do not change anything. Say, in two or three plain sentences a person who does not code can follow, what went wrong and what would put it right. Then end with exactly one line: "SAFE TO TRY AGAIN: yes" when running the same release again cannot publish anything twice or leave things half done, else "SAFE TO TRY AGAIN: no".',
          `The end of what it printed:\n\n${output.slice(-4000)}`,
        ]
          .filter(Boolean)
          .join('\n\n'),
      )
      .catch(() => undefined);
    const safe = /SAFE TO TRY AGAIN:\s*(yes|no)/i.exec(asked ?? '')?.[1]?.toLowerCase();
    const words = (asked ?? '').replace(/^.*SAFE TO TRY AGAIN:.*$/gim, '').replace(/\s+/g, ' ').trim();
    return words ? { found: words.slice(0, 700), safe: safe ? safe === 'yes' : null } : { found: `No agent could read what went wrong. The release ended with: ${firstLine(output.trim().split('\n').at(-1) ?? '').slice(0, 300) || 'nothing printed'}`, safe: null };
  }
}
