import { z } from 'zod';
import { NOTIFICATION_EVENT_KEYS, type NotificationEvent } from '../../notifications';
import { releaseRecipeSchema } from '../runtimeApi';
import { fileHistoryRowSchema, sliceEventSchema, sliceKnowledgeSchema, sliceStepsSchema } from '../slices';
import { productServiceSchema, productViewSchema, runRecipeSchema } from '../product';
import { modelTiersChangeSchema, modelTiersSchema } from '../modelTiers';

/** The Relay app's four dark themes (owner, 2026-11-26): Original first, as it is the default. Their colours are in webview/app/theme.css. */
export const THEMES = ['original', 'graphite', 'midnight', 'carbon'] as const;
export type Theme = (typeof THEMES)[number];

const notificationEventShape = Object.fromEntries(
  NOTIFICATION_EVENT_KEYS.map((key) => [key, z.boolean()]),
) as Record<NotificationEvent, z.ZodBoolean>;
export const notificationEventPrefsSchema = z.object(notificationEventShape);
export const partialNotificationEventPrefsSchema = notificationEventPrefsSchema.partial();

/** The second of the host's requests (spread back in order into `hostRequests`): running the product, the window and app settings, and the roadmap's actions. */
export const workRequests = {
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
  'host.app.get': { params: z.object({}), result: z.object({ startAtLogin: z.boolean(), notify: z.boolean(), notifyEvents: notificationEventPrefsSchema.optional() }).nullable() },
  'host.app.set': { params: z.object({ startAtLogin: z.boolean().optional(), notify: z.boolean().optional(), notifyEvents: partialNotificationEventPrefsSchema.optional() }), result: z.object({ problem: z.string().nullable().optional() }) },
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
} as const;
