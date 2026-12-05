import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import type { RelayActions } from '../runtime/orchestration/relayActions';
import { loadWorkspaceRoadmap } from '../roadmap/Roadmap';
import type { PutCard } from './leadCards';
import { names, refused, said, type LeadShared } from './leadTypes';

/** Lead's tools for the roadmap and the project menu: settling a failure, removing, moving and running a command. */
export function planActions({ runtime, plan, rootOf, parts, tell, project }: LeadShared, card: PutCard): Pick<RelayActions, 'settleFailure' | 'removeProject' | 'removeSlice' | 'removeMilestone' | 'moveSlice' | 'runCommand'> {
  return {
    async settleFailure(who, input) {
      const what = input.action === 'switch' ? `switch ${project()} back to the branch it is built on, and try again` : `let Relay run the project's tests, and try again`;
      const target = input.slice ?? input.milestone ?? '';
      if (!target) {
        return refused('say which slice or milestone');
      }
      const found = input.slice ? plan.get().milestones.flatMap((one) => one.slices).find((slice) => slice.specPath === input.slice || slice.specFile === input.slice) : undefined;
      if (input.slice && !found) {
        return refused(`${input.slice} is not a slice of this project's roadmap`);
      }
      return card(who, { steps: [{ do: 'settle', specPath: found?.specPath, milestoneId: input.milestone, action: input.action }], what, did: input.action === 'switch' ? `${project()} is back on its branch, and it is being tried again` : 'The tests may run, and it is being tried again', yes: input.action === 'switch' ? 'Switch back' : 'Allow them', no: 'Not now' }, `${what.charAt(0).toUpperCase()}${what.slice(1)}?`);
    },
    async removeProject(who, input) {
      const root = rootOf();
      if (!root || !parts?.host) {
        return refused('this project cannot be removed from a chat here');
      }
      const name = nodePath.basename(root);
      const work = { later: 'its unfinished work kept for later', merge: 'its unfinished work merged first', discard: 'its unfinished work thrown away' }[input.work];
      const data = input.data === 'delete' ? "Relay's data for it permanently deleted (its chats, roadmap, records and backups cannot be got back)" : 'its chats, roadmap and records kept';
      const what = `remove ${name} from Relay (${work}; ${data}; its folder is not touched)`;
      return card(who, { steps: [{ do: 'project_remove', work: input.work, data: input.data, name }], what, did: `${name} is removed from Relay`, yes: input.data === 'delete' ? 'Remove and delete data' : 'Remove it', no: 'Keep it' }, `Remove ${name} from Relay? ${work.charAt(0).toUpperCase()}${work.slice(1)}; ${data}. Its folder is not touched.`);
    },

    // ---- The roadmap: deleting is the owner's click on a card (never a window's dialog: with no window open it was
    // cancelled at once, and Lead was told the owner refused; with one open and nobody at it, Lead's reply waited on it)
    async removeSlice(who, input) {
      const want = input.slice.replace(/\\/g, '/').replace(/^\.\//, '');
      const milestone = plan.get().milestones.find((one) => one.slices.some((slice) => slice.specPath === want || slice.specFile === want));
      const slice = milestone?.slices.find((one) => one.specPath === want) ?? milestone?.slices.find((one) => one.specFile === want);
      if (!milestone || !slice) {
        return refused(`${input.slice} is not a slice of this project's roadmap. Read roadmap_status for the slices there are.`);
      }
      const problem = plan.deleteSliceProblem(slice.specPath);
      if (problem) {
        return refused(problem);
      }
      const merged = runtime.sliceRecords.get(rootOf() ?? '', slice.specPath)?.state === 'done';
      return card(who, { steps: [{ do: 'slice_delete', specPath: slice.specPath }], what: `delete the slice "${slice.title}" from ${project()}`, did: `The slice "${slice.title}" is deleted${merged ? ' (the work it merged stays in the project)' : ''}`, yes: 'Delete', no: 'Keep' }, `Delete the slice "${slice.title}"? Its plan file and its line in ${milestone.title} are removed.${merged ? ' The work it merged stays in your project.' : ''}`);
    },
    async removeMilestone(who, input) {
      const milestones = plan.get().milestones;
      const milestone = milestones.find((one) => one.id === input.id);
      if (!milestone) {
        return refused(`there is no milestone "${input.id}". Milestones: ${names(milestones.map((one) => one.id)) || 'none'}`);
      }
      const problem = plan.deleteMilestoneProblem(milestone.id);
      if (problem) {
        return refused(problem);
      }
      const count = `${milestone.slices.length} slice plan${milestone.slices.length === 1 ? '' : 's'}`;
      return card(who, { steps: [{ do: 'milestone_delete', id: milestone.id }], what: `delete the milestone "${milestone.title}" from ${project()}`, did: `The milestone "${milestone.title}" is deleted (work already merged stays in the project)`, yes: 'Delete', no: 'Keep' }, `Delete the milestone "${milestone.title}"? Its entry in the roadmap and its ${count} are removed. Work already merged stays in your project.`);
    },
    async moveSlice(who, input) {
      const root = rootOf();
      const milestones = plan.get().milestones;
      const from = milestones.find((one) => one.slices.some((slice) => slice.specPath === input.slice || slice.specFile === input.slice));
      const slice = from?.slices.find((one) => one.specPath === input.slice || one.specFile === input.slice);
      if (!root || !from || !slice) {
        return refused(`${input.slice} is not a slice of this project's roadmap. Read roadmap_status for the slices there are.`);
      }
      const to = milestones.find((one) => one.id === input.to);
      if (!to && !/^side[\s_-]?requests$/i.test(input.to)) {
        return refused(`there is no milestone "${input.to}". Milestones: ${names(milestones.map((one) => one.id))}`);
      }
      if (to?.id === from.id) {
        return refused(`it is in ${from.id} already: change its place with slice_save (after)`);
      }
      if (runtime.sliceRecords.get(root, slice.specPath)) {
        return refused('it has been built, so moving it would lose its history: add a new slice in the other milestone that follows it instead');
      }
      const spec = plan.spec(slice.specPath) ?? '';
      const body = spec.replace(/^﻿?---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n/, '').trim();
      const lanes = loadWorkspaceRoadmap(root).milestones.flatMap((one) => one.slices).find((one) => one.specPath === slice.specPath)?.lanes ?? [];
      const saved = await plan.saveSlice({ milestone: to?.id ?? input.to, title: slice.title, plan: body, lanes, ...(input.after ? { after: input.after } : {}) }, `${who.agent}, in the chat "${who.chat}"`);
      if (saved.problem || !saved.specPath) {
        return refused(saved.problem ?? 'it could not be added to the other milestone');
      }
      const gone = await plan.deleteSlice(slice.specPath, true);
      if (gone) {
        return refused(`it is in ${to?.id ?? input.to} now, but the old one could not be taken out of ${from.id}: ${gone}`);
      }
      return said(`${tell(who.sessionId, { kind: 'slice_moved', title: slice.title, to: to ? to.title : 'Side Requests' })} It is ${saved.specPath} now; slices of ${from.id} that needed it first no longer wait for it.`);
    },

    async runCommand(who, input) {
      const command = input.command.trim();
      const summary = input.summary.trim();
      if (!command) {
        return refused('give the command to run');
      }
      if (!summary) {
        return refused('give a plain-English summary of what this command does');
      }
      const root = rootOf();
      const cwd = input.cwd?.trim() ? nodePath.resolve(root ?? process.cwd(), input.cwd.trim()) : root;
      if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
        return refused(`the folder ${input.cwd?.trim() || '(none)'} does not exist`);
      }
      const cleanSummary = summary.replace(/[.!\s]+$/, '');
      const differentFolder = !!input.cwd?.trim() && (!root || nodePath.resolve(cwd) !== nodePath.resolve(root));
      const inFolder = differentFolder ? `\nFolder: ${cwd}` : '';
      return card(
        who,
        {
          steps: [{ do: 'command', command, ...(input.cwd?.trim() ? { cwd } : {}) }],
          what: `run \`${command}\``,
          did: `Ran \`${command}\``,
          yes: 'Run it',
          no: "Don't run",
        },
        `${cleanSummary}?\n\n\`${command}\`${inFolder}`,
      );
    },
  };
}
