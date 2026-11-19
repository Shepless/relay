import { z } from 'zod';
import { WORK_STATES } from './dashboard';

/**
 * The job view's picture (design, section 10.4): one job as a graph of who was given what, the
 * tests that ran and what reviewers said, with the story of it in plain words. Built from the rows
 * the job left in the store; nothing extra is recorded for it.
 */
export const jobNodeSchema = z.object({
  id: z.string(),
  /** lead: the agent in charge. agent: one go at a task by an agent. tests: one run of the project's tests. */
  kind: z.enum(['lead', 'agent', 'tests']),
  agent: z.string(),
  /** What it was asked to do, in a line. */
  title: z.string(),
  role: z.enum(['lead', 'build', 'check', 'review', 'other']),
  state: z.enum(WORK_STATES),
  /** The state as the user reads it: "Building", "Approved", "Asked for changes", "Passed (12)". */
  word: z.string(),
  /** red: failed or needs changes. amber: under way or waiting. green: done well. grey: nothing to say. */
  tone: z.enum(['done', 'working', 'waiting', 'failed', 'idle']),
  /** Which try this is, when the task was tried more than once. */
  attempt: z.number(),
  /** The "build, check and review" it belongs to, if any. */
  loopId: z.string().nullable(),
  sessionId: z.string().nullable(),
  startedAt: z.number(),
  endedAt: z.number().nullable(),
  /** What it is doing right now, while it works. */
  activity: z.string(),
  /** Everything the side panel shows when the node is picked. */
  detail: z.object({
    task: z.string(),
    /** Why it runs as it does: model and effort, the route and why, read only. */
    why: z.array(z.string()),
    knowledge: z.array(z.object({ name: z.string(), reason: z.string() })),
    /** What it did, as counts: "Read files" 12, "Edited files" 3. */
    tools: z.array(z.object({ name: z.string(), count: z.number() })),
    files: z.array(z.string()),
    result: z.string().nullable(),
    tests: z.object({ command: z.string(), passed: z.number().nullable(), failed: z.number().nullable() }).nullable(),
    problem: z.string().nullable(),
  }),
});
export type JobNode = z.infer<typeof jobNodeSchema>;

export const jobEdgeSchema = z.object({
  from: z.string(),
  to: z.string(),
  /** gave: handed the work. then: the next step. back: sent back for another try. */
  kind: z.enum(['gave', 'then', 'back']),
});
export type JobEdge = z.infer<typeof jobEdgeSchema>;

export const jobViewSchema = z.object({
  runId: z.string(),
  title: z.string(),
  nodes: z.array(jobNodeSchema),
  edges: z.array(jobEdgeSchema),
  /** What happened, oldest first, in plain words. `nodeId` is the node a line is about. */
  timeline: z.array(z.object({ at: z.number(), text: z.string(), nodeId: z.string().nullable(), tone: z.enum(['done', 'working', 'waiting', 'failed', 'idle']) })),
});
export type JobView = z.infer<typeof jobViewSchema>;
