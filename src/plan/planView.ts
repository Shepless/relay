import { milestoneProgress, milestoneStanding as standingForAll } from '../shared/needs';
import { planProgress } from '../shared/planStatus';
import * as path from 'node:path';
import type { Runtime } from '../runtime/Runtime';
import { riskOf } from '../runtime/review/risk';
import type { Plan } from '../shared/contracts/plan';
import { lanesOverlap, milestoneStanding, sliceSteps } from '../roadmap/Roadmap';
import { sliceLinks } from '../roadmap/SliceSpec';
import { projectRiskRules } from './runtimeDeps';
import { OFFER_KEY } from '../runtime/checks/FullRuns';
import { delivered } from '../runtime/coreFacts';
import { sliceLine, type SliceRecord, type SliceView } from '../shared/contracts/slices';
import { view } from '../runtime/slices/SliceRecords';
import { waitsToBuild } from '../shared/core';
import { tasksDone } from '../shared/tasks';
import type { PlanHost } from './planTypes';

/** Why a check is not met, from the engine's short reason, in plain words. */
export const whyNotMet = (reason: string | null): string =>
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

export type Loaded = ReturnType<PlanHost['load']>;
export interface PlanShared {
  records: Map<string, ReturnType<Runtime['sliceRecords']['viewed']>[number]>;
  /** Every slice's checks, ticked tasks, evidence, revisions and chat, read for the whole project at once, by its plan. */
  aux: ReturnType<Runtime['sliceRecords']['ofProject']>;
  core: ReturnType<Runtime['newCore']['view']>;
  testCommand: string | undefined;
  product(): ReturnType<Runtime['product']['view']>;
  riskRules(): ReturnType<typeof projectRiskRules>;
}
/** A milestone's own record (its branch and how merging it went), as every view of the plan gives it. */
const milestoneRecord = (runtime: Runtime, root: string, id: string): Plan['milestones'][number]['record'] =>
  ((found) => (found ? { branch: found.branch, baseBranch: found.baseBranch, state: found.state, reason: found.reason, mergeCommit: found.mergeCommit, mergedAt: found.mergedAt, failure: runtime.milestones.failureOf(found) } : null))(runtime.milestones.get(root, id));
/** The chat a slice is built from: the one building it now; once started, its job's chat while that chat is kept. */
const chatOf = (running: { sessionId: string } | undefined, started: boolean, chats: ReadonlyMap<string, string>, specPath: string): string | null =>
  running?.sessionId ?? (started ? (chats.get(specPath) ?? null) : null);

