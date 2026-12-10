import { array, boolean, discriminated, literal, nullable, number, object, oneOf, optional, string } from '../schema';
import { agentBehavior, count, done, name, none, pressureLevel, procedure, runner, stepSlotConfig, timestamp, workflowDefinition, workflowSchema } from './common';
import { launchConfigSchema, registryAgentSchema, subscriptionPresetSchema, subscriptionSchema } from './subscriptions';

const notify = optional(boolean());
/** The most cores a governor setting may name: past any real host, so a typo cannot store an absurd number. */
const MAX_CORES = 1024;

/**
 * The server's resource governor as it stands: how pressed the host is, the cores it partitions (headroom kept for the
 * server and engines, disjoint `test` slots, the shared `agent` pool), each lease kind's held, waiting and cap, and the
 * projects that held or waited on leases in the last hour, from a bounded in-memory window (never `project.db`).
 */
const governor = object({
  pressure: pressureLevel,
  usableCores: count,
  reservedCores: count,
  testSlots: count,
  /** Cores pinned to each test slot, and in the shared agent pool. */
  coresPerTestSlot: optional(count),
  agentPoolCores: optional(count),
  leases: array(object({ kind: oneOf(['agent', 'chat', 'test']), active: count, waiting: count, cap: count })),
  projects: array(object({
    projectId: name,
    activeLeases: count,
    waitingLeases: count,
    /** Lease time held, waited and the wait timeouts over the last hour. */
    heldMs1h: count,
    waitMs1h: count,
    waitTimeouts1h: count,
  })),
});

/**
 * Relay's own settings, one typed object: what `get` answers and what `set` changes (a field left out is left as it is).
 * Models are chosen per workflow step, so the only model here is the Lead chat's default (null: not set), beside the
 * usage percent at which work spills sideways to another subscription.
 */
const settings = object({
  theme: optional(oneOf(['original', 'graphite', 'midnight', 'carbon'])),
  highlight: optional(oneOf(['tint', 'indigo', 'teal', 'amber', 'emerald', 'rose'])),
  notify,
  notifyEvents: optional(
    object({
      questions: notify,
      failures: notify,
      usageLimit: notify,
      releaseReady: notify,
      milestoneReleased: notify,
      sliceCompleted: notify,
      updateAvailable: notify,
      previewFailed: notify,
      leadReplied: notify,
    }),
  ),
  leadDefault: optional(nullable(stepSlotConfig)),
  spillWatermarkPercent: optional(number({ integer: true, min: 1, max: 100 })),
  /**
   * The resource governor's core partition: cores kept back for the server, how many disjoint test slots, and cores
   * pinned to each. Null lets the governor size it from the host's cores; the governor clamps any value to the host.
   */
  governorReservedCores: optional(nullable(number({ integer: true, min: 0, max: MAX_CORES }))),
  governorTestSlots: optional(nullable(number({ integer: true, min: 1, max: MAX_CORES }))),
  governorCoresPerTest: optional(nullable(number({ integer: true, min: 1, max: MAX_CORES }))),
  /** The registry connection Relay's own self-update reads and pulls its image with; null pulls anonymously. */
  updateConnectionId: optional(nullable(name)),
});

/** The owner's part of adding a project: what Relay found looks right or is changed, the plan in or out, add, cancel, and the answers to failing tests. */
const addingAction = oneOf(['run-ok', 'run-save', 'test-save', 'plan-in', 'plan-out', 'add', 'cancel', 'retry', 'fix-slice', 'no-tests', 'output']);
const addingText = optional(string());

const progress = nullable(object({ projectId: name, step: string(), error: nullable(string()) }));

/** Where a workflow is defined: `global` for the host's own, `project` for one project's override of it. */
const scope = { projectId: optional(name) };

