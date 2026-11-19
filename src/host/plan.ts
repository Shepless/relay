import * as path from 'node:path';
import * as vscode from 'vscode';
import { getAgentConfigs } from '../config/AgentConfig';
import type { Runtime } from '../runtime/Runtime';
import type { Plan } from '../shared/contracts/plan';
import { listRunReceipts } from '../roadmap/Receipts';
import { findSlice, gitIsAncestorOfMain, milestoneStanding, sliceSteps, loadWorkspaceRoadmap, tickSliceChecklistItem } from '../roadmap/Roadmap';
import { agreeSpec } from '../roadmap/SpecAgree';

/**
 * The Plan tab's side of the host: the roadmap read from the project's `.relay/` files, and what
 * can be done with a slice (build it, agree its spec, tick it off). Every status comes from the
 * files, the job reports and the jobs running now, so it is right after a reload.
 */
export function planHost(context: vscode.ExtensionContext, runtime: Runtime, changed: () => void, openChat: (sessionId: string) => void) {
  const rootOf = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const lead = () => {
    const agents = Object.entries(getAgentConfigs()).filter(([, config]) => config.definition && !config.definition.variantOf);
    return agents.find(([, config]) => config.definition?.isDefault)?.[0] ?? agents.find(([name]) => name === 'Lead')?.[0] ?? agents[0]?.[0];
  };
  const load = (root: string) => {
    const active = runtime.activeSpecs();
    return { active, roadmap: loadWorkspaceRoadmap(root, { activeSpecs: new Set(active.map((entry) => entry.specPath.replace(/\\/g, '/'))), receipts: listRunReceipts(root), isAncestorOfMain: gitIsAncestorOfMain(root) }) };
  };

  // The roadmap, its specs and the job reports are files: when one changes, the tab reads again
  let timer: NodeJS.Timeout | undefined;
  const touched = () => (timer ??= setTimeout(() => ((timer = undefined), changed()), 400));
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    for (const pattern of ['.relay/roadmap.md', '.relay/milestones/**', '.relay/reports/**']) {
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, pattern));
      context.subscriptions.push(watcher, watcher.onDidCreate(touched), watcher.onDidChange(touched), watcher.onDidDelete(touched));
    }
  }
  // (a job starting or ending changes which slices are being built)
  context.subscriptions.push({ dispose: runtime.onChange((event) => (event.table === 'runs' || event.table === 'loops') && touched()) });

  // Which chat is planning what ('' is the roadmap itself). Kept until that chat stops working.
  const PLANNING = 'relay.plan.planning';
  let planning = context.workspaceState.get<Record<string, string>>(PLANNING) ?? {};
  const planningNow = (key: string): string | null => {
    const sessionId = planning[key.toLowerCase()];
    if (sessionId && !runtime.chatBusy(sessionId)) {
      planning = Object.fromEntries(Object.entries(planning).filter(([, id]) => id !== sessionId));
      void context.workspaceState.update(PLANNING, planning);
      return null;
    }
    return sessionId ?? null;
  };

  /** Starts a chat with the agent in charge and gives it its first message. */
  const ask = async (text: string, title: string, what?: string): Promise<string | null> => {
    const root = rootOf();
    const agent = lead();
    if (!root || !agent) {
      return !root ? 'Open a project folder first.' : 'There is no agent to give this to. Add one in the Team tab.';
    }
    const opened = await runtime.request('session.open', { agentName: agent, cwd: root });
    if (!opened.ok) {
      return opened.error.issues[0] || 'The agent could not be started.';
    }
    await runtime.request('session.send', { sessionId: opened.value.id, text });
    // (named for what it is for, so it can be told apart on the Dashboard and in History)
    await runtime.request('session.setTitle', { sessionId: opened.value.id, title });
    if (what !== undefined) {
      planning = { ...planning, [what.toLowerCase()]: opened.value.id };
      void context.workspaceState.update(PLANNING, planning);
      changed();
    }
    openChat(opened.value.id);
    return null;
  };

  const start = async (specPath: string, title: string): Promise<string | null> => {
    const root = rootOf();
    const agent = lead();
    if (!root || !agent) {
      return !root ? 'Open a project folder first.' : 'There is no agent to build it. Add one in the Team tab.';
    }
    const answer = await runtime.request('slice.start', { specPath, cwd: root, agentName: agent });
    if (!answer.ok) {
      return answer.error.issues[0] || 'The slice could not be started.';
    }
    // The chat is named after the slice it builds, not after the instruction Relay gave it
    await runtime.request('session.setTitle', { sessionId: answer.value.sessionId, title: `Build: ${title}` });
    openChat(answer.value.sessionId);
    return null;
  };

  return {
    get(): Plan {
      const root = rootOf();
      if (!root) {
        return { title: 'Plan', hasRoadmap: false, hasProject: false, planning: null, milestones: [], total: 0, done: 0, problems: [] };
      }
      const { active, roadmap } = load(root);
      return {
        title: roadmap.project?.title ?? 'Plan',
        hasRoadmap: !!roadmap.project || roadmap.milestones.length > 0,
        hasProject: true,
        planning: planningNow(''),
        total: roadmap.totalSlices,
        done: roadmap.shippedOrVerifiedCount,
        // (a slice listed before its spec is written is shown on its row, not as a fault)
        problems: roadmap.errors.filter((problem) => !/: spec \S+ not found$/.test(problem)),
        milestones: roadmap.milestones.map((milestone) => {
          const beingPlanned = planningNow(milestone.id);
          const standing = beingPlanned ? { label: 'Being planned', tone: 'working' as const, hint: 'An agent is writing its slices and their specs now. They appear here as they are written.' } : milestoneStanding(milestone);
          const steps = sliceSteps(milestone.slices);
          const finished = (slice: (typeof milestone.slices)[number]) => slice.checked || slice.status === 'verified' || slice.status === 'shipped';
          const building = milestone.slices.some((slice) => slice.status === 'building');
          const next = building || beingPlanned ? undefined : [...milestone.slices].sort((a, b) => (steps.get(a.specPath)?.step ?? 1) - (steps.get(b.specPath)?.step ?? 1)).find((slice) => !finished(slice) && !!slice.spec && slice.unblocked);
          return {
            id: milestone.id,
            title: milestone.title,
            status: standing.label,
            tone: standing.tone,
            hint: standing.hint,
            summary: milestone.summary ?? [],
            roadmapPath: milestone.roadmapPath ?? null,
            total: milestone.totalSlices,
            done: milestone.shippedOrVerifiedCount,
            canPlan: !beingPlanned && !milestone.totalSlices && milestone.status !== 'shipped',
            planning: beingPlanned,
            next: next?.specPath ?? null,
            slices: milestone.slices.map((slice) => {
              const titleOf = (dependency: string) => milestone.slices.find((other) => other.specFile === dependency || other.specPath === dependency || path.posix.basename(other.specFile) === path.posix.basename(dependency));
              const running = active.find((entry) => entry.specPath.replace(/\\/g, '/') === slice.specPath);
              const report = slice.receipt;
              return {
                specPath: slice.specPath,
                specFile: slice.specFile,
                title: slice.title,
                hasSpec: !!slice.spec,
                step: steps.get(slice.specPath)?.step ?? 1,
                needs: steps.get(slice.specPath)?.needs ?? [],
                unlocks: steps.get(slice.specPath)?.unlocks ?? [],
                status: running ? 'building' : slice.status,
                checked: slice.checked,
                blockedOn: slice.depends.filter((dependency) => !(titleOf(dependency)?.checked || ['verified', 'shipped'].includes(titleOf(dependency)?.status ?? ''))).map((dependency) => titleOf(dependency)?.title ?? dependency),
                acceptance: { total: slice.spec?.acceptance.length ?? 0, met: report?.acceptance && report.acceptance.spec === slice.spec?.bodyHash ? report.acceptance.met : null },
                report: report?.file ? { path: path.relative(root, report.file).replace(/\\/g, '/'), date: report.date, verdict: report.verdict, tries: report.rounds } : null,
                runId: running?.runId ?? null,
                sessionId: running?.sessionId ?? null,
              };
            }),
          };
        }),
      };
    },
    /**
     * Builds a slice. A spec that is not agreed, or was changed since it was agreed, is not built
     * straight away: the answer says so, and the tab offers to agree it, have it reviewed, or stop.
     */
    async build(specPath: string, agree: boolean): Promise<{ problem: string | null; needsAgreement: 'draft' | 'drifted' | null }> {
      const root = rootOf();
      if (!root) {
        return { problem: 'Open a project folder first.', needsAgreement: null };
      }
      const slice = findSlice(load(root).roadmap, specPath)?.slice;
      if (!slice) {
        return { problem: `${specPath} is not a slice of this project's roadmap.`, needsAgreement: null };
      }
      if (!slice.spec) {
        return { problem: 'Its spec has not been written yet, so there is nothing to build from.', needsAgreement: null };
      }
      if (!slice.unblocked && slice.depends.length) {
        return { problem: 'This slice is locked until the slices it needs are done.', needsAgreement: null };
      }
      if (slice.status === 'building') {
        return { problem: 'This slice is already being built.', needsAgreement: null };
      }
      if (slice.status === 'draft' || slice.status === 'drifted') {
        if (!agree) {
          return { problem: null, needsAgreement: slice.status };
        }
        const problem = agreeSpec(root, specPath);
        if (problem) {
          return { problem, needsAgreement: null };
        }
      }
      return { problem: await start(specPath, slice.title), needsAgreement: null };
    },
    /** The user agrees a spec as it stands, without building it. */
    agree(specPath: string): string | null {
      const root = rootOf();
      const slice = root ? findSlice(load(root).roadmap, specPath)?.slice : undefined;
      if (!root || !slice?.spec) {
        return slice ? 'Its spec has not been written yet.' : `${specPath} is not a slice of this project's roadmap.`;
      }
      const problem = agreeSpec(root, specPath);
      changed();
      return problem ?? null;
    },
    /** Has the spec reviewed before anything is built: the agent in charge asks the reviewers, and an approval marks the spec as agreed. */
    review: (specPath: string) =>
      ask(
        `Have the slice spec at ${specPath} signed off before it is built. Use spec_signoff_start with the right reviewers for it (an architect and a reviewer where the team has them). When they answer, tell me what they said. If they approve, Relay marks the spec as agreed and I can build it from the Plan tab; if they ask for changes, list the changes for me. Do not build anything yet.`,
        `Review the spec: ${(rootOf() && findSlice(load(rootOf() as string).roadmap, specPath)?.slice.title) || specPath}`,
      ),
    /** Has a milestone broken into slices: a roadmap for it, and a spec per slice with what "done" means. */
    planMilestone(id: string, title: string): Promise<string | null> {
      return ask(
        [
          `Plan the milestone "${title}" (${id}) of this project's roadmap in .relay/roadmap.md.`,
          `Have the Architect break it into slices that can each be built and checked on their own. Write the milestone's roadmap to .relay/milestones/${id}/roadmap.md as a checklist of its slices in order, and one spec per slice in that same folder. Write each line of the checklist exactly like this: "- [ ] \`02-name.md\` Title (depends: \`01-other.md\`)", leaving the brackets out when it needs nothing first. Write each spec before, or straight after, the line that lists it. Each spec says what to build and where, and ends with a "## Acceptance" list of checkable items ("- [ ] ...") that say what done means.`,
          'Read roadmap_status first. Do not build anything: when the plan is written, tell me the slices in a short list so I can read them in the Plan tab.',
        ].join('\n\n'),
        `Plan: ${title || id}`,
        id,
      );
    },
    /** Starts a roadmap from nothing: the agent in charge asks what the project is for, then writes it. */
    planRoadmap: () =>
      ask(
        [
          'This project has no roadmap yet. Help me write one.',
          'First ask me, with ask_user, what I want this project to do next (two or three questions at most). Then write .relay/roadmap.md: a title and a short list of milestones, each with an id, a title, a status and one line on what it is for. Keep it to what we talked about. Write each milestone exactly like this:\n\n## short-id: Title\n\n- status: active\n- One line on what it is for.\n\nThe status is one of: active (being worked on now), scoped (up next), horizon (later), shipped (done).',
          'Do not build anything. When it is written, tell me the milestones so I can plan the first one from the Plan tab.',
        ].join('\n\n'),
        'Plan the roadmap',
        '',
      ),
    /** Ticks a slice off (or back on) in its milestone's list. Only ever from the user's click. */
    tick(specPath: string, checked: boolean): string | null {
      const root = rootOf();
      const found = root ? findSlice(load(root).roadmap, specPath) : undefined;
      if (!root || !found?.milestone.roadmapPath) {
        return 'That slice is not in a milestone\'s list.';
      }
      const result = tickSliceChecklistItem(path.join(root, found.milestone.roadmapPath), found.slice.specFile, checked);
      changed();
      return result.ok ? null : (result.error ?? 'It could not be ticked.');
    },
    /** Opens a roadmap file, a spec or a job report: only ever one inside the project's `.relay/`. */
    async open(relative: string): Promise<void> {
      const root = rootOf();
      const file = root ? path.resolve(root, relative) : undefined;
      if (root && file && file.startsWith(path.join(root, '.relay') + path.sep)) {
        // A spec or a report is opened to be read: as the page it makes, not as its source. (The
        // preview has its own button to show the source.) A milestone's list is opened to be edited.
        const read = /\.md$/i.test(file) && path.basename(file).toLowerCase() !== 'roadmap.md';
        try {
          await (read ? vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.file(file)) : vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true }));
        } catch {
          await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true });
        }
      }
    },
  };
}