/** One milestone as the tab shows it. */
export const milestoneView = (host: PlanHost, root: string, milestone: Loaded['roadmap']['milestones'][number], active: Loaded['active'], limit: number, shared: PlanShared): Plan['milestones'][number] => {
  const { runtime } = host;
  const { records, aux, core, testCommand, product, riskRules } = shared;
  // (why a slice asked for has not started, when it is only that the project cannot be built yet: the one sentence, `waitsToBuild`)
  const held = (specPath: string): string | undefined => (core?.need && runtime.newCore.holds(root, specPath) ? waitsToBuild(core) : undefined);
  const beingPlanned = host.planningNow(milestone.id);
  const standing = beingPlanned ? { label: 'Being planned', tone: 'working' as const, hint: 'An agent is writing its slices and their specs now. They appear here as they are written.' } : milestoneStanding(milestone);
  const steps = sliceSteps(milestone.slices);
  // (finished is merged: the one rule a dependency is read by too, `isIn` below and `shipped` in deriveSliceStatus.
  // A slice the engine has a record of is finished when its record says done; one with none, when it was ticked)
  const isFinished = (slice: (typeof milestone.slices)[number]) => (records.has(slice.specPath) ? records.get(slice.specPath)?.view.state === 'done' : slice.checked);
  const building = milestone.slices.some((slice) => slice.status === 'building');
  const inOrder = [...milestone.slices].sort((a, b) => (steps.get(a.specPath)?.step ?? 1) - (steps.get(b.specPath)?.step ?? 1));
  // (one with a record has been started: failed, it is tried again with Retry, not built afresh in a slot of its own)
  const buildable = beingPlanned ? [] : inOrder.filter((slice) => !isFinished(slice) && !records.has(slice.specPath) && slice.status !== 'building' && !!slice.spec && slice.unblocked);
  // One at a time where builds share the folder; up to the limit where each has its own copy
  const room = host.inGit ? active.length < limit : active.length === 0 && !building;
  // Slices are only built side by side when they say which files they change and those do not
  // meet: otherwise their work would clash when it is added to the project
  const underWay = milestone.slices.filter((slice) => slice.status === 'building' || active.some((entry) => entry.specPath.replace(/\\/g, '/') === slice.specPath));
  const apart = (slice: (typeof milestone.slices)[number], others: typeof milestone.slices) => others.every((other) => !lanesOverlap(slice.lanes, other.lanes));
  const next = room ? buildable.find((slice) => apart(slice, underWay)) : undefined;
  const ready: typeof milestone.slices = [];
  const slots = host.inGit ? Math.max(0, limit - active.length) : room ? 1 : 0;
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
    serial: host.inGit && buildable.length > 1 && buildable.some((slice, index) => buildable.slice(index + 1).some((other) => lanesOverlap(slice.lanes, other.lanes))),
    // (its release, once its last slice is merged and the project has a way to be released)
    release: runtime.releases.view(root, milestone.id),
    record: milestoneRecord(runtime, root, milestone.id),
    slices: milestone.slices.map((slice) => {
      const titleOf = (dependency: string) => milestone.slices.find((other) => other.specFile === dependency || other.specPath === dependency || path.posix.basename(other.specFile) === path.posix.basename(dependency));
      // (a slice it needs is in when it is merged: its record says done, or, never started, it was ticked off. The one
      // reading every screen and both of the agents' tools make of a slice, `slicePhase`: never "approved", never a receipt)
      const isIn = (other: (typeof milestone.slices)[number] | undefined) => !!other && (records.has(other.specPath) ? records.get(other.specPath)?.view.state === 'done' : other.checked);
      const running = active.find((entry) => entry.specPath.replace(/\\/g, '/') === slice.specPath);
      const report = slice.receipt;
      const read = records.get(slice.specPath);
      const record = read?.view ?? null;
      // Where each of its checks stands, as last ruled on the plan as it is now; and the tasks its builder has ticked
      const ruled = new Map((record ? (aux.checks.get(slice.specPath) ?? []) : []).filter((check) => check.spec === slice.spec?.bodyHash).map((check) => [check.checkId, check]));
      const ticked = new Set(record ? (aux.tasksDone.get(slice.specPath) ?? []) : []);
      const waitsFor = slice.depends.filter((dependency) => !isIn(titleOf(dependency))).map((dependency) => titleOf(dependency)?.title ?? dependency);
      // Its one status line: from its record once it has been started; before that, what it is waiting on
      const line = record
        ? sliceLine(record)
        : slice.checked
          ? 'Done'
          : waitsFor.length
            ? `Plan · waits for ${waitsFor.join(', ')}`
            : // (asked to be built, and held only because the project cannot be built yet: said on its own line, never as a failure)
              host.queue.includes(slice.specPath) && held(slice.specPath)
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
        evidence: record ? (aux.evidence.get(slice.specPath) ?? []).map((entry) => (entry.kind === 'review' && entry.result !== 'passed' ? { ...entry, text: whyNotMet(entry.text || null) } : entry)) : [],
        revisions: record ? (aux.revisions.get(slice.specPath) ?? []) : [],
        // (each done by the one rule: ticked in the plan, by its builder as it went, or the slice finished, `isFinished`)
        tasks: tasksDone(slice.spec?.tasks ?? [], { ticked, merged: isFinished(slice) }),
        // (done: its card, from the engine's one reading; the product is read once for the milestone)
        // (its record, its summary and whether it was seen, already read for every slice)
        delivered: read && record?.state === 'done' ? delivered(runtime, root, slice.specPath, { met: (slice.spec?.acceptance ?? []).filter((item) => ruled.get(item.id)?.status === 'met').length, total: slice.spec?.acceptance.length ?? 0 }, product(), { record: read.record, core: read.core, seen: aux.seen.has(read.record.id) }) : null,
        ...sliceLinks(slice.spec),
        report: report?.file ? { path: path.relative(root, report.file).replace(/\\/g, '/'), date: report.date, verdict: report.verdict, tries: report.rounds } : null,
        noTests: !!report && report.checkPassed === undefined,
        runId: running?.runId ?? null,
        queued: host.queue.includes(slice.specPath),
        copyRunId: running?.runId ?? null,
        sessionId: running?.sessionId ?? null,
        chatId: chatOf(running, !!record, aux.chats, slice.specPath),
      };
    }),
  };
  // How far it is and how it stands are said one way, for every screen (src/shared/needs.ts): from its slices'
  // records, where done means merged. What the roadmap's files say only names one with no slices yet
  const stands = standingForAll(made, standing.label);
  return { ...made, done: milestoneProgress(made).done, status: stands.word, tone: ({ done: 'done', work: 'working', needs: 'waiting', bad: 'waiting', quiet: 'idle' } as const)[stands.tone] };
};

/**
 * A slice's record with only where it stands (the engine's `needs` view): its state, its job and, failed, its failure,
 * by the one rule (`view`, given what it would otherwise read: no token totals, no chat). Nothing else is read.
 */
const leanRecord = (runtime: Runtime, record: SliceRecord): SliceView =>
  record.state === 'failed' ? view(runtime.sliceRecords, record, { core: runtime.sliceRecords.deps.ofCore?.(record), tokens: undefined, chat: null }) : { ...record, detail: '', tries: null, retry: null };

/**
 * One milestone with only what the rules of what needs the owner and its notices read (src/shared/needs.ts,
 * src/app/engine/needsWatch.ts): its id, title, record and release; each slice's plan, title, record, tick and chats.
 * The rest is left empty, so it is neither worked out nor compared from one making to the next.
 */
