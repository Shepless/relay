import { z } from 'zod';

export const HEALTH_KINDS = [
  'lost_reply',
  'silent_agent',
  'unattended_task',
  'stalled_build',
  'open_job',
  'missing_copy',
  'leftover_copy',
  'lost_process',
  /** The disk Relay lives on is 80% full or more (`DiskUse`). */
  'disk_filling',
  'repeated_warning',
  'screen_broke',
  'slow_screen',
  'failed_landing',
  'failed_request',
  'agent_guard',
  'agent_browser',
  /** A process left running at start because it is not provably this Relay home's (`ProcessRegistry.reconcile`). */
  'stray_process',
  /** The project's store was made by another Relay home: nothing is carried on or started by itself (`Runtime.start`). */
  'other_home_store',
  /** The engine's own thread kept requests waiting in the last minute (`loopDelay`). */
  'engine_blocked',
] as const;

/**
 * Something Relay noticed about itself that looks like a bug. Ids, counts and times only: never what
 * the user or an agent wrote. Kept on this machine; nothing is sent anywhere.
 */
export const healthFindingSchema = z.object({
  kind: z.enum(HEALTH_KINDS),
  /** problem: something is stuck or broken. warning: worth a look. */
  severity: z.enum(['problem', 'warning']),
  /** In plain words. */
  what: z.string(),
  count: z.number(),
  /** Short ids (the first part of each), or an event name, to find it in the log. */
  ids: z.array(z.string()),
  at: z.number(),
});
export type HealthFinding = z.infer<typeof healthFindingSchema>;

export const healthReportSchema = z.object({
  /** What is wrong now (the last look), and what was seen before in this window, newest first. */
  now: z.array(healthFindingSchema),
  earlier: z.array(healthFindingSchema),
  checkedAt: z.number().nullable(),
  /** Where the record is kept on this machine. */
  file: z.string().nullable(),
});
export type HealthReport = z.infer<typeof healthReportSchema>;
