import type { Recipe } from '../../shared/contracts/core';
import { unstageRelay } from './folder';
import { forgetMerge, mergeCopyPath, mergeSlice, type MergeInput, type MergeResult } from './merge';
import { recipeFromManifests, recipeInputs } from './recipe';
import { real, type NewCoreHost } from './newCoreTypes';

// ---- Merging: a slice's branch into the project, and what is kept of it ---------------------------

/** The merged results of a project whose tests passed in this run of Relay (`MergeInput.passed`): the last few are enough. */
export function passedFor(core: NewCoreHost, project: string): { has(tree: string): boolean; add(tree: string): void } {
  const trees = core.testedTrees.get(project) ?? new Set<string>();
  core.testedTrees.set(project, trees);
  return {
    has: (tree) => trees.has(tree),
    add: (tree) => {
      if (trees.size >= 20) {
        trees.clear();
      }
      trees.add(tree);
    },
  };
}

/** Merges a slice's branch into the project (see `mergeSlice`): the merge copy is given what the recipe says a copy needs. */
export async function merge(core: NewCoreHost, input: { project: string; branch: string; message: string; runId?: string | null } & Pick<MergeInput, 'test' | 'beforeMove' | 'at' | 'preTested'>): Promise<MergeResult> {
  const project = real(input.project);
  const main = await core.mainOf(project);
  if (!main || !core.deps.home) {
    return { state: 'blocked', text: 'The project has no main branch Relay can find.' };
  }
  const result = await mergeSlice({
    git: core.deps.git,
    project,
    main,
    branch: input.branch,
    message: input.message,
    home: core.deps.home,
    keepCopy: true,
    furnish: async (copy) => {
      const failed = await core.prepare(project, copy);
      if (failed) {
        // (the recipe no longer works in a fresh copy: the baseline is run again, and says so)
        void core.runBaseline(project).catch(() => undefined);
        return `Relay could not get its merge copy ready to run the tests. ${failed.missing} The slice's work is kept; it is merged once the project installs again.`;
      }
      return undefined;
    },
    test: input.test,
    passed: passedFor(core, project),
    preTested: input.preTested,
    beforeMove: input.beforeMove,
    at: input.at,
    note: (note) => core.note(project, note, input.runId),
  });
  core.deps.log.info('core.merge', { project, state: result.state, runId: input.runId ?? '' });
  // (the merge copy is kept from one merge to the next: what the tests on the merged result left running in its
  // own containers is not. tiktok, 2026-11-30: its test database stayed up after every merge)
  await core.containersDown(mergeCopyPath(core.deps.home, project), project).catch(() => undefined);
  if (result.state === 'merged') {
    // What it merged may have changed what the recipe is worked out from (a lockfile, a manifest). When the recipe's
    // commands are the same, the tests that just passed on the merged result, installed for the new key, are the
    // proof for main as it now is: the baseline's record is moved on, and nothing is run again. Otherwise it is run
    if (!input.test || !(await adoptMerge(core, project, result.commit))) {
      void core.baselineIfDue(project).catch(() => undefined);
    }
    // (main moved: the spare copy is brought up to it, ready for the next build)
    core.spare(project);
  }
  return result;
}

/** Its job's record says it is merged: nothing more is kept of the merge in the project's git. */
export function forget(core: NewCoreHost, project: string, branch: string): Promise<void> {
  return forgetMerge(core.deps.git, real(project), branch);
}

/** Relay's own leftovers in a project's index (see `unstageRelay`), looked for at every start and taken out. */
export async function unstageLeftovers(core: NewCoreHost, project: string): Promise<number> {
  const gone = await unstageRelay(core.deps.git, project).catch(() => 0);
  if (gone) {
    core.note(real(project), { kind: 'leftovers_unstaged', text: `Took ${gone} leftover ${gone === 1 ? 'entry' : 'entries'} of Relay's own (.relay/) out of the project's index`, detail: null, ref: null });
  }
  return gone;
}

/**
 * Files another tool wrote in the project's `.relay/` that Relay's records did not hold were moved into the records
 * (`removeLeftoverRecords`) and the folder removed: said afterwards, as what Relay did in the folder.
 */
export function keptFromProject(core: NewCoreHost, project: string, files: string[]): void {
  if (files.length) {
    core.note(real(project), { kind: 'relay_folder_kept', text: `${files.length}`, detail: files.join('\n'), ref: null });
  }
}

/**
 * A merge changed what the recipe is worked out from, and its own tests passed on the merged result, installed for
 * the new key. When the project's files still give the same commands, that run is the proof for main as it is now:
 * the baseline's record is moved on to this commit, and nothing is installed or tested a second time (no slice
 * waits on a baseline whose answer is already known). False when the commands changed: the baseline is then run.
 */
export async function adoptMerge(core: NewCoreHost, project: string, commit: string): Promise<boolean> {
  const baseline = core.baselineOf(project);
  // (whatever the state before: a merge whose own tests passed is the passing baseline, the fix of a failed one too)
  if (!baseline?.recipe || core.running.has(project)) {
    return false;
  }
  const now = await recipeFromManifests(core.deps.git, project).catch(() => undefined);
  const same = (a: Recipe, b: Recipe) => a.test === b.test && a.install.join('\n') === b.install.join('\n');
  if (!now || (baseline.recipe.source === 'manifests' && !same(now, baseline.recipe))) {
    return false;
  }
  const store = core.deps.core;
  store.transaction(() => {
    store.run(
      `UPDATE baselines SET state = 'passed', missing_json = CASE WHEN state = 'passed' THEN missing_json ELSE '[]' END, tail = CASE WHEN state = 'passed' THEN tail ELSE NULL END, inputs = ?, commit_sha = ?, at = ? WHERE project = ?`,
      recipeInputs(project),
      commit.slice(0, 7),
      store.clock.now(),
      project,
    );
    store.emit({ table: 'baselines', op: 'update', id: project });
  });
  core.deps.log.info('baseline.adopted', { project, commit: commit.slice(0, 7) });
  return true;
}
