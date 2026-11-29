import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { resolveProjectCheck } from '../checks/projectCheck';
import type { Session } from '../../shared/contracts/journal';
import type { AcceptanceRuling } from '../receipts/Receipts';
import type { Loop, ReviewFinding, Run } from '../../shared/contracts/orchestration';
import type { Changes } from '../changes/Changes';
import type { Checks } from '../checks/Checks';
import type { Orchestrator, ReportedProof, TaskEvent, Verdict } from '../orchestration/Orchestrator';
import type { Receipts } from '../receipts/Receipts';
import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import { ok, refuse, type Outcome, type RuntimeLog } from '../store/StoreCore';
import type { Worktrees } from '../worktrees/Worktrees';
import { higherTier, isTier, riskOf, type RiskRules, type Tier } from './risk';
import { loopVerdict, type RequiredReviewer } from './verdict';

export interface ReviewLoopInput {
  /** An existing run of the caller's to work in; a new one is made when left out. */
  runId?: string;
  title: string;
  /** The whole build task: what to change, where, the limits, and what proves it done. */
  spec: string;
  builder: string;
  reviewers: { agent: string; shard?: string }[];
  maxRounds?: number;
  /** The paths the build may change; changes elsewhere are listed apart in the receipt. */
  lanes?: string[];
  specPath?: string;
  /** The command that runs the project's tests, for a project Relay cannot work it out for. The user is asked before it is first run. */
  check?: string;
  /** Started by a procedure of Relay's own (a workflow stage), which hears of its end itself: the agent in charge is not sent a message about it. */
  silent?: boolean;
  /** Started by Relay itself for a slice (D.1): nobody handed the build over, and its Activity says Relay gave it to the builder. */
  byRelay?: boolean;
}

export interface ReviewLoopDeps {
  store: OrchestrationStore;
  journal: JournalStore;
  orchestrator: Orchestrator;
  checks: Checks;
  changes: Changes;
  receipts: Receipts;
  worktrees: Worktrees | undefined;
  log: RuntimeLog;
  /** Resolves when a chat's running reply has ended and been checked. */
  settled?(sessionId: string): Promise<void>;
  /**
   * A slice's acceptance items, and the ruling on what a verifier claims about them. The host reads
   * the spec and applies the rules; the runtime only runs the verifier and records the ruling.
   */
  acceptance?: {
    /** The spec's acceptance items, with the fingerprint of the spec they belong to; undefined when the spec has none. */
    items(input: { root: string; specPath: string }): { spec: string; items: { n: number; text: string; /** Its id, which stays the same while its words are edited. */ id?: string; /** The kind of proof it asks for, in words ("tests"), when it names one. */ proof?: string }[] } | undefined;
    /** The tasks of the spec's plan, in order, when it lists any. */
    tasks?(input: { root: string; specPath: string }): string[];
    /** Each item ruled from the verifier's reply: met only with evidence that exists in the job's folder and a passing check. */
    rule(input: { root: string; folder: string; specPath: string; reply: string; checkPassed: boolean | undefined }): AcceptanceRuling | undefined;
  };
  /** Why a build of this slice may not be started by this chat now (it is already being built from another), or undefined when it may. */
  sliceTaken?(input: { caller: string; specPath: string; runId?: string }): string | undefined;
  /** Told each time a slice's checks are ruled on: after a round of reviews that did not approve it, and when its build is approved. */
  onRuled?(run: Run, ruling: AcceptanceRuling, /** The code it was ruled on. */ stamp?: string): void;
  /** Told the covering test of each check proved by tests that passed in Relay's run (D.3): evidence of its own on the slice. */
  onCovered?(run: Run, covered: { n: number; test: string; reused: boolean; file: string }[], stamp: string): void;
  /** Told when a spec's sign-off was approved, with the spec as it was read: the host records that it is agreed. */
  onSpecApproved?(input: { root: string; specPath: string; specText: string }): void;
  /** Told when a build has been approved: the knowledge its changes made out of date is brought up to date in the same job. */
  onApproved?(run: Run): void;
  /**
   * Reviewers a change must have because of what it touches: explicit lane and path rules only
   * (brief, section 12). Each comes with the rule that named it.
   */
  requiredReviewersFor?(files: string[], folder: string): { agent: string; reason: string }[];
  /** What the project says about its paths, for the size of a check (`riskOf`): its path rules and its UI areas. */
  riskRules?(project: string): RiskRules;
  /** Told the size of a slice's check each time it is decided: before the build, then after it (the higher counts). */
  onTier?(run: Run, tier: Tier): void;
}

/** Where a loop is, saved at every step so that a restart can pick it up. */
interface LoopProgress {
  /**
   * The stage it is in (D.2): build (the Coder builds or fixes), check (Relay runs the tests), review (the check: the
   * reviewers for its size), accept (approved; what is left is ruling on the acceptance items and writing the report).
   */
  phase: 'build' | 'check' | 'review' | 'accept';
  /** Reviews in a row that gave no countable verdict (not counting those cut off by a restart). */
  unanswered?: number;
  /** Why it was approved, when that needs saying (not reviewed). */
  approvedReason?: string | null;
  round: number;
  /** Which look of the check this is: 1, then 2 for the reviewers with open musts, never more (D.2). */
  look?: number;
  /** Runs of the tests that failed in a row on what the Coder left. */
  failedRuns?: number;
  /** The build in hand makes the small fixes of an approval: once its tests pass it is accepted, with no second check. */
  fixingSmall?: boolean;
  /** The code each reviewer last looked at (by reviewer and part), so a second look is given the change since. */
  lookedAt?: Record<string, string>;
  input: ReviewLoopInput;
  builderSession?: string;
  builderTaskId?: string;
  reviewedStamp?: string;
  criticSessions: Record<string, string>;
  reviewTasks?: { reviewer: RequiredReviewer; taskId: string | undefined }[];
}

/** At most two looks of the check (D.2): after that, the owner decides between a new plan and stopping. */
const CHECK_LOOKS = 2;

/** What the owner reads on the done slice (stage 5): the builder's one sentence on what the project does now. */
const DOES_NOW_NOTE = 'When you report it done, give doesNow (required): one plain sentence for the owner on what the project does now, for example "Each note has a Delete button, and Undo brings it back for 8 seconds". Say what it does, not what you did.';
const BUILDER_NOTE = 'Relay runs the project check itself after you report, on exactly what you leave in the folder. Do not run the full project check yourself; run only what you need while working.';
/** How an acceptance item's standing is written, so Relay can read it: by the reviewers in their review, or when asked afterwards. */
const ACCEPTANCE_FORM =
  'For each item, say whether it is met, and name up to five files that show it (paths from the project\'s top folder). Put this in the summary of your report, one line per item, in exactly this form:\n\nACCEPTANCE 1: MET (evidence: src/a.ts, test/a.test.ts)\nACCEPTANCE 2: NOT MET\nACCEPTANCE 3: UNKNOWN\n\nAn item counts as met only with evidence that exists. If you cannot show it, say UNKNOWN.';
const HAS_ACCEPTANCE = /^\s*ACCEPTANCE\s+\d+\s*:/im;
/** An acceptance item as an agent is given it: its number, its sentence, and the kind of proof it asks for. */
const listed = (item: { n: number; text: string; proof?: string }) => `${item.n}. ${item.text}${item.proof ? ` (proof: ${item.proof})` : ''}`;
/** How a reviewer reports (D.5): a verdict, and each point it raises. */
const VERDICT_FORM =
  'Report with report_done and a verdict: "approved"; "approved_with_fixes" when only small fixes are left (the builder makes them, and there is no second check); or "changes_needed" when anything must change. Give each point you raise in findings, one per entry: {text, severity: "must" (it has to change before the work is added) or "small", file, line}.';
/** What every check asks first (D.4). */
const EVIDENCE_FIRST = 'Start with the evidence. For each check marked "proof: tests": is there a test that covers it, does that test really prove the check (not something easier), and did it pass in Relay\'s run? A check with no such test, or a test that does not prove its check, is a "must" finding.';
/** A point as the builder and its reviewer are given it: its number, how much it matters, where, and what. */
const point = (finding: ReviewFinding) => `${finding.id}. [${finding.severity === 'must' ? 'Must' : 'Small'}] ${finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ''}: ` : ''}${finding.text}`;

/** For a project with no test command Relay knows: nobody is told that Relay will run tests it cannot run. */
const BUILDER_NOTE_NO_CHECK = 'Relay knows no command that runs this project\'s tests, so it will not run any. Run the tests that cover your change yourself, and say in your report exactly what you ran and how many passed and failed.';

/** What the builder is asked about tests (D.3, D.6): each check proved by tests gets the fewest, fastest test that proves it, reusing first. */
const coversNote = (items: { n: number }[]) =>
  [
    `Prove each check marked "proof: tests" (${items.map((item) => item.n).join(', ')}) with a test. For each, first look for an existing test that covers it and name it; else extend one; only if neither is possible, write a new one. One test per check, the fewest and fastest that prove it: no real network, no sleeps, no starting the whole product unless the check is about exactly that.`,
    'Name them with report_done in covers, one entry per check: {item: its number, test: the test file (and the test\'s name when the file holds others), reused: true when the test already existed}. A check proved by tests counts as met only when its covering test passes in Relay\'s own run.',
  ].join('\n\n');

/**
 * The review loop (brief, section 10.3), now the slice's pipeline (D.2): a procedure the runtime runs over tasks. It
 * returns at once; the build, the tests and the check happen as tasks of the caller's run, and the caller is written
 * to once, when the loop ends. No call waits for it.
 */
/** The part a second reviewer is given on a risky change. */
const SECOND_OPINION = 'second opinion';
/** The file of a covering test, as the builder named it ("notes/tags.test.js › finds tags"). */
const testFileOf = (test: string) => /^[^\s:#(›]+/.exec(test.trim())?.[0];

/**
 * A check that says the project's whole suite passes ("The project's tests pass", id suite-green): no one test covers
 * it, so Relay's own passing run of the suite is what proves it (stage 5, decision 9). The one rule; it is never ruled
 * not met for a missing covering test.
 */
export function isWholeSuite(item: { text?: string; id?: string }): boolean {
  if (item.id && /^(suite|suite-green|suite-passes|all-tests|all-tests-pass|tests-pass|tests-green|full-suite|whole-suite)$/i.test(item.id)) {
    return true;
  }
  const text = (item.text ?? '').toLowerCase().replace(/[’`]/g, "'");
  return /\b(all (of )?(the )?((project'?s?|existing) )?tests|(the )?(project'?s?|whole|full|entire|existing) (test suite|tests|suite)|the test suite|the tests)( all)?( still)? (pass|passes|are green|is green|stay green|keep passing)\b/.test(text);
}

