import { z } from 'zod';
import { projectSetupSchema } from '../projectSetup';
import { healthReportSchema } from '../health';
import { viewerFileSchema } from '../viewer';
import { planSchema } from '../plan';
import { gitActivitySchema, gitCommitDetailSchema, gitCommitSchema, gitJobSchema, gitPreviewSchema, sliceChangesSchema } from '../git';
import { ADDING_ACTIONS, addingViewSchema } from '../adding';

/** The first of the host's requests (spread back in order into `hostRequests`): opening things, chats, the roadmap's reads, setup and git. */
export const openRequests = {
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
  /** Starts every slice of a milestone that is ready, up to the limit on builds at once. Says how many started and what was left. */
  'host.plan.buildReady': { params: z.object({ id: z.string().min(1) }), result: z.object({ problem: z.string().nullable(), said: z.string().nullable() }) },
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
} as const;
