import { array, boolean, discriminated, literal, nullable, number, object, oneOf, optional, string } from '../schema';
import { count, done, name, none, procedure, runner, timestamp } from './common';

const effort = optional(oneOf(['low', 'medium', 'high']));
const pool = optional(array(name));
const notify = optional(boolean());

/**
 * Relay's own settings, one typed object: what `get` answers and what `set` changes (a field left out is left as it is).
 * Each model tier is an ordered pool of "tool/model" entries (empty: not set) with the effort it runs at.
 */
const settings = object({
  theme: optional(oneOf(['original', 'graphite', 'midnight', 'carbon'])),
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
  modelTiers: optional(
    object({ fast: pool, standard: pool, deep: pool, effort: optional(object({ fast: effort, standard: effort, deep: effort })) }),
  ),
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

/** Host-wide: agents, projects, the server itself, settings and runner subscriptions. Answered from `global.db`. */
export const GLOBAL_PROCEDURES = {
  'global.agents.list': procedure(none, object({ agents: array(object({ name, role: name, custom: boolean() })) })),
  'global.agents.read': procedure(object({ name }), object({ name, instructions: string() })),
  'global.agents.change': procedure(
    discriminated(
      'op',
      object({ op: literal('save'), name, instructions: string() }),
      object({ op: literal('remove'), name }),
      object({ op: literal('reset'), name }),
    ),
    done,
  ),
  'global.projects.status': procedure(none, object({ adding: progress, removal: progress })),
  /** Starts adding a project from a folder or a clone, then carries it through with the owner's actions; `said` is Relay's answer to one. */
  'global.projects.add': procedure(
    discriminated(
      'op',
      object({ op: literal('folder'), path: name }),
      object({ op: literal('clone'), url: name, folder: optional(name) }),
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