export class ReviewLoop {
  private readonly running = new Set<Promise<void>>();

  constructor(private readonly deps: ReviewLoopDeps) {}

  private closing = false;

  /**
   * The host is going away. Loops under way are left as they stand, still "running" with their
   * progress saved, to be picked up at the next start. Nothing is ended, asked or started from here on.
   */
  stopDriving(): void {
    this.closing = true;
  }

  /** Resolves when no loop is under way. For tests and shutdown. */
  async quiet(): Promise<void> {
    while (this.running.size) {
      await Promise.all([...this.running]);
    }
  }

  start(caller: string, input: ReviewLoopInput): Outcome<Record<string, unknown>> {
    const { store, orchestrator } = this.deps;
    // The builder and the reviewers are the caller's choice, so its team settings apply to them
    for (const agent of [input.builder, ...input.reviewers.map((reviewer) => reviewer.agent)]) {
      const allowed = orchestrator.mayGive(caller, agent);
      if (!allowed.ok) {
        return allowed;
      }
    }
    // Who checks it is decided by its size, from the change (D.4); whoever was named is added. With nobody named, the
    // team's Reviewer checks it
    const named: RequiredReviewer[] = input.reviewers.map((reviewer) => ({ agent: reviewer.agent, shard: reviewer.shard ?? '', reason: 'named by the coordinator' }));
    if (!named.length) {
      if (!orchestrator.hasAgent('Reviewer')) {
        return refuse('conflict', 'a build needs a reviewer: name one (the team has no agent called Reviewer)');
      }
      named.push({ agent: 'Reviewer', shard: '', reason: 'the team\'s reviewer' });
    }
    const reviewers = named;
    let run: Run | undefined;
    // One build of a slice at a time, whichever chat asks: a second would do the same work twice and leave a copy of it behind
    const spec = input.specPath ?? (input.runId ? store.getRun(input.runId)?.specPath : undefined);
    const taken = spec ? this.deps.sliceTaken?.({ caller, specPath: spec, runId: input.runId }) : undefined;
    if (taken) {
      return refuse('conflict', taken);
    }
    if (input.runId) {
      run = store.getRun(input.runId);
      if (!run || run.coordinatorSessionId !== caller || run.state !== 'active') {
        return refuse('conflict', `run ${input.runId} is not an active run of yours`);
      }
    } else {
      const created = orchestrator.runCreate(caller, { objective: input.title, specPath: input.specPath });
      if (!created.ok) {
        return created;
      }
      run = store.getRun(created.value.runId as string) as Run;
    }
    // (built again on the same job: why its last approved work was not merged is no longer what is true of it)
    if (input.runId && store.landedAt(run.id) === null && store.landingOf(run.id) && store.landingOf(run.id)?.state !== 'adding') {
      store.setLanding(run.id, null);
    }
    const loop = store.createLoop({
      runId: run.id,
      callerSessionId: caller,
      kind: 'review_loop',
      title: input.title,
      maxRounds: Math.max(1, Math.min(10, input.maxRounds ?? orchestrator.triesFor(caller))),
      config: { builder: input.builder, reviewers, named, lanes: input.lanes ?? [], specPath: input.specPath ?? run.specPath ?? '', checkRequired: false, silent: input.silent === true, byRelay: input.byRelay === true },
    });
    // (saved before anything else happens: a window closed even in the next moment leaves a build that can be picked up)
    store.setLoopConfigFlag(loop.id, 'progress', { phase: 'build', round: 1, input, criticSessions: {} } satisfies LoopProgress);
    this.deps.log.info('loop.started', { loopId: loop.id, runId: run.id, reviewers: reviewers.length, maxRounds: loop.maxRounds });
    // Shown in the chat of the agent in charge, as one card for the whole of it
    this.deps.journal.upsertItem({ sessionId: caller, itemId: `loop:${loop.id}`, kind: 'notice', payload: { noticeKind: 'loop', loopId: loop.id, runId: run.id, title: input.title } });
    // Said at once, and in the chat, when Relay has no way to run this project's tests: never left to be assumed
    const check = resolveProjectCheck(this.projectOf(run), input.check).command;
    if (!check) {
      this.deps.journal.upsertItem({ sessionId: caller, itemId: `no-check:${loop.id}`, kind: 'notice', payload: { noticeKind: 'no_check', text: 'Relay knows no command that runs this project\'s tests, so it will not test this build itself. Set one on the Roadmap in Relay ("Set the test command"), and later builds are tested.' } });
    }
    const driving = this.drive(loop.id, run, input)
      .catch(() => this.finish(loop.id, 'failed', 'internal_error'))
      .finally(() => this.running.delete(driving));
    this.running.add(driving);
    return ok({
      loopId: loop.id,
      runId: run.id,
      state: 'running',
      // (so the agent in charge never tells the user tests will run when they will not)
      tests: check ? `Relay will run \`${check}\` after each build.` : 'Relay knows no test command for this project, so it will NOT run tests. Do not tell the user it will. If you know the command, say so to the user; it can be set in the Plan tab, or passed as `check` next time.',
      next: check ? 'The loop runs on its own: build, project check, the check sized to the change, and fixes. End your turn; you will get one message when it ends.' : 'The loop runs on its own: build, the check sized to the change, and fixes. End your turn; you will get one message when it ends.',
    });
  }

  /**
   * Spec sign-off: the named reviewers read a spec and approve it or ask for changes, in parallel.
   * Returns at once; the caller gets one message with the result. Each verdict is recorded against
   * the spec's content as it was read.
   */
  startSignoff(caller: string, input: { specPath: string; specText: string; specStamp: string; reviewers: string[] }): Outcome<Record<string, unknown>> {
    const { store, orchestrator } = this.deps;
    if (!input.reviewers.length) {
      return refuse('conflict', 'a sign-off needs at least one reviewer');
    }
    for (const agent of input.reviewers) {
      const allowed = orchestrator.mayGive(caller, agent);
      if (!allowed.ok) {
        return allowed;
      }
    }
    const created = orchestrator.runCreate(caller, { objective: `Sign off ${input.specPath}`, specPath: input.specPath });
    if (!created.ok) {
      return created;
    }
    const run = store.getRun(created.value.runId as string) as Run;
    const reviewers: RequiredReviewer[] = input.reviewers.map((agent) => ({ agent, shard: 'spec', reason: 'named by the coordinator' }));
    const loop = store.createLoop({ runId: run.id, callerSessionId: caller, kind: 'spec_signoff', title: `Sign off ${input.specPath}`, maxRounds: 1, config: { reviewers, specPath: input.specPath, checkRequired: false } });
    const driving = (async () => {
      const started = reviewers.map((reviewer) => ({
        reviewer,
        started: orchestrator.startTask(run, {
          title: `Sign off: ${input.specPath}`,
          spec: [`Read the spec at ${input.specPath} and decide whether it is ready to build from: clear scope, testable acceptance items, nothing missing that a builder would have to guess. Do not change any file.`, 'Report with report_done and a verdict: "approved", or "changes_needed" with what must change in your summary.'].join('\n\n'),
          role: 'review',
          agent: reviewer.agent,
          worktree: 'current',
        }),
      }));
      const findings: string[] = [];
      for (const { reviewer, started: task } of started) {
        const event: TaskEvent = task.ok ? await task.value.ended : { kind: 'ended', reason: 'not_started' };
        const verdict = event.kind === 'reported' && event.outcome === 'succeeded' && event.verdict ? (event.verdict === 'changes_needed' ? 'changes_needed' : 'approved') : 'failed';
        store.recordReview({ runId: run.id, dispatchId: event.kind === 'reported' ? event.dispatchId : null, reviewerAgent: reviewer.agent, shard: 'spec', round: 1, verdict, treeStamp: input.specStamp, reason: reviewer.reason, said: event.kind === 'reported' ? event.summary : null });
        if (verdict !== 'approved') {
          findings.push(`From ${reviewer.agent}: ${event.kind === 'reported' ? event.summary : `no verdict (${event.reason})`}`);
        }
      }
      const result = loopVerdict({ reviews: store.listReviews(run.id), checks: [], required: reviewers, stamp: input.specStamp, checkRequired: false });
      const state = result.verdict === 'approved' ? 'approved' : 'changes_needed';
      store.endLoop(loop.id, state);
      if (state === 'approved') {
        // Signed off: the spec is recorded as agreed, as it was read (a spec edited meanwhile is not)
        this.deps.onSpecApproved?.({ root: this.projectOf(run), specPath: input.specPath, specText: input.specText });
      }
      store.setRunState(run.id, 'completed');
      orchestrator.notifyCoordinator(run, caller, {
        subject: `Spec sign-off ${state === 'approved' ? 'approved' : 'asks for changes'}: ${input.specPath}`,
        body: [`Verdict: ${result.verdict}`, `Reviewers:\n${result.rows.map((row) => `- ${row.reviewer}: ${row.verdict}`).join('\n')}`, ...findings, `Judged against the spec as it was (${input.specStamp}).`].join('\n\n'),
        payload: { loopId: loop.id, verdict: result.verdict, state, specStamp: input.specStamp },
      });
    })()
      .catch(() => void store.endLoop(loop.id, 'failed', { reason: 'internal_error' }))
      .finally(() => this.running.delete(driving));
    this.running.add(driving);
    return ok({ loopId: loop.id, runId: run.id, state: 'running', next: 'The reviewers work on their own. End your turn; you will get one message with the result.' });
  }

