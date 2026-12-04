import { createHash } from 'node:crypto';
import { milestoneProgress, milestoneStanding as standingForAll } from '../shared/needs';
import { planProgress, planStatusText } from '../shared/planStatus';
import { gitText } from '../runtime/git/Git';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Runtime } from '../runtime/Runtime';
import { riskOf } from '../runtime/review/risk';
import type { Plan } from '../shared/contracts/plan';
import { listRunReceipts } from '../roadmap/Receipts';
import { findSlice, gitIsAncestorOfMain, lanesOverlap, loadWorkspaceRoadmap, milestoneStanding, receiptVerified, slicePlanFormat, sliceSteps, tickSliceChecklistItem, withoutMilestone, withoutSliceLine } from '../roadmap/Roadmap';
import { ensureSideRequests, saveMilestoneFiles, saveSliceFiles } from '../roadmap/RoadmapEdit';
import { planFiles } from '../roadmap/PlanFiles';
import { planStore, type MoveResult, type PlanStoreLog } from './PlanStore';
import { projectRiskRules } from './runtimeDeps';
import { switchExisting, type SwitchDeps, type SwitchOutcome } from './switchOver';
import { contextOnly } from './views';
import type { MilestoneInput, SliceInput } from '../runtime/orchestration/relayActions';
import { hadLastWord } from '../roadmap/Finished';
import { OFFER_KEY } from '../runtime/checks/FullRuns';
import { resolveProjectCheck, withCheckCommand } from '../runtime/checks/projectCheck';
import { SIDE_REQUESTS, sliceLine } from '../shared/contracts/slices';
import { SWITCHING_HOLDS, waitsForSwitch, waitsToBuild } from '../shared/core';
import { tasksDone } from '../shared/tasks';
import { MAIN_TARGET, type ProductService, type ProductView, type RunRecipe } from '../shared/contracts/product';
import type { readSettings } from '../shared/settings';
import { recordPath, recordsInProject, recordsRoot } from '../runtime/records';
import { globMatches } from '../shared/refresh';

/**
 * What the plan needs from where Relay runs (docs/plans/relay-app.md, A.3): the VS Code extension gives it VS Code's
 * folder, dialogs and workspace state (src/host/plan.ts); the app gives it the engine's (src/app/engine).
 */
export interface PlanEnv {
  /** The project's main folder. */
  root(): string | undefined;
  /** Calls `touched` when the project's roadmap, slice plans or reports change on disk; returns what stops it. */
  watchRecords(touched: () => void): () => void;
  /** Small things kept for the project between runs. */
  state: { get<T>(key: string): T | undefined; set(key: string, value: unknown): void };
  settings: ReturnType<typeof readSettings>;
  /** The agent in charge, which plans and starts work. */
  leadAgent(): string | undefined;
  openChat(sessionId: string): void;
  /** Shows a file to read (a roadmap, a plan, a report). */
  openToRead(file: string): Promise<void>;
  /** Asks the owner for one line of text; undefined when they cancel. */
  ask(question: { title: string; prompt: string; placeHolder?: string; value?: string }): Promise<string | undefined>;
  /** Asks the owner to confirm; true only when they chose `action`. */
  confirm(question: { message: string; detail?: string; action: string }): Promise<boolean>;
  openExternal(url: string): Promise<void>;
  /** Shows a piece of text to read (a log). */
  showText(content: string, language: string): Promise<void>;
  /** Something to stop when the plan is no longer needed. */
  onDispose(dispose: () => void): void;
}

/** How a project's records are named to an agent: `.relay/…` while they are in the project, their real folder otherwise. */
/** The slice Relay offers when a project cannot be installed and tested in a fresh copy: the one slice that may build until it can. */
export const BASELINE_FIX = 'Make the project install and pass its tests in a fresh copy';
/** What an agent's run is told when the recipe's commands are not allowed yet: it never asks in a dialog, it puts a card up first. */
export const RUN_NOT_ALLOWED = 'the user has not allowed Relay to run these commands yet: ask on a card (product_run puts one up)';
const recordsShown = (root: string) => (recordsInProject(root) ? '.relay' : recordsRoot(root));

/** More concrete files than this in a slice's lanes is a slice to split (the house rule: about 5–6 core files). */
export const SLICE_FILES_MAX = 6;
/**
 * A project file named in a line: a relative path of folders and a file with an extension (`src/team/RoutePick.ts`).
 * Not a piece of a longer path (an absolute record path, a URL, `.relay/…`): what comes before it is no letter, dot,
 * slash or `~`.
 */
