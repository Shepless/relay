import { z } from 'zod';
import { NOTIFICATION_EVENT_KEYS, type NotificationEvent } from '../notifications';
import { projectSetupSchema } from './projectSetup';
import { healthReportSchema } from './health';
import { viewerFileSchema } from './viewer';
import { changeEventSchema, releaseRecipeSchema, streamDeltaSchema } from './runtimeApi';
import { questionSchema } from './dialogs';
import { DEFAULTS, MODEL_TIERS, parseTierPool, readSettings, SETTING_LIMITS, TIER_EFFORTS, TIER_POOL_KEYS, type ModelTier, type SettingKey } from '../settings';

/** The Relay app's four dark themes (owner, 2026-11-26): Original first, as it is the default. Their colours are in webview/app/theme.css. */
export const THEMES = ['original', 'graphite', 'midnight', 'carbon'] as const;
export type Theme = (typeof THEMES)[number];
import { knowledgeMapSchema, topicEditSchema, topicLinkSchema } from './knowledge';
import { planSchema } from './plan';
import { fileHistoryRowSchema, sliceEventSchema, sliceKnowledgeSchema, sliceStepsSchema } from './slices';
import { productServiceSchema, productViewSchema, runRecipeSchema } from './product';
import { gitActivitySchema, gitCommitDetailSchema, gitCommitSchema, gitJobSchema, gitPreviewSchema, sliceChangesSchema } from './git';
import { subscriptionSchema } from './subscriptions';
import { ADDING_ACTIONS, addingViewSchema } from './adding';
import { EDIT_SCOPES, agentEditSchema, agentSaveSchema, teamSchema } from './team';

/**
 * What crosses between a webview and the host (brief, section 6). The webview asks; the host
 * answers runtime requests by passing them to the runtime, and answers `host.*` requests itself
 * (things only VS Code can do: open a file, open a diff, search file names).
 */

const tierEffortSchema = z.enum(TIER_EFFORTS);
/** The three global model tiers as Settings shows them: each tier's ordered pool of "Tool/model" (empty: not set) and its effort. */
export const modelTiersSchema = z.object({
  fast: z.array(z.string()),
  standard: z.array(z.string()),
  deep: z.array(z.string()),
  effort: z.object({ fast: tierEffortSchema, standard: tierEffortSchema, deep: tierEffortSchema }),
});
export type ModelTiersView = z.infer<typeof modelTiersSchema>;
/** What Settings saves of the tiers: any of the pools (an empty one clears that tier) and any of the efforts. */
export const modelTiersChangeSchema = z.object({
  fast: z.array(z.string()).optional(),
  standard: z.array(z.string()).optional(),
  deep: z.array(z.string()).optional(),
  effort: z.object({ fast: tierEffortSchema, standard: tierEffortSchema, deep: tierEffortSchema }).partial().optional(),
});
export type ModelTiersChange = z.infer<typeof modelTiersChangeSchema>;

const tierEffortKey = (tier: ModelTier) => `modelTiers.${tier}Effort` as SettingKey;

/**
 * The model tiers as the settings hold them, read by the one reader (`readSettings`): each pool as `parseTierPool`
 * reads it, and each effort as `modelTiers()` keeps it (asked with a pool in place, so a tier's effort is read even
 * while no tier has a pool of its own).
 */
export function modelTiersOf(get: (key: SettingKey) => unknown): ModelTiersView {
  const { setting } = readSettings(get);
  const pools = Object.fromEntries(MODEL_TIERS.map((tier) => [tier, parseTierPool(setting(TIER_POOL_KEYS[tier]))])) as Record<ModelTier, string[]>;
  const read = readSettings((key) => (key === TIER_POOL_KEYS.fast ? 'any/model' : get(key))).modelTiers();
  return { ...pools, effort: read?.effort ?? { fast: DEFAULTS['modelTiers.fastEffort'], standard: DEFAULTS['modelTiers.standardEffort'], deep: DEFAULTS['modelTiers.deepEffort'] } };
}

/**
 * What saving a tiers change writes, checked as Lead's `project_setting_set` checks the same settings: each pool entry
 * an AI tool and a model (`poolProblem` adds the check that its AI tool is set up), each effort one of
 * `SETTING_LIMITS`'. The first problem is said and nothing is written.
 */