  /**
   * Picks a loop up after a restart, from the progress it saved: the builder or the reviewers it was
   * waiting on are waited on again (their chats are continued by the runtime), and a check that was
   * cut off is run again. Returns false when the loop cannot be picked up; the caller then ends it.
   */
  private readonly enders = new Map<string, ((loop: Loop | undefined) => void)[]>();

  /** Resolves when a loop has ended, with the loop as it ended (at once when it already has). */
  whenEnded(loopId: string): Promise<Loop | undefined> {
    const loop = this.deps.store.getLoop(loopId);
    if (!loop || loop.state !== 'running') {
      return Promise.resolve(loop);
    }
    return new Promise((resolve) => this.enders.set(loopId, [...(this.enders.get(loopId) ?? []), resolve]));
  }

  resume(loopId: string): boolean {
    const { store } = this.deps;
    const loop = store.getLoop(loopId);
    const run = loop && store.getRun(loop.runId);
    const progress = loop?.config.progress as LoopProgress | undefined;
    if (!loop || !run || loop.state !== 'running' || loop.kind !== 'review_loop' || !progress?.input) {
      return false;
    }
    this.deps.log.info('loop.resumed', { loopId, runId: run.id, phase: progress.phase, round: progress.round });
    const driving = this.drive(loopId, run, progress.input, progress)
      .catch(() => this.finish(loopId, 'failed', 'internal_error'))
      .finally(() => this.running.delete(driving));
    this.running.add(driving);
    return true;
  }

  /** How a task the loop was waiting on stands, when it came to rest while nothing was watching. */
  private settled(taskId: string): TaskEvent | undefined {
    const { store } = this.deps;
    const task = store.getTask(taskId);
    const dispatch = store.listDispatches(taskId).at(-1);
    if (!task || !dispatch) {
      return { kind: 'ended', reason: 'lost' };
    }
    if (task.state === 'completed' && dispatch.sessionId) {
      const verdict = task.result?.verdict === 'approved' || task.result?.verdict === 'approved_with_fixes' || task.result?.verdict === 'changes_needed' ? (task.result.verdict as Verdict) : undefined;
      return { kind: 'reported', outcome: 'succeeded', summary: String(task.result?.summary ?? ''), files: [], verdict, dispatchId: dispatch.id, sessionId: dispatch.sessionId };
    }
    if (task.state === 'failed') {
      return { kind: 'ended', reason: String(task.result?.reason ?? 'failed') };
    }
    // Its last go came to rest without a report (stopped, failed or abandoned): nobody will ever say more about it
    return ['stopped', 'failed', 'abandoned', 'stop_unknown'].includes(dispatch.state) ? { kind: 'ended', reason: dispatch.state } : undefined;
  }