const leanMilestone = (runtime: Runtime, root: string, milestone: Loaded['roadmap']['milestones'][number], active: Loaded['active'], records: ReadonlyMap<string, SliceRecord>, chats: ReadonlyMap<string, string>): Plan['milestones'][number] => {
  const made = {
    id: milestone.id,
    title: milestone.title,
    status: '',
    tone: 'idle' as const,
    hint: '',
    summary: [],
    roadmapPath: null,
    total: milestone.totalSlices,
    done: 0,
    canPlan: false,
    planning: null,
    next: null,
    ready: [],
    serial: false,
    release: runtime.releases.view(root, milestone.id),
    record: milestoneRecord(runtime, root, milestone.id),
    slices: milestone.slices.map((slice) => {
      const running = active.find((entry) => entry.specPath.replace(/\\/g, '/') === slice.specPath);
      const record = records.get(slice.specPath);
      return {
        specPath: slice.specPath,
        specFile: slice.specFile,
        title: slice.title,
        hasSpec: !!slice.spec,
        status: running ? ('building' as const) : slice.status,
        checked: slice.checked,
        record: record ? leanRecord(runtime, record) : null,
        step: 1,
        needs: [],
        unlocks: [],
        blockedOn: [],
        acceptance: { total: 0 },
        report: null,
        noTests: false,
        runId: running?.runId ?? null,
        sessionId: running?.sessionId ?? null,
        chatId: chatOf(running, !!record, chats, slice.specPath),
      };
    }),
  };
  return { ...made, done: milestoneProgress(made).done };
};

/** The plan of a window with no project. */
const NO_PLAN: Plan = { title: 'Plan', hasRoadmap: false, hasProject: false, planning: null, milestones: [], total: 0, done: 0, parallel: false, limit: 1, check: null, problems: [] };

/**
 * The plan as the tab shows it: the plan service's `get`. `needsPlan`: every milestone and slice with only where each
 * stands, for the engine's `needs` view (src/plan/needsView.ts), read from the slices' rows (`list`), its jobs' chats and
 * the roadmap read without its job reports (`loadLean`): no token totals, checks, tasks, evidence, revisions, steps,
 * build state, product or done cards.
 */
export function viewActs(host: PlanHost, loadLean: PlanHost['load'] = host.load) {
  return {
    get(): Plan {
      const { runtime, rootOf, load } = host;
      const root = rootOf();
      if (!root) {
        return NO_PLAN;
      }
      // (each slice's row and its summary are read once, for its record and its view)
      const viewed = runtime.sliceRecords.viewed(root);
      const { active, roadmap } = load(root, viewed.map((one) => one.record));
      const records = new Map(viewed.map((one) => [one.record.specPath, one]));
      const core = runtime.newCore.view(root);
      const testCommand = runtime.testCommandOf(root);
      let productRead: ReturnType<Runtime['product']['view']> | undefined;
      let rulesRead: ReturnType<typeof projectRiskRules> | undefined;
      const shared: PlanShared = {
        records,
        aux: runtime.sliceRecords.ofProject(root),
        core,
        testCommand,
        product: () => (productRead ??= runtime.product.view(root)),
        riskRules: () => (rulesRead ??= projectRiskRules()),
      };
      const limit = host.env.settings.buildAtOnce();
      // (each milestone's short tag: given once by the engine and kept, read here for every screen)
      const tags = runtime.milestoneTags.of(root, roadmap.milestones.map((milestone) => milestone.id));
      const milestones = roadmap.milestones.map((milestone) => ({ ...milestoneView(host, root, milestone, active, limit, shared), tag: tags.get(milestone.id) }));
      return {
        title: roadmap.project?.title ?? 'Plan',
        hasRoadmap: !!roadmap.project || roadmap.milestones.length > 0,
        hasProject: true,
        planning: host.planningNow(''),
        // (how far the whole plan is: its milestones' own count, where done means merged)
        ...planProgress({ milestones }),
        parallel: host.inGit,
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
    needsPlan(): Plan {
      const { runtime, rootOf } = host;
      const root = rootOf();
      if (!root) {
        return NO_PLAN;
      }
      const list = runtime.sliceRecords.list(root);
      const { active, roadmap } = loadLean(root, list);
      // (each started slice's chat: the chat of the agent in charge of its job, while that chat is kept, as `ofProject` reads it)
      const chats = runtime.core.all<{ specPath: string; chat: string }>('SELECT s.spec_path AS specPath, r.coordinator_session_id AS chat FROM slices s JOIN runs r ON r.id = s.run_id JOIN sessions c ON c.id = r.coordinator_session_id WHERE s.project = ? AND s.run_id IS NOT NULL', root);
      const records = new Map(list.map((record) => [record.specPath, record]));
      const milestones = roadmap.milestones.map((milestone) => leanMilestone(runtime, root, milestone, active, records, new Map(chats.map((row) => [row.specPath, row.chat]))));
      return { title: roadmap.project?.title ?? 'Plan', hasRoadmap: !!roadmap.project || milestones.length > 0, hasProject: true, planning: null, ...planProgress({ milestones }), parallel: false, limit: 1, check: null, problems: [], milestones };
    },
  };
}