/** Host-wide: agents, workflows, projects, the server itself, settings and runner subscriptions. Answered from `global.db`. */
export const GLOBAL_PROCEDURES = {
  'global.agents.list': procedure(
    none,
    object({ agents: array(object({ name, role: name, custom: boolean() })) }),
  ),
  'global.agents.read': procedure(object({ name }), object({ name, ...agentBehavior, custom: boolean() })),
  'global.agents.change': procedure(
    discriminated(
      'op',
      object({
        op: literal('save'),
        name,
        role: optional(name),
        instructions: string(),
        tools: optional(array(name)),
      }),
      object({ op: literal('remove'), name }),
      object({ op: literal('reset'), name }),
    ),
    done,
  ),
  /**
   * The host's workflows, or, given a project, the ones it runs: its overrides (`scope: 'project'`) and the host's
   * workflows it inherits.
   */
  'global.workflows.list': procedure(
    object(scope),
    object({ workflows: array(object({ workflow: workflowSchema, scope: oneOf(['global', 'project']), overridden: boolean() })) }),
  ),
  /** Saves a workflow (or a project's override of one), removes a custom one or an override, or resets a built-in one. */
  'global.workflows.change': procedure(
    discriminated(
      'op',
      object({ op: literal('save'), ...scope, workflow: workflowDefinition }),
      object({ op: literal('remove'), ...scope, slug: name }),
      object({ op: literal('reset'), ...scope, slug: name }),
    ),
    done,
  ),
  /** Swaps one model for another in every step that lists it: host-wide and in every override, or in one project's overrides. */
  'global.workflows.replaceModel': procedure(
    object({ from: object({ runner, model: name }), to: stepSlotConfig, ...scope }),
    object({ updatedSlots: count, affectedWorkflows: array(name) }),
  ),
  'global.projects.status': procedure(none, object({ adding: progress, removal: progress })),
  /**
   * Starts adding a project from a folder, a clone or a new blank repository (`init`), then carries it through with
   * the owner's actions; `said` is Relay's answer to one.
   */
  'global.projects.add': procedure(
    discriminated(
      'op',
      object({ op: literal('folder'), path: name }),
      object({ op: literal('clone'), url: name, folder: optional(name) }),
      object({ op: literal('init'), path: name, name: optional(name) }),
      object({ op: literal('act'), action: addingAction, start: addingText, stop: addingText, url: addingText, command: addingText }),
    ),
    object({ projectId: nullable(name), said: nullable(string()) }),
  ),
  'global.projects.browse': procedure(
    discriminated('op', object({ op: literal('list'), path: name }), object({ op: literal('mkdir'), path: name })),
    object({ path: name, entries: array(object({ name, isDir: boolean() })) }),
  ),
  'global.projects.remove': procedure(object({ projectId: name, deleteFiles: boolean() }), done),
  'global.projects.restartEngine': procedure(object({ projectId: name }), done),
  /** Snapshots of a project's own records (`project.db`): list, take one, or restore one; each answers the list. */
  'global.projects.backups': procedure(
    discriminated(
      'op',
      object({ op: literal('list'), projectId: name }),
      object({ op: literal('create'), projectId: name }),
      object({ op: literal('restore'), projectId: name, backupId: name }),
    ),
    object({ backups: array(object({ id: name, at: timestamp, bytes: count })) }),
  ),
  /** The server's version, uptime and update, and the host's live load: CPU since the last ask, memory, disk and engines. */
  'global.server.status': procedure(
    none,
    object({
      version: name,
      uptimeMs: count,
      updateAvailable: nullable(name),
      diskFreeBytes: count,
      cpu: optional(object({ percent: number({ min: 0, max: 100 }), load1m: number({ min: 0 }), cores: count })),
      memory: optional(object({ usedBytes: count, totalBytes: count, rssBytes: count })),
      disk: optional(object({ freeBytes: count, totalBytes: count, usedBytes: count })),
      engines: optional(object({ active: count, total: count })),
      mediaTools: optional(object({ ffmpeg: boolean(), ffprobe: boolean(), transcriber: nullable(name) })),
      governor: optional(governor),
      /** The host's configured local Docker registry (`RELAY_REGISTRY`) as `host[:port]`; omitted when none is set. */
      localRegistry: optional(name),
    }),
  ),
  /** The host-wide house rules every project's agents follow (`<home>/rules.md`), read or replaced; none yet reads as empty. */
  'global.rules': procedure(
    discriminated('op', object({ op: literal('get') }), object({ op: literal('set'), content: string() })),
    object({ content: string() }),
  ),
  'global.server.act': procedure(object({ action: oneOf(['backup', 'dockerPrune', 'restart', 'update']) }), done),
  'global.settings.get': procedure(none, object({ settings })),
  'global.settings.set': procedure(object({ changes: settings }), done),
  'global.subscriptions.list': procedure(none, object({ subscriptions: array(subscriptionSchema) })),
  /** The built-in presets and the ACP Registry's agents (cached; `refresh` fetches it again) a subscription can be added from. */
  'global.subscriptions.registry': procedure(
    object({ refresh: optional(boolean()) }),
    object({ presets: array(subscriptionPresetSchema), registry: array(registryAgentSchema), fetchedAt: nullable(timestamp) }),
  ),
  /** Changes a subscription; what changes reaches screens through the `subscriptions` view and engines through `snapshot.quota`. */
  'global.subscriptions.change': procedure(
    discriminated(
      'op',
      object({ op: literal('add'), id: optional(runner), label: name, providerKey: runner, launch: optional(launchConfigSchema) }),
      object({ op: literal('edit'), id: name, label: optional(name), providerKey: optional(runner), launch: optional(launchConfigSchema) }),
      object({ op: literal('remove'), id: name }),
      object({ op: literal('refreshUsage'), id: optional(name), force: optional(boolean()) }),
      object({ op: literal('checkUpdates'), id: optional(name) }),
      object({ op: literal('update'), id: name, targetVersion: optional(name) }),
      object({ op: literal('carryOn'), id: optional(name) }),
    ),
    done,
  ),
  /** Asks one subscription's tool (or every one's, with no `id`) what it offers now; `models` are the model ids found. */
  'global.subscriptions.probe': procedure(
    object({ id: optional(name), force: optional(boolean()) }),
    object({ models: array(name), subscriptions: array(subscriptionSchema) }),
  ),
  /** Signs in over ACP when the tool can, else answers the terminal command that signs it in. */
  'global.subscriptions.signIn': procedure(
    object({ id: name, methodId: optional(name) }),
    object({ status: oneOf(['signed_in', 'command_required', 'failed']), command: nullable(string()), message: string() }),
  ),
} as const;
