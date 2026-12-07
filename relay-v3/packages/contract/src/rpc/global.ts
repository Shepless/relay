import { array, boolean, discriminated, literal, nullable, number, object, oneOf, optional, string } from '../schema';
import { agentBehavior, count, done, name, none, procedure, runner, stepSlotConfig, timestamp, workflowDefinition, workflowSchema } from './common';

const notify = optional(boolean());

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
});

/** The owner's part of adding a project: what Relay found looks right or is changed, the plan in or out, add, cancel, and the answers to failing tests. */
const addingAction = oneOf(['run-ok', 'run-save', 'test-save', 'plan-in', 'plan-out', 'add', 'cancel', 'retry', 'fix-slice', 'no-tests', 'output']);
const addingText = optional(string());

const progress = nullable(object({ projectId: name, step: string(), error: nullable(string()) }));

const subscription = object({
  id: name,
  runner,
  label: string(),
  signedIn: boolean(),
  usage: nullable(object({ usedPercent: number({ min: 0 }), resetsAt: nullable(timestamp) })),
});

/** Where a workflow is defined: `global` for the host's own, `project` for one project's override of it. */
const scope = { projectId: optional(name) };

/** Host-wide: agents, workflows, projects, the server itself, settings and runner subscriptions. Answered from `global.db`. */
export const GLOBAL_PROCEDURES = {
  'global.agents.list': procedure(
    none,
    object({ agents: array(object({ name, role: name, readOnly: boolean(), custom: boolean() })) }),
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
        readOnly: optional(boolean()),
        tools: optional(array(name)),
        knowledgePacks: optional(array(name)),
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
  'global.projects.backups': procedure(
    discriminated('op', object({ op: literal('list'), projectId: name }), object({ op: literal('restore'), projectId: name, backupId: name })),
    object({ backups: array(object({ id: name, at: timestamp, bytes: count })) }),
  ),
  'global.server.status': procedure(
    none,
    object({ version: name, uptimeMs: count, updateAvailable: nullable(name), diskFreeBytes: count }),
  ),
  'global.server.act': procedure(object({ action: oneOf(['backup', 'dockerPrune', 'restart', 'update']) }), done),
  'global.settings.get': procedure(none, object({ settings })),
  'global.settings.set': procedure(object({ changes: settings }), done),
  'global.subscriptions.list': procedure(none, object({ subscriptions: array(subscription) })),
  'global.subscriptions.change': procedure(
    discriminated(
      'op',
      object({ op: literal('add'), runner, label: string() }),
      object({ op: literal('edit'), id: name, label: string() }),
      object({ op: literal('remove'), id: name }),
      object({ op: literal('update'), id: name }),
      object({ op: literal('signIn'), id: name }),
      object({ op: literal('carryOn'), id: name }),
      object({ op: literal('refreshUsage') }),
    ),
    done,
  ),
  'global.subscriptions.probe': procedure(object({ id: name }), object({ models: array(name) })),
} as const;
