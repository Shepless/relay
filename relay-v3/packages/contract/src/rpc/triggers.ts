import { array, boolean, discriminated, literal, nullable, object, oneOf, optional, string } from '../schema';
import { count, done, name, none, procedure, runId, timestamp, triggerId } from './common';

/**
 * The internal events Relay raises that a trigger may start a workflow on. The set is also the CHECK of
 * `workflow_triggers.event_kind` (project.db migration 019): widening it is a new migration.
 */
export const TRIGGER_EVENT_KINDS = ['baseline_failed', 'preview_unhealthy', 'release_shipped'] as const;
export type TriggerEventKind = (typeof TRIGGER_EVENT_KINDS)[number];

const eventKind = oneOf(TRIGGER_EVENT_KINDS);

/** One trigger: it fires on exactly one of `eventKind` or `cron` (a 5-field UTC cron expression), the other is null. */
const trigger = object({
  triggerId,
  workflowSlug: name,
  objective: name,
  eventKind: nullable(eventKind),
  cron: nullable(string(1)),
  enabled: boolean(),
  cooldownMs: count,
  lastFiredAt: nullable(timestamp),
  lastRunId: nullable(runId),
  createdAt: timestamp,
  updatedAt: timestamp,
});

/** What a trigger is, whichever way it fires; `triggerId` changes that trigger, none adds one (enabled, no cooldown, unless said). */
const body = { triggerId: optional(triggerId), workflowSlug: name, objective: name, enabled: optional(boolean()), cooldownMs: optional(count) };

/**
 * Triggers: what starts a playbook workflow on its own, from an internal event or a cron schedule. A trigger's cron
 * must parse (`parseCron`) and its workflow must be a thinking workflow; a save that breaks either fails.
 */
export const TRIGGER_PROCEDURES = {
  /** Every trigger, oldest first. */
  'triggers.list': procedure(none, object({ triggers: array(trigger) })),
  'triggers.save': procedure(
    discriminated(
      'on',
      object({ on: literal('event'), eventKind, ...body }),
      object({ on: literal('cron'), cron: string(1), ...body }),
    ),
    object({ triggerId }),
  ),
  'triggers.remove': procedure(object({ triggerId }), done),
  'triggers.toggle': procedure(object({ triggerId, enabled: boolean() }), done),
  /** Fires a trigger once now, as a test: starts its workflow on its objective and answers the run, leaving its cooldown and last fired time alone. */
  'triggers.test': procedure(object({ triggerId }), object({ runId })),
} as const;
