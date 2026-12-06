import { z } from 'zod';
import { changeEventSchema, streamDeltaSchema } from './runtimeApi';
import { questionSchema } from './dialogs';
import { openRequests } from './hostRequests/open';
import { workRequests } from './hostRequests/work';
import { libraryRequests } from './hostRequests/library';

export { THEMES, type Theme, notificationEventPrefsSchema, partialNotificationEventPrefsSchema } from './hostRequests/work';
export { modelTiersSchema, type ModelTiersView, modelTiersChangeSchema, type ModelTiersChange, modelTiersOf, modelTierWrites } from './modelTiers';

/**
 * What crosses between a webview and the host (brief, section 6). The webview asks; the host
 * answers runtime requests by passing them to the runtime, and answers `host.*` requests itself
 * (things only VS Code can do: open a file, open a diff, search file names).
 */

export const hostRequests = { ...openRequests, ...workRequests, ...libraryRequests } as const;
export type HostRequestName = keyof typeof hostRequests;

export const webviewToHostSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }),
  z.object({ type: z.literal('request'), id: z.number().int(), name: z.string().min(1), params: z.unknown() }),
  /** A chat view moved to another session (it was started from the view): the host retitles its tab. */
  z.object({ type: z.literal('session'), sessionId: z.string().min(1) }),
  /**
   * Something on a Relay screen broke. For the log only, and never content: where it happened (the
   * screen and the file and line of the code), what kind of error it was, and a fingerprint of its
   * message so repeats can be told apart.
   */
  /** Start, or stop, being sent a view kept current by the host (see src/runtime/views/ViewHub.ts). */
  z.object({ type: z.literal('watch'), view: z.string().min(1).max(200) }),
  z.object({ type: z.literal('unwatch'), view: z.string().min(1).max(200) }),
  /** A place that shows the AI tools' models was opened (Subscriptions, the Agents page, a chat's picker): read when old. */
  z.object({ type: z.literal('wantModels') }),
  /** A press whose effect took longer than it should to be drawn (A.6): the screen and how long, never what was pressed. */
  z.object({ type: z.literal('slow'), route: z.string().max(40), ms: z.number().nonnegative() }),
  /** The owner's answer to a question the app asked (see dialogs.ts): null when they cancelled. */
  z.object({ type: z.literal('answer'), id: z.number().int(), value: z.unknown() }),
  z.object({ type: z.literal('failed'), route: z.string().max(40), kind: z.string().max(80), where: z.string().max(200), fingerprint: z.string().max(40), fatal: z.boolean() }),
]);
export type WebviewToHost = z.infer<typeof webviewToHostSchema>;

/**
 * What can change under a screen, apart from the store (whose changes come as their own events): the
 * agent files (team), the AI tools and their usage (subs), knowledge, the plan, the project's setup,
 * and what Relay noticed about itself (health).
 */
export const UPDATE_TOPICS = ['team', 'subs', 'knowledge', 'plan', 'setup', 'health', 'adding'] as const;
export type UpdateTopic = (typeof UPDATE_TOPICS)[number];

export const hostToWebviewSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('response'), id: z.number().int(), response: z.looseObject({ ok: z.boolean() }) }),
  z.object({ type: z.literal('changes'), events: z.array(changeEventSchema) }),
  /** Something a screen shows changed, by what it is: each screen reads again only what it shows. */
  z.object({ type: z.literal('topic'), topic: z.enum(UPDATE_TOPICS) }),
  /** The file a Viewer shows changed on disk: it reads it again. */
  z.object({ type: z.literal('refresh') }),
  /** Relay's panel is asked to show a chat (one the host started for something done in the panel). */
  z.object({ type: z.literal('show'), sessionId: z.string().min(1) }),
  /** Relay's panel is asked to show a file in its middle (`open: true` when the owner clicked to open it directly). */
  z.object({ type: z.literal('showFile'), path: z.string().min(1), sessionId: z.string().optional(), open: z.boolean().optional() }),
  /** Relay's panel is asked to switch to a section (Git or Settings). */
  z.object({ type: z.literal('showSection'), section: z.enum(['git', 'settings']) }),
  /** The app asks the owner something in its own dialog (dialogs.ts); the window answers with the same id. */
  z.object({ type: z.literal('ask'), id: z.number().int(), question: questionSchema }),
  /** A view the screen watches: the whole of it (`value`), or only what changed since `version - 1` (`patch`). */
  z.object({
    type: z.literal('view'),
    view: z.string().min(1),
    version: z.number().int(),
    value: z.unknown().optional(),
    patch: z.array(z.object({ path: z.array(z.union([z.string(), z.number()])), value: z.unknown().optional(), remove: z.literal(true).optional() })).optional(),
  }),
  /** Something to say as a toast in the window (an agent about to start an installed app, `headsUpSaid`). */
  z.object({ type: z.literal('say'), text: z.string().min(1) }),
  /** Open a slice's page (a notification about it was clicked). */
  z.object({ type: z.literal('showSlice'), specPath: z.string().min(1) }),
  /** A question was answered (in another window) or is no longer asked: its dialog closes. */
  z.object({ type: z.literal('settled'), id: z.number().int() }),
  /** A few more words of a reply or a thought as they arrive, before the store has them (`StreamDelta`). */
  z.object({ type: z.literal('stream'), delta: streamDeltaSchema }),
]);
export type HostToWebview = z.infer<typeof hostToWebviewSchema>;
