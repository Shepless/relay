import { openToRead } from './openFile';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { getAgentConfigs } from '../config/AgentConfig';
import type { Runtime } from '../runtime/Runtime';
import type { Plan } from '../shared/contracts/plan';
import { listRunReceipts } from '../roadmap/Receipts';
import { findSlice, gitIsAncestorOfMain, milestoneStanding, sliceSteps, loadWorkspaceRoadmap, tickSliceChecklistItem } from '../roadmap/Roadmap';
import { hadLastWord } from '../roadmap/Finished';
import { resolveProjectCheck, withCheckCommand } from '../runtime/checks/projectCheck';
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

  // (set further down, once what settles a finished slice is defined)
  let settleLater: () => void = () => undefined;
  // The roadmap, its specs and the job reports are files: when one changes, the tab reads again
  let timer: NodeJS.Timeout | undefined;
  const touched = () => (timer ??= setTimeout(() => ((timer = undefined), changed(), settleLater()), 400));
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

  /**
   * A slice that was built and checked. Relay learns of it from the job report, never from an agent
   * saying so: tests passed, reviewers approved, every acceptance item met. Then two things follow by
   * themselves. The Dashboard says so, with what can be built next. And once the agent in charge has
   * had its last word, its chat is marked done. The tick in the milestone's list stays the user's.
   */
  interface Finished {
    runId: string;
    specPath: string;
    title: string;
    at: number;
    sessionId: string;
    /** The chat was marked done (or was already). */
    chatDone: boolean;
    /** Put away by the user, or too old to be news when first seen. */
    dismissed: boolean;
    /** How adding its work to the project went, when it was tried and did not simply succeed. */
    landing?: { state: 'adding' | 'clash' | 'tests_failed' | 'refused' | 'blocked'; files: string[]; text: string };
    /** Its work is in the project (or there was nothing to add). */
    landed?: boolean;
    /** It was handed back to its chat to be fixed, at this time: when that chat has had its say, adding is tried again. */
    fixing?: number;
  }
  const setting = <T,>(key: string, fallback: T): T => vscode.workspace.getConfiguration('relay.plan').get<T>(key) ?? fallback;
  // Whether the project is in git: there each build has its own copy, so several can run at once
  let inGit = false;
  const lookForGit = () => {
    const root = rootOf();
    void (root && runtime.worktrees ? runtime.worktrees.repoRootOf(root) : Promise.resolve(undefined)).then((top) => {
      if (inGit !== !!top) {
        inGit = !!top;
        changed();
      }
    });
  };
  lookForGit();
  /** A job's own copy of the project still holds its work (it has not been added, or thrown away). */
  const holdsWork = (runId: string) => {
    const run = runtime.orchestration.getRun(runId);
    return !!run?.worktreeId && runtime.worktrees?.get(run.worktreeId)?.state === 'ready';
  };
  /** Adds one finished job's work to the project, and remembers how it went. */
  const landNow = async (entry: Finished): Promise<void> => {
    entry.landing = { state: 'adding', files: [], text: '' };
    changed();
    const answer = await runtime.request('run.land', { runId: entry.runId });
    const result = answer.ok ? answer.value : { state: 'blocked' as const, files: [], text: answer.error.issues[0] ?? 'It could not be added.' };
    if (result.state === 'added' || result.state === 'nothing') {
      entry.landing = undefined;
      entry.landed = true;
    } else {
      entry.landing = { state: result.state, files: result.files, text: result.text };
    }
    saveFinished();
    changed();
  };
  const NEWS = 'relay.plan.finished';
  const FRESH_MS = 10 * 60_000;
  let finished = context.workspaceState.get<Finished[]>(NEWS) ?? [];
  const saveFinished = () => void context.workspaceState.update(NEWS, (finished = finished.slice(-50)));
  const settle = (): void => {
    const root = rootOf();
    if (!root) {
      return;
    }
    // The newest job of each slice; one that is still going is not looked at
    const latest = new Map<string, { id: string; coordinatorSessionId: string }>();
    for (const run of runtime.orchestration.listRuns()) {
      if (run.specPath) {
        latest.set(run.specPath.replace(/\\/g, '/'), run);
      }
    }
    const unseen = [...latest].filter(([, run]) => !finished.some((entry) => entry.runId === run.id) && !runtime.orchestration.listLoops(run.id).some((loop) => loop.state === 'running'));
    let changedNews = false;
    if (unseen.length) {
      const { roadmap } = load(root);
      for (const [specPath, run] of unseen) {
        const slice = findSlice(roadmap, specPath)?.slice;
        if (!slice || !['verified', 'shipped'].includes(slice.status) || slice.receipt?.run !== run.id) {
          continue;
        }
        const ended = Math.max(0, ...runtime.orchestration.listLoops(run.id).map((loop) => loop.endedAt ?? 0));
        // (a slice finished long before Relay first looked is recorded, not announced, and its chat is left alone)
        const old = Date.now() - ended > FRESH_MS;
        finished.push({ runId: run.id, specPath, title: slice.title, at: ended || Date.now(), sessionId: run.coordinatorSessionId, chatDone: old, dismissed: old, landed: old });
        changedNews = true;
      }
    }
    for (const entry of finished.filter((candidate) => !candidate.chatDone)) {
      const session = runtime.journal.getSession(entry.sessionId);
      if (!session || session.parentSessionId || session.doneAt) {
        entry.chatDone = true;
        changedNews = true;
        continue;
      }
      // Its last word: a reply that began after the job's result reached it, and has ended
      const last = runtime.journal.listTurns(session.id).at(-1);
      const spoke = hadLastWord(last, entry.at);
      const asking = runtime.journal.listItems(session.id).some((item) => item.kind === 'question' && item.payload.state === 'open');
      if (spoke && !asking && !runtime.chatBusy(session.id)) {
        void runtime.request('session.setDone', { sessionId: session.id, done: true });
        entry.chatDone = true;
        changedNews = true;
      }
    }
    if (changedNews) {
      saveFinished();
      changed();
    }
    // Work that was handed back to be fixed: once its chat has finished with it, adding is tried again, once
    for (const entry of finished.filter((candidate) => candidate.fixing && candidate.landing && candidate.landing.state !== 'adding')) {
      const session = runtime.journal.getSession(entry.sessionId);
      if (session && !runtime.chatBusy(session.id) && hadLastWord(runtime.journal.listTurns(session.id).at(-1), entry.fixing as number)) {
        entry.fixing = undefined;
        void landNow(entry);
      }
    }
    // Built and checked work is added to the project by itself, one job at a time (the setting can turn this off)
    if (setting('addWhenChecked', true)) {
      for (const entry of finished.filter((candidate) => !candidate.landed && !candidate.landing && holdsWork(candidate.runId))) {
        void landNow(entry);
      }
    }
  };
  let settling: NodeJS.Timeout | undefined;
  const settleSoon = () => (settling ??= setTimeout(() => ((settling = undefined), settle()), 1500));
  context.subscriptions.push({ dispose: runtime.onChange((event) => (event.table === 'runs' || event.table === 'loops' || event.table === 'turns' || event.table === 'sessions') && settleSoon()) });
  settleLater = settleSoon;
  settleSoon();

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
        return { title: 'Plan', hasRoadmap: false, hasProject: false, planning: null, milestones: [], total: 0, done: 0, parallel: false, limit: 1, check: null, news: [], problems: [] };
      }
      const { active, roadmap } = load(root);
      const limit = Math.max(1, Math.min(8, Number(setting('buildAtOnce', 3)) || 3));
      return {
        title: roadmap.project?.title ?? 'Plan',
        hasRoadmap: !!roadmap.project || roadmap.milestones.length > 0,
        hasProject: true,
        planning: planningNow(''),
        total: roadmap.totalSlices,
        done: roadmap.shippedOrVerifiedCount,
        parallel: inGit,
        limit,
        check: resolveProjectCheck(root).command ?? null,
        news: finished
          .filter((entry) => !entry.dismissed)
          .sort((a, b) => b.at - a.at)
          .slice(0, 3)
          .map((entry) => {
            const found = findSlice(roadmap, entry.specPath);
            const next = found?.milestone.slices.find((slice) => !slice.checked && !['verified', 'shipped', 'building'].includes(slice.status) && !!slice.spec && slice.unblocked);
            const report = found?.slice.receipt?.file;
            return { specPath: entry.specPath, title: found?.slice.title ?? entry.title, at: entry.at, sessionId: entry.sessionId, reportPath: report ? path.relative(root, report).replace(/\\/g, '/') : null, next: next ? { specPath: next.specPath, title: next.title } : null };
          }),
        // (a slice listed before its spec is written is shown on its row, not as a fault)
        problems: roadmap.errors.filter((problem) => !/: spec \S+ not found$/.test(problem)),
        milestones: roadmap.milestones.map((milestone) => {
          const beingPlanned = planningNow(milestone.id);
          const standing = beingPlanned ? { label: 'Being planned', tone: 'working' as const, hint: 'An agent is writing its slices and their specs now. They appear here as they are written.' } : milestoneStanding(milestone);
          const steps = sliceSteps(milestone.slices);
          const isFinished = (slice: (typeof milestone.slices)[number]) => slice.checked || slice.status === 'verified' || slice.status === 'shipped';
          const building = milestone.slices.some((slice) => slice.status === 'building');
          const inOrder = [...milestone.slices].sort((a, b) => (steps.get(a.specPath)?.step ?? 1) - (steps.get(b.specPath)?.step ?? 1));
          const buildable = beingPlanned ? [] : inOrder.filter((slice) => !isFinished(slice) && slice.status !== 'building' && !!slice.spec && slice.unblocked);
          // One at a time where builds share the folder; up to the limit where each has its own copy
          const room = inGit ? active.length < limit : active.length === 0 && !building;
          const next = room ? buildable[0] : undefined;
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
            ready: room ? buildable.filter((slice) => slice.status === 'agreed').map((slice) => slice.specPath) : [],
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
                noTests: !!report && report.checkPassed === undefined,
                landing: ((): { state: 'waiting' | 'adding' | 'clash' | 'tests_failed' | 'refused' | 'blocked'; files: string[]; text: string } | null => {
                  const entry = finished.filter((candidate) => candidate.specPath === slice.specPath).at(-1);
                  if (!entry || entry.landed || !holdsWork(entry.runId)) {
                    return null;
                  }
                  return entry.landing ?? { state: 'waiting', files: [], text: '' };
                })(),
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
      // Builds that share the folder would write over each other; builds with their own copy are limited in number
      const under = runtime.activeSpecs().length;
      const limit = Math.max(1, Math.min(8, Number(setting('buildAtOnce', 3)) || 3));
      if (!inGit && under > 0) {
        return { problem: 'This folder is not in git, so builds here run one at a time. Wait for the one under way to finish.', needsAgreement: null };
      }
      if (inGit && under >= limit) {
        return { problem: `${under} builds are already under way, which is the most allowed at once (the setting "relay.plan.buildAtOnce").`, needsAgreement: null };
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
    /**
     * The command that runs the project's tests, asked of the user and saved as `check-command:` in
     * the project's `.relay/rules.md`, where Relay looks first. Relay asks again before first running it.
     */
    async setCheck(): Promise<string | null> {
      const root = rootOf();
      if (!root) {
        return 'Open a project folder first.';
      }
      const command = await vscode.window.showInputBox({
        title: 'How are this project\'s tests run?',
        prompt: 'The command, as you would type it in a terminal from the project folder. Relay runs it after each build, and asks you before the first time.',
        placeHolder: 'For example: npm test, or node --test calculator/',
        value: resolveProjectCheck(root).command ?? '',
        ignoreFocusOut: true,
      });
      if (command === undefined) {
        return null;
      }
      const written = withCheckCommand(fs.existsSync(path.join(root, '.relay', 'rules.md')) ? fs.readFileSync(path.join(root, '.relay', 'rules.md'), 'utf8') : '', command);
      try {
        fs.mkdirSync(path.join(root, '.relay'), { recursive: true });
        fs.writeFileSync(path.join(root, '.relay', 'rules.md'), written);
      } catch {
        return 'The command could not be saved in .relay/rules.md.';
      }
      changed();
      return null;
    },
    /** Puts away the Dashboard's line about a finished slice. */
    dismiss(specPath: string): void {
      for (const entry of finished) {
        entry.dismissed ||= entry.specPath === specPath;
      }
      saveFinished();
      changed();
    },
    /** Starts every slice of a milestone that is ready and agreed, up to the limit on builds at once. */
    async buildReady(id: string): Promise<{ problem: string | null; said: string | null }> {
      const milestone = this.get().milestones.find((candidate) => candidate.id === id);
      if (!milestone) {
        return { problem: 'That milestone is no longer in the plan.', said: null };
      }
      const limit = Math.max(1, Math.min(8, Number(setting('buildAtOnce', 3)) || 3));
      const room = Math.max(0, limit - runtime.activeSpecs().length);
      const wanted = milestone.ready.slice(0, room);
      let started = 0;
      let problem: string | null = null;
      for (const specPath of wanted) {
        const answer = await this.build(specPath, false);
        if (answer.problem || answer.needsAgreement) {
          problem = answer.problem ?? problem;
          break;
        }
        started++;
      }
      const unagreed = milestone.slices.filter((slice) => (slice.status === 'draft' || slice.status === 'drifted') && slice.hasSpec && !slice.blockedOn.length && !slice.checked).length;
      const left = milestone.ready.length - started;
      const said = [started ? `Started ${started} ${started === 1 ? 'build' : 'builds'}.` : '', left > 0 && !problem ? `${left} more ${left === 1 ? 'is' : 'are'} ready and will fit once one finishes.` : '', unagreed ? `${unagreed} ${unagreed === 1 ? 'is' : 'are'} waiting for you to agree ${unagreed === 1 ? 'its spec' : 'their specs'}.` : ''].filter(Boolean).join(' ');
      return { problem, said: said || null };
    },
    /** Adds a slice's built and checked work to the project, or tries again after it was stopped. */
    async land(specPath: string): Promise<string | null> {
      const entry = finished.filter((candidate) => candidate.specPath === specPath).at(-1);
      if (!entry || !holdsWork(entry.runId)) {
        return 'There is nothing of this slice waiting to be added.';
      }
      await landNow(entry);
      return null;
    },
    /** Hands work that could not be added back to the chat that built it, with what stopped it. */
    async fixLanding(specPath: string): Promise<string | null> {
      const entry = finished.filter((candidate) => candidate.specPath === specPath).at(-1);
      const run = entry && runtime.orchestration.getRun(entry.runId);
      const copy = run?.worktreeId ? runtime.worktrees?.get(run.worktreeId) : undefined;
      if (!entry?.landing || !run || !copy) {
        return 'There is nothing to fix for this slice.';
      }
      const session = runtime.journal.getSession(run.coordinatorSessionId);
      if (session && session.state !== 'idle' && session.state !== 'working') {
        await runtime.request('session.resume', { sessionId: session.id });
      }
      const text =
        entry.landing.state === 'clash'
          ? `The work for "${entry.title}" was built and checked, but it could not be added to the project: it changes ${entry.landing.files.join(', ')}, which other work added to the project since has also changed. Have the builder bring the project's current state into the job's own copy (in ${copy.path}: git merge the project's current commit), settle the clash keeping what both changes were for, and report. Relay then tests it again and adds it. Do not start a new job.`
          : `The work for "${entry.title}" was built and checked, but once combined with what was added to the project since, the tests fail. Have the builder fix it in the job's own copy (${copy.path}, which already holds the combined work) and report. Relay then tests it again and adds it. Do not start a new job. The end of the test output:\n\n${entry.landing.text}`;
      const sent = await runtime.request('session.send', { sessionId: run.coordinatorSessionId, text });
      if (!sent.ok) {
        return sent.error.issues[0] ?? 'The chat could not be told.';
      }
      // (when that chat has dealt with it, Relay tries adding again by itself)
      entry.fixing = Date.now();
      saveFinished();
      openChat(run.coordinatorSessionId);
      return null;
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
        await openToRead(file);
      }
    },
  };
}