const NAMED_FILE = /(?<![\w./~\\-])((?:[\w-]+\/)+[\w-]+(?:\.[\w-]+)*\.[A-Za-z][A-Za-z0-9]{0,4})(?![\w/*])/g;

/** The lines of a plan's `## Acceptance` and `## Tasks`, where the files a slice changes are named. */
export function planScopeLines(plan: string): string[] {
  const lines: string[] = [];
  let inside = false;
  for (const line of plan.split(/\r?\n/)) {
    const heading = /^##\s+(.*)$/.exec(line);
    if (heading) {
      inside = /^(acceptance|tasks)\b/i.test(heading[1].trim());
    } else if (inside) {
      lines.push(line);
    }
  }
  return lines;
}

/**
 * What saving a slice warns about, without refusing it: project files its plan names (in `lines`, see
 * `planScopeLines`) that no lane covers, and a scope too big for one pass (more than `SLICE_FILES_MAX` concrete files
 * in its lanes, or production code both in `src/` and in `webview/app/`). Empty: nothing to say.
 */
export function sliceScopeWarnings(lines: readonly string[], lanes: readonly string[]): string[] {
  const warnings: string[] = [];
  const named = new Set<string>();
  for (const line of lines) {
    for (const found of line.matchAll(NAMED_FILE)) {
      const file = found[1];
      if (!file.startsWith('.relay/')) {
        named.add(file);
      }
    }
  }
  const uncovered = [...named].filter((file) => !lanes.some((lane) => globMatches(lane, file)));
  if (uncovered.length) {
    warnings.push(`Its plan names ${uncovered.join(', ')}, which ${uncovered.length === 1 ? 'is' : 'are'} not in its lanes: add ${uncovered.length === 1 ? 'it' : 'them'} to lanes if the slice changes ${uncovered.length === 1 ? 'it' : 'them'}, or say in the plan which later slice does, so its review does not reject it for missing work.`);
  }
  const concrete = lanes.filter((lane) => !/[*?]/.test(lane));
  const production = (prefix: string) => lanes.some((lane) => lane.replace(/^\.\//, '').startsWith(prefix) && !/\.test\.[A-Za-z]+$/.test(lane));
  if (concrete.length > SLICE_FILES_MAX) {
    warnings.push(`Its lanes list ${concrete.length} files (more than ${SLICE_FILES_MAX}): split it into smaller single-purpose slices (one page or one subsystem each) so each lands on its first build.`);
  }
  if (production('src/') && production('webview/app/')) {
    warnings.push('Its lanes change both backend code (src/) and the UI (webview/app/): split it into a backend slice and a UI slice so each is small and checked on its own.');
  }
  return warnings;
}

/**
 * The Plan tab's side of the host: the roadmap read from the project's `.relay/` files, and what
 * can be done with a slice (build it, tick it off). Every status comes from the
 * files, the job reports and the jobs running now, so it is right after a reload.
 */
export function createPlan(env: PlanEnv, runtime: Runtime, changed: () => void, log?: PlanStoreLog) {
  const { settings, openChat } = { settings: env.settings, openChat: (sessionId: string) => env.openChat(sessionId) };
  const rootOf = () => env.root();
  // The plan in Relay's store (rule 2): from here on every reading and every change of a moved project's plan goes
  // through it (`loadWorkspaceRoadmap`, `planFiles`). A change to it, whoever made it, is a change to the plan's view
  const store = planStore(runtime, log, () => env.leadAgent());
  env.onDispose(() => store.close());
  env.onDispose(runtime.onChange((event) => event.table === 'plan' && changed()));
  const lead = () => env.leadAgent();
  const load = (root: string, sliceRecordsList = runtime.sliceRecords.list(root)) => {
    const active = runtime.activeSpecs();
    const merged = new Set<string>();
    const unfinished = new Set<string>();
    for (const record of sliceRecordsList) {
      if (record.state === 'done') {
        merged.add(record.specPath);
      } else {
        unfinished.add(record.specPath);
      }
    }
    return { active, roadmap: loadWorkspaceRoadmap(root, { activeSpecs: new Set(active.map((entry) => entry.specPath.replace(/\\/g, '/'))), receipts: listRunReceipts(root), isAncestorOfMain: gitIsAncestorOfMain(root, () => changed()), merged, unfinished }) };
  };

  // What stops a slice or a milestone from being deleted now: one rule, asked by the delete itself and by Lead before
  // it puts up its card. Being worked on: its record, or a job of its still at work (one that failed while its chat
  // still works, or one just starting)
  const sliceBusy = (root: string, specPath: string) => ['building', 'checking', 'reviewing', 'awaiting', 'merging'].includes(runtime.sliceRecords.get(root, specPath)?.state ?? '') || runtime.activeSpecs().some((entry) => entry.specPath.replace(/\\/g, '/') === specPath);
  const deleteSliceProblem = (specPath: string): string | null => {
    const root = rootOf();
    if (!root || !findSlice(load(root).roadmap, specPath)) {
      return 'That slice is no longer in the roadmap.';
    }
    return sliceBusy(root, specPath) ? 'It is being worked on. Stop its chat first, then delete it.' : null;
  };
  const deleteMilestoneProblem = (id: string): string | null => {
    const root = rootOf();
    const milestone = root ? load(root).roadmap.milestones.find((candidate) => candidate.id === id) : undefined;
    if (!root || !milestone) {
      return 'That milestone is no longer in the roadmap.';
    }
    return milestone.slices.some((slice) => sliceBusy(root, slice.specPath)) ? 'One of its slices is being worked on. Stop its chat first, then delete the milestone.' : null;
  };

  // (set further down, once what settles a finished slice is defined)
  let settleLater: () => void = () => undefined;
  let gitLater: () => Promise<void> = async () => undefined;
  // The roadmap, its specs and the job reports are files: when one changes, the tab reads again
  let timer: NodeJS.Timeout | undefined;
  const touched = () => (timer ??= setTimeout(() => ((timer = undefined), changed(), settleLater(), void gitLater(), drainLater()), 400));
  env.onDispose(env.watchRecords(touched));
  // (a job starting or ending changes which slices are being built)
  // (`baselines`: a project that can now be built starts the slices that waited for that; `slices`: pure slice transitions drain/settle too)
  env.onDispose(runtime.onChange((event) => (event.table === 'runs' || event.table === 'loops' || event.table === 'baselines' || event.table === 'slices') && touched()));

  // Build when ready (the owner, 2026-11-27): the slices the owner asked to build, in the order asked, each started by
  // itself as soon as it can be (what it needs is in, there is a free build slot, nothing under way shares its files)
  const QUEUE = 'relay.plan.queue';
  let queue = env.state.get<string[]>(QUEUE) ?? [];
  const setQueue = (next: string[]) => {
    queue = next;
    env.state.set(QUEUE, next);
  };
  let drainLater: () => void = () => undefined;

  // Which chat is planning what ('' is the roadmap itself). Kept until that chat stops working.
  const PLANNING = 'relay.plan.planning';
  let planning = env.state.get<Record<string, string>>(PLANNING) ?? {};
  const planningNow = (key: string): string | null => {
    const sessionId = planning[key.toLowerCase()];
    const session = sessionId ? runtime.journal.getSession(sessionId) : undefined;
    // Still planning while it works, or while it waits for the user to answer something it asked
    const asking = !!session && (session.state === 'needs_user' || runtime.journal.openQuestions(session.id).length > 0);
    if (sessionId && !asking && !runtime.chatBusy(sessionId)) {
      planning = Object.fromEntries(Object.entries(planning).filter(([, id]) => id !== sessionId));
      env.state.set(PLANNING, planning);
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
    /** Its work is in the project (kept from before the job recorded it itself: see landedOf). */
    landed?: boolean;
    /** It was handed back to its chat to be fixed, at this time: when that chat has had its say, adding is tried again. */
    fixing?: number;
  }
  // Whether the project is in git: there each build has its own copy, so several can run at once
  let inGit = false;
  const lookForGit = async (): Promise<void> => {
    const root = rootOf();
    const top = root && runtime.worktrees ? await runtime.worktrees.repoRootOf(root) : undefined;
    // (a repository with no commit yet has nothing to make a copy from)
    const has = !!top && (await gitText(top, ['rev-parse', '--verify', '--quiet', 'HEAD'])) !== undefined;
    if (inGit !== has) {
      inGit = has;
      changed();
    }
  };
  gitLater = lookForGit;
  void lookForGit();
  /** A job's own copy of the project still holds its work (it has not been added, or thrown away). */
  const holdsWork = (runId: string) => runtime.holdsWork(runId);
  /** How adding a job's work went, as the job itself records it (being added, or why it was not). */
  const landingOf = (entry: Finished) => runtime.orchestration.landingOf(entry.runId) ?? undefined;
  /** Its work is in the project (or there was nothing to add). (Older records said so themselves.) */
  const landedOf = (entry: Finished) => !!entry.landed || runtime.orchestration.landedAt(entry.runId) !== null;
  /** Adds one finished job's work to the project. How it went is recorded with the job (see Runtime.land). */
  const landNow = async (entry: Finished): Promise<void> => {
    const answer = await runtime.request('run.land', { runId: entry.runId });
    if (!answer.ok) {
      runtime.orchestration.setLanding(entry.runId, { state: 'blocked', files: [], text: answer.error.issues[0] ?? 'It could not be added.' });
    }
    changed();
  };
  /**
   * The run recipe's commands the user has allowed Relay to run (asked again when they change): stored in
   * `runtime.consents` (`standing_answers`) so they appear in Settings › Standing answers and `project_setup`,
   * with fallback migration from legacy `relay.run.allowed`.
   */
  const RUN_ALLOWED = 'relay.run.allowed';
  const runConsentKey = (folder: string, recipe: { start: string; stop: string }): string => `run:${createHash('sha256').update(`${folder}\0${recipe.start}\n${recipe.stop}`).digest('hex').slice(0, 24)}`;
  const runConsentLabel = (folder: string, recipe: { start: string; stop: string }): string => `Run ${path.basename(folder)} (${recipe.start})`;
  const legacyAllowedRuns = (): string[] => ((kept) => (Array.isArray(kept) ? kept.filter((one): one is string => typeof one === 'string') : typeof kept === 'string' ? [kept] : []))(env.state.get<unknown>(RUN_ALLOWED));
  const commandsAllowed = (recipe: { start: string; stop: string }): boolean => {
    const root = rootOf();
    if (root) {
      const key = runConsentKey(root, recipe);
      // Explicit consent check (`get === 'allow'`), never bypassed by `permissions: 'auto'`
      if (runtime.consents.get(key) === 'allow') {
        return true;
      }
      const asked = `${recipe.start}\n${recipe.stop}`;
      const legacy = legacyAllowedRuns();
      if (legacy.includes(asked)) {
        runtime.consents.set(key, runConsentLabel(root, recipe), 'allow');
        const rest = legacy.filter((one) => one !== asked);
        env.state.set(RUN_ALLOWED, rest.length ? rest : undefined);
        return true;
      }
      return false;
    }
    return legacyAllowedRuns().includes(`${recipe.start}\n${recipe.stop}`);
  };
  const allowCommands = (recipe: { start: string; stop: string }): void => {
    const root = rootOf();
    if (root) {
      runtime.consents.set(runConsentKey(root, recipe), runConsentLabel(root, recipe), 'allow');
      return;
    }
    const asked = `${recipe.start}\n${recipe.stop}`;
    env.state.set(RUN_ALLOWED, [...legacyAllowedRuns().filter((one) => one !== asked), asked].slice(-5));
  };
  /**
   * The recipe's commands are run only once the owner has allowed them, asked once and again when they change: for a
   * start, and for stopping a product Relay did not start. Asked in the app's dialog only when the owner clicked; an
   * agent's run (`byAgent`) is never asked in a dialog: its card in the chat is the asking (`allowCommands`).
   */
  const allowRun = async (recipe: { start: string; stop: string }, byAgent = false): Promise<boolean> => {
    if (commandsAllowed(recipe)) {
      return true;
    }
    if (byAgent) {
      return false;
    }
    const allowed = await env.confirm({ message: 'Run this project with these commands?', detail: `To start it:\n${recipe.start}\n\nTo stop it:\n${recipe.stop}\n\nRelay runs them for you from now on. You are asked again if they change.`, action: 'Allow' });
    if (allowed) {
      allowCommands(recipe);
    }
    return allowed;
  };
  const NEWS = 'relay.plan.finished';
  const FRESH_MS = 10 * 60_000;
  const NEWS_MS = 24 * 60 * 60_000;
  let finished = env.state.get<Finished[]>(NEWS) ?? [];
  // (every job ever looked at, so one trimmed from the list is not taken for new and announced again)
  const SEEN = 'relay.plan.seenRuns';
  const seen = new Set<string>(env.state.get<string[]>(SEEN) ?? finished.map((entry) => entry.runId));
  const saveFinished = () => {
    finished.forEach((entry) => seen.add(entry.runId));
    env.state.set(NEWS, (finished = finished.slice(-50)));
    env.state.set(SEEN, [...seen].slice(-2000));
  };
  const UNTICKED = 'relay.plan.unticked';
  let unticked: Record<string, string | undefined> = env.state.get<Record<string, string | undefined>>(UNTICKED) ?? {};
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
    // (the old loop's news of finished jobs: never kept on a project on the new core, where its records say what is done)
    const oldLoop = !runtime.newCore.on(root);
    const unseen = [...latest].filter(([, run]) => oldLoop && !seen.has(run.id) && !finished.some((entry) => entry.runId === run.id) && !runtime.activity.building(run.id));
    let changedNews = false;
    if (!oldLoop && finished.length) {
      finished = [];
      changedNews = true;
    }
    if (unseen.length) {
      const { roadmap } = load(root);
      for (const [specPath, run] of unseen) {
        const slice = findSlice(roadmap, specPath)?.slice;
        // Only the job report counts: a tick by hand makes a slice done, it does not make a job's work checked
        if (!slice || slice.receipt?.run !== run.id || !receiptVerified(slice.receipt, slice.spec)) {
          continue;
        }
        const ended = Math.max(0, ...runtime.orchestration.listLoops(run.id).map((loop) => loop.endedAt ?? 0));
        // (a slice finished long before Relay first looked is recorded, not announced, and its chat is left alone)
        const old = runtime.now() - ended > FRESH_MS;
        finished.push({ runId: run.id, specPath, title: slice.title, at: ended || runtime.now(), sessionId: run.coordinatorSessionId, chatDone: old, dismissed: old, landed: old && !holdsWork(run.id) });
        changedNews = true;
      }
    }
    // More work in a job already seen (a follow-up built in the same chat): it is new again, to be announced and added
    for (const entry of finished) {
      const loops = runtime.orchestration.listLoops(entry.runId);
      const ended = Math.max(0, ...loops.map((loop) => loop.endedAt ?? 0));
      // (only when the follow-up was itself approved: work sent back, or stopped, is not announced or added)
      const lastEnded = [...loops].filter((loop) => loop.endedAt).sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0)).at(-1);
      if (ended > entry.at && lastEnded?.state === 'approved' && !runtime.activity.building(entry.runId) && holdsWork(entry.runId) && landingOf(entry)?.state !== 'adding') {
        Object.assign(entry, { at: ended, landed: false, chatDone: false, dismissed: false, fixing: undefined });
        runtime.orchestration.setLanding(entry.runId, null);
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
      const asking = runtime.journal.openQuestions(session.id).length > 0;
      // (a chat in charge of other work still under way is not done, whatever this one slice did)
      // (nor while an agent it handed work to is still at it: a knowledge check after the build, say)
      const stillRunning = runtime.activity.inCharge(session.id);
      if (spoke && !asking && !stillRunning && !runtime.chatBusy(session.id)) {
        entry.chatDone = true;
        changedNews = true;
        void runtime.request('session.setDone', { sessionId: session.id, done: true }).then((answer) => {
          if (!answer.ok) {
            // (refused because something in it started working again: looked at again later)
            entry.chatDone = false;
          }
        });
      }
    }
    if (changedNews) {
      saveFinished();
      changed();
    }
    // A slice that is merged (its record says done: the one rule) is ticked in its milestone's list, so the plan's
    // pages say what the screens say; on the new core too, where nothing writes a job report (the setting can leave
    // the ticks to the user). One the owner unticked is not ticked again until a newer build of it is merged
    if (settings.tickWhenDone()) {
      const { roadmap } = load(root);
      let ticked = false;
      for (const milestone of roadmap.milestones) {
        for (const slice of milestone.slices) {
          const record = runtime.sliceRecords.get(root, slice.specPath);
          if (!milestone.roadmapPath || slice.checked || record?.state !== 'done' || (slice.specPath in unticked && unticked[slice.specPath] !== undefined && unticked[slice.specPath] === (record.runId ?? ''))) {
            continue;
          }
          ticked = tickSliceChecklistItem(recordPath(root, milestone.roadmapPath), slice.specFile, true, planFiles(root)).changed || ticked;
        }
      }
      if (ticked) {
        changed();
      }
    }
    // Work that was handed back to be fixed: once its chat has finished with it, adding is tried again, once
    for (const entry of finished.filter((candidate) => candidate.fixing && landingOf(candidate) && landingOf(candidate)?.state !== 'adding')) {
      const session = runtime.journal.getSession(entry.sessionId);
      if (session && !runtime.chatBusy(session.id) && hadLastWord(runtime.journal.listTurns(session.id).at(-1), entry.fixing as number)) {
        entry.fixing = undefined;
        void landNow(entry);
      }
    }
    // A failure the owner handed to the agent in charge: once that chat has finished with it, it is tried again, once
    for (const [key, fix] of [...handed]) {
      if (!runtime.chatBusy(fix.sessionId) && hadLastWord(runtime.journal.listTurns(fix.sessionId).at(-1), fix.at)) {
        handed.delete(key);
        void fix.again();
      }
    }
    // (approved work is merged by the engine itself, the moment it is approved: see SliceRecords. Nothing here starts it.)
  };
  /** Failures handed to the agent in charge ("Fix it with Lead"): the chat that has each, since when, and how it is tried again. */
  const handed = new Map<string, { sessionId: string; at: number; again(): Promise<unknown> }>();
  let settling: NodeJS.Timeout | undefined;
  const settleSoon = () => (settling ??= setTimeout(() => ((settling = undefined), settle()), 1500));
  // (not for how full an agent's memory is: nothing settled here reads it, and it comes many times a turn)
  env.onDispose(runtime.onChange((event) => (event.table === 'runs' || event.table === 'loops' || event.table === 'turns' || event.table === 'sessions') && !contextOnly(event) && settleSoon()));
  settleLater = settleSoon;
  // (stopped with the plan: nothing it scheduled runs after the store has closed)
  env.onDispose(() => (clearTimeout(settling), clearTimeout(timer)));
  settleSoon();

  /** Starts a chat with the agent in charge and gives it its first message. */
  /** The chat the last `ask` opened. */
  let asked: string | undefined;
  const ask = async (text: string, title: string, what?: string, /** Said in the project's own chat, where the owner already talks to the agent in charge, not in a chat of its own. */ here = false): Promise<string | null> => {
    asked = undefined;
    const root = rootOf();
    const agent = lead();
    if (!root || !agent) {
      return !root ? 'Open a project folder first.' : 'There is no agent to give this to. Add one on the Agents page.';
    }
    const opened = here ? await runtime.request('project.chat', { cwd: root, agentName: agent }) : await runtime.request('session.open', { agentName: agent, cwd: root });
    if (!opened.ok) {
      return opened.error.issues[0] || 'The agent could not be started.';
    }
    // (in the app the records are outside the project: the agent is told where they really are)
    const sent = await runtime.request('session.send', { sessionId: opened.value.id, text: recordsInProject(root) ? text : text.replace(/(^|[\s`("'])\.relay\//g, `$1${recordsShown(root)}/`) });
    if (here && !sent.ok) {
      // (the project's chat failed or was cut off, and is the owner's to resume: nothing was handed over)
      return 'Lead\'s chat is not running. Open Project, resume it, and try this again.';
    }
    asked = opened.value.id;
    // (named for what it is for, so it can be told apart on the Dashboard and in History; the project's chat has no name)
    if (!here) {
      await runtime.request('session.setTitle', { sessionId: opened.value.id, title });
    }
    if (what !== undefined) {
      planning = { ...planning, [what.toLowerCase()]: opened.value.id };
      env.state.set(PLANNING, planning);
      changed();
    }
    openChat(opened.value.id);
    return null;
  };

  const start = async (specPath: string, title: string): Promise<string | null> => {
    const root = rootOf();
    const agent = lead();
    if (!root || !agent) {
      return !root ? 'Open a project folder first.' : 'There is no agent to build it. Add one on the Agents page.';
    }
    const answer = await runtime.request('slice.start', { specPath, cwd: root, agentName: agent });
    if (!answer.ok) {
      return answer.error.issues[0] || 'The slice could not be started.';
    }
    // The chat is named after the slice it builds, not after the instruction Relay gave it
    // (the slice is on Relay's Slices list from here on, with its chat one click away: no tab is opened for it)
    await runtime.request('session.setTitle', { sessionId: answer.value.sessionId, title: `Build: ${title}` });
    return null;
  };

  /** Why a check is not met, from the engine's short reason, in plain words. */
  const whyNotMet = (reason: string | null): string =>
    ({
      'claimed-not-met': 'The reviewers found it is not met.',
      'no-claim': 'The reviewers did not say whether it is met.',
      'no-evidence': 'It was said to be met, with no file to show it.',
      'evidence-missing': 'The files named to show it are not there.',
      'evidence-outside': 'The files named to show it are not in the project.',
      'check-not-passed': 'The tests did not pass on this code.',
      'no-covering-test': 'No passing test covers it: what was shown is not one of the project\'s tests.',
      'covering-test-missing': 'The test named to cover it is not there.',
    })[reason ?? ''] ?? 'Not shown to be met.';

  type Loaded = ReturnType<typeof load>;
  interface PlanShared {
    records: Map<string, ReturnType<typeof runtime.sliceRecords.view>>;
    core: ReturnType<typeof runtime.newCore.view>;
    switching: boolean;
    testCommand: string | undefined;
    product(): ReturnType<typeof runtime.product.view>;
    riskRules(): ReturnType<typeof projectRiskRules>;
  }
  /** One milestone as the tab shows it. */
  const milestoneView = (root: string, milestone: Loaded['roadmap']['milestones'][number], active: Loaded['active'], limit: number, shared: PlanShared): Plan['milestones'][number] => {
          const { records, core, switching, testCommand, product, riskRules } = shared;
          // (why a slice asked for has not started, when it is only that the project cannot be built yet: the one sentence, `waitsToBuild`;
          // or that Relay is moving the project to its new core this minute: `waitsForSwitch`)
          const held = (specPath: string): string | undefined => (switching ? waitsForSwitch(core) : core?.need && runtime.newCore.holds(root, specPath) ? waitsToBuild(core) : undefined);
          const beingPlanned = planningNow(milestone.id);
          const standing = beingPlanned ? { label: 'Being planned', tone: 'working' as const, hint: 'An agent is writing its slices and their specs now. They appear here as they are written.' } : milestoneStanding(milestone);
          const steps = sliceSteps(milestone.slices);
          // (finished is merged: the one rule a dependency is read by too, `isIn` below and `shipped` in deriveSliceStatus.
          // A slice the engine has a record of is finished when its record says done; one with none, when it was ticked)
          const isFinished = (slice: (typeof milestone.slices)[number]) => (records.has(slice.specPath) ? records.get(slice.specPath)?.state === 'done' : slice.checked);
          const building = milestone.slices.some((slice) => slice.status === 'building');
          const inOrder = [...milestone.slices].sort((a, b) => (steps.get(a.specPath)?.step ?? 1) - (steps.get(b.specPath)?.step ?? 1));
          // (one with a record has been started: failed, it is tried again with Retry, not built afresh in a slot of its own)
          const buildable = beingPlanned ? [] : inOrder.filter((slice) => !isFinished(slice) && !records.has(slice.specPath) && slice.status !== 'building' && !!slice.spec && slice.unblocked);
          // One at a time where builds share the folder; up to the limit where each has its own copy
          const room = inGit ? active.length < limit : active.length === 0 && !building;
          // Slices are only built side by side when they say which files they change and those do not
          // meet: otherwise their work would clash when it is added to the project
          const underWay = milestone.slices.filter((slice) => slice.status === 'building' || active.some((entry) => entry.specPath.replace(/\\/g, '/') === slice.specPath));
          const apart = (slice: (typeof milestone.slices)[number], others: typeof milestone.slices) => others.every((other) => !lanesOverlap(slice.lanes, other.lanes));
          const next = room ? buildable.find((slice) => apart(slice, underWay)) : undefined;
          const ready: typeof milestone.slices = [];
          const slots = inGit ? Math.max(0, limit - active.length) : room ? 1 : 0;
          // (a plan with its checks written is ready to build: nothing is agreed first, decision 7)
          for (const slice of buildable) {
            if (ready.length < slots && apart(slice, [...underWay, ...ready])) {
              ready.push(slice);
            }
          }
          const made = {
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
            ready: ready.map((slice) => slice.specPath),
            serial: inGit && buildable.length > 1 && buildable.some((slice, index) => buildable.slice(index + 1).some((other) => lanesOverlap(slice.lanes, other.lanes))),
            // (its release, once its last slice is merged and the project has a way to be released)
            release: runtime.releases.view(root, milestone.id),
            record: ((found) => (found ? { branch: found.branch, baseBranch: found.baseBranch, state: found.state, reason: found.reason, mergeCommit: found.mergeCommit, mergedAt: found.mergedAt, failure: runtime.milestones.failureOf(found) } : null))(runtime.milestones.get(root, milestone.id)),
            slices: milestone.slices.map((slice) => {
              const titleOf = (dependency: string) => milestone.slices.find((other) => other.specFile === dependency || other.specPath === dependency || path.posix.basename(other.specFile) === path.posix.basename(dependency));
              // (a slice it needs is in when it is merged: its record says done, or, never started, it was ticked off. The one
              // reading every screen and both of the agents' tools make of a slice, `slicePhase`: never "approved", never a receipt)
              const isIn = (other: (typeof milestone.slices)[number] | undefined) => !!other && (records.has(other.specPath) ? records.get(other.specPath)?.state === 'done' : other.checked);
              const running = active.find((entry) => entry.specPath.replace(/\\/g, '/') === slice.specPath);
              const report = slice.receipt;
              const record = records.get(slice.specPath) ?? null;
              // Where each of its checks stands, as last ruled on the plan as it is now; and the tasks its builder has ticked
              const ruled = new Map((record ? runtime.sliceRecords.checks(root, slice.specPath) : []).filter((check) => check.spec === slice.spec?.bodyHash).map((check) => [check.checkId, check]));
              const ticked = new Set(record ? runtime.sliceRecords.tasksDone(root, slice.specPath) : []);
              const waitsFor = slice.depends.filter((dependency) => !isIn(titleOf(dependency))).map((dependency) => titleOf(dependency)?.title ?? dependency);
              // Its one status line: from its record once it has been started; before that, what it is waiting on
              const line = record
                ? sliceLine(record)
                : slice.checked
                  ? 'Done'
                  : waitsFor.length
                    ? `Plan · waits for ${waitsFor.join(', ')}`
                    : // (asked to be built, and held only because the project cannot be built yet: said on its own line, never as a failure)
                      queue.includes(slice.specPath) && held(slice.specPath)
                      ? `Plan · ${held(slice.specPath)}`
                    : !slice.spec
                      ? 'Plan · its spec is not written yet'
                      : 'Plan · ready to build';
              return {
                specPath: slice.specPath,
                specFile: slice.specFile,
                title: slice.title,
                record,
                // (its record's size once its build decided it; before it is built, the same rule from its lanes)
                checkSize: record
                  ? (record.tier ?? null)
                  : slice.checked
                    ? null
                    : riskOf({ files: (slice.spec?.lanes.length ? slice.spec.lanes : slice.lanes).map((file) => ({ path: file })), planned: true }, { ...riskRules(), noTests: !testCommand, namedReviewers: (slice.spec?.reviewers ?? []).length }).tier,
                line,
                hasSpec: !!slice.spec,
                step: steps.get(slice.specPath)?.step ?? 1,
                needs: steps.get(slice.specPath)?.needs ?? [],
                unlocks: steps.get(slice.specPath)?.unlocks ?? [],
                status: running ? 'building' : slice.status,
                checked: slice.checked,
                blockedOn: slice.depends.filter((dependency) => !isIn(titleOf(dependency))).map((dependency) => titleOf(dependency)?.title ?? dependency),
                acceptance: { total: slice.spec?.acceptance.length ?? 0 },
                outcome: slice.spec?.outcome ?? null,
                checks: (slice.spec?.acceptance ?? []).map((item) => {
                  const ruling = ruled.get(item.id);
                  // (met only on the code as it is now: a ruling made on older code no longer counts)
                  const older = !!ruling?.stamp && !!record?.stamp && ruling.stamp !== record.stamp && record.state !== 'done' && record.state !== 'merging';
                  return { id: item.id, text: item.text, kind: item.kind, status: older ? ('unknown' as const) : (ruling?.status ?? null), why: older ? 'Its evidence is from older code: it is ruled on again at the next review.' : ruling?.status && ruling.status !== 'met' ? whyNotMet(ruling.reason) : null, evidence: older ? [] : (ruling?.evidence ?? []) };
                }),
                evidence: record ? runtime.sliceRecords.evidence(root, slice.specPath).map((entry) => (entry.kind === 'review' && entry.result !== 'passed' ? { ...entry, text: whyNotMet(entry.text || null) } : entry)) : [],
                revisions: record ? runtime.sliceRecords.revisions(root, slice.specPath) : [],
                // (each done by the one rule: ticked in the plan, by its builder as it went, or the slice finished, `isFinished`)
                tasks: tasksDone(slice.spec?.tasks ?? [], { ticked, merged: isFinished(slice) }),
                // (done: its card, from the engine's one reading; the product is read once for the milestone)
                delivered: record?.state === 'done' ? runtime.delivered(root, slice.specPath, { met: (slice.spec?.acceptance ?? []).filter((item) => ruled.get(item.id)?.status === 'met').length, total: slice.spec?.acceptance.length ?? 0 }, product()) : null,
                follows: slice.spec?.follows ?? null,
                reverts: slice.spec?.reverts ?? null,
                report: report?.file ? { path: path.relative(root, report.file).replace(/\\/g, '/'), date: report.date, verdict: report.verdict, tries: report.rounds } : null,
                noTests: !!report && report.checkPassed === undefined,
                landing: ((): { state: 'waiting' | 'adding' | 'clash' | 'tests_failed' | 'refused' | 'blocked' | 'in_the_way'; files: string[]; text: string } | null => {
                  const entry = finished.filter((candidate) => candidate.specPath === slice.specPath).at(-1);
                  if (!entry || landedOf(entry) || !holdsWork(entry.runId)) {
                    return null;
                  }
                  return landingOf(entry) ?? { state: 'waiting', files: [], text: '' };
                })(),
                runId: running?.runId ?? null,
                queued: queue.includes(slice.specPath),
                copyRunId: running?.runId ?? ((): string | null => {
                  const entry = finished.filter((candidate) => candidate.specPath === slice.specPath).at(-1);
                  return entry && !landedOf(entry) && holdsWork(entry.runId) ? entry.runId : null;
                })(),
                sessionId: running?.sessionId ?? null,
                chatId: running?.sessionId ?? ((runId) => {
                  const chat = runId ? runtime.orchestration.getRun(runId)?.coordinatorSessionId : undefined;
                  return chat && runtime.journal.getSession(chat) ? chat : null;
                })(record?.runId),
              };
            }),
          };
          // How far it is and how it stands are said one way, for every screen (src/shared/needs.ts): from its slices'
          // records, where done means merged. What the roadmap's files say only names one with no slices yet
          const stands = standingForAll(made, standing.label);
          return { ...made, done: milestoneProgress(made).done, status: stands.word, tone: ({ done: 'done', work: 'working', needs: 'waiting', bad: 'waiting', quiet: 'idle' } as const)[stands.tone] };
  };

  let starting: Promise<unknown> = Promise.resolve();
  const service = {
    get(): Plan {
      const root = rootOf();
      if (!root) {
        return { title: 'Plan', hasRoadmap: false, hasProject: false, planning: null, milestones: [], total: 0, done: 0, parallel: false, limit: 1, check: null, news: [], recent: [], problems: [] };
      }
      const sliceRecordList = runtime.sliceRecords.list(root);
      const { active, roadmap } = load(root, sliceRecordList);
      const records = new Map(sliceRecordList.map((record) => [record.specPath, runtime.sliceRecords.view(record)]));
      const core = runtime.newCore.view(root);
      const switching = runtime.newCore.switching(root);
      const testCommand = runtime.testCommandOf(root);
      let productRead: ReturnType<typeof runtime.product.view> | undefined;
      let rulesRead: ReturnType<typeof projectRiskRules> | undefined;
      const shared: PlanShared = {
        records,
        core,
        switching,
        testCommand,
        product: () => (productRead ??= runtime.product.view(root)),
        riskRules: () => (rulesRead ??= projectRiskRules()),
      };
      const limit = settings.buildAtOnce();
      // (each milestone's short tag: given once by the engine and kept, read here for every screen)
      const tags = runtime.milestoneTags.of(root, roadmap.milestones.map((milestone) => milestone.id));
      const milestones = roadmap.milestones.map((milestone) => ({ ...milestoneView(root, milestone, active, limit, shared), tag: tags.get(milestone.id) }));
      // What was just finished: the newest job of each slice, one line per milestone (its latest), and only for a day
      const lines = new Map<string, Plan['news'][number]>();
      for (const entry of [...finished].sort((a, b) => a.at - b.at)) {
        const found = findSlice(roadmap, entry.specPath);
        if (entry.dismissed || !found || runtime.now() - entry.at > NEWS_MS) {
          continue;
        }
        const view = milestones.find((milestone) => milestone.id === found.milestone.id);
        const next = view?.slices.find((slice) => slice.specPath === view.next);
        const report = found.slice.receipt?.file;
        lines.set(found.milestone.id, { specPath: entry.specPath, title: found.slice.title, at: entry.at, sessionId: entry.sessionId, reportPath: report ? path.relative(root, report).replace(/\\/g, '/') : null, next: next ? { specPath: next.specPath, title: next.title } : null });
      }
      const news = [...lines.values()].sort((a, b) => b.at - a.at).slice(0, 3);
      // (every slice built and checked, newest first: not only one per milestone, nor only today's)
      const recent = [...finished]
        .sort((a, b) => b.at - a.at)
        .map((entry) => ({ entry, found: findSlice(roadmap, entry.specPath) }))
        .filter(({ found }) => !!found)
        .slice(0, 5)
        .map(({ entry, found }) => {
          const report = found?.slice.receipt?.run === entry.runId ? found.slice.receipt?.file : undefined;
          return { specPath: entry.specPath, title: found?.slice.title ?? entry.title, at: entry.at, sessionId: entry.sessionId, reportPath: report ? path.relative(root, report).replace(/\\/g, '/') : null };
        });
      return {
        title: roadmap.project?.title ?? 'Plan',
        hasRoadmap: !!roadmap.project || roadmap.milestones.length > 0,
        hasProject: true,
        planning: planningNow(''),
        // (how far the whole plan is: its milestones' own count, where done means merged)
        ...planProgress({ milestones }),
        parallel: inGit,
        limit,
        check: testCommand ?? null,
        // (on the new core "no tests" is what the baseline found, not a guess from the files: it installs, and has none)
        offerTests: (runtime.newCore.on(root) ? runtime.newCore.baselineOf(root)?.state === 'no_tests' : !testCommand) && !runtime.projectState.get(`${OFFER_KEY}:${root}`),
        core,
        news,
        recent,
        // (a slice listed before its spec is written is shown on its row, not as a fault)
        problems: roadmap.errors.filter((problem) => !/: spec \S+ not found$/.test(problem)),
        milestones,
      };
    },
    /**
     * Builds a slice from its plan as it is written. Nothing is agreed first (decision 7): a plan with its checks
     * written is ready to build.
     */
    build(specPath: string): Promise<{ problem: string | null; waits?: boolean }> {
      // One at a time: two clicks close together must not both pass the checks below before either build exists
      const next = starting.then(() => this.buildOne(specPath));
      starting = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    async buildOne(specPath: string): Promise<{ problem: string | null; waits?: boolean }> {
      await lookForGit();
      const root = rootOf();
      if (!root) {
        return { problem: 'Open a project folder first.' };
      }
      const slice = findSlice(load(root).roadmap, specPath)?.slice;
      if (!slice) {
        return { problem: `${specPath} is not a slice of this project's roadmap.` };
      }
      if (!slice.spec) {
        return { problem: 'Its spec has not been written yet, so there is nothing to build from.' };
      }
      if (!slice.unblocked && slice.depends.length) {
        return { problem: 'This slice is locked until the slices it needs are done.', waits: true };
      }
      if (slice.status === 'building') {
        return { problem: 'Nothing to do: this slice is already being built again. Its agent in charge started it; it is under Active.' };
      }
      // (built and checked, with its work still on its way into the project: a second build would clash with it)
      if (finished.some((entry) => entry.specPath === slice.specPath && !landedOf(entry) && holdsWork(entry.runId))) {
        return { problem: 'This slice is built and checked, and its work is still to be added to the project. Add it (or put it aside) before building it again.' };
      }
      // A project Relay is moving to its new core this minute starts nothing new on the old path: it would hold the
      // switch up until it was merged. It waits, and starts on the new core once the project is switched (or as before, if it is not)
      if (runtime.newCore.switching(root)) {
        return { problem: SWITCHING_HOLDS, waits: true };
      }
      // The new core: no baseline, no builds. Said here once, in plain words, with what is missing (the plan's `core.need`)
      const held = runtime.newCore.holds(root, slice.specPath);
      if (held) {
        return { problem: held, waits: true };
      }
      // Builds that share the folder would write over each other; builds with their own copy are limited in number
      const under = runtime.activeSpecs().length;
      const limit = settings.buildAtOnce();
      if (!inGit && under > 0) {
        return { problem: 'This folder is not in git, so builds here run one at a time. Wait for the one under way to finish.', waits: true };
      }
      if (inGit && under >= limit) {
        return { problem: `${under} builds are already under way in this project, the most at once. This one starts when one of them finishes.`, waits: true };
      }
      const clashing = runtime.activeSpecs().map((entry) => findSlice(load(root).roadmap, entry.specPath.replace(/\\/g, '/'))?.slice).find((other) => other && other.specPath !== slice.specPath && lanesOverlap(slice.lanes, other.lanes));
      if (clashing) {
        return { problem: `"${clashing.title}" is being built and may change the same files, so this one starts when that is done. (Slices are built side by side only when each says which files it changes, with "lanes:" in the milestone's list, and those do not meet.)`, waits: true };
      }
      // (the plan is taken as written: nothing is stamped on it, and nothing is agreed first)
      return { problem: await start(specPath, slice.title) };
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
      const command = await env.ask({
        title: 'How are this project\'s tests run?',
        prompt: 'The command, as you would type it in a terminal from the project folder. Relay runs it after each build, and asks you before the first time.',
        placeHolder: 'For example: npm test, or node --test calculator/',
        value: resolveProjectCheck(root).command ?? '',
      });
      if (command === undefined) {
        return null;
      }
      const rules = path.join(recordsRoot(root), 'rules.md');
      const written = withCheckCommand(fs.existsSync(rules) ? fs.readFileSync(rules, 'utf8') : '', command);
      try {
        fs.mkdirSync(recordsRoot(root), { recursive: true });
        fs.writeFileSync(rules, written);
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
    /** Starts every slice of a milestone that is ready, up to the limit on builds at once. */
    async buildReady(id: string): Promise<{ problem: string | null; said: string | null }> {
      const milestone = this.get().milestones.find((candidate) => candidate.id === id);
      if (!milestone) {
        return { problem: 'That milestone is no longer in the plan.', said: null };
      }
      const limit = settings.buildAtOnce();
      const under = runtime.activeSpecs().length;
      const room = Math.max(0, limit - under);
      const wanted = milestone.ready.slice(0, room);
      let started = 0;
      let problem: string | null = null;
      for (const specPath of wanted) {
        const answer = await this.build(specPath);
        if (answer.problem) {
          problem = answer.problem;
          break;
        }
        started++;
      }
      const left = milestone.ready.length - started;
      const said = [started ? `Started ${started} ${started === 1 ? 'build' : 'builds'}.` : '', left > 0 && !problem ? `${left} more ${left === 1 ? 'is' : 'are'} ready and will fit once one finishes.` : ''].filter(Boolean).join(' ');
      return { problem, said: said || null };
    },
    /** Adds a slice's built and checked work to the project, or tries again after it was stopped. */
    async land(specPath: string): Promise<string | null> {
      const entry = finished.filter((candidate) => candidate.specPath === specPath).at(-1);
      if (!entry || !holdsWork(entry.runId)) {
        return 'There is nothing of this slice waiting to be added.';
      }
      if (landingOf(entry)?.state === 'adding') {
        return null; // (already being added)
      }
      await landNow(entry);
      return null;
    },
    /** Home's "Run the product": the recipe, what can be run, and what is running. */
    async runGet(): Promise<ProductView> {
      const root = rootOf();
      const view = root ? await runtime.request('product.get', { project: root }) : undefined;
      return view?.ok ? view.value : { recipe: null, problem: null, targets: [], run: null };
    },
    /** Whether the owner has allowed Relay to run these commands (an agent puts a card up before it runs them). */
    commandsAllowed,
    /** The owner's click on an agent's card allowed these commands, exactly as the card showed them. */
    allowCommands,
    /**
     * Starts the product from main or a milestone. The recipe's commands are run only once the user has allowed them
     * (asked again when they change); for an agent (`byAgent`) never in a dialog: not allowed yet is a problem, said.
     */
    async runStart(target: string, byAgent = false): Promise<string | null> {
      const root = rootOf();
      const view = root ? await runtime.request('product.get', { project: root }) : undefined;
      if (!root || !view?.ok || !view.value.recipe) {
        return view?.ok ? (view.value.problem ?? 'Relay does not know how to run this project yet.') : 'Open a project folder first.';
      }
      if (!(await allowRun(view.value.recipe, byAgent))) {
        return byAgent ? RUN_NOT_ALLOWED : null;
      }
      const started = await runtime.request('product.start', { project: root, target });
      changed();
      return started.ok ? null : (started.error.issues[0] ?? 'It could not be started.');
    },
    async runStop(byAgent = false): Promise<string | null> {
      const root = rootOf();
      const before = root ? await runtime.request('product.get', { project: root }) : undefined;
      // (one Relay did not start is stopped with the project's stop command: allowed first, as its start is)
      if (before?.ok && before.value.run?.outside && before.value.recipe && !(await allowRun(before.value.recipe, byAgent))) {
        return byAgent ? RUN_NOT_ALLOWED : null;
      }
      const stopped = root ? await runtime.request('product.stop', { project: root }) : undefined;
      changed();
      if (!stopped?.ok) {
        return 'It could not be stopped.';
      }
      // (what was found, never a bare "try again": its stop command ran, and it is still up)
      return stopped.value.run?.outside ? `It is still running. Relay ran its stop command (${stopped.value.recipe?.stop ?? 'none'}), and that did not stop what was started outside Relay. Stop it where you started it.` : null;
    },
    /** Opens the running product in the browser. */
    async runOpen(): Promise<void> {
      const root = rootOf();
      const view = root ? await runtime.request('product.get', { project: root }) : undefined;
      const url = view?.ok ? (view.value.run?.url ?? view.value.recipe?.url) : undefined;
      if (url) {
        await env.openExternal(url);
      }
    },
    /** The product's services (Product › Services). */
    async runServices(): Promise<ProductService[]> {
      const root = rootOf();
      const read = root ? await runtime.request('product.services', { project: root }) : undefined;
      return read?.ok ? read.value : [];
    },
    /** A service's log, newest last. */
    async runServiceLog(name: string): Promise<string> {
      const root = rootOf();
      const read = root ? await runtime.request('product.serviceLog', { project: root, name }) : undefined;
      return (read?.ok && read.value.log) || '';
    },
    /** Restarts one service, or the whole product ("app"). */
    async runRestartService(name: string): Promise<string | null> {
      const root = rootOf();
      const done = root ? await runtime.request('product.restartService', { project: root, name }) : undefined;
      changed();
      return done?.ok ? done.value.problem : 'It could not be restarted.';
    },
    /** Refreshes the running product now by the recipe's refresh rules: all, or those for the paths given. */
    async runRefresh(paths?: string[]): Promise<{ ok: boolean; text: string }> {
      const root = rootOf();
      const done = root ? await runtime.request('product.refresh', { project: root, ...(paths?.length ? { paths } : {}) }) : undefined;
      changed();
      return done?.ok ? done.value : { ok: false, text: 'no project folder is open' };
    },
    /** Backs up the owner's data now (Product › Your data). */
    async runBackup(): Promise<string | null> {
      const root = rootOf();
      const done = root ? await runtime.request('product.backup', { project: root }) : undefined;
      changed();
      return done?.ok ? done.value.problem : 'It could not be backed up.';
    },
    /** Puts the owner's data back from a backup, after asking: the product is stopped, and started again if it ran. */
    async runRestore(id: string): Promise<{ problem: string | null; cancelled?: boolean }> {
      const root = rootOf();
      const view = root ? await runtime.request('product.get', { project: root }) : undefined;
      const backup = view?.ok ? view.value.backups?.find((one) => one.id === id) : undefined;
      if (!root || !backup) {
        return { problem: 'That backup is not there any more.' };
      }
      const when = new Date(backup.at).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      const sure = await env.confirm({ message: `Restore your data from ${when}?`, detail: `Relay stops the product, puts your data back as it was then (${backup.why}), and starts it again if it was running. Your data as it is now is backed up first, so this can be undone.`, action: 'Restore' });
      if (!sure) {
        return { problem: null, cancelled: true };
      }
      const done = await runtime.request('product.restore', { project: root, id });
      changed();
      return { problem: done.ok ? done.value.problem : 'It could not be restored.' };
    },
    /** Restarts the whole product: stopped with its stop command, then started again from the project. */
    async runRestart(byAgent = false): Promise<string | null> {
      const stopped = await this.runStop(byAgent);
      return stopped ?? (await this.runStart(MAIN_TARGET, byAgent));
    },
    /** What the last start or stop printed, beside the chat. */
    /** What starting the product printed, as text. */
    async runLogText(): Promise<string> {
      const root = rootOf();
      const read = root ? await runtime.request('product.log', { project: root }) : undefined;
      return (read?.ok && read.value.log) || 'It printed nothing.';
    },
    async runLog(): Promise<void> {
      const root = rootOf();
      const read = root ? await runtime.request('product.log', { project: root }) : undefined;
      await env.showText((read?.ok && read.value.log) || 'It printed nothing.', 'log');
    },
    /** Run › How it runs › Save: the recipe checked and saved by the engine's one rule (`ProductRuns.saveRecipe`). */
    async runSaveRecipe(recipe: RunRecipe): Promise<{ problem: string | null; field?: 'start' | 'stop' | 'url' | 'backup' | 'restore' | 'refresh' }> {
      const root = rootOf();
      if (!root) {
        return { problem: 'Open a project folder first.' };
      }
      const saved = await runtime.request('product.saveRecipe', { project: root, recipe });
      changed();
      return saved.ok ? saved.value : { problem: saved.error.issues[0] ?? 'It could not be saved.' };
    },
    /** "Restart it with the new command": stopped, then started with the saved recipe; the one before is put back when that fails. */
    async runRestartNew(): Promise<string | null> {
      const root = rootOf();
      const view = root ? await runtime.request('product.get', { project: root }) : undefined;
      if (!root || !view?.ok || !view.value.recipe) {
        return 'Relay does not know how to run this project yet.';
      }
      const stopped = await this.runStop();
      if (stopped) {
        return stopped;
      }
      if (!(await allowRun(view.value.recipe))) {
        return null;
      }
      const started = await runtime.request('product.startNew', { project: root });
      changed();
      return started.ok ? null : (started.error.issues[0] ?? 'It could not be started.');
    },
    /**
     * "Let Lead fix it, then start again"on a start that failed (or, for its port, "Let Lead free the port, then
     * start"): Lead is given what failed, what it found and the last lines, in the project's chat. A change to the
     * project goes through a slice in Side Requests, never an edit of Lead's own; Lead starts the product again once it
     * is in, with product_run.
     */
    async runFix(): Promise<string | null> {
      const root = rootOf();
      const view = root ? await runtime.request('product.get', { project: root }) : undefined;
      const failure = view?.ok ? view.value.run?.start?.failure : undefined;
      // (a refresh after a merge that failed, on a product that still runs: "Let Lead fix the refresh")
      const refresh = view?.ok && view.value.run?.state === 'running' ? view.value.refresh : undefined;
      if (refresh?.failure) {
        return ask(
          [
            `After a merge, Relay refreshed the running product so that it runs the new code, and that failed. ${refresh.failure.what}`,
            refresh.failure.found ? `What you found when you read it: ${refresh.failure.found}` : '',
            refresh.failure.lines ? `The end of what it printed:\n\n${refresh.failure.lines.slice(-3000)}` : '',
            `What Relay does after a merge is the "refresh" of how the product runs: ${JSON.stringify(view?.ok ? (view.value.recipe?.refresh ?? []) : [])}.`,
            'Find out what stops it. If the rules are wrong, correct them with run_recipe_save (refresh). If the project itself must change (its scripts, its compose files), write that as a slice with slice_save in Side Requests and start it with slice_build; you never edit the project yourself. Then bring the product up to date: start it again with product_run (what runs is stopped first). Tell me in plain words what was wrong and what happens next.',
          ]
            .filter(Boolean)
            .join('\n\n'),
          'Fix the product\'s refresh',
          undefined,
          true,
        );
      }
      if (!view?.ok || view.value.run?.state !== 'failed' || !failure) {
        return 'The product has no failed start to fix.';
      }
      const recipe = view.value.recipe;
      const port = failure.kind === 'port' && failure.holder;
      return ask(
        (port
          ? [
              `Starting the product failed before anything ran: port ${port.port} is already in use by another program, ${port.command} (process ${port.pid}).`,
              `Find out what that program is. Stop it only if it belongs to this project (one of its own servers or containers, started by hand and left running); otherwise do not touch it, and tell me plainly what it is, so I can decide.`,
              'Once the port is free, start the product again with product_run.',
            ]
          : [
              `Starting the product failed. ${failure.what}`,
              recipe ? `Its start command: ${recipe.start}` : '',
              failure.found ? `What you found when you read it: ${failure.found}` : '',
              failure.lines ? `${failure.service ? `The last lines ${failure.service} printed` : 'The end of what it printed'}:\n\n${failure.lines.slice(-3000)}` : '',
              'Find out what stops it. If the project itself must change (its compose files, its scripts, its code, how it runs), write that as a slice with slice_save in Side Requests and start it with slice_build; you never edit the project yourself. If nothing in the project needs to change (a stale image, a leftover container), say what it was and what you did. Then start the product again with product_run, once the fix is in. Tell me in plain words what was wrong and what happens next.',
            ]
        )
          .filter(Boolean)
          .join('\n\n'),
        port ? 'Free the port and start the product' : 'Fix the product\'s start',
        undefined,
        true,
      );
    },
    /** Has Lead work out, once, how the project's product is run, and write it to .relay/run.json. Nothing is started. */
    runSetup: () =>
      ask(
        [
          'Work out how this project\'s product is started, so its owner can try it, and write that to `.relay/run.json`. Do not start, stop or install anything.',
          'Read what the project has: Docker and compose files, package scripts, a Makefile, the README. Then write `.relay/run.json` as JSON with these keys:',
          '- "start": one command that starts the product and RETURNS once it is up (with Docker, `docker compose up -d`; never a command that stays in the foreground).',
          '- "stop": the command that stops what "start" started (with Docker, `docker compose down`).',
          '- "url": the address the running product is opened at, if it has one.',
          '- "steps": a short plain name for each part of "start" between its `&&`, in order, as a person who does not code would say what it does ("Build its images and start its services", "Update the database"). Relay shows them as the steps of a start.',
          '- "content": paths inside the project where the product keeps its own content (a database file, an uploads folder). Relay backs these up before each new piece of work reaches the running product. Leave it out when the content is kept elsewhere (a Docker volume, a remote database) or you cannot tell.',
          '- "backup" and "restore": only when the data is kept in a database service rather than in files (Postgres in a Docker container, say). "backup" writes a backup of it into the folder named by the environment variable RELAY_BACKUP_DIR (for example `docker compose exec -T db pg_dump -Fc app > "$RELAY_BACKUP_DIR/db.dump"`); "restore" puts it back from that same folder. Try both on a throwaway copy if you can; leave them out when you cannot tell.',
          'Commit nothing. Then tell me, in a few lines: the two commands, the address, where the content is kept, and anything you were unsure of.',
        ].join('\n\n'),
        'Work out how to run this project',
      ),
    /** A slice's timeline, with its plan as it is written (the engine's stepsOf; the plan is read here, where the plans are). */
    async steps(specPath: string) {
      const root = rootOf();
      if (!root) {
        return [];
      }
      const spec = findSlice(load(root).roadmap, specPath)?.slice.spec;
      const text = this.spec(specPath);
      const answer = await runtime.request('slice.steps', { project: root, specPath, ...(text !== null ? { plan: { text, checks: spec?.acceptance.length ?? 0, items: (spec?.acceptance ?? []).map((item, index) => ({ n: index + 1, text: item.text, ...(item.kind ? { proof: item.kind } : {}) })) } } : {}) });
      return answer.ok ? answer.value : [];
    },
    /** Which slices and agents changed a file of the project, when and why, newest first. */
    async fileHistory(file: string) {
      const root = rootOf();
      const answer = root ? await runtime.request('file.history', { project: root, path: path.isAbsolute(file) ? path.relative(root, file).replace(/\\/g, '/') : file }) : undefined;
      return answer?.ok ? answer.value : [];
    },
    /** What happened to a slice and when, oldest first. */
    async history(specPath: string) {
      const root = rootOf();
      const answer = root ? await runtime.request('slice.history', { project: root, specPath }) : undefined;
      return answer?.ok ? answer.value : [];
    },
    /**
     * Deletes a slice the owner no longer wants: its line in its milestone's list and its plan file. Asked
     * once; refused while it is being built or merged. What was already merged stays in the project.
     */
    /** Why a slice cannot be deleted now (gone, or being worked on), or null: asked before the Delete button's dialog and before an agent's card alike. */
    deleteSliceProblem,
    async deleteSlice(specPath: string, /** Asked already (the owner's click on an agent's card, or Lead moving a slice it wrote that was never built): never asked in a dialog. */ asked = false): Promise<string | null> {
      const root = rootOf();
      const found = root ? findSlice(load(root).roadmap, specPath) : undefined;
      const problem = deleteSliceProblem(specPath);
      if (!root || !found || problem) {
        return problem ?? 'That slice is no longer in the roadmap.';
      }
      const state = runtime.sliceRecords.get(root, specPath)?.state;
      // (the app's dialog only for the owner's own Delete: an agent's ask is a card in its chat, `slice_remove`)
      const sure = asked || await env.confirm({ message: `Delete the slice "${found.slice.title}"?`, detail: `Its plan file and its line in ${found.milestone.title} are removed.${state === 'done' ? ' The work it merged stays in your project.' : ''}`, action: 'Delete' });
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
      runtime.sliceRecords.forget(root, specPath);
      if (queue.includes(specPath)) {
        setQueue(queue.filter((queued) => queued !== specPath));
      }
      // (and the old loop's news of its jobs: matched by its path, it would be taken for a slice written later under the same name)
      if (finished.some((entry) => entry.specPath === specPath)) {
        finished = finished.filter((entry) => entry.specPath !== specPath);
        saveFinished();
      }
      await runtime.worktrees?.keepRelay(root).catch(() => false);
      changed();
      return null;
    },
    /** Deletes a milestone the owner no longer wants: its entry in the roadmap, and its folder with every slice plan in it. */
    /** Why a milestone cannot be deleted now (gone, or one of its slices being worked on), or null: asked before the Delete button's dialog and before an agent's card alike. */
    deleteMilestoneProblem,
    async deleteMilestone(id: string, /** Asked already (the owner's click on an agent's card): never asked in a dialog. */ asked = false): Promise<string | null> {
      const root = rootOf();
      const milestone = root ? load(root).roadmap.milestones.find((candidate) => candidate.id === id) : undefined;
      const problem = deleteMilestoneProblem(id);
      if (!root || !milestone || problem) {
        return problem ?? 'That milestone is no longer in the roadmap.';
      }
      // (the app's dialog only for the owner's own Delete: an agent's ask is a card in its chat, `milestone_remove`)
      const sure = asked || await env.confirm({ message: `Delete the milestone "${milestone.title}"?`, detail: `Its entry in the roadmap and its ${milestone.slices.length} slice plan${milestone.slices.length === 1 ? '' : 's'} are removed. Work already merged stays in your project.`, action: 'Delete' });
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
        runtime.sliceRecords.forget(root, slice.specPath);
      }
      if (queue.some((queued) => removedPaths.has(queued))) {
        setQueue(queue.filter((queued) => !removedPaths.has(queued)));
      }
      runtime.milestones.forget(root, id);
      runtime.releases.forget(root, id);
      await runtime.worktrees?.keepRelay(root).catch(() => false);
      changed();
      return null;
    },
    /** Adds a milestone to the roadmap, or changes one, for an agent's tool (see RoadmapEdit): saved, committed, and on the screens at once. */
    async saveMilestone(input: MilestoneInput, _by: string): Promise<{ problem: string | null; id?: string; added?: boolean }> {
      const root = rootOf();
      if (!root) {
        return { problem: 'Open a project folder first.' };
      }
      // (on the new core a sliced milestone is finished when its release is out, never by hand; empty pre-existing milestones may be imported as shipped)
      if (input.status === 'shipped' && runtime.newCore.on(root)) {
        const existing = input.id ? load(root).roadmap.milestones.find((candidate) => candidate.id === input.id) : undefined;
        if (existing && existing.slices.length > 0) {
          return { problem: 'a milestone is shipped when its release is out, and Relay marks it so. Leave its status out, or say active, scoped or horizon' };
        }
      }
      const saved = saveMilestoneFiles(root, input);
      if ('problem' in saved) {
        return { problem: saved.problem };
      }
      await runtime.worktrees?.keepRelay(root).catch(() => false);
      changed();
      return { problem: null, id: saved.id, added: saved.added };
    },
    /**
     * Adds a slice to a milestone, or changes one, for an agent's tool. A plan is not changed under a slice that
     * is being worked on, nor on one that is done.
     */
    async saveSlice(input: SliceInput, _by: string): Promise<{ problem: string | null; specPath?: string; added?: boolean; warnings?: string[] }> {
      const root = rootOf();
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
      const saved = saveSliceFiles(root, load(root).roadmap, input, (specPath) => {
        const record = runtime.sliceRecords.get(root, specPath);
        if (record && runtime.pipeline.owns(record.id)) {
          return runtime.pipeline.planMayChange(record.id) ? undefined : record.state === 'done' ? 'done' : 'building';
        }
        return record?.state;
      });
      if ('problem' in saved) {
        return { problem: saved.problem };
      }
      await runtime.worktrees?.keepRelay(root).catch(() => false);
      changed();
      // (what is worth fixing before it is built, from its plan and lanes as saved: said, never refused)
      let warnings: string[] = [];
      if (input.plan !== undefined || input.lanes !== undefined) {
        const slice = findSlice(load(root).roadmap, saved.specPath)?.slice;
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
      return runtime.bringInJobCopies(async (repoRoot, slice) => {
        const root = rootOf();
        // (a copy of another folder's is not this project's to plan)
        if (!root || real(repoRoot) !== real(root)) {
          return { problem: `it is a copy of ${repoRoot}, not of this project` };
        }
        const saved = await this.saveSlice({ milestone: SIDE_REQUESTS.id, title: slice.title, plan: slice.plan }, 'Relay');
        return saved.problem || !saved.specPath ? { problem: saved.problem ?? 'it was not saved' } : { specPath: saved.specPath };
      });
    },
    /**
     * A slice marked done or not done by hand, for an agent's tool, with who says so and why. One that was never
     * built has no record: its tick in its milestone's list is what says it is done.
     */
    async mark(specPath: string, as: 'done' | 'not_done', reason: string, by: string): Promise<{ problem: string | null; did?: 'put_back' }> {
      const root = rootOf();
      const found = root ? findSlice(load(root).roadmap, specPath) : undefined;
      if (!root || !found) {
        return { problem: `${specPath} is not a slice of this project's roadmap.` };
      }
      // On the new core a slice is done only when Relay merges it, and its state is its event list's: a mark by hand
      // would say what did not happen. "Not done" of one being built is a real move, back to Planned; nothing else is
      if (runtime.newCore.on(root)) {
        const record = runtime.sliceRecords.get(root, found.slice.specPath);
        if (as === 'done') {
          return { problem: 'a slice is done when Relay merges it, and only then. To have it built, use slice_build or try_again' };
        }
        if (record?.runId && runtime.pipeline.owns(record.id)) {
          const problem = await this.putBack(found.slice.specPath, by);
          return problem ? { problem } : { problem: null, did: 'put_back' };
        }
        if (!record?.runId && !found.slice.checked) {
          return { problem: 'it is not being built: it is Planned already' };
        }
      }
      if (!runtime.sliceRecords.get(root, found.slice.specPath)?.runId) {
        if (found.slice.checked === (as === 'done')) {
          return { problem: `it is already ${as === 'done' ? 'done' : 'not done'}` };
        }
        return { problem: this.tick(found.slice.specPath, as === 'done') };
      }
      const problem = runtime.sliceRecords.mark(root, found.slice.specPath, { as: as === 'done' ? 'done' : 'failed', reason, by });
      changed();
      return { problem };
    },
    /** Retry of a failed slice: its approved work is merged again; anything else is built again. */
    async retry(specPath: string, before?: () => void): Promise<string | null> {
      const root = rootOf();
      if (!root) {
        return 'Open a project folder first.';
      }
      if (runtime.sliceRecords.get(root, specPath)?.state !== 'failed') {
        return 'This slice has not failed, so there is nothing to retry.';
      }
      before?.();
      const tried = await runtime.request('slice.retry', { project: root, specPath });
      if (!tried.ok || !tried.value.did) {
        return 'This slice has not failed, so there is nothing to retry.';
      }
      changed();
      if (tried.value.did !== 'build') {
        return null;
      }
      // (built again from its plan as it stands now)
      return (await this.build(specPath)).problem;
    },
    /**
     * The owner's notes on lines of a slice's change (its Changes tab), sent together, and where they go is decided
     * here only: one in the project becomes a new slice, linked to it, that Lead writes and builds; one being worked
     * on goes into its chat, for the agent in charge to hand to its builder.
     */
    notesGo(specPath: string): { label: string; to: string; how: 'slice' | 'chat'; chat?: string } | null {
      const root = rootOf();
      const record = root ? runtime.sliceRecords.get(root, specPath) : undefined;
      if (!record) {
        return null;
      }
      // (a slice of the pipeline's is changed only by its own builder, in its copy, from what the pipeline gives it: notes
      // on it become a new slice that follows it, never a second writer in that copy)
      if (record.state === 'done' || runtime.pipeline.owns(record.id)) {
        return { label: 'Send as a change request', to: 'Lead, as a new slice', how: 'slice' };
      }
      const chat = record.runId ? runtime.orchestration.getRun(record.runId)?.coordinatorSessionId : undefined;
      return chat && runtime.journal.getSession(chat) ? { label: 'Send to its builder', to: 'its builder', how: 'chat', chat } : null;
    },
    async sliceNotes(specPath: string, text: string): Promise<{ problem: string | null; sentTo: string | null }> {
      const root = rootOf();
      const record = root ? runtime.sliceRecords.get(root, specPath) : undefined;
      const go = this.notesGo(specPath);
      if (!root || !record || !go) {
        return { problem: !record ? 'This slice has no change to write notes on yet.' : 'This slice has no chat to send them to. Ask for the changes with Review plan.', sentTo: null };
      }
      const title = findSlice(load(root).roadmap, specPath)?.slice.title || specPath;
      if (go.how === 'slice') {
        const problem = await ask(
          [
            record.state === 'done'
              ? `The slice "${title}" (${specPath}) is in the project${record.mergeCommit ? ` (merged as ${record.mergeCommit})` : ''}. I read its change and want these things different:\n\n${text}`
              : `The slice "${title}" (${specPath}) is being built. I read its change so far and want these things different:\n\n${text}`,
            record.state === 'done'
              ? `Write one new slice for them, in the same milestone as that one and in the same form as its plan, saying in it that it follows "${title}". Use slice_save, then build it at once with slice_build. Tell me in a sentence what the new slice is called.`
              : `Write one new slice for them, in the same milestone as that one and in the same form as its plan, saying in it that it follows "${title}" and needing it first (depends). Use slice_save, then slice_build: it starts by itself once "${title}" is merged. Tell me in a sentence what the new slice is called.`,
          ].join('\n\n'),
          `Changes to: ${title}`,
        );
        return { problem, sentTo: problem ? null : go.to };
      }
      const sent = await runtime.request('session.send', { sessionId: go.chat ?? '', text: `My notes on lines of this slice's change ("${title}"), for the agent building it. Hand them to it as they are, and have it change the work in its copy:\n\n${text}` });
      changed();
      return sent.ok ? { problem: null, sentTo: go.to } : { problem: sent.error.issues[0] || 'The notes could not be sent.', sentTo: null };
    },
    /**
     * "Fix it with Lead": a failure the owner does not want to look into themselves is given to the agent in charge,
     * in a chat of its own, with everything known about it: what failed, where its work is, the output, and what
     * was already tried. When that chat has finished, it is tried again by itself.
     */
    async fixWithLead(target: { milestoneId?: string; specPath?: string }): Promise<string | null> {
      const root = rootOf();
      if (!root) {
        return 'Open a project folder first.';
      }
      const milestone = target.milestoneId ? runtime.milestones.get(root, target.milestoneId) : undefined;
      const slice = target.specPath ? runtime.sliceRecords.get(root, target.specPath) : undefined;
      const failure = milestone ? runtime.milestones.failureOf(milestone) : slice ? runtime.sliceRecords.view(slice).failure : undefined;
      const reason = (milestone ?? slice)?.reason;
      if (!failure || !(milestone ?? slice)) {
        return 'It has not failed, so there is nothing to fix.';
      }
      const title = milestone ? milestone.title : ((target.specPath && findSlice(load(root).roadmap, target.specPath)?.slice.title) || target.specPath || '');
      const worktreeId = milestone ? milestone.worktreeId : slice?.runId ? runtime.orchestration.getRun(slice.runId)?.worktreeId : undefined;
      const folder = worktreeId ? runtime.worktrees?.get(worktreeId) : undefined;
      const at = runtime.now();
      // (a slice of the pipeline's: Lead only looks. Its builder changes the code when it is tried again; Lead may
      // rewrite its plan, which the next build is built from)
      const pipeline = !!slice && runtime.pipeline.owns(slice.id);
      const problem = await ask(
        [
          `${milestone ? `The milestone "${title}" could not be merged` : `The slice "${title}" (${target.specPath}) could not be finished`}: ${reason ?? 'no reason was recorded'}.`,
          folder ? (pipeline ? `Its work is in ${folder.path}, on the branch ${folder.branch}. Read it there; do not change any file.` : `Its work is in ${folder.path}, on the branch ${folder.branch}. Work there, not in the project's own folder.`) : 'Its own folder is no longer there.',
          failure.tried.length ? `What was already tried:\n${failure.tried.map((tried) => `- ${tried.agent}: ${tried.said}`).join('\n')}` : '',
          failure.output ? `The end of the output of what failed:\n\n\`\`\`\n${failure.output}\n\`\`\`` : '',
          pipeline
            ? 'Find the cause. It may be the code, the plan, or the project\'s set-up. Change no file: when it is tried again its builder gets what failed. If its plan asks for something that cannot be built as written, rewrite the plan with slice_save; the next build is built from it.'
            : 'Find the cause and fix it. It may be the code, or the folder itself: packages that are missing or half installed, a shared folder that was replaced by a copy, a file the tests need that is not there. Commit any code you change. Do not start the work again, and do not build anything new.',
          'Then tell me, in plain words: one sentence on what the cause was, and what you did. If only I can settle it, say exactly what I have to do. When you have finished, Relay tries again by itself.',
        ]
          .filter(Boolean)
          .join('\n\n'),
        `Fix: ${title}`,
        undefined,
        // (the owner, 2026-11-29: "Fix it with Lead" carries on in the conversation beside the failure)
        true,
      );
      if (!problem && asked) {
        const specPath = target.specPath;
        handed.set(milestone ? `milestone:${milestone.key}` : `slice:${specPath}`, { sessionId: asked, at, again: () => (milestone ? this.retryMilestone(milestone.key) : this.retry(specPath as string)) });
      }
      return problem;
    },
    /**
     * "Let Lead re-plan the slice" (D.2): after two rounds its check and its builder could not settle, Lead is given the
     * slice, each point still open and both sides of it. It rewrites the plan as a new revision; when its chat has
     * finished, the slice is built again from the new plan, from the start.
     */
    async replanWithLead(specPath: string): Promise<string | null> {
      const root = rootOf();
      const slice = root ? runtime.sliceRecords.get(root, specPath) : undefined;
      const failure = slice ? runtime.sliceRecords.view(slice).failure : undefined;
      if (!root || !slice || failure?.owner !== 'settle') {
        return 'Its check and its builder have not given up on it, so there is nothing to re-plan.';
      }
      const title = findSlice(load(root).roadmap, specPath)?.slice.title || specPath;
      const at = runtime.now();
      const problem = await ask(
        [
          `The slice "${title}" (${specPath}) was checked twice, and its reviewers and its builder could not settle what is left. Where they stand:`,
          (failure.sides ?? []).map((side) => `- ${side.reviewer} wants: ${side.wants}\n  ${side.builder} says: ${side.says ?? 'nothing against it, but it is still not settled'}`).join('\n'),
          'Re-plan the slice so it can be finished: read its plan, decide what it should do about each point, and rewrite the plan with slice_save as a new revision (its checks and tasks as they should now be). Do not build anything, and do not edit the code.',
          'Then tell me, in plain words, what you changed in the plan and why. When you have finished, Relay builds the slice again from the new plan.',
        ]
          .filter(Boolean)
          .join('\n\n'),
        `Re-plan: ${title}`,
      );
      if (!problem && asked) {
        handed.set(`slice:${specPath}`, { sessionId: asked, at, again: () => this.retry(specPath) });
      }
      return problem;
    },
    /**
     * The owner's answer to "Set up tests for this project" (D.8): Add it saves a Side Request that sets them up;
     * Not now is remembered, and it is never offered again.
     */
    async setUpTests(answer: 'add' | 'not_now'): Promise<string | null> {
      const root = rootOf();
      if (!root) {
        return 'Open a project folder first.';
      }
      if (answer === 'add') {
        const saved = await this.saveSlice(
          {
            milestone: SIDE_REQUESTS.id,
            title: 'Set up tests for this project',
            plan: [
              '## Outcome',
              '',
              "The project has tests that Relay runs on every slice, so its slices are proven by tests.",
              '',
              '## Acceptance',
              '',
              "- [ ] One command runs the project's tests, named as `check-command:` in its rules (proof: by hand | id: check-command)",
              "- [ ] A first test covers what the project already does, and passes (proof: tests | id: first-test)",
              '',
              '## Tasks',
              '',
              '- [ ] Choose the test runner the project\'s language usually uses, with no real network and nothing slow',
              '- [ ] Write a first test of what the project already does',
              "- [ ] Name the command that runs them as `check-command:` in the project's rules",
            ].join('\n'),
          },
          'Relay',
        );
        if (saved.problem) {
          return saved.problem;
        }
      }
      runtime.projectState.set(`${OFFER_KEY}:${root}`, answer === 'add' ? 'added' : 'not_now');
      changed();
      return null;
    },
    /**
     * The new core's baseline, when it says nothing builds (docs/plans/relay-core.md, rule 4). `run`: installed and
     * tested again in a fresh copy, now. `fix`: a slice in Side Requests that puts it right, with what is missing and
     * the output; it is the one slice that may build while the baseline fails (`NewCore.exempt`), and when it is
     * merged the baseline is run again.
     */
    async baseline(action: 'run' | 'fix'): Promise<string | null> {
      const root = rootOf();
      if (!root) {
        return 'Open a project folder first.';
      }
      if (!runtime.newCore.on(root)) {
        return 'Relay\'s new core is not on for this project.';
      }
      if (action === 'run') {
        void runtime.newCore.runBaseline(root).then(changed, changed);
        changed();
        return null;
      }
      const baseline = runtime.newCore.baselineOf(root);
      if (baseline?.state !== 'failed') {
        return 'Nothing is missing: the project installs and its tests run in a fresh copy.';
      }
      // (asked for a second time, from the note and from Settings: the slice that is already there is the one, and it is started)
      const have = load(root).roadmap.milestones.find((milestone) => milestone.id === SIDE_REQUESTS.id)?.slices.find((slice) => slice.title === BASELINE_FIX && !slice.checked && runtime.sliceRecords.get(root, slice.specPath)?.state !== 'done');
      if (have) {
        runtime.newCore.exempt(root, have.specPath);
        await this.buildWhenReady(have.specPath);
        return null;
      }
      const saved = await this.saveSlice(
        {
          milestone: SIDE_REQUESTS.id,
          title: BASELINE_FIX,
          plan: [
            '## Outcome',
            '',
            'A fresh copy of the project, made from git, installs and its tests pass in it, so Relay can build in it.',
            '',
            '## Acceptance',
            '',
            "- [ ] The project's tests pass (proof: tests | id: suite-green)",
            '',
            '## Tasks',
            '',
            `- [ ] Find out why this fails in a fresh copy of the project, and fix it in the project's own files: ${baseline.missing.join(' ') || 'it could not be installed and tested.'}`,
            ...(baseline.recipe ? [`- [ ] What Relay ran: ${[...baseline.recipe.install, ...(baseline.recipe.test ? [baseline.recipe.test] : [])].map((command) => `\`${command}\``).join(', then ') || 'nothing'}`] : []),
            ...(baseline.tail ? ['', 'The end of the output:', '', '```', baseline.tail.trim().slice(-3000), '```'] : []),
          ].join('\n'),
        },
        'Relay',
      );
      if (saved.problem || !saved.specPath) {
        return saved.problem ?? 'The slice could not be saved.';
      }
      runtime.newCore.exempt(root, saved.specPath);
      // (asking for it was the go-ahead: it is built now, or as soon as it can be)
      await this.buildWhenReady(saved.specPath);
      changed();
      return null;
    },
    /** The owner settles a failure that was theirs to settle, from its card: switches back to the branch, or allows the tests. Then it is tried again. */
    async settleFailure(target: { milestoneId?: string; specPath?: string; action: 'switch' | 'allow' }): Promise<string | null> {
      const root = rootOf();
      const settled = root ? await runtime.request('failure.settle', { project: root, key: target.milestoneId, specPath: target.specPath, action: target.action }) : undefined;
      changed();
      if (!settled?.ok || settled.value.problem) {
        return settled?.ok ? settled.value.problem : 'It could not be done.';
      }
      return target.specPath && !target.milestoneId ? this.retry(target.specPath) : null;
    },
    /**
     * The owner's go: releases a milestone that is ready (its recipe is run in the project's folder), or tries again one
     * whose release failed. What an earlier try already did is found first (`Releases.release`).
     */
    async release(id: string): Promise<string | null> {
      const root = rootOf();
      const answer = root ? await runtime.request('release.go', { project: root, milestone: id }) : undefined;
      changed();
      return answer?.ok ? answer.value.problem : 'Open a project folder first.';
    },
    /** "Not yet": the milestone stays ready to release, on its own page, and asks nothing. */
    async releaseNotYet(id: string): Promise<string | null> {
      const root = rootOf();
      const answer = root ? await runtime.request('release.notYet', { project: root, milestone: id }) : undefined;
      changed();
      return answer?.ok && answer.value.done ? null : 'This milestone is not waiting to be released.';
    },
    /** "Ask Lead to fix the release": Lead is given what failed, its output and what was already done, in the project's chat. */
    releaseFix(id: string): Promise<string | null> {
      const root = rootOf();
      const milestone = root ? this.get().milestones.find((candidate) => candidate.id === id) : undefined;
      const release = milestone?.release;
      if (!milestone || !release || release.state !== 'failed') {
        return Promise.resolve('This milestone has no failed release to fix.');
      }
      return ask(
        [
          `Releasing "${milestone.title}" failed. ${release.runs}`,
          release.found ? `What was found: ${release.found}` : '',
          release.already ? `What was already done: ${release.already}` : '',
          release.output ? `The end of what it printed:\n\n${release.output.slice(-3000)}` : '',
          'Find out what stops the release. If the project itself must change (its release script, its version, its settings), write that as a slice with slice_save in Side Requests and start it with slice_build; you never edit the project yourself. Tell me in plain words what was wrong and what happens next. Do not run the release yourself: I start it from Relay once it is fixed.',
        ]
          .filter(Boolean)
          .join('\n\n'),
        `Fix the release: ${milestone.title}`,
        id,
        true,
      );
    },
    /** Tries again to merge a milestone that could not be merged. */
    async retryMilestone(id: string): Promise<string | null> {
      const root = rootOf();
      const retried = root ? await runtime.request('milestone.retry', { project: root, key: id }) : undefined;
      changed();
      return retried?.ok && retried.value.retried ? null : 'This milestone is not waiting to be merged again.';
    },
    /** "Commit first": the user's message, then their uncommitted changes are committed and the merge that waited carries on. */
    async commitFirst(): Promise<string | null> {
      const root = rootOf();
      if (!root) {
        return 'Open a project folder first.';
      }
      const message = await env.ask({ title: 'Commit your changes', prompt: 'Everything uncommitted in your project is committed with this message, then the merge carries on.', value: 'Changes before merging a milestone' });
      if (message === undefined || !message.trim()) {
        return null;
      }
      const committed = await runtime.request('project.commitFirst', { project: root, message });
      changed();
      return committed.ok ? committed.value.problem : (committed.error.issues[0] ?? 'It could not be committed.');
    },
    /** Hands work that could not be added back to the chat that built it, with what stopped it. */
    async fixLanding(specPath: string): Promise<string | null> {
      const entry = finished.filter((candidate) => candidate.specPath === specPath).at(-1);
      const run = entry && runtime.orchestration.getRun(entry.runId);
      const copy = run?.worktreeId ? runtime.worktrees?.get(run.worktreeId) : undefined;
      // (nothing recorded yet, with work in its copy: it is waiting to be added, as the Plan shows it)
      const recorded = entry ? landingOf(entry) : undefined;
      const landing: { state: NonNullable<typeof recorded>['state'] | 'waiting'; files: string[]; text: string } | undefined = recorded ?? (entry && !landedOf(entry) && holdsWork(entry.runId) ? { state: 'waiting', files: [], text: '' } : undefined);
      if (!entry || !landing || !run || !copy) {
        return 'There is nothing to fix for this slice.';
      }
      if (landing.state !== 'clash' && landing.state !== 'tests_failed' && landing.state !== 'in_the_way' && landing.state !== 'waiting') {
        // (nothing for an agent to fix: whatever stopped it is tried again)
        await landNow(entry);
        return null;
      }
      const session = runtime.journal.getSession(run.coordinatorSessionId);
      if (session && session.state !== 'idle' && session.state !== 'working') {
        await runtime.request('session.resume', { sessionId: session.id });
      }
      // (in the way, or waiting to be added while the user's edits overlap it: the same one step)
      if (landing.state === 'in_the_way' || landing.state === 'waiting') {
        // The user's own changes overlap the job's: they are kept in git's stash, the work goes in, and the
        // chat that built it puts theirs back on top, combined. Nothing of the user's is committed or lost.
        const added = await runtime.request('run.land', { runId: entry.runId, setAside: true });
        changed();
        if (!added.ok) {
          return added.error.issues[0] ?? 'It could not be added.';
        }
        const aside = added.value.setAside;
        if (added.value.state !== 'added' || !aside) {
          return null; // (its card says how it went: added with nothing in the way any more, or why not)
        }
        const brought = await runtime.request('session.send', {
          sessionId: run.coordinatorSessionId,
          text: `The work for "${entry.title}" has been added to the project. To make room for it, Relay kept the user's own uncommitted changes to ${aside.files.join(', ')} aside in git's stash, named "${aside.label}" (commit ${aside.stash}), because they overlap what the job changed. Bring them back now, on top of the project as it is, as uncommitted changes: run \`git stash apply ${aside.stash}\` in the project folder and settle each overlap, keeping what both the user's change and the job's were for (for a file that is new on both sides, \`git show ${aside.stash}^3:<file>\` shows the user's version). Do not commit, and change no other files. When every file is settled, drop that stash entry (\`git stash list\` shows it by that name), then say in a line or two what you combined.`,
        });
        if (!brought.ok) {
          return `It was added. Your changes are kept in git's stash as "${aside.label}"; the chat could not be asked to bring them back (${brought.error.issues[0] ?? 'it did not answer'}).`;
        }
        openChat(run.coordinatorSessionId);
        return null;
      }
      const text =
        landing.state === 'clash'
          ? `The work for "${entry.title}" was built and checked, but it could not be added to the project: it changes ${landing.files.join(', ')}, which other work added to the project since has also changed. Have the builder bring the project's current state into the job's own copy (in ${copy.path}: git merge the project's current commit), settle the clash keeping what both changes were for, and report. Relay then tests it again and adds it. Do not start a new job.`
          : `The work for "${entry.title}" was built and checked, but once combined with what was added to the project since, the tests fail. Have the builder fix it in the job's own copy (${copy.path}, which already holds the combined work) and report. Relay then tests it again and adds it. Do not start a new job. The end of the test output:\n\n${landing.text}`;
      // (when that chat has dealt with it, Relay tries adding again by itself: timed from before the message, whose reply starts at once)
      const askedAt = runtime.now();
      const sent = await runtime.request('session.send', { sessionId: run.coordinatorSessionId, text });
      if (!sent.ok) {
        return sent.error.issues[0] ?? 'The chat could not be told.';
      }
      entry.fixing = askedAt;
      saveFinished();
      openChat(run.coordinatorSessionId);
      return null;
    },
    /** "Review plan" on a slice: a chat with the agent in charge about its plan. The owner talks it through, or says what to change and the agent edits the file. */
    refine(specPath: string): Promise<string | null> {
      const root = rootOf();
      const title = (root && findSlice(load(root).roadmap, specPath)?.slice.title) || specPath;
      // (a plan in Relay's store is changed with the tools: its page is written by Relay, and a change made there is not read)
      const how = root && store.moved(root) ? `save the whole plan again with slice_save (milestone, slice "${specPath}", plan), never by editing the file, and keep its form:` : 'make it in that file and keep its form:';
      return ask(
        [
          `I want to go over the plan of the slice "${title}", at ${specPath}. Read it first.`,
          `Then ask me, in one short question, what I want to look at or change. If I ask a question about it, answer from the plan and the code. If I ask for a change, ${how} an Outcome in one sentence, its Acceptance checks (each one something that can be shown to be met, keeping the ids of the ones that stay), and its Tasks. Leave the task and check boxes as they are: they are ticked by the agents that do the work.`,
          'Do not build anything, and do not start a build. If the plan changed, tell me in a sentence or two what is different. I build it from Relay myself.',
        ].join('\n\n'),
        `Plan: ${title}`,
      );
    },
    /** "Review plan" on a milestone: a chat with the agent in charge about the milestone, its slices and their plans. */
    reviewMilestone(id: string): Promise<string | null> {
      const root = rootOf();
      const milestone = root ? load(root).roadmap.milestones.find((candidate) => candidate.id === id) : undefined;
      if (!milestone) {
        return Promise.resolve('That milestone is no longer in the plan.');
      }
      return ask(
        [
          root && store.moved(root)
            ? `I want to go over the milestone "${milestone.title}" (${id}). Read it with roadmap_item (milestone "${id}"), and each of its slices' plans with roadmap_item too: where each stands is what those and roadmap_status say, and nothing else.`
            : `I want to go over the milestone "${milestone.title}" (${id}). Read .relay/milestones/${id}/roadmap.md and the plans of its slices beside it. Where each slice stands is what roadmap_status and roadmap_item say, never what those files say.`,
          `Then ask me, in one short question, what I want to look at or change. If I ask about it, answer from its plans and the code. If I ask for a change (a slice added, split, reordered or reworded), ${root && store.moved(root) ? 'make it with slice_save and milestone_save (and slice_remove), never by editing those files: they are written by Relay from its store, and a change made in them is not read. Keep the form of the slices already there' : 'make it in those files, in the same form as the slices already there'}, and leave slices that are built or being built as they are unless I say otherwise.`,
          'Do not build anything, and do not start a build. If anything changed, tell me in a few lines what is different. New and changed slices appear on my Roadmap by themselves; I build them there.',
        ].join('\n\n'),
        `Plan: ${milestone.title || id}`,
      );
    },
    /** Has a milestone broken into slices: a roadmap for it, and a spec per slice with what "done" means. */
    planMilestone(id: string, title: string): Promise<string | null> {
      const root = rootOf();
      // A project whose plan is in Relay's store is planned with the tools: nothing is written under .relay/ by hand
      if (root && store.moved(root)) {
        return ask(
          [
            `Plan the milestone "${title}" (${id}) of this project's roadmap.`,
            `Have the Architect break it into slices that can each be built and checked on their own. Save each slice with slice_save, in the order they are built: milestone "${id}", its title, its plan, "depends" (the slices it needs first, by the file names slice_save gave them; leave it out when there are none) and "lanes" (the files or folders it changes). Relay builds slices side by side when their lanes do not meet, so two slices that change the same file must depend one on the other, and every slice must list its lanes. Each plan says what to build and where, and has these three sections. "## Outcome": one sentence, in the user's words, on what they will be able to do or see when it is done. "## Acceptance": the checks that say what done means, written before any code, one per line as "- [ ] A sentence that can be checked (proof: tests | id: short-name)". "proof" is how it is shown to be met: "tests" (a test covers it), "in the product" (it is seen in the running product) or "by hand"; "id" is a short name that stays the same when the sentence is reworded. "## Tasks": the work in order, as "- [ ] ..." lines, three to seven of them; its builder ticks them as it goes.`,
            'Read roadmap_status first. If the milestone is not on the roadmap yet, add it with milestone_save as part of this. This project\'s plan is kept in Relay\'s store: change it only with those tools, never by writing files under .relay/ (those pages are written by Relay, and a change made in them is not read). Do not build anything, and do not ask me whether to go ahead: what you save appears on my Roadmap by itself, and I build each slice from there. A choice I have to make about one slice belongs in that slice\'s plan, as a check or a note. End by telling me the slices in a short list.',
          ].join('\n\n'),
          `Plan: ${title || id}`,
          id,
        );
      }
      return ask(
        [
          `Plan the milestone "${title}" (${id}) of this project's roadmap in .relay/roadmap.md.`,
          `Have the Architect break it into slices that can each be built and checked on their own. Write the milestone's roadmap to .relay/milestones/${id}/roadmap.md as a checklist of its slices in order, and one spec per slice in that same folder. Write each line of the checklist exactly like this: "- [ ] \`02-name.md\` Title (depends: \`01-other.md\` | lanes: src/parser/**, test/parser.test.js)". "depends" names the slices it needs first (leave it out when there are none). "lanes" names the files or folders it changes. Relay builds slices side by side when their lanes do not meet, so two slices that change the same file must depend one on the other, and every slice must list its lanes. Write each spec before, or straight after, the line that lists it. Each spec says what to build and where, and has these three sections. "## Outcome": one sentence, in the user\'s words, on what they will be able to do or see when it is done. "## Acceptance": the checks that say what done means, written before any code, one per line as "- [ ] A sentence that can be checked (proof: tests | id: short-name)". "proof" is how it is shown to be met: "tests" (a test covers it), "in the product" (it is seen in the running product) or "by hand"; "id" is a short name that stays the same when the sentence is reworded. "## Tasks": the work in order, as "- [ ] ..." lines, three to seven of them; its builder ticks them as it goes.`,
          'Read roadmap_status first. If the milestone is not in .relay/roadmap.md yet, add it there as part of this. Do not build anything, and do not ask me whether to go ahead: what you write under .relay/ appears on my Roadmap by itself, and I build each slice from there. A choice I have to make about one slice belongs in that slice\'s plan, as a check or a note. End by telling me the slices in a short list.',
        ].join('\n\n'),
        `Plan: ${title || id}`,
        id,
      );
    },
    /** Starts a roadmap from a plan the project already keeps outside Relay (an implementation plan, say). */
    planRoadmapFrom: (file: string) =>
      ((root) => !!root && store.moved(root))(rootOf())
        ? ask(
            [
              `This project keeps its plan in ${file}. Turn it into a Relay roadmap.`,
              `Read ${file} first. Add each milestone with milestone_save: a title, a status and one line on what it is for (its purpose), following the plan's own order and grouping. Work the plan says is finished is a milestone with status shipped. The status is one of: active (being worked on now), scoped (up next), horizon (later), shipped (done). Do not change ${file} itself, and write nothing under .relay/: this project's plan is kept in Relay's store, and its pages are written by Relay.`,
              'Do not plan the milestones into slices and do not build anything. When they are saved, list the milestones for me, so I can check them on the Roadmap in Relay and plan the first one from there.',
            ].join('\n\n'),
            'Make the roadmap',
            '',
          )
        : ask(
        [
          `This project keeps its plan in ${file}. Turn it into a Relay roadmap.`,
          `Read ${file} first. Write .relay/roadmap.md: a title and its milestones, each with an id, a title, a status and one line on what it is for, following the plan's own order and grouping. Work the plan says is finished is a milestone with status shipped. Write each milestone exactly like this:\n\n## short-id: Title\n\n- status: active\n- One line on what it is for.\n\nThe status is one of: active (being worked on now), scoped (up next), horizon (later), shipped (done). Do not change ${file} itself.`,
          'Do not plan the milestones into slices and do not build anything. When it is written, list the milestones for me, so I can check them on the Roadmap in Relay and plan the first one from there.',
        ].join('\n\n'),
        'Make the roadmap',
        '',
      ),
    /** Starts a roadmap from nothing: the agent in charge asks what the project is for, then writes it. */
    planRoadmap: () =>
      ((root) => !!root && store.moved(root))(rootOf())
        ? ask(
            [
              'This project has no roadmap yet. Help me write one.',
              'First ask me, with ask_user, what I want this project to do next (two or three questions at most). Then add a short list of milestones with milestone_save, each with a title, a status and one line on what it is for (its purpose). Keep it to what we talked about. The status is one of: active (being worked on now), scoped (up next), horizon (later), shipped (done). Write nothing under .relay/: this project\'s plan is kept in Relay\'s store, and its pages are written by Relay.',
              'Do not build anything. What you save appears on my Roadmap by itself: tell me the milestones in a short list, and do not ask whether to go ahead.',
            ].join('\n\n'),
            'Plan the roadmap',
            '',
          )
        : ask(
        [
          'This project has no roadmap yet. Help me write one.',
          'First ask me, with ask_user, what I want this project to do next (two or three questions at most). Then write .relay/roadmap.md: a title and a short list of milestones, each with an id, a title, a status and one line on what it is for. Keep it to what we talked about. Write each milestone exactly like this:\n\n## short-id: Title\n\n- status: active\n- One line on what it is for.\n\nThe status is one of: active (being worked on now), scoped (up next), horizon (later), shipped (done).',
          'Do not build anything. When it is written it appears on my Roadmap by itself: tell me the milestones in a short list, and do not ask whether to go ahead.',
        ].join('\n\n'),
        'Plan the roadmap',
        '',
      ),
    /** Ticks a slice off (or back on) in its milestone's list, from the user's click. (Relay ticks a slice whose work is in the project by itself, `tickWhenDone`.) */
    tick(specPath: string, checked: boolean): string | null {
      const root = rootOf();
      const found = root ? findSlice(load(root).roadmap, specPath) : undefined;
      if (!root || !found?.milestone.roadmapPath) {
        return 'That slice is not in a milestone\'s list.';
      }
      // (on the new core a tick says a slice is merged, and only Relay's merge writes it: one is never ticked by hand)
      if (checked && runtime.newCore.on(root)) {
        return 'A slice is done when Relay merges it. Build it instead.';
      }
      // (unticked by the user: not ticked again by itself until a newer build of it is merged)
      unticked = { ...unticked, [found.slice.specPath]: checked ? undefined : (runtime.sliceRecords.get(root, found.slice.specPath)?.runId ?? '') };
      env.state.set(UNTICKED, unticked);
      const result = tickSliceChecklistItem(recordPath(root, found.milestone.roadmapPath), found.slice.specFile, checked, planFiles(root));
      changed();
      return result.ok ? null : (result.error ?? 'It could not be ticked.');
    },
    /** Opens a roadmap file, a spec or a job report: only ever one inside the project's `.relay/`. */
    async open(relative: string): Promise<void> {
      const root = rootOf();
      const file = root ? recordPath(root, relative) : undefined;
      if (root && file && file.startsWith(path.resolve(recordsRoot(root)) + path.sep)) {
        await env.openToRead(file);
      }
    },
    /** A spec's text, to be read where it is agreed (only a file inside the project's .relay folder). */
    spec(relative: string): string | null {
      const root = rootOf();
      const file = root ? recordPath(root, relative) : undefined;
      if (!root || !file || !file.startsWith(path.resolve(recordsRoot(root)) + path.sep)) {
        return null;
      }
      try {
        // (the front matter Relay keeps, such as its agreed-hash, is not part of what is read; a plan in Relay's store is read from there)
        return planFiles(root as string).read(file).replace(/^---\n[\s\S]*?\n---\n/, '');
      } catch {
        return null;
      }
    },
    /**
     * The plan in Relay's store (docs/plans/relay-core.md, rule 2). `movePlan`: brought over by itself when the new
     * core is on for the project (asked at start, and when the new core is turned on), once; a project on the old
     * core keeps its files. `movePlanBack`: switched back to the files kept at the move. `checkPlanPages`: the pages
     * written again from the store where somebody changed one by hand.
     */
    movePlan(): MoveResult | undefined {
      const root = rootOf();
      const moved = root && runtime.newCore.on(root) ? store.moveByItself(root) : undefined;
      if (moved) {
        changed();
      }
      return moved;
    },
    movePlanBack(): string | null {
      const root = rootOf();
      const problem = root ? store.back(root) : 'Open a project folder first.';
      changed();
      return problem;
    },
    checkPlanPages(): void {
      const root = rootOf();
      if (root && store.moved(root)) {
        store.writePages(root);
      }
    },
    /**
     * A project Relay already has, switched to the new core by itself when it is proven safe to (`switchExisting`):
     * asked once at engine start, and it does nothing while `SWITCH_EXISTING` is false.
     */
    switchOver(options: Pick<SwitchDeps, 'enabled' | 'everyMs' | 'closing'> = {}): Promise<SwitchOutcome> {
      const root = rootOf();
      if (!root) {
        return Promise.resolve('off');
      }
      // (whatever it decides, the slices that waited for it in the queue are started: on the new core, or as before)
      return switchExisting({ runtime, root, move: () => store.move(root), back: () => void store.back(root), lead, log: log ?? { info: () => undefined, warn: () => undefined }, changed, ...options }).finally(() => drainLater());
    },
    /** Whether this project's plan is in Relay's store. */
    /**
     * The roadmap as agents are told it (`roadmap_status`, and a fresh start's project state): written from the plan
     * the screens are drawn from, so it says of every slice what the Board and `roadmap_item` say.
     */
    statusText(): string {
      const root = rootOf();
      if (!root) {
        return 'This project has no roadmap.';
      }
      return `${planStatusText(this.get(), store.moved(root))}\n\n${slicePlanFormat(root)}`;
    },
    planInStore(): boolean {
      const root = rootOf();
      return !!root && store.moved(root);
    },
    /** Build when ready: built now if it can be, else queued to start by itself as soon as it can. */
    async buildWhenReady(specPath: string): Promise<{ problem: string | null; queued: boolean }> {
      const answer = await this.build(specPath);
      if (!answer.waits) {
        setQueue(queue.filter((queued) => queued !== specPath));
        changed();
        return { problem: answer.problem, queued: false };
      }
      if (!queue.includes(specPath)) {
        setQueue([...queue, specPath]);
      }
      changed();
      return { problem: null, queued: true };
    },
    /**
     * Request changes on a done slice (stage 5, Part E; the mock-up's screen C): a new slice "Changes to <title>" in
     * the same milestone, with the owner's words as its brief and `follows:` the slice it changes, agreed by the
     * asking and built at once, as a chat request is. Nothing goes to an agent before the owner has said what they want.
     */
    async changeDone(specPath: string, text: string): Promise<{ problem: string | null; specPath: string | null }> {
      const root = rootOf();
      const found = root ? findSlice(load(root).roadmap, specPath) : undefined;
      const words = text.replace(/\s+/g, ' ').trim();
      if (!root || !found) {
        return { problem: `${specPath} is not a slice of this project's roadmap.`, specPath: null };
      }
      if (runtime.sliceRecords.get(root, specPath)?.state !== 'done') {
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
      return this.buildNow(root, { milestone: found.milestone.id, title: `Changes to ${title}`, lanes: found.slice.lanes, plan, meta: { follows: found.slice.specPath } });
    },
    /**
     * Revert a done slice (stage 5, Part E; the mock-up's screen D): a new slice "Revert <title>" in the same milestone,
     * its one check that the project's tests pass. Its copy has the commit Relay recorded when adding the slice
     * reverted in it before its builder starts (`Runtime.revertIfAsked`); a clash is settled by its builder. It is
     * tested and added like any slice: history is never rewritten. With `restore`, the backup of the owner's data
     * from just before the slice was added is put back once the revert is in.
     */
    async revertDone(specPath: string, restore: boolean): Promise<{ problem: string | null; specPath: string | null }> {
      const root = rootOf();
      const found = root ? findSlice(load(root).roadmap, specPath) : undefined;
      if (!root || !found) {
        return { problem: `${specPath} is not a slice of this project's roadmap.`, specPath: null };
      }
      const record = runtime.sliceRecords.get(root, specPath);
      if (record?.state !== 'done') {
        return { problem: 'Only a done slice can be reverted.', specPath: null };
      }
      if (!record.mergeCommit) {
        return { problem: 'Relay has no record of the commit that added it, so it cannot revert it. Ask Lead for a slice that undoes it.', specPath: null };
      }
      if (load(root).roadmap.milestones.some((milestone) => milestone.slices.some((slice) => slice.spec?.reverts === specPath))) {
        return { problem: 'It is already being reverted.', specPath: null };
      }
      const backup = restore ? runtime.delivered(root, specPath, { met: 0, total: 0 }, runtime.product.view(root))?.restore : undefined;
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
      return this.buildNow(root, { milestone: found.milestone.id, title: `Revert ${title}`, lanes: found.slice.lanes, plan, meta: { reverts: specPath, ...(backup ? { 'restore-data': backup.id } : {}) } });
    },
    /** A slice Relay writes for the owner (Request changes, Revert): saved, and built now, or as soon as it can be. */
    async buildNow(_root: string, input: SliceInput): Promise<{ problem: string | null; specPath: string | null }> {
      const saved = await this.saveSlice(input, 'you');
      if (saved.problem || !saved.specPath) {
        return { problem: saved.problem ?? 'The new slice could not be saved.', specPath: null };
      }
      const started = await this.buildWhenReady(saved.specPath);
      return { problem: started.problem, specPath: saved.specPath };
    },
    /** The owner opened a done slice: its dot on Home clears (stage 5, Part E). */
    seen(specPath: string): void {
      const root = rootOf();
      if (root && runtime.sliceRecords.seen(root, specPath)) {
        changed();
      }
    },
    /** Takes a slice out of the queue: it waits for the owner's Build again. */
    unqueue(specPath: string): void {
      setQueue(queue.filter((queued) => queued !== specPath));
      changed();
    },
    /** Starts what can be started from the queue, in order; drops what is built, being built, or gone. */
    async drain(): Promise<void> {
      const root = rootOf();
      if (!root) {
        return;
      }
      // A slice cut off by a restart is carried on once by Relay itself, in the copy that holds its work, before the
      // owner is asked anything; cut off again, it stays failed for them (its reason says it was already tried)
      for (const record of runtime.sliceRecords.list(root)) {
        if (record.state === 'failed' && runtime.sliceRecords.wasCutOff(root, record.specPath) && !/even after carrying it on once/.test(record.reason ?? '')) {
          await this.retry(record.specPath);
        }
      }
      if (!queue.length) {
        return;
      }
      const roadmap = load(root).roadmap;
      for (const specPath of [...queue]) {
        const record = runtime.sliceRecords.get(root, specPath);
        const gone = !findSlice(roadmap, specPath);
        const settled = record && record.state !== 'stopped' && record.state !== 'failed';
        if (gone || settled || runtime.activeSpecs().some((entry) => entry.specPath.replace(/\\/g, '/') === specPath)) {
          setQueue(queue.filter((queued) => queued !== specPath));
          continue;
        }
        const answer = await this.build(specPath);
        if (!answer.waits) {
          // (started, or refused for good, as a slice already built whose work waits to be added: it leaves the queue)
          setQueue(queue.filter((queued) => queued !== specPath));
        }
      }
      changed();
    },
    /** Puts a slice back to Planned (its builder did not build it, on purpose): it waits, unbuilt, and leaves the queue. */
    async putBack(specPath: string, by = 'You'): Promise<string | null> {
      const root = rootOf();
      if (!root) {
        return 'Open a project folder first.';
      }
      const answer = await runtime.request('slice.putBack', { project: root, specPath, by });
      setQueue(queue.filter((queued) => queued !== specPath));
      changed();
      return answer.ok ? answer.value.problem : (answer.error.issues[0] ?? 'It could not be put back to Planned.');
    },
    /** The owner stops a slice's build: its work is kept, and building it again carries on from there. */
    async stopSlice(specPath: string, ask = false): Promise<{ problem: string | null; cancelled?: boolean }> {
      const root = rootOf();
      const title = root ? findSlice(load(root).roadmap, specPath)?.slice.title || specPath : specPath;
      if (ask && !(await env.confirm({ message: `Stop "${title}"?`, detail: 'Its agents stop after the step under way. Its work so far is kept in its own copy; building it again carries on from there.', action: 'Stop' }))) {
        return { problem: null, cancelled: true };
      }
      const answer = root ? await runtime.request('slice.stop', { project: root, specPath }) : undefined;
      setQueue(queue.filter((queued) => queued !== specPath));
      changed();
      return { problem: !answer ? 'Open a project folder first.' : answer.ok ? answer.value.problem : (answer.error.issues[0] ?? 'Its build could not be stopped.') };
    },
  };
  drainLater = () => void service.drain();
  // A Side Request the engine files by itself (the full test run over its budget, D.6) is saved as any slice is
  runtime.fullRuns.fileRequest = async (project, slice) => {
    const root = rootOf();
    if (!root || path.resolve(project) !== path.resolve(root)) {
      return { problem: `${project} is not this project` };
    }
    const saved = await service.saveSlice({ milestone: SIDE_REQUESTS.id, title: slice.title, plan: slice.plan }, 'Relay');
    return saved.problem || !saved.specPath ? { problem: saved.problem ?? 'it was not saved' } : { specPath: saved.specPath };
  };
  return service;
}