  private async drive(loopId: string, run: Run, input: ReviewLoopInput, resumed?: LoopProgress): Promise<void> {
    const { store, orchestrator, checks, changes } = this.deps;
    // Where the folder stood before this build: what the job report lists as changed is measured from
    // here when the job works in place (a job with its own copy measures from that copy's start)
    if (!resumed && !(store.getLoop(loopId) as Loop).config.base) {
      const folder = this.folderOf(run);
      const base = await changes.snapshot(folder, { runId: run.id, loopId });
      if (base) {
        store.setLoopConfigFlag(loopId, 'base', base);
        await changes.pin(folder, `loops/${loopId}`, base);
      }
    }
    const config = () => (store.getLoop(loopId) as Loop).config as { reviewers: RequiredReviewer[]; named?: RequiredReviewer[]; checkRequired: boolean; lanes: string[]; specPath: string; builder: string; tier?: Tier };
    // The size of its check, decided before the build from its lanes (and again after it, from the change)
    if (!isTier(config().tier)) {
      await this.decideTier(loopId, run, input);
    }
    const maxRounds = (store.getLoop(loopId) as Loop).maxRounds;
    let builderSession = resumed?.builderSession;
    const criticSessions = new Map<string, string>(Object.entries(resumed?.criticSessions ?? {}));
    let builderTask = resumed?.builderTaskId;
    // What the builder is told about tests is what is true: Relay runs them, or it has no command to run
    const hasCheck = !!resolveProjectCheck(this.projectOf(run), input.check).command;
    const note = hasCheck ? BUILDER_NOTE : BUILDER_NOTE_NO_CHECK;
    // A slice's spec is read from the project itself: a job's own copy is made from the last commit, which
    // may not have the spec as it is now (planned or agreed since, and not committed)
    const specPath = input.specPath ?? run.specPath ?? undefined;
    const specNote = specPath ? `The slice's spec, as it is now, is at ${nodePath.join(this.projectOf(run), specPath)}. Read it there, not in your own copy of the project, which may have an older version or none.` : '';
    // The plan's own tasks are ticked by the builder as it goes: it is what the user sees of how far the slice is
    const planTasks = specPath ? (this.deps.acceptance?.tasks?.({ root: this.projectOf(run), specPath }) ?? []) : [];
    const tasksNote = planTasks.length ? `The plan lists these tasks:\n${planTasks.map((task, index) => `${index + 1}. ${task}`).join('\n')}\n\nAs you finish each one, call task_done with its number. Do it as you go, not all at the end.` : '';
    // What shows each check is met is recorded as it is done, for the user to read under the slice's Evidence
    const planChecks = this.acceptanceOf(run, specPath);
    const evidenceNote = planChecks ? `The plan's checks, by number:\n${planChecks.items.map(listed).join('\n')}\n\nWhen you have something that shows one of them is met (a test you wrote and ran, what you saw when you ran it), record it with evidence_record, giving the check's number.` : '';
    // Each check proved by tests gets the test that proves it (D.3), when Relay can run the tests
    const proven = planChecks?.items.filter((item) => item.proof === 'tests' && !isWholeSuite(item)) ?? [];
    const suite = planChecks?.items.filter((item) => isWholeSuite(item)) ?? [];
    const suiteNote = suite.length && hasCheck ? `Check${suite.length === 1 ? '' : 's'} ${suite.map((item) => item.n).join(', ')} ${suite.length === 1 ? 'says' : 'say'} the project's tests pass: Relay's own run of them proves ${suite.length === 1 ? 'it' : 'them'}, so name no covering test for ${suite.length === 1 ? 'it' : 'them'}.` : '';
    let buildSpec = [input.spec, specPath ? DOES_NOW_NOTE : '', specNote, tasksNote, evidenceNote, proven.length && hasCheck ? coversNote(proven) : '', suiteNote, input.lanes?.length ? `You may change files only under: ${input.lanes.join(', ')}.` : '', note].filter(Boolean).join('\n\n');
    let buildTitle = input.title;
    let reviewedStamp = resumed?.reviewedStamp;
    // Approved before the restart: nothing is built or reviewed again; only what was left is finished
    if (resumed?.phase === 'accept') {
      return this.finish(loopId, 'approved', resumed.approvedReason ?? null);
    }
    let phase: LoopProgress['phase'] = resumed?.phase ?? 'build';
    let round = resumed?.round ?? 1;
    let unanswered = resumed?.unanswered ?? 0;
    let look = resumed?.look ?? 1;
    let failedRuns = resumed?.failedRuns ?? 0;
    let fixingSmall = resumed?.fixingSmall ?? false;
    const lookedAt = new Map<string, string>(Object.entries(resumed?.lookedAt ?? {}));
    // Tasks that were under way when the host went: waited on again (or read, if they came to rest meanwhile)
    const again = (taskId: string): Promise<TaskEvent> => {
      const rested = this.settled(taskId);
      return rested ? Promise.resolve(rested) : orchestrator.observe(taskId);
    };
    let waitingBuild = resumed?.phase === 'build' && resumed.builderTaskId ? again(resumed.builderTaskId) : undefined;
    let waitingReviews = resumed?.phase === 'review' ? resumed.reviewTasks : undefined;
    /** The reviews asked for in this round: kept in what is saved, so they are never asked for twice. */
    let asked: LoopProgress['reviewTasks'] = resumed?.reviewTasks;
    /** The tasks that belong to this loop, so every view can draw them inside it. */
    const own = (taskId: string) => store.setLoopConfigFlag(loopId, 'tasks', [...(((store.getLoop(loopId) as Loop).config.tasks as string[] | undefined) ?? []), taskId]);
    /** Saved at every step, so a restart can pick the loop up where it was. Ids, counts and the task as given: nothing an agent said. */
    const save = (more: Partial<LoopProgress> = {}) =>
      store.setLoopConfigFlag(loopId, 'progress', { phase, round, look, failedRuns, fixingSmall, lookedAt: Object.fromEntries(lookedAt), input, builderSession, builderTaskId: builderTask, reviewedStamp, criticSessions: Object.fromEntries(criticSessions), reviewTasks: asked, unanswered, ...more } satisfies LoopProgress);
    const keyOf = (reviewer: RequiredReviewer) => `${reviewer.agent}\0${reviewer.shard}`;
    /** A reviewer's musts that are not settled: still open, or disputed by the builder and not yet ruled on. */
    const openMusts = (reviewer: RequiredReviewer) => store.listFindings({ loopId }).filter((finding) => finding.reviewerAgent === reviewer.agent && finding.shard === reviewer.shard && finding.severity === 'must' && (finding.state === 'open' || finding.state === 'disputed'));

    for (; ; round++) {
      if (this.closing) {
        return;
      }
      store.setLoopRound(loopId, round);
      if (phase === 'build') {
        // 1. Build, or fix: always the same builder session, which has the work so far
        let ended = waitingBuild;
        waitingBuild = undefined;
        if (!ended) {
          const build = orchestrator.startTask(run, { title: buildTitle, spec: buildSpec, role: 'build', agent: input.builder, sessionId: builderSession });
          if (!build.ok) {
            return this.finish(loopId, 'failed', 'builder_not_started');
          }
          builderTask = build.value.taskId;
          ended = build.value.ended;
          own(builderTask);
        }
        save();
        const built = await ended;
        if (built.kind !== 'reported' || built.outcome !== 'succeeded') {
          // (a builder that reports it could not do it says why: the agent in charge is given its words, not just "failed")
          return this.finish(loopId, 'failed', built.kind === 'reported' ? 'builder_failed' : `builder_${built.reason}`, built.kind === 'reported' ? built.summary : undefined);
        }
        builderSession = built.sessionId;
        // Its answer to each point it was given: a small one it fixed is settled; a must waits for its reviewer's ruling
        this.answered(loopId, builderTask as string);
        phase = 'check';
      }
      const folder = this.folderOf(run);
      let stamp = await changes.snapshot(folder, { runId: run.id, loopId });

      if (phase === 'check') {
        save();
        // 2. A fix round that changed nothing will not change the verdict either: stop, and ask (small fixes the
        // builder found nothing to change for are no reason to stop: there is no second check)
        if (!fixingSmall && round > 1 && stamp !== undefined && stamp === reviewedStamp) {
          this.gate(loopId, run, builderTask as string, 'The builder reported a fix but left the files exactly as they were, so another round would give the same result.');
          return this.finish(loopId, 'changes_needed', 'unchanged');
        }
        // 3. The tests, run by Relay on what the builder left
        const checked = await checks.run({ runId: run.id, cwd: folder, askSessionId: run.coordinatorSessionId, project: this.projectOf(run), command: input.check });
        if (this.closing) {
          return;
        }
        if (checked.kind === 'refused') {
          this.gate(loopId, run, builderTask as string, 'The project check was not allowed to run, so the work cannot be verified.');
          return this.finish(loopId, 'changes_needed', 'check_refused');
        }
        if (checked.kind === 'none' && checked.unrunnable) {
          // (said once, in the chat of the agent in charge: this build is not tested by Relay, and why)
          this.deps.journal.upsertItem({ sessionId: run.coordinatorSessionId, itemId: `no-check:${loopId}`, kind: 'notice', payload: { noticeKind: 'no_check', text: `Relay could not run this project's tests, so it will not test this build itself: ${checked.unrunnable}. Set the test command on the Roadmap in Relay ("Set the test command"), and later builds are tested.` } });
        }
        if (checked.kind === 'ran') {
          store.setLoopConfigFlag(loopId, 'checkRequired', true);
          // (the files it ran on: a copy can gain a link the tests needed while Relay worked out how to run them)
          stamp = checked.check.treeStamp;
        }
        if (checked.kind === 'ran' && checked.check.state !== 'passed') {
          // Failed: straight back to the builder with the end of the output, with no reviewer involved (D.2)
          failedRuns += 1;
          if (failedRuns >= maxRounds) {
            this.gate(loopId, run, builderTask as string, `The project check still fails after ${failedRuns} rounds.`);
            return this.finish(loopId, 'changes_needed', 'rounds');
          }
          reviewedStamp = stamp;
          buildTitle = `${input.title}: fix the failing check (round ${round + 1})`;
          buildSpec = [`The project check failed on what you left (\`${checked.check.command}\`, exit code ${checked.check.exitCode ?? 'none'}). Fix it, then report again.`, 'The end of its output:', '```', checked.tail.slice(-4000), '```', note].join('\n\n');
          phase = 'build';
          continue;
        }
        failedRuns = 0;
        if (fixingSmall) {
          // The small fixes are made and the tests pass: accepted, with no second check (D.2)
          phase = 'accept';
          save();
          return this.finish(loopId, 'approved', null);
        }
        phase = 'review';
      }

      // 4. The check, sized to the change (D.4): its reviewers in parallel. The first look is everyone the size asks
      // for; a second look only the reviewers with musts still open, at their own points and the change since
      const files = await this.changedFiles(run);
      const tier = await this.decideTier(loopId, run, input, true);
      const passed = store.listChecks(run.id).filter((check) => check.state === 'passed' && check.treeStamp === stamp).at(-1);
      let required: RequiredReviewer[];
      let reviews: { reviewer: RequiredReviewer; key: string; taskId?: string; ended: Promise<TaskEvent> }[];
      const accepting = this.acceptanceOf(run, config().specPath);
      const covers = this.coversOf(loopId, run);
      const ranLine = passed ? `Relay ran the project check on this exact state and it passed (\`${passed.command}\`${passed.passCount !== null ? `, ${passed.passCount} passed` : ''}). Do not run it again.` : 'Relay knows no command that runs this project\'s tests, so it ran none. Check for yourself that the tests covering this change pass, and say what you ran.';
      const coversLine = accepting?.items.some((item) => item.proof === 'tests') ? (covers.length ? `The builder's covering tests:\n${covers.map((cover) => `- check ${cover.item}: ${cover.test} (${cover.reused ? 'reused' : 'new'})`).join('\n')}` : 'The builder named no covering tests.') : '';
      const acceptingNote = accepting ? [`This is a slice of the roadmap, with acceptance items. Go through each one against the files as they are. ${ACCEPTANCE_FORM}`, 'Check every item you are able to check, running the product when an item is about what is seen in it; say UNKNOWN only for an item you have no way to check. An item that is not met means your verdict is "changes_needed".', `Acceptance items:\n${accepting.items.map(listed).join('\n')}`, accepting.items.some((item) => item.proof === 'tests') ? 'An item marked "proof: tests" is met only when a test covers it and passed in Relay\'s run: name that test file as its evidence. An item that says the project\'s tests pass is met by Relay\'s passing run itself.' : ''].filter(Boolean).join('\n\n') : '';
      const changedLines = tier === 'small' && look === 1 ? await this.changedLines(run) : [];
      // What each reviewer is asked, worked out before any is started (a second look is given the change since it looked)
      const specs = new Map<string, string>();
      const specOf = async (reviewer: RequiredReviewer): Promise<string> => {
        const mine = openMusts(reviewer);
        if (look > 1 && mine.length) {
          const from = lookedAt.get(keyOf(reviewer));
          const since = from && stamp && from !== stamp ? await changes.diff(folder, from, stamp) : [];
          return [
            `Look again at your own points only, as they stand now. Do not change any file. ${reviewer.shard ? `Your part: ${reviewer.shard}.` : ''}`,
            `Your points, with the builder's answers:\n${mine.map((finding) => `${point(finding)}\n   Builder: ${finding.answer === 'disputed' ? `disputed: ${finding.answerWhy ?? 'no reason given'}` : finding.answer === 'fixed' ? 'fixed' : 'no answer'}`).join('\n')}`,
            since.length ? `What changed since you last looked:\n${since.map((file) => `- ${file.path} (+${file.added ?? 0} −${file.removed ?? 0})`).join('\n')}` : 'Nothing changed in the files since you last looked.',
            ranLine,
            'Rule on each of your points in report_done rulings: {finding: its number, state: "fixed", "dropped" (the builder\'s dispute is right) or "open" (it still has to change), why}. Then give a verdict: "approved" when none is left open, else "changes_needed" with any new must as a finding.',
          ]
            .filter(Boolean)
            .join('\n\n');
        }
        if (tier === 'small' && look === 1) {
          // The quick evidence check (D.4): the checks, the covering tests, the run and the diff, nothing else
          return [
            'A quick evidence check of a small change. Do not change any file, and look at nothing but what is given here.',
            accepting ? `The plan's checks:\n${accepting.items.map(listed).join('\n')}` : `The task was:\n\n${input.spec}`,
            specNote,
            coversLine,
            ranLine,
            changedLines.length ? `The change (read its diff in your folder):\n${changedLines.map((file) => `- ${file.path} (+${file.added} −${file.removed})`).join('\n')}` : 'No files are changed yet.',
            accepting?.items.some((item) => item.proof === 'tests') ? EVIDENCE_FIRST : '',
            accepting ? `${ACCEPTANCE_FORM}\n\nAcceptance items as above.` : '',
            VERDICT_FORM,
          ]
            .filter(Boolean)
            .join('\n\n');
        }
        return [
          `Review the work for this task. Do not change any file. ${reviewer.shard ? `Your part: ${reviewer.shard}.` : ''}`,
          `The task was:\n\n${input.spec}`,
          specNote,
          files.length ? `Files changed so far:\n${files.map((file) => `- ${file}`).join('\n')}` : 'No files are changed yet.',
          ranLine,
          accepting?.items.some((item) => item.proof === 'tests') ? `${EVIDENCE_FIRST}\n\n${coversLine}` : '',
          VERDICT_FORM,
          // The acceptance items are judged in the review itself, so nobody goes over the same ground twice
          acceptingNote,
        ]
          .filter(Boolean)
          .join('\n\n');
      };
      const start = (reviewer: RequiredReviewer) => {
        const key = keyOf(reviewer);
        const started = orchestrator.startTask(run, {
          title: `Review${reviewer.shard ? ` (${reviewer.shard})` : ''}: ${input.title} (round ${look})`,
          spec: specs.get(key) ?? '',
          role: 'review',
          agent: reviewer.agent,
          sessionId: criticSessions.get(key),
          differFromSession: builderSession,
          secondOpinion: reviewer.shard === SECOND_OPINION,
          tier,
        });
        if (started.ok) {
          own(started.value.taskId);
        }
        return { reviewer, key, taskId: started.ok ? started.value.taskId : undefined, ended: started.ok ? started.value.ended : Promise.resolve<TaskEvent>({ kind: 'ended', reason: 'not_started' }) };
      };
      if (waitingReviews) {
        // Picked up after a restart: a review still under way is waited on again; one that finished
        // meanwhile is read from what it reported. Only a review that failed or was lost is asked again:
        // a reviewer that already gave its verdict is never set to review the same thing twice.
        required = config().reviewers;
        for (const review of waitingReviews) {
          specs.set(keyOf(review.reviewer), await specOf(review.reviewer));
        }
        reviews = waitingReviews.map((review) => {
          const key = keyOf(review.reviewer);
          const rested = review.taskId ? this.settled(review.taskId) : undefined;
          return review.taskId && (!rested || rested.kind === 'reported') ? { reviewer: review.reviewer, key, taskId: review.taskId, ended: rested ? Promise.resolve(rested) : orchestrator.observe(review.taskId) } : start(review.reviewer);
        });
        waitingReviews = undefined;
        // (one that was asked again has a new task: saved, so another restart waits on that and does not ask a third time)
        asked = reviews.map((review) => ({ reviewer: review.reviewer, taskId: review.taskId }));
        save();
      } else {
        if (look === 1) {
          required = this.reviewersFor(tier, config().named ?? config().reviewers, files, folder);
          store.setLoopConfigFlag(loopId, 'reviewers', required);
        } else {
          required = config().reviewers;
        }
        // (a second look asks only the reviewers whose musts are still open: one that approved, or whose points are all settled, is not asked again)
        const toAsk = look === 1 ? required : required.filter((reviewer) => openMusts(reviewer).length);
        for (const reviewer of toAsk) {
          specs.set(keyOf(reviewer), await specOf(reviewer));
        }
        const started = toAsk.map(start);
        reviews = started;
        asked = started.map((review) => ({ reviewer: review.reviewer, taskId: review.taskId }));
        save();
      }
      if (!required.length) {
        // Nobody to check it: built, and tested when the project has tests. The report says so
        phase = 'accept';
        save({ approvedReason: 'not_reviewed' });
        return this.finish(loopId, 'approved', 'not_reviewed');
      }
      const verdicts = await Promise.all(reviews.map(async ({ reviewer, key, taskId, ended }) => ({ reviewer, key, taskId, event: await ended })));
      if (this.closing) {
        return;
      }
      // A reviewer reports before its reply ends; what it did to the files is only known once the reply
      // has ended and been checked, so that is waited for before anything is judged
      await Promise.all(verdicts.map(({ event }) => (event.kind === 'reported' ? this.deps.settled?.(event.sessionId) : undefined)));
      // Stamped with the tree as it is when the verdicts are in: a reviewer who edited files has not reviewed this tree
      const after = (await changes.snapshot(folder, { runId: run.id, loopId })) ?? '';
      const findings: string[] = [];
      for (const { reviewer, key, taskId, event } of verdicts) {
        // A read-only reviewer that changed files has not kept to its job: whatever it said is not counted,
        // whether Relay put the files back or could only flag them
        const broke = event.kind === 'reported' && this.deps.journal.listItems(event.sessionId).some((item) => item.kind === 'notice' && (item.payload.noticeKind === 'read_only_put_back' || item.payload.noticeKind === 'read_only_broken') && item.turnId === this.deps.journal.listTurns(event.sessionId).at(-1)?.id);
        const reported = !broke && event.kind === 'reported' && event.outcome === 'succeeded' && event.verdict;
        if (event.kind === 'reported') {
          criticSessions.set(key, event.sessionId);
        }
        // (a verdict recorded before a restart is not recorded a second time)
        const recorded = event.kind === 'reported' && store.listReviews(run.id).some((review) => review.dispatchId === event.dispatchId);
        if (recorded) {
          continue;
        }
        store.recordReview({
          runId: run.id,
          dispatchId: event.kind === 'reported' ? event.dispatchId : null,
          reviewerAgent: reviewer.agent,
          shard: reviewer.shard,
          round: look,
          // (approved with small fixes is an approval: the fixes are its findings)
          verdict: reported ? (event.verdict === 'changes_needed' ? 'changes_needed' : 'approved') : 'failed',
          // (the state that was reviewed: the one the check ran on)
          treeStamp: reported ? (stamp ?? after) : '',
          reason: reviewer.reason,
          said: event.kind === 'reported' ? event.summary : null,
        });
        if (reported && event.kind === 'reported') {
          // What it raised, and how it ruled on its own earlier points (D.5)
          this.raised(loopId, run, reviewer, look, event.verdict as Verdict, event.summary, taskId, stamp ?? after);
          lookedAt.set(key, stamp ?? after);
        }
        if (broke) {
          findings.push(`${reviewer.agent} is read only and changed files during its review, so its verdict was not counted.`);
        } else if (event.kind === 'reported' && event.verdict === 'changes_needed') {
          findings.push(`From ${reviewer.agent}${reviewer.shard ? ` (${reviewer.shard})` : ''}:\n${event.summary}`);
        } else if (event.kind !== 'reported') {
          findings.push(`${reviewer.agent} did not give a verdict (${event.reason}).`);
        }
      }
      // (this build-and-review's own reviews: an earlier one on the same job, before the owner asked for changes, had
      // its own rounds and verdicts, which say nothing of this one)
      const began = (store.getLoop(loopId) as Loop).createdAt;
      const result = loopVerdict({ reviews: store.listReviews(run.id).filter((review) => review.createdAt >= began), checks: store.listChecks(run.id), required, stamp: after, checkRequired: config().checkRequired, findings: store.listFindings({ loopId }) });
      // Not approved: what the reviewers said of each check is ruled on now, so each check shows where it stands while
      // the slice is still being worked on (an approved build's checks are ruled on once, as it is finished)
      if (result.verdict !== 'approved' && accepting && this.deps.onRuled) {
        const ruling = this.ruleAll(
          verdicts.flatMap(({ reviewer, event }) => (event.kind === 'reported' ? [{ agent: reviewer.agent, said: event.summary }] : [])),
          { root: this.projectOf(run), folder, specPath: accepting.specPath, checkPassed: passed ? true : store.listChecks(run.id).length ? undefined : true },
        );
        if (ruling) {
          const proven = this.proven(ruling, accepting.items, covers, folder, !!passed);
          this.deps.onRuled(run, proven, stamp ?? after);
          this.covered(run, proven, accepting.items, covers, stamp ?? after);
        }
      }
      if (result.verdict === 'approved') {
        // Approved with small fixes: the builder makes them, the tests run, and it is accepted with no second check
        const smalls = store.listFindings({ loopId }).filter((finding) => finding.severity === 'small' && finding.state === 'open');
        if (smalls.length && !fixingSmall) {
          fixingSmall = true;
          asked = undefined;
          reviewedStamp = after;
          buildTitle = `${input.title}: make the small fixes (round ${round + 1})`;
          buildSpec = this.fixSpec(smalls, true, note);
          phase = 'build';
          continue;
        }
        // Saved before the last steps, so a restart during them does not go back to the review
        phase = 'accept';
        save();
        return this.finish(loopId, 'approved', null);
      }
      asked = undefined;
      // Nobody asked for a change (a review cut off by a restart, the files moved under the review, or a
      // verdict that could not be counted): there is nothing for the builder to do, so the same work is
      // reviewed again as it now stands, on the same try. A review cut off by a restart is simply asked
      // again; real failures to give a verdict are counted, and after as many as there are tries, the user decides.
      if (!verdicts.some(({ event }) => event.kind === 'reported' && event.verdict === 'changes_needed') && !required.some((reviewer) => openMusts(reviewer).length)) {
        // (a real failure to give one: a reviewer that ended without reporting for a reason of its own, or reported
        // no verdict that counts, such as an approval Relay set aside. A recorded approval is a verdict, and a review
        // cut off by a restart is no one's failure)
        const recorded = new Set(store.listReviews(run.id).filter((review) => review.verdict === 'approved').map((review) => review.dispatchId));
        if (verdicts.some(({ event }) => (event.kind === 'ended' && event.reason !== 'interrupted' && event.reason !== 'abandoned') || (event.kind === 'reported' && (event.verdict === 'changes_needed' || !recorded.has(event.dispatchId))))) {
          unanswered += 1;
        }
        if (unanswered >= maxRounds) {
          this.gate(loopId, run, builderTask as string, `The reviewers gave no verdict that could be counted, ${unanswered} times.`);
          return this.finish(loopId, 'changes_needed', 'no_verdict');
        }
        if (stamp === undefined || after === stamp) {
          // The files are as they were reviewed: a reviewer whose approval was counted has done its work and is not
          // asked again. Only the one that gave no verdict that counts is; the tests, which passed on these files, stand
          waitingReviews = verdicts.map(({ reviewer, key, event }) => ({ reviewer, taskId: event.kind === 'reported' && event.verdict !== 'changes_needed' && recorded.has(event.dispatchId) ? reviews.find((review) => review.key === key)?.taskId : undefined }));
          asked = waitingReviews;
          phase = 'review';
          // (every one of them approved, and still it is not approved: there is nobody to ask again, so it is gone
          // through whole once more, and counted, so it cannot go round for ever)
          if (waitingReviews.every((review) => review.taskId)) {
            waitingReviews = undefined;
            asked = undefined;
            phase = 'check';
            unanswered += 1;
            if (unanswered >= maxRounds) {
              this.gate(loopId, run, builderTask as string, `The reviewers approved, but the review could not be counted, ${unanswered} times.`);
              return this.finish(loopId, 'changes_needed', 'no_verdict');
            }
          }
        } else {
          // (from the tests: the files moved under the review, so the tests that passed were on other files)
          phase = 'check';
        }
        round -= 1;
        save({ round: round + 1, unanswered });
        continue;
      }
      // Musts still open after the last look: the reviewers and the builder could not settle it. The owner decides
      // between a new plan and stopping (D.2); nobody is asked to judge the code
      if (look >= CHECK_LOOKS) {
        return this.finish(loopId, 'changes_needed', 'unsettled');
      }
      look += 1;
      reviewedStamp = after;
      buildTitle = `${input.title}: address the review (round ${round + 1})`;
      const open = store.listFindings({ loopId }).filter((finding) => finding.state === 'open' || finding.state === 'disputed');
      buildSpec = open.length ? this.fixSpec(open, false, note, findings.filter((line) => !line.startsWith('From '))) : [findings.length ? 'The reviewers ask for changes. Make them, then report again.' : 'The work changed after it was reviewed, so it must be reviewed again. Report when it is ready.', ...findings, note].join('\n\n');
      phase = 'build';
    }
  }

