import * as fs from 'node:fs';
import * as path from 'node:path';
import { findSlice, withoutMilestone, withoutSliceLine } from '../roadmap/Roadmap';
import { ensureSideRequests, saveMilestoneFiles, saveSliceFiles } from '../roadmap/RoadmapEdit';
import { planFiles } from '../roadmap/PlanFiles';
import type { MilestoneInput, SliceInput } from '../runtime/orchestration/relayActions';
import { SIDE_REQUESTS } from '../shared/contracts/slices';
import { recordPath, recordsRoot } from '../runtime/records';
import type { PlanHost } from './planTypes';
import { planScopeLines, sliceScopeWarnings } from './sliceScope';

/** Editing the plan (a slice's history, delete, save, mark, retry, Request changes, Revert): the plan service's methods for it. */
export function editActs(host: PlanHost) {
  // What stops a slice or a milestone from being deleted now: one rule, asked by the delete itself and by Lead before
  // it puts up its card. Being worked on: its record, or a job of its still at work (one that failed while its chat
  // still works, or one just starting)
  const sliceBusy = (root: string, specPath: string) => ['building', 'checking', 'reviewing', 'awaiting', 'merging'].includes(host.runtime.sliceRecords.get(root, specPath)?.state ?? '') || host.runtime.activeSpecs().some((entry) => entry.specPath.replace(/\\/g, '/') === specPath);
  const deleteSliceProblem = (specPath: string): string | null => {
    const root = host.rootOf();
    if (!root || !findSlice(host.load(root).roadmap, specPath)) {
      return 'That slice is no longer in the roadmap.';
    }
    return sliceBusy(root, specPath) ? 'It is being worked on. Stop its chat first, then delete it.' : null;
  };
  const deleteMilestoneProblem = (id: string): string | null => {
    const root = host.rootOf();
    const milestone = root ? host.load(root).roadmap.milestones.find((candidate) => candidate.id === id) : undefined;
    if (!root || !milestone) {
      return 'That milestone is no longer in the roadmap.';
    }
    return milestone.slices.some((slice) => sliceBusy(root, slice.specPath)) ? 'One of its slices is being worked on. Stop its chat first, then delete the milestone.' : null;
  };
  return {
    /** A slice's timeline, with its plan as it is written (the engine's stepsOf; the plan is read here, where the plans are). */
    async steps(specPath: string) {
      const root = host.rootOf();
      if (!root) {
        return [];
      }
      const spec = findSlice(host.load(root).roadmap, specPath)?.slice.spec;
      const text = host.calls.spec(specPath);
      const answer = await host.runtime.request('slice.steps', { project: root, specPath, ...(text !== null ? { plan: { text, checks: spec?.acceptance.length ?? 0, items: (spec?.acceptance ?? []).map((item, index) => ({ n: index + 1, text: item.text, ...(item.kind ? { proof: item.kind } : {}) })) } } : {}) });
      return answer.ok ? answer.value : [];
    },
    /** Which slices and agents changed a file of the project, when and why, newest first. */
    async fileHistory(file: string) {
      const root = host.rootOf();
      const answer = root ? await host.runtime.request('file.history', { project: root, path: path.isAbsolute(file) ? path.relative(root, file).replace(/\\/g, '/') : file }) : undefined;
      return answer?.ok ? answer.value : [];
    },
    /** What happened to a slice and when, oldest first. */
    async history(specPath: string) {
      const root = host.rootOf();
      const answer = root ? await host.runtime.request('slice.history', { project: root, specPath }) : undefined;
      return answer?.ok ? answer.value : [];
    },
    /**
     * Deletes a slice the owner no longer wants: its line in its milestone's list and its plan file. Asked
     * once; refused while it is being built or merged. What was already merged stays in the project.
     */
    /** Why a slice cannot be deleted now (gone, or being worked on), or null: asked before the Delete button's dialog and before an agent's card alike. */
    deleteSliceProblem,
    async deleteSlice(specPath: string, /** Asked already (the owner's click on an agent's card, or Lead moving a slice it wrote that was never built): never asked in a dialog. */ asked = false): Promise<string | null> {
      const root = host.rootOf();
      const found = root ? findSlice(host.load(root).roadmap, specPath) : undefined;
      const problem = deleteSliceProblem(specPath);
      if (!root || !found || problem) {
        return problem ?? 'That slice is no longer in the roadmap.';
      }
      const state = host.runtime.sliceRecords.get(root, specPath)?.state;
      // (the app's dialog only for the owner's own Delete: an agent's ask is a card in its chat, `slice_remove`)
      const sure = asked || await host.env.confirm({ message: `Delete the slice "${found.slice.title}"?`, detail: `Its plan file and its line in ${found.milestone.title} are removed.${state === 'done' ? ' The work it merged stays in your project.' : ''}`, action: 'Delete' });
      if (!sure) {
        return null;
      }
      const touched = [specPath];
      try {
        // (the project's plan pages: its files, or Relay's store when its plan was moved there)
        const files = planFiles(root);
        if (found.milestone.roadmapPath) {
          const file = recordPath(root, found.milestone.roadmapPath);
          const without = withoutSliceLine(files.read(file), found.slice.specFile);
          if (without !== undefined) {
            files.write(file, without);
            touched.push(found.milestone.roadmapPath);
          }
        }
        files.remove(recordPath(root, specPath));
      } catch {
        return 'It could not be deleted: its files could not be changed.';
      }
      // (its record and queue entry go with it: a slice written later under the same name starts fresh)
      host.runtime.sliceRecords.forget(root, specPath);
      if (host.queue.includes(specPath)) {
        host.setQueue(host.queue.filter((queued) => queued !== specPath));
      }
      await host.runtime.worktrees?.keepRelay(root).catch(() => false);
      host.changed();
      return null;
    },
    /** Deletes a milestone the owner no longer wants: its entry in the roadmap, and its folder with every slice plan in it. */
    /** Why a milestone cannot be deleted now (gone, or one of its slices being worked on), or null: asked before the Delete button's dialog and before an agent's card alike. */
    deleteMilestoneProblem,
    async deleteMilestone(id: string, /** Asked already (the owner's click on an agent's card): never asked in a dialog. */ asked = false): Promise<string | null> {
      const root = host.rootOf();
      const milestone = root ? host.load(root).roadmap.milestones.find((candidate) => candidate.id === id) : undefined;
      const problem = deleteMilestoneProblem(id);
      if (!root || !milestone || problem) {
        return problem ?? 'That milestone is no longer in the roadmap.';
      }
      // (the app's dialog only for the owner's own Delete: an agent's ask is a card in its chat, `milestone_remove`)
      const sure = asked || await host.env.confirm({ message: `Delete the milestone "${milestone.title}"?`, detail: `Its entry in the roadmap and its ${milestone.slices.length} slice plan${milestone.slices.length === 1 ? '' : 's'} are removed. Work already merged stays in your project.`, action: 'Delete' });
      if (!sure) {
        return null;
      }
      const touched = ['.relay/roadmap.md'];
      try {
        const files = planFiles(root);
        const file = path.join(recordsRoot(root), 'roadmap.md');
        const without = withoutMilestone(files.read(file), id);
        if (without !== undefined) {
          files.write(file, without);
        }
        // (its own folder, and only when that is inside .relay/milestones)
        const folder = milestone.roadmapPath ? path.posix.dirname(milestone.roadmapPath) : `.relay/milestones/${id}`;
        if (/^\.relay\/milestones\/[^/]+$/.test(folder)) {
          files.removeFolder(recordPath(root, folder));
          touched.push(folder);
        }
      } catch {
        return 'It could not be deleted: its files could not be changed.';
      }
      // (its record, release row and its slices' records/queue entries go with it: made again later under the same names, they start fresh)
      const removedPaths = new Set(milestone.slices.map((slice) => slice.specPath));
      for (const slice of milestone.slices) {
        host.runtime.sliceRecords.forget(root, slice.specPath);
      }
      if (host.queue.some((queued) => removedPaths.has(queued))) {
        host.setQueue(host.queue.filter((queued) => !removedPaths.has(queued)));
      }
      host.runtime.milestones.forget(root, id);
      host.runtime.releases.forget(root, id);
      await host.runtime.worktrees?.keepRelay(root).catch(() => false);
      host.changed();
      return null;
    },
    /** Adds a milestone to the roadmap, or changes one, for an agent's tool (see RoadmapEdit): saved, committed, and on the screens at once. */
    async saveMilestone(input: MilestoneInput, _by: string): Promise<{ problem: string | null; id?: string; added?: boolean }> {
      const root = host.rootOf();
      if (!root) {
        return { problem: 'Open a project folder first.' };
      }
      // (on the new core a sliced milestone is finished when its release is out, never by hand; empty pre-existing milestones may be imported as shipped)
      if (input.status === 'shipped' && host.runtime.newCore.on(root)) {
        const existing = input.id ? host.load(root).roadmap.milestones.find((candidate) => candidate.id === input.id) : undefined;
        if (existing && existing.slices.length > 0) {
          return { problem: 'a milestone is shipped when its release is out, and Relay marks it so. Leave its status out, or say active, scoped or horizon' };
        }
      }
      const saved = saveMilestoneFiles(root, input);
      if ('problem' in saved) {
        return { problem: saved.problem };
      }
      await host.runtime.worktrees?.keepRelay(root).catch(() => false);
      host.changed();
      return { problem: null, id: saved.id, added: saved.added };
    },
    /**
     * Adds a slice to a milestone, or changes one, for an agent's tool. A plan is not changed under a slice that
     * is being worked on, nor on one that is done.
     */
    async saveSlice(input: SliceInput, _by: string): Promise<{ problem: string | null; specPath?: string; added?: boolean; warnings?: string[] }> {
      const root = host.rootOf();
      if (!root) {
        return { problem: 'Open a project folder first.' };
      }
      // (Side Requests, by its id or its name, is made the first time a slice goes in it)
      if (/^side[\s_-]?requests$/i.test(input.milestone.trim())) {
        const made = ensureSideRequests(root);
        if ('problem' in made) {
          return { problem: made.problem };
        }
        input = { ...input, milestone: SIDE_REQUESTS.id };
      }
      // (whether a slice's plan may change: for a slice of the pipeline's, the pipeline says, from its event list. It is
      // Planned, held, stopped, or Lead is asked to re-plan it: then the new plan is what it is built from next)
      const saved = saveSliceFiles(root, host.load(root).roadmap, input, (specPath) => {
        const record = host.runtime.sliceRecords.get(root, specPath);
        if (record && host.runtime.pipeline.owns(record.id)) {
          return host.runtime.pipeline.planMayChange(record.id) ? undefined : record.state === 'done' ? 'done' : 'building';
        }
        return record?.state;
      });
      if ('problem' in saved) {
        return { problem: saved.problem };
      }
      await host.runtime.worktrees?.keepRelay(root).catch(() => false);
      host.changed();
      // (what is worth fixing before it is built, from its plan and lanes as saved: said, never refused)
      let warnings: string[] = [];
      if (input.plan !== undefined || input.lanes !== undefined) {
        const slice = findSlice(host.load(root).roadmap, saved.specPath)?.slice;
        const lines = input.plan !== undefined ? planScopeLines(input.plan) : [...(slice?.spec?.acceptance ?? []).map((item) => item.text), ...(slice?.spec?.tasks ?? []).map((task) => task.text)];
        warnings = sliceScopeWarnings(lines, slice?.lanes.length ? slice.lanes : (input.lanes ?? slice?.spec?.lanes ?? []));
      }
      return { problem: null, specPath: saved.specPath, added: saved.added, ...(warnings.length ? { warnings } : {}) };
    },
    /**
     * Work an older version left in a plain chat's job copy becomes a slice in Side Requests, saved as an agent's
     * slice_save saves one (B.5; which copies, and once each, is Runtime.bringInJobCopies). Run at each start.
     */
    bringInJobCopies(): Promise<number> {
      const real = (folder: string) => {
        try {
          return fs.realpathSync(folder);
        } catch {
          return path.resolve(folder);
        }
      };
      return host.runtime.bringInJobCopies(async (repoRoot, slice) => {
        const root = host.rootOf();
        // (a copy of another folder's is not this project's to plan)
        if (!root || real(repoRoot) !== real(root)) {
          return { problem: `it is a copy of ${repoRoot}, not of this project` };
        }
        const saved = await host.calls.saveSlice({ milestone: SIDE_REQUESTS.id, title: slice.title, plan: slice.plan }, 'Relay');
        return saved.problem || !saved.specPath ? { problem: saved.problem ?? 'it was not saved' } : { specPath: saved.specPath };
      });
    },
    /**
     * A slice marked done or not done by hand, for an agent's tool, with who says so and why. One that was never
     * built has no record: its tick in its milestone's list is what says it is done.
     */
    async mark(specPath: string, as: 'done' | 'not_done', reason: string, by: string): Promise<{ problem: string | null; did?: 'put_back' }> {
      const root = host.rootOf();
      const found = root ? findSlice(host.load(root).roadmap, specPath) : undefined;
      if (!root || !found) {
        return { problem: `${specPath} is not a slice of this project's roadmap.` };
      }
      // On the new core a slice is done only when Relay merges it, and its state is its event list's: a mark by hand
      // would say what did not happen. "Not done" of one being built is a real move, back to Planned; nothing else is
      if (host.runtime.newCore.on(root)) {
        const record = host.runtime.sliceRecords.get(root, found.slice.specPath);
        if (as === 'done') {
          return { problem: 'a slice is done when Relay merges it, and only then. To have it built, use slice_build or try_again' };
        }
        if (record?.runId && host.runtime.pipeline.owns(record.id)) {
          const problem = await host.calls.putBack(found.slice.specPath, by);
          return problem ? { problem } : { problem: null, did: 'put_back' };
        }
        if (!record?.runId && !found.slice.checked) {
          return { problem: 'it is not being built: it is Planned already' };
        }
      }
      if (!host.runtime.sliceRecords.get(root, found.slice.specPath)?.runId) {
        if (found.slice.checked === (as === 'done')) {
          return { problem: `it is already ${as === 'done' ? 'done' : 'not done'}` };
        }
        return { problem: host.calls.tick(found.slice.specPath, as === 'done') };
      }
      const problem = host.runtime.sliceRecords.mark(root, found.slice.specPath, { as: as === 'done' ? 'done' : 'failed', reason, by });
      host.changed();
      return { problem };
    },
    /** Retry of a failed slice: its approved work is merged again; anything else is built again. */
    async retry(specPath: string, before?: () => void): Promise<string | null> {
      const root = host.rootOf();
      if (!root) {
        return 'Open a project folder first.';
      }
      if (host.runtime.sliceRecords.get(root, specPath)?.state !== 'failed') {
        return 'This slice has not failed, so there is nothing to retry.';
      }
      before?.();
      const tried = await host.runtime.request('slice.retry', { project: root, specPath });
      if (!tried.ok || !tried.value.did) {
        return 'This slice has not failed, so there is nothing to retry.';
      }
      host.changed();
      if (tried.value.did !== 'build') {
        return null;
      }
      // (built again from its plan as it stands now)
      return (await host.calls.build(specPath)).problem;
    },
    /**
     * Request changes on a done slice (stage 5, Part E; the mock-up's screen C): a new slice "Changes to <title>" in
     * the same milestone, with the owner's words as its brief and `follows:` the slice it changes, agreed by the
     * asking and built at once, as a chat request is. Nothing goes to an agent before the owner has said what they want.
     */
    async changeDone(specPath: string, text: string): Promise<{ problem: string | null; specPath: string | null }> {
      const root = host.rootOf();
      const found = root ? findSlice(host.load(root).roadmap, specPath) : undefined;
      const words = text.replace(/\s+/g, ' ').trim();
      if (!root || !found) {
        return { problem: `${specPath} is not a slice of this project's roadmap.`, specPath: null };
      }
      if (host.runtime.sliceRecords.get(root, specPath)?.state !== 'done') {
        return { problem: 'Only a done slice can have changes requested this way.', specPath: null };
      }
      if (!words) {
        return { problem: 'Say what should change first.', specPath: null };
      }
      const { title } = found.slice;
      const asked = `${words.charAt(0).toUpperCase()}${words.slice(1)}${/[.!?]$/.test(words) ? '' : '.'}`;
      const plan = [
        '## Outcome',
        '',
        asked,
        '',
        `This changes "${title}" (${found.slice.specPath}), which is in the project: everything else it does stays as it is.`,
        '',
        '## Acceptance',
        '',
        `- [ ] ${asked.replace(/[()]/g, '')} (id: asked)`,
        "- [ ] The project's tests pass (proof: tests | id: suite-green)",
        '',
        '## Tasks',
        '',
        `- [ ] Read the plan of "${title}" and the code it added`,
        '- [ ] Make the change asked for, and nothing else',
      ].join('\n');
      return host.calls.buildNow(root, { milestone: found.milestone.id, title: `Changes to ${title}`, lanes: found.slice.lanes, plan, meta: { follows: found.slice.specPath } });
    },
    /**
     * Revert a done slice (stage 5, Part E; the mock-up's screen D): a new slice "Revert <title>" in the same milestone,
     * its one check that the project's tests pass. Its copy has the commit Relay recorded when adding the slice
     * reverted in it before its builder starts (`Runtime.revertIfAsked`); a clash is settled by its builder. It is
     * tested and added like any slice: history is never rewritten. With `restore`, the backup of the owner's data
     * from just before the slice was added is put back once the revert is in.
     */
    async revertDone(specPath: string, restore: boolean): Promise<{ problem: string | null; specPath: string | null }> {
      const root = host.rootOf();
      const found = root ? findSlice(host.load(root).roadmap, specPath) : undefined;
      if (!root || !found) {
        return { problem: `${specPath} is not a slice of this project's roadmap.`, specPath: null };
      }
      const record = host.runtime.sliceRecords.get(root, specPath);
      if (record?.state !== 'done') {
        return { problem: 'Only a done slice can be reverted.', specPath: null };
      }
      if (!record.mergeCommit) {
        return { problem: 'Relay has no record of the commit that added it, so it cannot revert it. Ask Lead for a slice that undoes it.', specPath: null };
      }
      if (host.load(root).roadmap.milestones.some((milestone) => milestone.slices.some((slice) => slice.spec?.reverts === specPath))) {
        return { problem: 'It is already being reverted.', specPath: null };
      }
      const backup = restore ? host.runtime.delivered(root, specPath, { met: 0, total: 0 }, host.runtime.product.view(root))?.restore : undefined;
      if (restore && !backup) {
        return { problem: 'The backup of your data from before this slice is not there any more, so nothing was reverted.', specPath: null };
      }
      const { title } = found.slice;
      const plan = [
        '## Outcome',
        '',
        `What "${title}" added is taken back out of the project; nothing else changes.`,
        '',
        '## Acceptance',
        '',
        "- [ ] The project's tests pass (proof: tests | id: suite-green)",
        '',
        '## Tasks',
        '',
        `- [ ] Relay reverts the commit that added it (\`${record.mergeCommit}\`) in this slice's copy before you start: settle any clash git left there, keeping the revert, and change nothing else`,
      ].join('\n');
      return host.calls.buildNow(root, { milestone: found.milestone.id, title: `Revert ${title}`, lanes: found.slice.lanes, plan, meta: { reverts: specPath, ...(backup ? { 'restore-data': backup.id } : {}) } });
    },
  };
}
