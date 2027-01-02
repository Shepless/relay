import { previewSlot } from './rpc/preview';
import { GITHUB_CHECKS, GITHUB_DECISIONS } from './github-external';
import { RPC_CATALOG } from './rpc/catalog';
import { globalInbox, inboxCursor, projectInbox } from './rpc/inbox';
import { hostFacts } from './rpc/global';
import { integrationsListing } from './rpc/integrations';
import { prState, savedPullRequest, slicePullRequest } from './rpc/roadmap';
import { pairingWorkspaces } from './rpc/workspace';
import { ABTEST_STEPS } from './abtest';
import { PLAYBOOK_FAILURE_CAUSES, MERGE_PHASES, STEP_OUTPUT_KINDS } from './pipeline';
import { count, keptRecord, lifecycleState, milestoneId, name, parallelLane, runId, sessionId, signOffDetail, sliceHold, sliceId, stepSlotConfig, timestamp, triggerId, workKey } from './rpc/common';
import { array, boolean, discriminated, literal, nullable, object, oneOf, optional, record, string, type Infer, type Schema } from './schema';

/**
 * Typed Views: state a screen subscribes to by name, pushed to subscribed sockets only. A view's value is what its
 * read procedure answers, so a screen renders a subscription and a one-off read alike; each `view.patch` carries the
 * whole value at its `rev`, sent only when that value changed.
 */

/** Where a project's engine stands in its supervised life: `cold` uses no memory. */
const engineState = oneOf(['cold', 'starting', 'active', 'draining']);

/** What `/all` shows of one project, kept by the server from the engine's `sync.summary` so no engine is woken to show it. */
export const projectSummary = object({
  title: string(), active: count, queued: count, releaseReady: count, updatedAt: timestamp,
  /** Unsnoozed High Inbox items waiting on the owner; absent until the engine reports it. */
  high: optional(count),
  architectureEnabled: optional(boolean()),
});

/** `iconUrl`: where the project's custom icon is served; null when it has none. */
const projects = object({ projects: array(object({ projectId: name, path: optional(name), iconUrl: optional(nullable(name)), engine: engineState, summary: projectSummary })) });

/** A view of one project, so the subscription names the project: served by its engine unless said otherwise. */
const projectView = <const N extends string, P extends Record<string, Schema<unknown>>, V>(view: N, params: P, value: Schema<V>) => ({
  ref: object({ name: literal(view), projectId: name, ...params }),
  value: object({ name: literal(view), value }),
});

/** A host-wide view: served by the server from `global.db`. */
const systemView = <const N extends string, V>(view: N, value: Schema<V>) => ({
  ref: object({ name: literal(view) }),
  value: object({ name: literal(view), value }),
});