  /** The builder's task for the points of a check: each by its number, to answer fixed, or disputed with why (D.5). */
  private fixSpec(points: ReviewFinding[], small: boolean, note: string, more: string[] = []): string {
    return [
      small ? 'The check approved the work with small fixes. Make them, then report again. There is no second check.' : 'The reviewers ask for changes. Make them, then report again.',
      `The points, by number:\n${points.map((finding) => `${point(finding)} (from ${finding.reviewerAgent})${finding.answer === 'disputed' && finding.state === 'disputed' ? `\n   You disputed it: ${finding.answerWhy ?? ''}` : ''}`).join('\n')}`,
      'Answer each in report_done answers: {finding: its number, answer: "fixed"}, or {finding: its number, answer: "disputed", why} when it is wrong. A disputed point goes back to the reviewer who raised it, who rules on it.',
      ...more,
      note,
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  /**
   * Who checks a change of this size (D.4): small, the one quick evidence check by the first reviewer; normal, the
   * reviewers named; ui, those and the UI designer, both waited for; risky, those, every reviewer a path rule requires,
   * and a second opinion from another model family.
   */
  private reviewersFor(tier: Tier, named: RequiredReviewer[], files: string[], folder: string): RequiredReviewer[] {
    const list: RequiredReviewer[] = tier === 'small' ? named.slice(0, 1) : [...named];
    const add = (reviewer: RequiredReviewer) => {
      if (!list.some((other) => other.agent === reviewer.agent && other.shard === reviewer.shard)) {
        list.push(reviewer);
      }
    };
    if (tier === 'ui' && this.deps.orchestrator.hasAgent('UIDesigner') && !list.some((reviewer) => reviewer.agent === 'UIDesigner')) {
      add({ agent: 'UIDesigner', shard: '', reason: 'a change seen on screen' });
    }
    if (tier === 'risky') {
      for (const extra of this.deps.requiredReviewersFor?.(files, folder) ?? []) {
        if (!list.some((reviewer) => reviewer.agent === extra.agent)) {
          add({ agent: extra.agent, shard: '', reason: extra.reason });
        }
      }
      if (named[0] && new Set(named.map((reviewer) => reviewer.agent)).size === 1) {
        add({ agent: named[0].agent, shard: SECOND_OPINION, reason: 'a risky change: a second opinion from another model family' });
      }
    }
    return list;
  }

  /** The builder's answers to the points it was given (D.5): a small one it fixed is settled; a must waits for its reviewer. */
  private answered(loopId: string, taskId: string): void {
    const { store } = this.deps;
    const answers = ((store.getTask(taskId)?.result ?? {}) as ReportedProof).answers ?? [];
    for (const answer of answers) {
      const finding = store.listFindings({ loopId }).find((one) => one.id === answer.finding);
      if (!finding || finding.state === 'fixed' || finding.state === 'dropped') {
        continue;
      }
      const state = finding.severity === 'small' ? (answer.answer === 'fixed' ? 'fixed' : 'dropped') : answer.answer === 'disputed' ? 'disputed' : 'open';
      store.setFinding(finding.id, { state, answer: answer.answer, answerWhy: answer.why ?? null });
    }
  }

  /**
   * What a reviewer raised in one look (D.5), and how it ruled on its own earlier points: a ruling it gave stands;
   * without one, an approval settles them (fixed, or dropped when the builder disputed it), and asking for changes
   * again keeps a disputed point open. A report with no findings (and no point of its own kept open) is one point: a
   * must when it asks for changes, a small fix when it approves with fixes.
   */
  private raised(loopId: string, run: Run, reviewer: RequiredReviewer, look: number, verdict: Verdict, summary: string, taskId: string | undefined, stamp: string): void {
    const { store } = this.deps;
    const result = ((taskId ? store.getTask(taskId)?.result : undefined) ?? {}) as ReportedProof;
    for (const finding of store.listFindings({ loopId }).filter((one) => one.reviewerAgent === reviewer.agent && one.shard === reviewer.shard && one.round < look && (one.state === 'open' || one.state === 'disputed'))) {
      const ruled = result.rulings?.find((ruling) => ruling.finding === finding.id);
      const state = ruled ? ruled.state : verdict === 'changes_needed' ? (finding.answer === 'fixed' ? 'fixed' : 'open') : finding.answer === 'disputed' ? 'dropped' : 'fixed';
      store.setFinding(finding.id, { state, ruling: ruled?.why ?? null });
    }
    // (a reviewer that kept one of its own points open has said what it wants: its summary is not a new point)
    const kept = result.rulings?.some((ruling) => ruling.state === 'open');
    const points = result.findings?.length ? result.findings : verdict === 'approved' || kept ? [] : [{ text: summary, severity: verdict === 'changes_needed' ? ('must' as const) : ('small' as const) }];
    for (const finding of points) {
      store.recordFinding({ runId: run.id, loopId, reviewerAgent: reviewer.agent, shard: reviewer.shard, round: look, text: finding.text, severity: finding.severity ?? 'must', file: 'file' in finding ? finding.file : null, line: 'line' in finding ? finding.line : null, treeStamp: stamp });
    }
  }

  /** The tests the builder named for each check proved by tests, its latest word on each (D.3). */
  private coversOf(loopId: string, run: Run): NonNullable<ReportedProof['covers']> {
    const { store } = this.deps;
    const mine = new Set(((store.getLoop(loopId) as Loop).config.tasks as string[] | undefined) ?? []);
    const byItem = new Map<number, NonNullable<ReportedProof['covers']>[number]>();
    for (const task of store.listTasks(run.id).filter((one) => one.role === 'build' && mine.has(one.id))) {
      for (const cover of ((task.result ?? {}) as ReportedProof).covers ?? []) {
        byItem.set(cover.item, cover);
      }
    }
    return [...byItem.values()].sort((a, b) => a.item - b.item);
  }

  /**
   * A check proved by tests is met only when a test covers it and that test passed in Relay's own run (D.3): the rule
   * the builder's prompt used to ask for, enforced. The covering test is then part of its evidence.
   */
  private proven(ruling: AcceptanceRuling, items: { n: number; text?: string; id?: string; proof?: string }[], covers: NonNullable<ReportedProof['covers']>, folder: string, ranAndPassed: boolean): AcceptanceRuling {
    return {
      ...ruling,
      results: ruling.results.map((row) => {
        const item = items.find((one) => one.n === row.n);
        // (the whole suite passing is proved by Relay's own passing run of it, not by one covering test: decision 9)
        if (item && isWholeSuite(item)) {
          return ranAndPassed ? { n: row.n, hash: row.hash, status: 'met' as const, evidence: row.evidence, ...(row.by ? { by: row.by } : {}) } : row.status === 'met' ? { ...row, status: 'not-met' as const, reason: 'check-not-passed' } : row;
        }
        if (item?.proof !== 'tests' || row.status !== 'met') {
          return row;
        }
        const cover = covers.find((one) => one.item === row.n);
        const file = cover ? testFileOf(cover.test) : undefined;
        if (!cover) {
          return { ...row, status: 'not-met' as const, reason: 'no-covering-test' };
        }
        if (!file || !fs.existsSync(nodePath.join(folder, file))) {
          return { ...row, status: 'not-met' as const, reason: 'covering-test-missing' };
        }
        if (!ranAndPassed) {
          return { ...row, status: 'not-met' as const, reason: 'check-not-passed' };
        }
        return { ...row, evidence: [...new Set([file, ...row.evidence])] };
      }),
    };
  }

  /**
   * How big a check this build gets (`riskOf`, D.4): from its lanes before the build, and from what it changed after;
   * the higher counts. Kept on the loop and told to the slice.
   */
  private async decideTier(loopId: string, run: Run, input: ReviewLoopInput, built = false): Promise<Tier> {
    const { store } = this.deps;
    const project = this.projectOf(run);
    const own = this.deps.riskRules?.(project) ?? {};
    const change = built ? { files: await this.changedLines(run) } : { files: (input.lanes ?? []).map((path) => ({ path })), planned: true };
    // (a path rule that names reviewers for a changed file makes it risky, however it is written)
    const ruled = built ? change.files.map((file) => file.path).filter((path) => this.deps.requiredReviewersFor?.([path], this.folderOf(run)).length) : [];
    const rules: RiskRules = { ...own, reviewed: [...(own.reviewed ?? []), ...ruled], noTests: !resolveProjectCheck(project, input.check).command, namedReviewers: input.reviewers.length };
    const before = (store.getLoop(loopId) as Loop).config.tier;
    // (a project with no tests Relay can run: its slices are not proven by tests, said on the slice, D.8)
    if (rules.noTests !== ((store.getLoop(loopId) as Loop).config.noTests === true)) {
      store.setLoopConfigFlag(loopId, 'noTests', rules.noTests === true);
    }
    const tier = higherTier(isTier(before) ? before : undefined, riskOf(change, rules).tier);
    if (tier !== before) {
      store.setLoopConfigFlag(loopId, 'tier', tier);
    }
    this.deps.onTier?.(run, tier);
    return tier;
  }

  /** Stops early with a decision for the coordinator, instead of using up rounds that cannot help. */
  private gate(loopId: string, run: Run, taskId: string, why: string): void {
    if (this.closing) {
      return;
    }
    const gate = this.deps.store.createGate({ taskId, question: `${why} What now?`, options: ['Continue with more rounds', 'Stop here'] });
    if (gate.ok) {
      this.deps.log.info('loop.gated', { loopId, runId: run.id, gateId: gate.value.id });
    }
  }

  private async finish(loopId: string, state: 'approved' | 'changes_needed' | 'failed', reason: string | null, /** What the builder reported, when it reported that it could not do it. */ builderSaid?: string): Promise<void> {
    const { store, journal, receipts, orchestrator } = this.deps;
    if (this.closing) {
      return;
    }
    const loop = store.getLoop(loopId);
    const run = loop && store.getRun(loop.runId);
    if (!loop || !run || loop.state !== 'running') {
      return;
    }
    // An approved build of a slice: its acceptance items are checked, then its changes are committed
    // on the job's own branch, and only then is the report written, so the report names the commit
    // that holds the work (a report written first would name the commit before it)
    const acceptance = state === 'approved' && loop.kind === 'review_loop' ? await this.checkAcceptance(run, loop).catch(() => undefined) : undefined;
    if (state === 'approved' && loop.kind === 'review_loop' && run.worktreeId) {
      await this.deps.worktrees?.commit((store.getRun(run.id) as Run).worktreeId as string, loop.title);
    }
    const { data } = await receipts.build(run, { ...loop, endedReason: reason }, acceptance);
    const receipt = await receipts.write(run, { ...loop, endedReason: reason }, acceptance);
    store.endLoop(loopId, state, { reason: reason ?? undefined, receiptPath: receipt });
    if (state === 'approved' && loop.kind === 'review_loop') {
      this.deps.onApproved?.(run);
    }
    this.deps.log.info('loop.ended', { loopId, runId: run.id, state, reason, round: loop.round });
    // Whoever is waiting on it inside Relay (a workflow stage) carries on
    for (const resume of this.enders.get(loopId) ?? []) {
      resume(store.getLoop(loopId));
    }
    this.enders.delete(loopId);
    if (loop.config.silent === true) {
      return;
    }
    const caller = journal.getSession(loop.callerSessionId) as Session;
    const gate = store.listRunGates(run.id).filter((candidate) => candidate.state === 'open').at(-1);
    orchestrator.notifyCoordinator(run, caller.id, {
      subject: `Review loop ${reason === 'not_reviewed' ? 'built and tested, not reviewed' : state === 'approved' ? 'approved' : state === 'failed' ? 'failed' : 'ended with changes needed'}: ${loop.title}`,
      body: [
        reason === 'not_reviewed' ? 'Built and tested, not reviewed: nobody was there to check it.' : `Verdict: ${data.verdict.verdict}${reason ? ` (ended because: ${reason})` : ''}`,
        // (after two looks: what each reviewer still wants and what the builder says, for the owner to decide on)
        reason === 'unsettled' ? `The check and the builder could not settle it after ${CHECK_LOOKS} rounds. The owner decides: let you re-plan the slice, or stop it. Still open:\n${store.listFindings({ loopId }).filter((finding) => finding.severity === 'must' && (finding.state === 'open' || finding.state === 'disputed')).map((finding) => `- ${finding.reviewerAgent} wants: ${finding.text}${finding.answer === 'disputed' ? `\n  The builder says: ${finding.answerWhy ?? 'it disputes this'}` : ''}`).join('\n')}` : '',
        builderSaid?.trim() ? `The builder reported that it could not do it. What it said:\n${builderSaid.trim()}\n\nThis is the cause: read it before trying again. A second try with the same task ends the same way.` : '',
        `Rounds: ${loop.round} of ${loop.maxRounds}`,
        `Project check on the final tree: ${data.verdict.checkPassed === undefined ? 'none ran' : data.verdict.checkPassed ? 'passed' : 'failed'}`,
        data.verdict.rows.length ? `Reviewers:\n${data.verdict.rows.map((row) => `- ${row.reviewer}${row.shard ? ` (${row.shard})` : ''}: ${row.verdict}${row.verdict !== 'none' && !row.current ? ' (on an earlier state of the files)' : ''}`).join('\n')}` : '',
        acceptance ? `Acceptance: ${acceptance.results.filter((row) => row.status === 'met').length} of ${acceptance.results.length} items met${acceptance.results.some((row) => row.status !== 'met') ? `. Not met or not shown: ${acceptance.results.filter((row) => row.status !== 'met').map((row) => `item ${row.n} (${row.reason ?? row.status})`).join(', ')}` : ''}` : '',
        `Files changed: ${data.filesInside.length + data.filesOutside.length}${data.filesOutside.length ? ` (${data.filesOutside.length} outside the task's lanes)` : ''}`,
        receipt ? `Receipt: ${receipt}` : '',
        gate ? `A decision is waiting: ${gate.question} Answer with gate_resolve (gate ${gate.id}).` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      payload: { loopId, verdict: data.verdict.verdict, state, ...(gate ? { gateId: gate.id } : {}) },
    });
  }

  /** A slice's acceptance items, when the run is for a spec that has any. */
  private acceptanceOf(run: Run, specPath: string | undefined): { spec: string; items: { n: number; text: string; id?: string; proof?: string }[]; specPath: string } | undefined {
    const path = run.specPath ?? specPath;
    const found = path ? this.deps.acceptance?.items({ root: this.projectOf(run), specPath: path }) : undefined;
    return found?.items.length && path ? { ...found, specPath: path } : undefined;
  }

  /** What an agent said in one go at a task: its report, and what it wrote in its chat from then on. */
  private saidIn(taskId: string, event: TaskEvent): string {
    if (event.kind !== 'reported') {
      return '';
    }
    const from = this.deps.store.listDispatches(taskId).at(-1)?.createdAt ?? 0;
    return [event.summary, ...this.deps.journal.listItems(event.sessionId).filter((item) => (item.kind === 'assistant_message' || item.kind === 'summary') && item.createdAt >= from).map((item) => String(item.payload.text ?? ''))].join('\n');
  }

  /**
   * Rules on a slice's acceptance items once its build is approved. The reviewers were asked to go
   * through the items in their review, so their own report is read first: no second pass over the
   * same ground. Only when no reviewer listed the items is one of them asked for the list, in the
   * chat it reviewed in, where it has the work in front of it. Nothing is taken on an agent's word:
   * an item is met only when its evidence exists and the tests passed. Without a spec, or a spec
   * without items, there is nothing to rule on.
   */
  private async checkAcceptance(run: Run, loop: Loop): Promise<AcceptanceRuling | undefined> {
    const { store, orchestrator } = this.deps;
    const config = loop.config as { specPath?: string; reviewers?: RequiredReviewer[]; progress?: LoopProgress };
    const host = this.deps.acceptance;
    const found = this.acceptanceOf(run, config.specPath);
    if (!host || !found) {
      return undefined;
    }
    const { specPath } = found;
    const root = this.projectOf(run);
    const folder = this.folderOf(run);
    // 1. What the reviewers of the last round said, each in its own review
    const reviewed = (config.progress?.reviewTasks ?? []).flatMap((review) => {
      const event = review.taskId ? this.settled(review.taskId) : undefined;
      return review.taskId && event?.kind === 'reported' ? [{ reviewer: review.reviewer, sessionId: event.sessionId, said: this.saidIn(review.taskId, event) }] : [];
    });
    const from = reviewed.find((review) => HAS_ACCEPTANCE.test(review.said));
    // (every reviewer that listed them is read: one may be able to check what another could not)
    let answers = reviewed.filter((review) => HAS_ACCEPTANCE.test(review.said)).map((review) => ({ agent: review.reviewer.agent, said: review.said }));
    // 2. Nobody listed them: one reviewer is asked, in the chat it reviewed in (it did not build the work)
    if (!from) {
      const asked = reviewed[0];
      const verifier = asked?.reviewer.agent ?? config.reviewers?.[0]?.agent;
      if (!verifier) {
        return undefined;
      }
      const title = `Check the acceptance items: ${loop.title}`;
      // Picked up after a restart: a check already asked for is waited on (or read), never asked for twice
      const own = new Set(((store.getLoop(loop.id) as Loop).config.tasks as string[] | undefined) ?? []);
      const earlier = store.listTasks(run.id).filter((task) => own.has(task.id) && task.title === title && task.role === 'other').at(-1);
      const rested = earlier && this.settled(earlier.id);
      const waiting = earlier && (!rested || rested.kind === 'reported') ? { ok: true as const, value: { taskId: earlier.id, ended: rested ? Promise.resolve(rested) : orchestrator.observe(earlier.id) } } : undefined;
      const started =
        waiting ??
        orchestrator.startTask(run, {
          title,
          spec: [`The work for the slice in ${specPath} has been built, tested and reviewed. Check each of its acceptance items against the files as they are now. Do not change any file.`, `Acceptance items:\n${found.items.map(listed).join('\n')}`, ACCEPTANCE_FORM, 'Report with report_done.'].join('\n\n'),
          role: 'other',
          agent: verifier,
          sessionId: asked?.sessionId,
          differFromSession: config.progress?.builderSession,
        });
      if (!started.ok) {
        return undefined;
      }
      // (part of this build, check and review: drawn inside its step, not as a step of its own)
      if (!waiting) {
        store.setLoopConfigFlag(loop.id, 'tasks', [...(((store.getLoop(loop.id) as Loop).config.tasks as string[] | undefined) ?? []), started.value.taskId]);
      }
      const event = await started.value.ended;
      if (event.kind === 'reported') {
        await this.deps.settled?.(event.sessionId);
      }
      answers = [{ agent: verifier, said: this.saidIn(started.value.taskId, event) }];
    }
    const checks = store.listChecks(run.id);
    const stamp = (await this.deps.changes.snapshot(folder, { runId: run.id })) ?? '';
    const lastCheck = checks.filter((check) => check.treeStamp === stamp && (check.state === 'passed' || check.state === 'failed' || check.state === 'errored')).at(-1);
    // (a project with no tests is not held to a passing run of them)
    const checkPassed = lastCheck ? lastCheck.state === 'passed' : checks.length ? undefined : true;
    // (asked again and it listed nothing: every item is ruled as not said, as before)
    const ruled = this.ruleAll(answers, { root, folder, specPath, checkPassed }) ?? (answers[0] ? this.ruleAll(answers, { root, folder, specPath, checkPassed }, true) : undefined);
    // (a check proved by tests needs its covering test, passed in Relay's own run on this code)
    const ruling = ruled && this.proven(ruled, found.items, this.coversOf(loop.id, run), folder, lastCheck?.state === 'passed');
    this.deps.log.info('acceptance.ruled', { runId: run.id, loopId: loop.id, met: ruling?.results.filter((row) => row.status === 'met').length ?? 0, total: ruling?.results.length ?? 0, askedAgain: !from, answered: answers.length });
    if (ruling) {
      this.deps.onRuled?.(run, ruling, stamp);
      this.covered(run, ruling, found.items, this.coversOf(loop.id, run), stamp);
    }
    return ruling;
  }

  /** The covering tests of the checks met by them: each is told to the slice as its check's evidence. */
  private covered(run: Run, ruling: AcceptanceRuling, items: { n: number; text?: string; id?: string; proof?: string }[], covers: NonNullable<ReportedProof['covers']>, stamp: string): void {
    const rows = ruling.results.flatMap((row) => {
      const item = items.find((one) => one.n === row.n);
      const cover = row.status === 'met' && item?.proof === 'tests' && !isWholeSuite(item) ? covers.find((one) => one.item === row.n) : undefined;
      const file = cover ? testFileOf(cover.test) : undefined;
      return cover && file ? [{ n: row.n, test: cover.test, reused: cover.reused, file }] : [];
    });
    if (rows.length) {
      this.deps.onCovered?.(run, rows, stamp);
    }
  }

  /**
   * One ruling from what every reviewer said of a slice's checks. Each reviewer's list is ruled on by
   * itself, then each check takes the firmest answer: not met from anyone, else met from anyone (one
   * reviewer can check in a browser what another cannot), else not known. Each check keeps who ruled it.
   */
  private ruleAll(answers: { agent: string; said: string }[], input: { root: string; folder: string; specPath: string; checkPassed: boolean | undefined }, all = false): AcceptanceRuling | undefined {
    const weight = (row: AcceptanceRuling['results'][number]) => (row.status === 'not-met' ? 3 : row.status === 'met' ? 2 : row.reason === 'no-claim' ? 0 : 1);
    let merged: AcceptanceRuling | undefined;
    for (const answer of answers) {
      const ruling = all || HAS_ACCEPTANCE.test(answer.said) ? this.deps.acceptance?.rule({ ...input, reply: answer.said }) : undefined;
      if (!ruling) {
        continue;
      }
      const results = ruling.results.map((row) => ({ ...row, by: answer.agent }));
      merged = merged ? { ...merged, results: merged.results.map((row) => { const other = results.find((candidate) => candidate.n === row.n); return other && weight(other) > weight(row) ? other : row; }) } : { ...ruling, results };
    }
    return merged && { ...merged, verifier: [...new Set(merged.results.map((row) => row.by ?? ''))].filter(Boolean).join(', ') };
  }

  /** The checkout the run's worktree came from (the project), else the coordinator's folder. */
  private projectOf(run: Run): string {
    const current = this.deps.store.getRun(run.id) as Run;
    const worktree = current.worktreeId ? this.deps.worktrees?.get(current.worktreeId) : undefined;
    return worktree?.repoRoot ?? this.deps.journal.getSession(run.coordinatorSessionId)?.cwd ?? process.cwd();
  }

  private folderOf(run: Run): string {
    const current = this.deps.store.getRun(run.id) as Run;
    const worktree = current.worktreeId ? this.deps.worktrees?.get(current.worktreeId) : undefined;
    return worktree?.state === 'ready' ? worktree.path : (this.deps.journal.getSession(run.coordinatorSessionId)?.cwd ?? process.cwd());
  }

  /** What the job changed, with each file's lines. */
  private async changedLines(run: Run): Promise<{ path: string; added: number; removed: number }[]> {
    const current = this.deps.store.getRun(run.id) as Run;
    const diff = current.worktreeId ? await this.deps.worktrees?.diff(current.worktreeId) : undefined;
    return diff?.ok ? diff.value.map((file) => ({ path: file.path, added: file.added ?? 0, removed: file.removed ?? 0 })) : [];
  }

  private async changedFiles(run: Run): Promise<string[]> {
    const current = this.deps.store.getRun(run.id) as Run;
    const diff = current.worktreeId ? await this.deps.worktrees?.diff(current.worktreeId) : undefined;
    return diff?.ok ? diff.value.map((file) => file.path) : [];
  }
}
