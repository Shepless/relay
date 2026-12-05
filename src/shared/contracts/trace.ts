import { z } from 'zod';

/** What was looked into for a milestone and what was decided: the view `trace:<project>:<milestoneId>`. */
export const INVESTIGATION_MODES = ['look', 'spike'] as const;

export const investigationSchema = z.object({
  /** "<milestone>/i<n>" */
  id: z.string(),
  n: z.number(),
  question: z.string(),
  mode: z.enum(INVESTIGATION_MODES),
  state: z.enum(['running', 'answered']),
  /** From its task; null when it has none. */
  agent: z.string().nullable(),
  working: z.boolean().nullable(),
  sessionId: z.string().nullable(),
  askedIn: z.string().nullable(),
  answer: z.string().nullable(),
  shortAnswer: z.string().nullable(),
  reportPath: z.string().nullable(),
  startedAt: z.number(),
  answeredAt: z.number().nullable(),
  tokens: z.number().nullable(),
  minutes: z.number().nullable(),
});
export type Investigation = z.infer<typeof investigationSchema>;

export const decisionSchema = z.object({
  /** "<milestone>/d<n>" */
  id: z.string(),
  n: z.number(),
  /** YYYY-MM-DD */
  date: z.string(),
  sentence: z.string(),
  reason: z.string(),
  investigationId: z.string().nullable(),
});
export type Decision = z.infer<typeof decisionSchema>;

export const traceSchema = z.object({
  investigations: z.array(investigationSchema),
  /** Newest first. */
  decisions: z.array(decisionSchema),
  /** Their tokens added up; null when none has records. */
  investigationTokens: z.number().nullable(),
});
export type Trace = z.infer<typeof traceSchema>;
