import * as vscode from 'vscode';
import * as nodePath from 'node:path';

import { openChatAndSend } from '../chat/OpenChatAndSend';
import { getAgentDefinitions } from '../config/AgentConfig';
import { logError } from '../utils/Logger';
import { traceEvent } from '../trace/Trace';
import { signOffSpecFile, specNeedsSignoff } from '../workflows/SpecSignoff';
import { listRunReceipts } from './Receipts';
import { findSlice, formatRoadmapStatus, gitIsAncestorOfMain, loadWorkspaceRoadmap, tickSliceChecklistItem, type WorkspaceRoadmap } from './Roadmap';

/** What the roadmap commands need from the chats (set once Relay chats exist). */
export interface RoadmapChats {
  bindSpecToNextChat(spec: string): void;
  activeSpecs(): Set<string>;
}

/** A milestone id safe to put in a prompt and a folder name. */
export function isMilestoneId(id: unknown): id is string {
  return typeof id === 'string' && id.length <= 64 && /^[a-zA-Z0-9._-]+$/.test(id) && id !== '.' && id !== '..';
}

const wsRoot = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

/** The open project's roadmap with derived statuses (receipts, running chats, commits on main). */
export function workspaceRoadmap(chats?: RoadmapChats): { roadmap: WorkspaceRoadmap; receipts: ReturnType<typeof listRunReceipts> } | undefined {
  const root = wsRoot();
  if (!root) { return undefined; }
  const receipts = listRunReceipts(root);
  return { roadmap: loadWorkspaceRoadmap(root, { receipts, activeSpecs: chats?.activeSpecs(), isAncestorOfMain: gitIsAncestorOfMain(root) }), receipts };
}

/** The `roadmap_status` text for the open project. */
export function roadmapStatusText(chats?: RoadmapChats): string {
  const found = workspaceRoadmap(chats);
  return found ? formatRoadmapStatus(found.roadmap, found.receipts) : 'No project folder is open.';
}

/** The lead agent for roadmap work: `Lead` when there is one, else the default agent. */
function leadAgent(): string | undefined {
  const defs = [...getAgentDefinitions().values()];
  return defs.find(d => d.name === 'Lead')?.name ?? defs.find(d => d.isDefault)?.name ?? defs[0]?.name;
}

/**
 * Relay: Run Slice, Relay: Plan Milestone, and the Mark slice done link of a run receipt.
 * A slice is ticked only from that link (the user's yes), never at the end of a run.
 */