const source = projectView('source', { sliceId: optional(sliceId), milestoneId: optional(milestoneId) }, RPC_CATALOG['git.diff'].output);
const plan = projectView('plan', {}, RPC_CATALOG['roadmap.get'].output);
const slice = projectView('slice', { sliceId }, RPC_CATALOG['pipeline.slice'].output);
const chats = projectView('chats', {}, RPC_CATALOG['chat.list'].output);
/** `after`: only the one source it names, from where an earlier value's `more` left off; without it, the newest of every source. */
const inbox = projectView('inbox', { after: optional(inboxCursor) }, projectInbox);
/** Main-branch check standing and optional structured failure context, shared with `pipeline.baseline`. */
const baseline = projectView('baseline', {}, RPC_CATALOG['pipeline.baseline'].output);
const releases = projectView('releases', {}, RPC_CATALOG['release.list'].output);
/** Pairing workspaces: every one being worked in, and the newest few finished. */
const worktrees = projectView('worktrees', {}, pairingWorkspaces);
const triggers = projectView('triggers', {}, RPC_CATALOG['triggers.list'].output);
const all = systemView('projects', projects);
const workflows = systemView('workflows', RPC_CATALOG['global.workflows.list'].output);
const subscriptions = systemView('subscriptions', RPC_CATALOG['global.subscriptions.list'].output);
/** The host's live telemetry (CPU, memory, disk, engines, governor): re-read every few seconds while followed. */
const server = systemView('server', RPC_CATALOG['global.server.status'].output);
/** What seldom changes about the host (its version, an update to install, its local registry, where previews live): re-read every few minutes. */
const host = systemView('host', object({ version: name, updateAvailable: nullable(name), localRegistry: optional(name), projectsDir: optional(name), previewDomain: optional(name), relayHost: optional(name), machineName: optional(name), ...hostFacts }));
const integrations = systemView('integrations', integrationsListing);
const hostInbox = systemView('globalInbox', globalInbox);
/** One step of a slice's workflow, with how it stands. */
const scopeStep = object({ name, type: name, status: oneOf(['pending', 'running', 'succeeded', 'failed', 'waiting', 'skipped']) });
const stateCounts = object({
  total: count, planned: count, queued: count, active: count, waitingOwner: count, stopped: count, held: count, completed: count,
  released: count,
});
const scopeMilestone = object({
  ...savedPullRequest,
  milestoneId, code: nullable(name), title: string(), position: count, status: oneOf(['scoped', 'active', 'shipped']), stateCounts,
});
const activeDispatch = {
  activeRunner: optional(name), activeModel: optional(string()), activeEffort: optional(string()),
  /** The remote worker running the live step; absent for this computer's. */
  activeWorkerId: optional(string()),
};
const scopeSlice = object({
  ...slicePullRequest,
  ...activeDispatch,
  sliceId, milestoneId: nullable(milestoneId), position: count, title: string(), state: lifecycleState, hold: nullable(sliceHold), nextRetryAt: nullable(timestamp),
  workflowSlug: name, currentStep: nullable(name),
  /** The plan's one-line outcome, never its whole Markdown. */
  outcome: string(),
  /** The workflow's enabled steps (a repair step only once it ran), each with its live status. */
  steps: array(scopeStep),
  checks: object({ met: count, total: count }),
  timing: object({
    createdAt: timestamp, startedAt: nullable(timestamp), endedAt: nullable(timestamp), mergeMs: nullable(count), currentStepStartedAt: nullable(timestamp),
  }),
});
/** Only the milestones and slices named, live: what a Lead turn's roadmap card shows, its cost growing with the card alone. */
const roadmapScope = projectView(
  'roadmapScope', { sliceIds: array(sliceId), milestoneIds: array(milestoneId) },
  object({ milestones: array(scopeMilestone), slices: array(scopeSlice) }),
);
/** One slice on Lead Chat's work rail, with its milestone's code and title so the rail names where it belongs (null for a standalone quick task). */
const workRailSlice = object({
  sliceId, milestoneId: nullable(milestoneId), milestoneCode: nullable(name), milestoneTitle: nullable(string()), title: string(), state: lifecycleState,
  hold: nullable(sliceHold), holdDetail: optional(signOffDetail), nextRetryAt: nullable(timestamp), currentStep: nullable(name), workflowSlug: name,
  queuedSeq: nullable(count), updatedAt: timestamp,
  /** For exhausted escalations, retrying a capped step would grant a fresh budget. */
  budgetCapReached: optional(boolean()),
  /** The Resource Governor slot the live step is still waiting for; absent once granted. */
  waitingFor: optional(nullable(oneOf(['test_slot', 'agent_slot', 'setup']))),
  /** Live step metadata of an active slice: the running dispatch's runner and model, when it started, and the step's place in its workflow. */
  sliceCode: optional(string()), stepNames: optional(array(name)),
  /** Latest completed attempt elapsed time by stepNames index, null without a timed dispatch. */
  stepDurationsMs: optional(array(nullable(count))),
  /** Finished outcomes of the latest attempts on the track. Steps with no such outcome are pending or current. */
  stepOutcomes: optional(record(oneOf(['succeeded', 'failed']))),
  /** Each workflow step's type by name (recovery steps the workflow lacks have none), so the track can tell where checks restart. */
  stepTypes: optional(record(name)),
  /** The active return arrow from the recovery/gate/replan origin back to where checks restarted. */
  loopBack: optional(object({ from: name, to: name })),
  /** Live merge progress while the slice sits at the merge step; absent otherwise. */
  mergeActivity: optional(object({ phase: oneOf(MERGE_PHASES), count: optional(count) })),
  /** Present when the project has checks turned off at the merge step. */
  checksOff: optional(literal(true)),
  /** When the slice's current run started (its last update before it has one): the fixed key the active list is ordered by. */
  runStartedAt: optional(timestamp),
  ...activeDispatch, stepStartedAt: optional(timestamp),
  stepIndex: optional(count), stepTotal: optional(count),
});
/** One enabled step of a playbook run, with the step session of its latest model attempt (null before one starts, and for a `command` step). */
const workRailPlaybookStep = object({
  name, type: string(), output: oneOf(STEP_OUTPUT_KINDS), status: oneOf(['pending', 'running', 'waiting', 'succeeded', 'failed', 'stopped']),
  sessionId: nullable(sessionId), artifacts: array(keptRecord), startedAt: nullable(timestamp), endedAt: nullable(timestamp),
  /** What the owner said as they approved this gate step; absent otherwise. */
  gateNote: optional(string()),
  /** The latest dispatch's runner and model, and what it reported when it ended. */
  runner: optional(name), model: optional(string()), summary: optional(string()),
  /** Every lane of a step that ran several models side by side, in lane order; absent for a single-model step. */
  lanes: optional(array(parallelLane)),
});
/** One Thinking Playbook run on Lead Chat's rail: its objective, its state and its steps, as its chat card draws them. */
const workRailPlaybook = object({
  /** Absent for ordinary runs, null when the originating trigger was removed. */
  triggerId: optional(nullable(triggerId)), cause: optional(oneOf(PLAYBOOK_FAILURE_CAUSES)),
  runId, workflowSlug: name, title: string(), objective: string(), state: oneOf(['running', 'awaiting_gate', 'completed', 'failed', 'stopped']),
  /** The Prototype whose chat started the run; absent for any other chat. */
  prototype: optional(object({ sessionId, title: string(), branch: nullable(name) })),
  error: nullable(string()), createdAt: timestamp, updatedAt: timestamp, steps: array(workRailPlaybookStep),
});
/** A release waiting at its approval gate, as the rail lists it: the release itself is read on the Releases screen. */
const workRailGate = object({
  releaseId: name, milestoneCode: nullable(name), milestoneTitle: string(), version: nullable(name), updatedAt: timestamp,
});
/** The Architecture review under way, whoever started it: its live progress and the session it runs in (if any). */
const workRailArchitecture = object({
  runId: name,
  state: oneOf(['queued', 'scanning', 'planning', 'reviewing', 'pausing', 'paused']),
  label: string(),
  checkedAreas: count,
  totalAreas: nullable(count),
  checkedFiles: count,
  totalFiles: nullable(count),
  startedAt: timestamp,
  sessionId: nullable(sessionId),
  runner: optional(name),
  model: optional(string()),
});
/**
 * An open A/B test: the challenger's replay progress and the trial now running, with the session that trial runs in.
 * `sessionIds` lists every session its trials have opened, ended and interrupted ones too: the `chats` view lists them all until the run closes.
 */
