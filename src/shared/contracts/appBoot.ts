import { z } from 'zod';

/** The surfaces the one webview application can show (brief, section 11.1). */
export const appRouteSchema = z.enum(['chat', 'board', 'run', 'settings']);
export type AppRoute = z.infer<typeof appRouteSchema>;

/**
 * What the host hands the webview application when it starts. Loose on purpose: a newer host may
 * send fields an older bundle does not know, and they are kept, not dropped.
 */
export const appBootSchema = z.looseObject({
  route: appRouteSchema,
  sessionId: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
});
export type AppBoot = z.infer<typeof appBootSchema>;
