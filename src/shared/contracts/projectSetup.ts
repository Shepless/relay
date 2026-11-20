import { z } from 'zod';

/**
 * One thing Relay checks when it starts working in a project. `todo`: something to set up, with a
 * button. `note`: worth knowing, nothing Relay should do by itself. `ok`: already right.
 */
export const setupItemSchema = z.object({
  id: z.enum(['check', 'copies', 'agents', 'roadmap', 'parallel', 'changes', 'branch']),
  state: z.enum(['ok', 'todo', 'note']),
  title: z.string(),
  detail: z.string(),
  /** What can be done about it, first one first. `team` is handled by the screen itself (it opens the Team tab). */
  actions: z.array(z.object({ id: z.string(), label: z.string() })),
});
export type SetupItem = z.infer<typeof setupItemSchema>;

export const projectSetupSchema = z.object({
  /** The project folder looked at; null when no folder is open. */
  root: z.string().nullable(),
  items: z.array(setupItemSchema),
  /** Asked for (the "Set up this project" command): shown even when nothing is left to do. */
  open: z.boolean(),
  /** When it was last asked for: each time brings the Dashboard forward. */
  openedAt: z.number().nullable(),
  /** Put away by the user while the same things were left to do. */
  hidden: z.boolean(),
});
export type ProjectSetup = z.infer<typeof projectSetupSchema>;