const workRailAbTest = object({
  runId, workflowSlug: name, workflowTitle: name, stepName: oneOf(ABTEST_STEPS), challenger: stepSlotConfig,
  /** Trials no longer pending or running, split into those the challenger passed and the rest. */
  completedTrials: count, totalTrials: count, passedTrials: count, failedTrials: count,
  currentTrialTitle: nullable(name), currentTrialStartedAt: nullable(timestamp), currentSessionId: nullable(sessionId),
  sessionIds: array(sessionId), startedAt: timestamp,
});
/**
 * The work Lead Chat's rail shows, bounded whatever the roadmap's size: every running slice and every held one not yet
 * finished (`active`, least recently changed first) and the first 50 unheld queued slices in queue order (`queued`).
 * An unheld planned slice is never on it, nor is a finished one. `queuedTotal` counts the whole queue, of which
 * `queued` holds the first 50. `playbooks` lists every
 * open playbook run (running or awaiting its gate, newest started first) and then the 4 most recently started of the finished.
 * `gates` lists every release awaiting its gate, most recently changed first. `abTests` lists every open A/B test, newest
 * started first. Given a `runId`, `run` is that one run.
 */
const workRail = projectView('workRail', { runId: optional(runId) }, object({
  /** The playbook run `runId` named, however old and with or without a chat; null when there is none. */
  run: optional(nullable(workRailPlaybook)),
  active: array(workRailSlice), queued: array(workRailSlice), playbooks: array(workRailPlaybook),
  queuedTotal: optional(count),
  gates: array(workRailGate),
  architecture: optional(nullable(workRailArchitecture)),
  abTests: optional(array(workRailAbTest)),
}));
/** A standalone quick task: a slice in no milestone. `intent` is the start of its plain-text intent, never all of it. */
const quickTask = object({
  sliceId, title: string(), intent: string(), state: lifecycleState, hold: nullable(sliceHold), holdDetail: optional(signOffDetail), nextRetryAt: nullable(timestamp),
  currentStep: nullable(name), workflowSlug: name, queuedSeq: nullable(count), updatedAt: timestamp,
  /** What `roadmap.promote` names, so a task changed since it was shown is not promoted blind. */
  revision: count,
  deliveryBranch: nullable(name), prNumber: nullable(count), prUrl: nullable(string()), prState: nullable(prState),
  relatedPrNumber: slicePullRequest.relatedPrNumber,
  landedBranch: nullable(name), releaseId: nullable(name),
  /** The backlog item the task was started from; absent when it was asked for directly. */
  ticket: optional(workKey),
});
/**
 * Every unfinished standalone task, the 50 newest finished ones and any a listed Prototype handed off, most recently updated
 * first. `finishedTotal` counts every finished task, present when there are more than are listed.
 */
