import { z } from 'zod';

/** A usage limit window of a runner's account, for example the five-hour limit. */
export interface UsageLimit {
  label: string;
  usedPercent: number;
  /** Epoch ms. */
  resetsAt?: number;
  /** For example "rejected" once the limit is reached. */
  status?: string;
}

/** A limit as the store keeps it: which runner it belongs to and when Relay last heard it. */
export const usageRowSchema = z.object({
  runnerKind: z.string(),
  label: z.string(),
  usedPercent: z.number(),
  resetsAt: z.number().nullable(),
  status: z.string().nullable(),
  updatedAt: z.number(),
});
export type UsageRow = z.infer<typeof usageRowSchema>;