export function registerRoadmapCommands(context: vscode.ExtensionContext, chats: () => RoadmapChats | undefined): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('relay.roadmap.runSlice', async (specRelPath?: string) => {
      try {
        const found = workspaceRoadmap(chats());
        if (!found) { void vscode.window.showWarningMessage('Relay: open a project folder first.'); return; }
        let spec = typeof specRelPath === 'string' ? specRelPath.replace(/\\/g, '/') : undefined;
        if (!spec) {
          const ready = found.roadmap.milestones.flatMap(m => m.slices.filter(s => s.unblocked && s.status !== 'verified' && s.status !== 'shipped' && s.status !== 'building').map(s => ({ m, s })));
          if (!ready.length) { void vscode.window.showInformationMessage('Relay: no slice can start now (each is done, running, or waiting on another).'); return; }
          const picked = await vscode.window.showQuickPick(ready.map(({ m, s }) => ({ label: s.title, description: `${m.id} · ${s.status}`, detail: s.specPath, spec: s.specPath })),
            { title: 'Relay: run a slice', placeHolder: 'Slices that can start now' });
          if (!picked) { return; }
          spec = picked.spec;
        }
        const hit = findSlice(found.roadmap, spec);
        if (!hit) { void vscode.window.showWarningMessage(`Relay: ${spec} is not a slice in any milestone roadmap.`); return; }
        const { slice } = hit;
        if (!slice.unblocked) {
          const go = await vscode.window.showWarningMessage(`Relay: ${slice.title} depends on ${slice.depends.join(', ')}, not all verified yet.`, 'Run anyway');
          if (go !== 'Run anyway') { return; }
        }
        // A spec never signed off, or changed since: the user decides before anything is built
        if (specNeedsSignoff(slice.status)) {
          const root = wsRoot()!;
          const signBuild = 'Sign off & build';
          const rival = 'Run rival sign-off first';
          const pick = await vscode.window.showWarningMessage(
            `Relay: the spec of ${slice.title} ${slice.status === 'drifted' ? 'changed since it was signed off' : 'is not signed off yet'}. Build from it as it is, or have Architect and the critics review it first?`,
            { modal: true, detail: slice.specPath }, signBuild, rival); // (a modal adds its own Cancel)
          if (pick === signBuild) {
            const signed = signOffSpecFile(root, slice.specPath);
            if (typeof signed === 'string') {
              void vscode.window.showWarningMessage(`Relay: could not sign off the spec: ${signed}`);
              return;
            }
            traceEvent('spec.signoff', { decision: 'approved', spec: slice.specPath, by: 'user', was: slice.status });
          } else if (pick === rival) {
            traceEvent('spec.signoff', { decision: 'rival-requested', spec: slice.specPath, was: slice.status });
            await openChatAndSend(leadAgent(), [
              `Have the spec \`${slice.specPath}\` (${slice.title}) signed off with the signoff_spec tool (spec: \`${slice.specPath}\`).`,
              'Do not build it: once it is signed off, the user runs the slice.',
            ].join(' '));
            return;
          } else {
            traceEvent('spec.signoff', { decision: 'cancelled', spec: slice.specPath, was: slice.status });
            return;
          }
        }
        const lanes = slice.lanes.length ? slice.lanes : slice.spec?.lanes ?? [];
        const kickoff = [
          `Build the roadmap slice \`${slice.specPath}\` (${slice.title}).`,
          'Read the spec first and work to its Acceptance list' + (lanes.length ? `, keeping changes in its lanes: ${lanes.join(', ')}.` : '.'),
          'Run the project check and have the change reviewed before you report. Do not tick the slice in the milestone roadmap: the user does that.',
        ].join(' ');
        const c = chats();
        if (c) { c.bindSpecToNextChat(slice.specPath); }
        await openChatAndSend(leadAgent(), kickoff);
      } catch (e) {
        logError('roadmap: run slice failed', e);
      }
    }),
    vscode.commands.registerCommand('relay.roadmap.planMilestone', async (milestoneId?: string) => {
      try {
        const found = workspaceRoadmap(chats());
        if (!found) { void vscode.window.showWarningMessage('Relay: open a project folder first.'); return; }
        const open = found.roadmap.milestones.filter(m => !m.roadmap && m.status !== 'shipped');
        let id = typeof milestoneId === 'string' ? milestoneId : undefined;
        if (!id) {
          if (!open.length) { void vscode.window.showInformationMessage('Relay: every milestone in .relay/roadmap.md already has a roadmap (or none is listed).'); return; }
          const picked = await vscode.window.showQuickPick(open.map(m => ({ label: `${m.id}: ${m.title}`, description: m.status, id: m.id })), { title: 'Relay: plan a milestone' });
          if (!picked) { return; }
          id = picked.id;
        }
        // (the id goes into a chat prompt and a folder name: plain characters only)
        if (!isMilestoneId(id)) {
          void vscode.window.showWarningMessage('Relay: a milestone id may use only letters, digits, ".", "_" and "-" (at most 64).');
          return;
        }
        const m = found.roadmap.milestones.find(x => x.id === id);
        const folder = `.relay/milestones/${id}`;
        const prompt = [
          `Plan milestone \`${id}\`${m ? ` (${m.title})` : ''} from \`.relay/roadmap.md\` into slices, with Architect.`,
          `Write \`${folder}/roadmap.md\`: front matter \`title\`, \`milestone\`, \`planned-slices\`, then one line per slice in build order:`,
          '`- [ ] NN-name.md — Title (depends: none | lanes: src/area/**)`.',
          'Write one spec per slice beside it: front matter `title`, `milestone`, `slice`, `lanes: [a, b]`, then `## Summary` and an `## Acceptance` checklist.',
          `Add \`- sub-roadmap: ${folder}/roadmap.md\` under the milestone in \`.relay/roadmap.md\`. Leave every line unticked, and show me the plan before building anything.`,
        ].join(' ');
        await openChatAndSend(leadAgent(), prompt);
      } catch (e) {
        logError('roadmap: plan milestone failed', e);
      }
    }),
    vscode.commands.registerCommand('relay.roadmap.tickSlice', async (milestoneRoadmapRelPath?: string, specFile?: string) => {
      const root = wsRoot();
      if (!root || typeof milestoneRoadmapRelPath !== 'string' || typeof specFile !== 'string') { return; }
      // (only a milestone roadmap inside the project's .relay folder)
      const file = nodePath.resolve(root, milestoneRoadmapRelPath);
      const relayFolder = nodePath.join(root, '.relay') + nodePath.sep;
      if (!file.startsWith(relayFolder) || nodePath.basename(file) !== 'roadmap.md') {
        void vscode.window.showWarningMessage(`Relay: ${milestoneRoadmapRelPath} is not a milestone roadmap in this project.`);
        return;
      }
      const result = tickSliceChecklistItem(file, specFile, true);
      if (!result.ok) { void vscode.window.showWarningMessage(`Relay: could not mark the slice done: ${result.error}`); return; }
      vscode.window.setStatusBarMessage(result.changed ? `$(check) Relay: ${specFile} marked done` : `Relay: ${specFile} was already done`, 5000);
    }),
  );
}
