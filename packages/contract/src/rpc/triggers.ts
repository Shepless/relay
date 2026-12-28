import { COST_SOURCES } from '../pricing';
import { array, boolean, discriminated, literal, nullable, number, object, oneOf, optional, string } from '../schema';
import { architectureAuditScheduleSchema as architectureAuditSchedule } from '../architecture-schedule';
import { count, done, keptRecord, name, none, parallelLane, procedure, runId, sessionId, timestamp, triggerId } from './common';

/**
 * The internal events Relay raises that a trigger may start a workflow on. The set is also the CHECK of
 * `workflow_triggers.event_kind` (project.db migration 019): widening it is a new migration.
 */
export const TRIGGER_EVENT_KINDS = ['baseline_failed', 'preview_unhealthy', 'release_shipped'] as const;
export type TriggerEventKind = (typeof TRIGGER_EVENT_KINDS)[number];

const eventKind = oneOf(TRIGGER_EVENT_KINDS);

/** How a trigger's run stands: open is `running`, whatever its state says, except parked at a human gate (`awaiting_gate`). */
const TRIGGER_RUN_STATUSES = ['running', 'awaiting_gate', 'completed', 'failed', 'stopped'] as const;
export type TriggerRunStatus = (typeof TRIGGER_RUN_STATUSES)[number];

const runStatus = oneOf(TRIGGER_RUN_STATUSES);

/** The most runs `triggers.runs` answers with. */
export const TRIGGER_RUNS_MAX = 20;

/**
 * One trigger: it fires on exactly one of `eventKind` or `cron` (a 5-field UTC cron expression), the other is null. `name`
 * is the owner's title for it (empty: none). `unread` is true while a run of it ended after `lastReadAt`; `nextFireAt` is
 * set for an enabled schedule only, `lastRunStatus` is that of the run it last started.
 */
const trigger = object({
  triggerId,
  name: string(),
  workflowSlug: name,
  objective: name,
  eventKind: nullable(eventKind),
  cron: nullable(string(1)),
  enabled: boolean(),
  cooldownMs: count,
  lastFiredAt: nullable(timestamp),
  lastRunId: nullable(runId),
  lastRunStatus: nullable(runStatus),
  nextFireAt: nullable(timestamp),
  lastReadAt: nullable(timestamp),
  unread: boolean(),
  createdAt: timestamp,
  updatedAt: timestamp,
});

/**
 * What a trigger is, whichever way it fires; `triggerId` changes that trigger, none adds one (enabled, no cooldown, unless
 * said). A `name` left out keeps the trigger's own (none for a new one).
 */
const body = { triggerId: optional(triggerId), name: optional(string()), workflowSlug: name, objective: name, enabled: optional(boolean()), cooldownMs: optional(count) };

/** The project's automatic Architecture Deep audit schedule, listed while the project's Architecture map is on. */
const architectureSchedule = object({
  autoRefresh: boolean(),
  lastAutoRefreshAt: nullable(timestamp),
  schedule: architectureAuditSchedule,
  /** When a time-based schedule is next due; null for manual and event schedules. */
  nextRunAt: nullable(timestamp),
  lastReviewedAt: nullable(timestamp),
  lastDepth: nullable(oneOf(['fast', 'deep'])),
  /** Whether merges can start the daily audit now: the switch is on and a first review exists. */
  active: boolean(),
});

/** A reminder a chat scheduled (`chat_reminders`): pending while `enabled`, else fired or dropped. */
const reminder = object({
  reminderId: name,
  sessionId,
  sessionTitle: string(),
  note: name,
  cron: nullable(string(1)),
  dueAt: nullable(timestamp),
  enabled: boolean(),
  fireCount: count,
  lastFiredAt: nullable(timestamp),
});

const runStep = object({
  name,
  type: name,
  status: oneOf(['pending', 'running', 'waiting', 'succeeded', 'failed', 'stopped']),
  /** The step session of its latest attempt, whose transcript opens; null before one starts. */
  sessionId: nullable(sessionId),
  /** The reports, designs and Visual QA screenshots its output kept. */
  artifacts: array(keptRecord),
  summary: nullable(string()),
  startedAt: nullable(timestamp),
  endedAt: nullable(timestamp),
  /** Every lane of a parallel step, in lane order; absent for a single-model step. */
  lanes: optional(array(parallelLane)),
});

/** One run a trigger started, with its steps, what it cost and the head of its last report (cut at 16 KB, `reportTruncated` says so). */
const triggerRun = object({
  runId,
  state: runStatus,
  createdAt: timestamp,
  endedAt: nullable(timestamp),
  durationMs: nullable(count),
  costUsd: number({ min: 0 }),
  costSource: oneOf(COST_SOURCES),
  unread: boolean(),
  steps: array(runStep),
  error: nullable(string()),
  reportPath: nullable(string()),
  reportMarkdown: nullable(string()),
  reportTruncated: boolean(),
});

/**
 * Triggers: what starts a playbook workflow on its own, from an internal event or a cron schedule. A trigger's cron
 * must parse (`parseCron`) and its workflow must be a thinking workflow; a save that breaks either fails.
 */
export const TRIGGER_PROCEDURES = {
  /**
   * Everything scheduled or automatic in the project: every trigger (oldest first) and how many are unread, the
   * Architecture audit schedule (null while the map is off), and the reminders: pending, then the most recently created finished ones.
   */
  'triggers.list': procedure(none, object({
    triggers: array(trigger), unreadCount: count, architectureSchedule: nullable(architectureSchedule), reminders: array(reminder),
  })),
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
  /** A trigger's newest runs (default 10, at most 20), newest first. */
  'triggers.runs': procedure(object({ triggerId, limit: optional(number({ integer: true, min: 1, max: TRIGGER_RUNS_MAX })) }), object({ runs: array(triggerRun) })),
  /** Marks a trigger's output read as of now, clearing its `unread` until a run of it ends after this. */
  'triggers.markRead': procedure(object({ triggerId }), done),
  /** Cancels and deletes a chat's scheduled reminder. */
  'triggers.cancelReminder': procedure(object({ reminderId: name }), done),
  /** Deletes every finished reminder. */
  'triggers.clearSentReminders': procedure(none, done),
} as const;