export function modelTierWrites(change: unknown, poolProblem: (entries: string[]) => string | null): { problem: string } | { writes: Array<[SettingKey, string]> } {
  if (!change || typeof change !== 'object' || Array.isArray(change)) {
    return { problem: 'That is not a change to the model tiers.' };
  }
  const given = change as Record<string, unknown>;
  const writes: Array<[SettingKey, string]> = [];
  for (const tier of MODEL_TIERS) {
    const pool = given[tier];
    if (pool === undefined) {
      continue;
    }
    const key = TIER_POOL_KEYS[tier];
    if (!Array.isArray(pool) || pool.some((entry) => typeof entry !== 'string')) {
      return { problem: `${key} is a list of AI tools and models, as "Claude Code/haiku"` };
    }
    const entries = parseTierPool(pool);
    const wrong = entries.find((entry) => !entry.includes('/'));
    const problem = wrong ? `each of ${key} is an AI tool and a model, as "Claude Code/haiku", not "${wrong}"` : entries.length ? poolProblem(entries) : null;
    if (problem) {
      return { problem };
    }
    writes.push([key, entries.join(', ')]);
  }
  if (given.effort !== undefined) {
    if (!given.effort || typeof given.effort !== 'object' || Array.isArray(given.effort)) {
      return { problem: 'Each tier\'s effort is one of low, medium, high.' };
    }
    const efforts = given.effort as Record<string, unknown>;
    for (const tier of MODEL_TIERS) {
      const value = efforts[tier];
      if (value === undefined) {
        continue;
      }
      const key = tierEffortKey(tier);
      const limit = SETTING_LIMITS[key];
      const words = limit && 'oneOf' in limit ? limit.oneOf : TIER_EFFORTS;
      if (typeof value !== 'string' || !words.includes(value)) {
        return { problem: `${key} is one of ${words.join(', ')}, not "${String(value)}"` };
      }
      writes.push([key, value]);
    }
  }
  return { writes };
}

const notificationEventShape = Object.fromEntries(
  NOTIFICATION_EVENT_KEYS.map((key) => [key, z.boolean()]),
) as Record<NotificationEvent, z.ZodBoolean>;
export const notificationEventPrefsSchema = z.object(notificationEventShape);
export const partialNotificationEventPrefsSchema = notificationEventPrefsSchema.partial();

