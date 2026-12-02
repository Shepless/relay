import { z } from 'zod';

/** The surfaces the one webview application can show (brief, section 11.1). */
export const appRouteSchema = z.enum(['chat', 'cockpit', 'run', 'settings', 'agent', 'topic', 'teammap', 'viewer']);
export type AppRoute = z.infer<typeof appRouteSchema>;

/**
 * What the host hands the webview application when it starts. Loose on purpose: a newer host may
 * send fields an older bundle does not know, and they are kept, not dropped.
 */
export const appBootSchema = z.looseObject({
  route: appRouteSchema,
  sessionId: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  /** The Cockpit, opened in an editor tab instead of the side bar. */
  popped: z.boolean().optional(),
  /** The agent editor: which agent and which of its files; no name means a new agent. */
  agentName: z.string().optional(),
  scope: z.enum(['shared', 'project_change', 'project']).optional(),
  /** The knowledge topic a topic page is for. */
  topicName: z.string().optional(),
  /** The Viewer: the file it shows, the address the page loads it from, and a line to go to. */
  file: z.string().optional(),
  src: z.string().optional(),
  line: z.number().optional(),
  /** Where the Viewer loads its PDF reader from. */
  pdfWorker: z.string().optional(),
  /** Relay's own version, shown small at the foot of the rail. */
  version: z.string().optional(),
  /** Content-hashed build tag for web-shell cache busting & reload detection. */
  assetTag: z.string().optional(),
  /** Where Relay opens, for checking a screen without clicking (RELAY_APP_OPEN in development): "product" or "product/how". */
  open: z.string().max(400).optional(),
  /** The Relay app: the project the window shows (its id), and whether it shows every project together (A.12). */
  projectId: z.string().optional(),
  everyProject: z.boolean().optional(),
});
export type AppBoot = z.infer<typeof appBootSchema>;