const quickTasks = projectView('quickTasks', {}, object({ tasks: array(quickTask), finishedTotal: optional(count) }));
/** Served by the server's preview manager, yet scoped by project: each project's preview runs on its own. */
const preview = projectView('preview', previewSlot, RPC_CATALOG['preview.status'].output);
/** Served from `global.db` by the server, scoped by project: the workflows in effect for it (global defaults and its overrides). */
const projectWorkflows = projectView('projectWorkflows', {}, RPC_CATALOG['global.workflows.list'].output);

// No watched repo means tracking is off. A missing link or null state supplies no verdict.
const pullSummary = projectView('pullSummary', {}, object({
  repo: nullable(name), partial: boolean(),
  pulls: array(object({
    repo: name, prNumber: count, prKind: oneOf(['slice', 'milestone']), localId: name,
    headSha: nullable(string()), state: nullable(oneOf(['OPEN', 'CLOSED', 'MERGED', 'GONE'])),
    checks: nullable(oneOf(GITHUB_CHECKS)), review: nullable(oneOf(GITHUB_DECISIONS)),
    checksPartial: boolean(), activityPartial: boolean(), openThreads: nullable(count), threadsPartial: boolean(),
    stale: boolean(), conflicting: nullable(boolean()), ciFailed: boolean(), reviewActivity: boolean(), evidenceRevision: name,
  })),
}));

/** Which view a subscription asks for, with what it is scoped to. */
const viewRef = discriminated(
  'name',
  source.ref, plan.ref, slice.ref, roadmapScope.ref, workRail.ref, chats.ref, inbox.ref, baseline.ref, releases.ref, quickTasks.ref, preview.ref,
  projectWorkflows.ref, pullSummary.ref, triggers.ref, worktrees.ref,
  all.ref, workflows.ref, subscriptions.ref, server.ref, host.ref, integrations.ref, hostInbox.ref,
);

/** A view's name with its current value. */
const viewValue = discriminated(
  'name',
  source.value, plan.value, slice.value, roadmapScope.value, workRail.value, chats.value, inbox.value, baseline.value, releases.value,
  quickTasks.value, preview.value, projectWorkflows.value, pullSummary.value, triggers.value, worktrees.value,
  all.value, workflows.value, subscriptions.value, server.value, host.value, integrations.value, hostInbox.value,
);

/** Names one subscription on one socket; the client picks it and every later message about it carries it. */
const subId = name;

export const viewSub = object({ type: literal('view.sub'), subId, view: viewRef });
export const viewPatch = object({ type: literal('view.patch'), subId, rev: count, view: viewValue });
export const viewUnsub = object({ type: literal('view.unsub'), subId });

export type ViewSub = Infer<typeof viewSub>;
export type ViewPatch = Infer<typeof viewPatch>;