export const hostRequests = {
  /** Opens a file in the editor. A path outside the workspace opens read-only like any other file. */
  'host.openFile': { params: z.object({ path: z.string().min(1), cwd: z.string().optional(), line: z.number().int().optional(), sessionId: z.string().optional() }), result: z.object({}) },
  /** Shows an HTML file an agent made (a mock-up) as a page, in a tab. Looked for in the chat's folder and in its jobs' own copies of the project. */
  /**
   * Files to attach to a message: picked in a dialog, dropped from VS Code's file list (paths), or dropped
   * from elsewhere (their contents, saved by Relay). Pictures come back as pictures, the rest as files.
   */
  'host.attach': {
    params: z.object({ pick: z.boolean().optional(), paths: z.array(z.string().min(1)).max(20).optional(), data: z.array(z.object({ name: z.string().min(1), data: z.string() })).max(20).optional() }),
    result: z.object({ images: z.array(z.object({ mimeType: z.string(), data: z.string(), name: z.string() })), files: z.array(z.object({ path: z.string(), name: z.string() })), skipped: z.array(z.string()) }),
  },
  'host.preview': { params: z.object({ sessionId: z.string().min(1), path: z.string().min(1) }), result: z.object({}) },
  /** Opens VS Code's diff editor: the session's base snapshot on the left, the file on the right. */
  'host.openDiff': { params: z.object({ sessionId: z.string().min(1), path: z.string().min(1) }), result: z.object({}) },
  /** Opens another chat (a worker's) in its own tab. */
  'host.openChat': { params: z.object({ sessionId: z.string().min(1) }), result: z.object({}) },
  /** Opens a run's view (tasks, attempts, checks, verdicts, gates) in a tab. */
  'host.openRun': { params: z.object({ runId: z.string().min(1) }), result: z.object({}) },
  /** Deletes a chat for good, after asking. `problem` says why it could not be deleted; `deleted` is false when the user said no. */
  'host.deleteChat': { params: z.object({ sessionId: z.string().min(1) }), result: z.object({ deleted: z.boolean(), problem: z.string().nullable() }) },
  'host.deleteChats': { params: z.object({ sessionIds: z.array(z.string().min(1)).min(1) }), result: z.object({ deleted: z.number(), kept: z.array(z.string()), problem: z.string().nullable() }) },
  'host.openSettings': { params: z.object({}), result: z.object({}) },
  'host.newChat': { params: z.object({}), result: z.object({}) },
  /** Opens the Cockpit in an editor tab, for when the side bar is too narrow. */
  'host.popOut': { params: z.object({}), result: z.object({}) },
  'host.openExternal': { params: z.object({ url: z.string().min(1) }), result: z.object({}) },
  /** File names in the workspace matching what was typed after `#`. */
  'host.searchFiles': { params: z.object({ query: z.string(), cwd: z.string().optional() }), result: z.object({ paths: z.array(z.string()) }) },
  /** The folders a new chat can run in. */
  'host.folders': { params: z.object({}), result: z.object({ folders: z.array(z.object({ name: z.string(), path: z.string() })) }) },
  /** What the owner typed and sent in this project, oldest first, for a message box to go back through with Up and Down. Only what they typed: never what Relay sent for them. */
  'host.said.get': { params: z.object({}), result: z.object({ messages: z.array(z.string()) }) },
  'host.said.add': { params: z.object({ text: z.string().min(1) }), result: z.object({}) },
  /** The project's roadmap: its milestones and slices, with where each slice stands. */
  'host.plan.get': { params: z.object({}), result: planSchema },
  /** The Relay Viewer: a file to show, read and described. */
  'host.viewer.read': { params: z.object({ file: z.string().min(1), sessionId: z.string().optional() }), result: viewerFileSchema },
  /** The Viewer's bar: edit the source, show it in the file list, open a page in the browser, show what the chat changed. */
  'host.viewer.act': { params: z.object({ file: z.string().min(1), action: z.enum(['edit', 'open', 'reveal', 'browser', 'changes']), sessionId: z.string().optional(), line: z.number().optional() }), result: z.object({}) },
  /** What Relay noticed about itself that looks like a bug (kept on this machine only). */
  'host.health.get': { params: z.object({}), result: healthReportSchema },
  /** Looks now rather than at the next turn. */
  'host.health.look': { params: z.object({}), result: healthReportSchema },
  /** Copies a report to paste into an issue: ids, counts and times, nothing anyone wrote. */
  'host.health.copy': { params: z.object({}), result: z.object({}) },
  /** Puts what was found away until something is found again. */
  'host.health.clear': { params: z.object({}), result: z.object({}) },
  /** The project's own chat with the agent in charge (made when there is none yet): its id, and who it is with. */
  'host.project.chat': { params: z.object({}), result: z.object({ sessionId: z.string().nullable(), agent: z.string().nullable(), problem: z.string().nullable() }) },
  /** A button of one of Relay's notes in the project's chat was pressed: one of the note's own (by its id), or `not_now`. */
  'host.note.act': { params: z.object({ id: z.string().min(1), action: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Adding this project (docs/design/mockups/add-project.html): what Relay found and how far adding has got; null once it was added before this flow, or is done with. */
  'host.adding.get': { params: z.object({}), result: addingViewSchema.nullable() },
  /** The owner's part of adding it: what Relay found looks right or is changed (validated as the Run page's recipe is), the plan in or out, Add, Cancel, and the three buttons when its tests fail. */
  'host.adding.act': { params: z.object({ action: z.enum(ADDING_ACTIONS), start: z.string().max(500).optional(), stop: z.string().max(500).optional(), url: z.string().max(500).optional(), command: z.string().max(500).optional() }), result: z.object({ problem: z.string().nullable(), said: z.string().nullable() }) },
  /** What Relay checks when it starts working in a project, and what is left to set up. */
  'host.setup.get': { params: z.object({}), result: projectSetupSchema },
  /** Does one thing from the setup card (always the user's click); a problem says why it did not happen. */
  'host.setup.fix': { params: z.object({ id: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Puts the setup card away until something else is left to set up. */
  'host.setup.hide': { params: z.object({}), result: z.object({}) },
  /** Builds a slice from its plan as it is written: nothing is agreed first. */
  'host.plan.build': { params: z.object({ specPath: z.string().min(1) }), result: z.object({ problem: z.string().nullable(), waits: z.boolean().optional() }) },
  /** "Review plan" on a milestone: opens a chat with the agent in charge about the milestone and its slices' plans. Nothing is built. */
  'host.plan.reviewMilestone': { params: z.object({ id: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** "Review plan" on a slice: opens a chat with the agent in charge about its plan, to talk it through or change it. Nothing is built. */
  'host.plan.refine': { params: z.object({ specPath: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Ticks a slice off as done in its milestone's list, or back on. */
  /** Starts every slice of a milestone that is ready, up to the limit on builds at once. Says how many started and what was left. */
  'host.plan.buildReady': { params: z.object({ id: z.string().min(1) }), result: z.object({ problem: z.string().nullable(), said: z.string().nullable() }) },
  /** Adds a built and checked slice's work to the project (or tries again after it was stopped). */
  'host.plan.land': { params: z.object({ specPath: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Hands a slice whose work could not be added (a clash, or tests failing once combined) back to its chat to be fixed. */
  'host.plan.fixLanding': { params: z.object({ specPath: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Library › Git: what Relay did with git in this project, and what it left behind. */
  'host.git.get': { params: z.object({}), result: gitActivitySchema },
  /** What one commit of the project changed. */
  'host.git.commit': { params: z.object({ hash: z.string().regex(/^[0-9a-f]{7,40}$/) }), result: gitCommitDetailSchema },
  /** The shape of the project's branches: its latest commits with their parents. */
  'host.git.graph': { params: z.object({}), result: z.array(gitCommitSchema) },
  /** For each job under way, what adding its work would do to the user's uncommitted edits (a dry run). */
  'host.git.preview': { params: z.object({}), result: z.array(gitPreviewSchema) },
  /** One job's git, for its side panel. */
  'host.slice.changes': { params: z.object({ specPath: z.string().min(1) }), result: sliceChangesSchema.nullable() },
  'host.slice.notes': { params: z.object({ specPath: z.string().min(1), text: z.string().min(1) }), result: z.object({ problem: z.string().nullable(), sentTo: z.string().nullable() }) },
  'host.git.job': { params: z.object({ runId: z.string().min(1) }), result: gitJobSchema.nullable() },
  /** Opens a file as the job has it beside the user's own, to see where they overlap. */
  'host.git.showOverlap': { params: z.object({ worktreeId: z.string().min(1), path: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Drops a stash Relay made of the user's changes. */
  'host.git.drop': { params: z.object({ stash: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Opens a stash Relay made of the user's changes, as a patch beside the chat. */
  'host.git.compare': { params: z.object({ stash: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Removes a finished job's copy of the project; one still holding work is only thrown away once the user says so. */
  'host.git.removeCopy': { params: z.object({ worktreeId: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Home's "Run the product": the recipe, what can be run (main, or a milestone's work so far), and what is running. */
  'host.run.get': { params: z.object({}), result: productViewSchema },
  /** Starts the product from main or a milestone (the recipe's commands are allowed by the user once). */
  'host.run.start': { params: z.object({ target: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  'host.run.stop': { params: z.object({}), result: z.object({ problem: z.string().nullable() }) },
  /** Opens the running product in the browser. */
  'host.run.open': { params: z.object({}), result: z.object({}) },
  /** Shows what the last start or stop printed. */
  'host.run.log': { params: z.object({}), result: z.object({}) },
  /** What starting the product printed, as text, to show inside Relay. */
  'host.run.logText': { params: z.object({}), result: z.object({ log: z.string() }) },
  /**
   * A file to show inside Relay's own panel, not in a tab: where it is now, and the address the panel loads it
   * from. A web page has `page` instead: the address its sealed frame loads it from, live (see pageServer.ts).
   */
  'host.viewer.inRelay': {
    params: z.object({ path: z.string().min(1), cwd: z.string().optional(), sessionId: z.string().optional() }),
    result: z.object({ file: z.string(), src: z.string(), pdfWorker: z.string(), external: z.boolean(), /** For a web page: the address its sealed frame loads it from, live. */ page: z.string().optional() }),
  },
  /** Has Lead work out how the project is run, once, and write the recipe. */
  'host.run.setup': { params: z.object({}), result: z.object({ problem: z.string().nullable() }) },
  /** "Let Lead fix it, then start again" on a failed start: Lead is given what failed, in the project's chat. */
  'host.run.fix': { params: z.object({}), result: z.object({ problem: z.string().nullable() }) },
  /** Run › How it runs › Save: checked, then saved (`ProductRuns.saveRecipe`); refused with why, and which field. */
  'host.run.saveRecipe': { params: z.object({ recipe: runRecipeSchema }), result: z.object({ problem: z.string().nullable(), field: z.enum(['start', 'stop', 'url', 'backup', 'restore', 'refresh']).optional() }) },
  /** "Restart it with the new command": the one before is put back when it fails. */
  'host.run.restartNew': { params: z.object({}), result: z.object({ problem: z.string().nullable() }) },
  /** Product › Services: each service of the running product, with its state and port. */
  'host.run.services': { params: z.object({}), result: z.array(productServiceSchema) },
  /** A service's log, newest last (its last 300 lines). */
  'host.run.serviceLog': { params: z.object({ name: z.string().min(1) }), result: z.object({ log: z.string() }) },
  /** Restarts the whole product: stopped, then started again from the project. */
  'host.run.restart': { params: z.object({}), result: z.object({ problem: z.string().nullable() }) },
  /** Backs up the owner's data now. */
  'host.run.backup': { params: z.object({}), result: z.object({ problem: z.string().nullable() }) },
  /** Puts the owner's data back from a backup, after asking. */
  'host.run.restore': { params: z.object({ id: z.string().min(1) }), result: z.object({ problem: z.string().nullable(), cancelled: z.boolean().optional() }) },
  /** Restarts one service of the product. */
  'host.run.restartService': { params: z.object({ name: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Retry of a failed slice: its approved work is merged again, or it is built again. */
  /** What happened to a slice and when, oldest first (its timeline). */
  'host.plan.history': { params: z.object({ specPath: z.string().min(1) }), result: z.array(sliceEventSchema) },
  /** A slice's timeline: what happened to it, in order, grouped by its steps (`stepsOf`). */
  'host.slice.steps': { params: z.object({ specPath: z.string().min(1) }), result: sliceStepsSchema },
  /** A file's history: which slices and agents changed it, when and why, newest first. */
  'host.file.history': { params: z.object({ path: z.string().min(1) }), result: z.array(fileHistoryRowSchema) },
  /** The knowledge given to the agents that worked on a slice, each with its topic's title. */
  'host.plan.knowledge': { params: z.object({ specPath: z.string().min(1) }), result: z.array(sliceKnowledgeSchema) },
  /**
   * Relay's place in the window (it always opens filling it). `show`: a chat the
   * host was asked to show while the panel was not there to be told, given once.
   */
  'host.window.get': { params: z.object({}), result: z.object({ show: z.string().nullable(), /** A file an agent asked to show the owner, waiting for the window. */ showFile: z.object({ path: z.string(), sessionId: z.string() }).nullable().optional() }) },
  /** Fills the window with Relay (VS Code's "maximise the secondary side bar"), or puts it back beside the code. */
  'host.window.full': { params: z.object({ full: z.boolean() }), result: z.object({ problem: z.string().nullable() }) },
  /** The Relay app's theme (one of THEMES); null where Relay runs inside an editor, whose own theme decides. */
  'host.theme.get': { params: z.object({}), result: z.object({ theme: z.enum(THEMES).nullable() }) },
  'host.theme.set': { params: z.object({ theme: z.enum(THEMES) }), result: z.object({}) },
  /** The Relay app's own settings (Settings › General / Notifications): start at log-in, notifications, and per-event notification toggles. Null inside VS Code. */
  // (`newCore`: whether Relay's new core is on for THIS project, docs/plans/relay-core.md; the rest are the app's own)
  'host.app.get': { params: z.object({}), result: z.object({ startAtLogin: z.boolean(), notify: z.boolean(), notifyEvents: notificationEventPrefsSchema.optional(), newCore: z.boolean().optional() }).nullable() },
  'host.app.set': { params: z.object({ startAtLogin: z.boolean().optional(), notify: z.boolean().optional(), notifyEvents: partialNotificationEventPrefsSchema.optional(), newCore: z.boolean().optional() }), result: z.object({ problem: z.string().nullable().optional() }) },
  /** Global Settings › Model tiers: the Fast, Standard and Deep tiers (`relay.modelTiers.*`), the shipped pools and default efforts when not set; a pool saved as '' is empty. */
  'host.tiers.get': { params: z.object({}), result: modelTiersSchema },
  /** Saves any of the tiers' pools (in order; empty clears the tier) and efforts, checked as `project_setting_set` checks them; a problem writes nothing. */
  'host.tiers.set': { params: modelTiersChangeSchema, result: z.object({ problem: z.string().nullable().optional() }) },
  /** What removing this project from Relay would do (the drawer, B2): its folder, what is merged and unfinished, Relay's data for it and how big it is. Null inside VS Code. */
  'host.project.removal': {
    params: z.object({}),
    result: z
      .object({
        name: z.string(),
        folder: z.string(),
        branch: z.string(),
        kept: z.string(),
        milestones: z.number(),
        slices: z.number(),
        merged: z.number(),
        chats: z.number(),
        knowledge: z.number(),
        backups: z.number(),
        unfinished: z.array(z.object({ specPath: z.string(), where: z.string(), title: z.string(), kind: z.enum(['building', 'built', 'stopped']) })),
        sizes: z.object({ store: z.number(), records: z.number(), backups: z.number(), logs: z.number(), copies: z.number(), data: z.number(), total: z.number() }),
      })
      .nullable(),
  },
  /**
   * Takes this project out of the Relay app, as chosen in the drawer: its unfinished work kept for later, merged
   * first, or discarded; Relay's data for it kept or deleted (`name`: the project's name, typed to delete it). Its
   * folder is never touched. `said`: the line that says what was done; `problem`: why nothing was.
   */
  'host.project.remove': { params: z.object({ work: z.enum(['later', 'merge', 'discard']), data: z.enum(['keep', 'delete']), name: z.string().optional() }), result: z.object({ problem: z.string().nullable(), said: z.string().nullable() }) },
  /** Deletes a slice (its plan and its line in its milestone), or a milestone with its slices, after asking once. */
  'host.plan.deleteSlice': { params: z.object({ specPath: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  'host.plan.deleteMilestone': { params: z.object({ id: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  'host.plan.retry': { params: z.object({ specPath: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Tries again to merge a milestone that could not be merged. */
  'host.plan.stop': { params: z.object({ specPath: z.string().min(1), ask: z.boolean().optional() }), result: z.object({ problem: z.string().nullable(), cancelled: z.boolean().optional() }) },
  'host.plan.putBack': { params: z.object({ specPath: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  'host.plan.buildWhenReady': { params: z.object({ specPath: z.string().min(1) }), result: z.object({ problem: z.string().nullable(), queued: z.boolean() }) },
  'host.plan.unqueue': { params: z.object({ specPath: z.string().min(1) }), result: z.object({}) },
  /** The owner opened a done slice: its dot on Home clears (stage 5). */
  'host.plan.seen': { params: z.object({ specPath: z.string().min(1) }), result: z.object({}) },
  /** Request changes on a done slice: a new slice "Changes to <title>" that follows it, in its milestone, built at once (stage 5). */
  /** Revert a done slice: a new slice that takes its changes back out, built at once; with `restore`, the owner's data from before it is put back once it is in (stage 5). */
  'host.plan.revert': { params: z.object({ specPath: z.string().min(1), restore: z.boolean() }), result: z.object({ problem: z.string().nullable(), specPath: z.string().nullable() }) },
  'host.plan.changeDone': { params: z.object({ specPath: z.string().min(1), text: z.string().min(1) }), result: z.object({ problem: z.string().nullable(), specPath: z.string().nullable() }) },
  'host.plan.retryMilestone': { params: z.object({ id: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** "Commit first": asks for a commit message, commits the user's uncommitted changes with it, and the merge that waited carries on. */
  /** The owner's go on a milestone that is ready to release (or trying a failed release again); "Not yet"; and giving a failed release to Lead. */
  'host.release.go': { params: z.object({ id: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  'host.release.notYet': { params: z.object({ id: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  'host.release.fix': { params: z.object({ id: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Settings › Approvals: "Release by itself", "Open pull requests instead of merging", and how the project is released (in words and structured). */
  'host.release.settings': {
    params: z.object({}),
    result: z.object({
      byItself: z.boolean(),
      pullRequests: z.boolean(),
      recipe: z.string().nullable(),
      proved: z.string(),
      saved: releaseRecipeSchema.nullable().optional(),
      suggestion: releaseRecipeSchema.nullable().optional(),
    }),
  },
  /** Settles how the project is released: what Relay found ('releaseFound'), a tag that is pushed ('releaseTag'), a command the owner types ('releaseOther'), a local Docker registry ('releaseRegistry'), or not at all ('releaseNone'). Says what was saved and what its dry run proved. */
  'host.release.recipe': {
    params: z.object({
      action: z.enum(['releaseFound', 'releaseTag', 'releaseOther', 'releaseRegistry', 'releaseNone']),
      registry: z.string().min(1).optional(),
      image: z.string().min(1).optional(),
      dockerfile: z.string().min(1).optional(),
    }),
    result: z.object({ problem: z.string().nullable(), said: z.string().nullable() }),
  },
  /** Sets one of the two. Pull requests cannot be turned on while `gh` is missing or not signed in: the answer says why. */
  'host.release.set': { params: z.object({ byItself: z.boolean().optional(), pullRequests: z.boolean().optional() }), result: z.object({ problem: z.string().nullable() }) },
  /** "Fix it with Lead": hands a failed slice or milestone to the agent in charge, with what failed, the output and what was tried; tried again by itself after. */
  'host.plan.fixWithLead': { params: z.object({ milestoneId: z.string().optional(), specPath: z.string().optional() }), result: z.object({ problem: z.string().nullable() }) },
  /** Settings › Tests: the project's full test run against its budget (its last timed run), and whether effort follows the check's size. */
  'host.tests.get': {
    params: z.object({}),
    result: z.object({
      last: z.object({ id: z.string(), project: z.string(), command: z.string(), startedAt: z.number(), endedAt: z.number().nullable(), passed: z.number().nullable(), failed: z.number().nullable(), slowest: z.array(z.object({ name: z.string(), ms: z.number() })) }).nullable(),
      budgetMinutes: z.number(),
      command: z.string().nullable(),
      over: z.boolean(),
      effortFollowsSize: z.boolean(),
    }),
  },
  /** Changes the project's budget for its full test run (minutes), whether a check's effort follows its size, or its test command. */
  'host.tests.set': { params: z.object({ fullRunBudget: z.number().int().min(1).max(60).optional(), effortFollowsSize: z.boolean().optional(), command: z.string().max(500).optional() }), result: z.object({}) },
  /** The owner's answer to the one-time "Set up tests for this project": a Side Request that sets them up, or never asked again. */
  'host.plan.setUpTests': { params: z.object({ answer: z.enum(['add', 'not_now']) }), result: z.object({ problem: z.string().nullable() }) },
  // The new core's baseline, from the note that says nothing builds (the plan's `core.need`): run it again, or have it put right by a slice
  'host.plan.baseline': { params: z.object({ do: z.enum(['run', 'fix']) }), result: z.object({ problem: z.string().nullable() }) },
  /** "Let Lead re-plan the slice": its check and its builder could not settle it after two rounds; Lead rewrites its plan, and it is built again from it. */
  'host.plan.replanWithLead': { params: z.object({ specPath: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** The owner settles a failure that was theirs to settle (switch back to the branch, allow the tests); then it is tried again. */
  'host.plan.settleFailure': { params: z.object({ milestoneId: z.string().optional(), specPath: z.string().optional(), action: z.enum(['switch', 'allow']) }), result: z.object({ problem: z.string().nullable() }) },
  'host.plan.commitFirst': { params: z.object({}), result: z.object({ problem: z.string().nullable() }) },
  /** Asks the user for the command that runs the project's tests, and saves it in the project's .relay/rules.md. */
  'host.plan.setCheck': { params: z.object({}), result: z.object({ problem: z.string().nullable() }) },
  /** Puts away the Dashboard's line about a slice that was built and checked. */
  'host.plan.dismiss': { params: z.object({ specPath: z.string().min(1) }), result: z.object({}) },
  'host.plan.tick': { params: z.object({ specPath: z.string().min(1), checked: z.boolean() }), result: z.object({ problem: z.string().nullable() }) },
  /** Has a milestone broken into slices by the agent in charge. */
  'host.plan.milestone': { params: z.object({ id: z.string().min(1), title: z.string() }), result: z.object({ problem: z.string().nullable() }) },
  /** Starts a roadmap for a project that has none. */
  'host.plan.roadmap': { params: z.object({}), result: z.object({ problem: z.string().nullable() }) },
  'host.team.map': { params: z.object({ name: z.string().optional() }), result: z.object({}) },
  /** Opens a roadmap file, a spec or a job report from the project's .relay folder. */
  'host.plan.open': { params: z.object({ path: z.string().min(1) }), result: z.object({}) },
  /** A slice's spec, as text, to be read where it is agreed. */
  'host.plan.spec': { params: z.object({ path: z.string().min(1) }), result: z.object({ text: z.string().nullable() }) },
  /** The project's knowledge topics, with their health and how much use each gets. */
  'host.knowledge.get': { params: z.object({}), result: knowledgeMapSchema },
  /** Checks every topic's health again now. No model is used. */
  'host.knowledge.check': { params: z.object({}), result: z.object({}) },
  /** Starts a quick check or deep research of a topic now, whatever the limits on doing so automatically. */
  'host.knowledge.refresh': { params: z.object({ name: z.string().min(1), kind: z.enum(['quick', 'deep']) }), result: z.object({ problem: z.string().nullable() }) },
  /** Opens the settings for how knowledge is kept up to date. */
  'host.knowledge.settings': { params: z.object({}), result: z.object({}) },
  /** Opens a topic's page: what it is, when agents get it, how it is kept up, and its files. */
  'host.openTopic': { params: z.object({ name: z.string().min(1) }), result: z.object({}) },
  /** A topic's settings and files, for its page. */
  'host.knowledge.read': { params: z.object({ name: z.string().min(1) }), result: z.object({ problem: z.string().nullable(), topic: topicEditSchema.optional() }) },
  'host.knowledge.save': { params: z.object({ name: z.string().min(1), settings: topicEditSchema.shape.settings }), result: z.object({ problem: z.string().nullable() }) },
  /** Where the links in one of a topic's files go: the web, another file of the topic, a file of the project, or nowhere (it is missing). */
  'host.knowledge.links': { params: z.object({ name: z.string().min(1), rel: z.string().min(1), hrefs: z.array(z.string()).max(500) }), result: z.object({ links: z.array(topicLinkSchema) }) },
  /** Opens one of a topic's files in the editor, to be written like any other file. */
  'host.knowledge.openFile': { params: z.object({ name: z.string().min(1), rel: z.string().min(1) }), result: z.object({}) },
  /** Adds a file to a topic, after asking what it is about, and opens it. */
  'host.knowledge.addFile': { params: z.object({ name: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Deletes a topic, after asking. Its folder goes to the system's bin, so it can be got back. */
  'host.knowledge.remove': { params: z.object({ name: z.string().min(1) }), result: z.object({ removed: z.boolean() }) },
  /** Makes a new topic in this project, after asking its name. */
  /** Asks for a new topic's name and what it covers, and makes it. `name`: the topic made, or null when it was not. */
  'host.knowledge.create': { params: z.object({}), result: z.object({ name: z.string().nullable() }) },
  /** Gives a topic's essentials to every agent, or stops doing so. */
  'host.knowledge.everyone': { params: z.object({ name: z.string().min(1), on: z.boolean() }), result: z.object({}) },
  /** Opens a topic's front page in the editor. */
  'host.knowledge.open': { params: z.object({ name: z.string().min(1) }), result: z.object({}) },
  /** The AI tools that are set up, with their usage, models and who runs on them. */
  'host.subs.get': { params: z.object({}), result: z.array(subscriptionSchema) },
  /** Asks every AI tool again what models it offers. Costs none of their allowance. */
  'host.subs.readModels': { params: z.object({ name: z.string().optional() }), result: z.object({}) },
  /** Moves an AI tool to another version (the listed one when none is given; "latest" for always the newest). The version is tried first; the setting changes only if it starts. */
  'host.subs.update': { params: z.object({ name: z.string().min(1), version: z.string().optional() }), result: z.object({}) },
  /** Adds an AI tool: asks which (from the public list of tools, or a command of the user's own) in VS Code's own pickers. */
  'host.subs.add': { params: z.object({}), result: z.object({ problem: z.string().nullable() }) },
  /** Removes an AI tool, after asking. */
  'host.subs.remove': { params: z.object({ name: z.string().min(1) }), result: z.object({}) },
  /** Opens the setting that holds the AI tools' commands. */
  'host.subs.edit': { params: z.object({}), result: z.object({}) },
  /** Opens a terminal on the tool's own sign-in. */
  'host.subs.signIn': { params: z.object({ name: z.string().min(1) }), result: z.object({}) },
  /** The team: every agent, what it runs on, who it may give work to, where it comes from. */
  'host.team.get': { params: z.object({}), result: teamSchema },
  /** One global agent's file, for the editor. `problem` says why it cannot be edited. */
  'host.team.read': { params: z.object({ name: z.string().min(1), scope: z.enum(EDIT_SCOPES).optional() }), result: z.object({ problem: z.string().nullable(), edit: agentEditSchema.optional() }) },
  'host.team.save': { params: agentSaveSchema, result: z.object({ problem: z.string().nullable() }) },
  /** Removes a global agent that is not built in. */
  'host.team.remove': { params: z.object({ name: z.string().min(1), scope: z.enum(EDIT_SCOPES).optional() }), result: z.object({ problem: z.string().nullable() }) },
  /** Puts a built-in agent back to the file Relay ships. */
  'host.team.reset': { params: z.object({ name: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Opens the agent editor in a tab: an existing global agent, or a new one. */
  'host.openAgent': { params: z.object({ name: z.string().optional(), scope: z.enum(EDIT_SCOPES).optional() }), result: z.object({}) },
  /** Opens an agent's file itself in the editor. */
  'host.team.openFile': { params: z.object({ name: z.string().min(1), scope: z.enum(EDIT_SCOPES).optional() }), result: z.object({}) },
} as const;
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
