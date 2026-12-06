import { milestoneProgress, milestoneStanding as standingForAll } from '../shared/needs';
import { planProgress, planStatusText } from '../shared/planStatus';
import { gitText } from '../runtime/git/Git';
import * as path from 'node:path';
import type { Runtime } from '../runtime/Runtime';
import { riskOf } from '../runtime/review/risk';
import type { Plan } from '../shared/contracts/plan';
import { listRunReceipts } from '../roadmap/Receipts';
import { findSlice, gitIsAncestorOfMain, lanesOverlap, loadWorkspaceRoadmap, milestoneStanding, slicePlanFormat, sliceSteps, tickSliceChecklistItem } from '../roadmap/Roadmap';
import { sliceLinks } from '../roadmap/SliceSpec';
import { planFiles } from '../roadmap/PlanFiles';
import { planStore, type MoveResult, type PlanStoreLog } from './PlanStore';
import { projectRiskRules } from './runtimeDeps';
import { contextOnly } from './views';
import { hadLastWord } from '../roadmap/Finished';
import { OFFER_KEY } from '../runtime/checks/FullRuns';
import { SIDE_REQUESTS, sliceLine } from '../shared/contracts/slices';
import { waitsToBuild } from '../shared/core';
import { tasksDone } from '../shared/tasks';
import { recordPath, recordsInProject, recordsRoot } from '../runtime/records';
import { BASELINE_FIX, recordsShown, type PlanEnv, type PlanHost } from './planTypes';
import { productActs } from './planProduct';
import { buildActs, planQueue } from './planBuild';
import { editActs } from './planEdit';

export { BASELINE_FIX, RUN_NOT_ALLOWED, type PlanEnv } from './planTypes';
export { SLICE_FILES_MAX, planScopeLines, sliceScopeWarnings } from './sliceScope';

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

  const queueKept = planQueue(env);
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
  // (the deleted old loop's list of finished jobs, left in the state of a project from before: emptied)
  if (env.state.get<unknown[]>('relay.plan.finished')?.length) {
    env.state.set('relay.plan.finished', []);
  }
  const UNTICKED = 'relay.plan.unticked';
  let unticked: Record<string, string | undefined> = env.state.get<Record<string, string | undefined>>(UNTICKED) ?? {};
  const settle = (): void => {
    const root = rootOf();
    if (!root) {
      return;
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
    testCommand: string | undefined;
    product(): ReturnType<typeof runtime.product.view>;
    riskRules(): ReturnType<typeof projectRiskRules>;
  }
  /** One milestone as the tab shows it. */
  const milestoneView = (root: string, milestone: Loaded['roadmap']['milestones'][number], active: Loaded['active'], limit: number, shared: PlanShared): Plan['milestones'][number] => {
          const { records, core, testCommand, product, riskRules } = shared;
          // (why a slice asked for has not started, when it is only that the project cannot be built yet: the one sentence, `waitsToBuild`)
          const held = (specPath: string): string | undefined => (core?.need && runtime.newCore.holds(root, specPath) ? waitsToBuild(core) : undefined);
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
                      queueKept.queue.includes(slice.specPath) && held(slice.specPath)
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
                ...sliceLinks(slice.spec),
                report: report?.file ? { path: path.relative(root, report.file).replace(/\\/g, '/'), date: report.date, verdict: report.verdict, tries: report.rounds } : null,
                noTests: !!report && report.checkPassed === undefined,
                runId: running?.runId ?? null,
                queued: queueKept.queue.includes(slice.specPath),
                copyRunId: running?.runId ?? null,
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

  const host: PlanHost = {
    env,
    runtime,
    rootOf,
    changed,
    ask,
    load,
    get inGit() {
      return inGit;
    },
    lookForGit,
    start,
    get queue() {
      return queueKept.queue;
    },
    setQueue: (next) => queueKept.setQueue(next),
    calls: {
      runStart: (target, byAgent) => service.runStart(target, byAgent),
      runStop: (byAgent) => service.runStop(byAgent),
      get: () => service.get(),
      spec: (relative) => service.spec(relative),
      tick: (specPath, checked) => service.tick(specPath, checked),
      build: (specPath) => service.build(specPath),
      buildOne: (specPath) => service.buildOne(specPath),
      buildWhenReady: (specPath) => service.buildWhenReady(specPath),
      buildNow: (root, input) => service.buildNow(root, input),
      saveSlice: (input, by) => service.saveSlice(input, by),
      retry: (specPath, before) => service.retry(specPath, before),
      putBack: (specPath, by) => service.putBack(specPath, by),
    },
  };
  const service = {
    get(): Plan {
      const root = rootOf();
      if (!root) {
        return { title: 'Plan', hasRoadmap: false, hasProject: false, planning: null, milestones: [], total: 0, done: 0, parallel: false, limit: 1, check: null, problems: [] };
      }
      const sliceRecordList = runtime.sliceRecords.list(root);
      const { active, roadmap } = load(root, sliceRecordList);
      const records = new Map(sliceRecordList.map((record) => [record.specPath, runtime.sliceRecords.view(record)]));
      const core = runtime.newCore.view(root);
      const testCommand = runtime.testCommandOf(root);
      let productRead: ReturnType<typeof runtime.product.view> | undefined;
      let rulesRead: ReturnType<typeof projectRiskRules> | undefined;
      const shared: PlanShared = {
        records,
        core,
        testCommand,
        product: () => (productRead ??= runtime.product.view(root)),
        riskRules: () => (rulesRead ??= projectRiskRules()),
      };
      const limit = settings.buildAtOnce();
      // (each milestone's short tag: given once by the engine and kept, read here for every screen)
      const tags = runtime.milestoneTags.of(root, roadmap.milestones.map((milestone) => milestone.id));
      const milestones = roadmap.milestones.map((milestone) => ({ ...milestoneView(root, milestone, active, limit, shared), tag: tags.get(milestone.id) }));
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
        // (a slice listed before its spec is written is shown on its row, not as a fault)
        problems: roadmap.errors.filter((problem) => !/: spec \S+ not found$/.test(problem)),
        milestones,
      };
    },
    ...buildActs(host),
    ...productActs(host),
    ...editActs(host),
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
     * core keeps its files. `checkPlanPages`: the pages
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
    checkPlanPages(): void {
      const root = rootOf();
      if (root && store.moved(root)) {
        store.writePages(root);
      }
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
