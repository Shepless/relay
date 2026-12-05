import { z } from 'zod';
import { DEFAULTS } from '../../shared/settings';
import { MILESTONE, SLICE, id, relay, tool, type Tool } from './toolBase';

/** Every setting `project_setting_set` takes: an agent's access (model and fallbacks only to be refused: an agent runs on its tier), the app's own, and every key of the settings' schema (`DEFAULTS`). */
const SETTINGS = ['access', 'model', 'fallbacks', 'pull_requests', 'release_by_itself', 'theme', 'startAtLogin', 'notify', ...(Object.keys(DEFAULTS) as (keyof typeof DEFAULTS)[])] as [string, ...string[]];

/** The tools for the running product, its recipes, settings, backups, releases and slices' stop, revert and move. */
export const PRODUCT_TOOLS: readonly Tool[] = [
  tool({
    name: 'product_run',
    audience: 'chat',
    description: 'The running product, as the Run button has it: see what is running (status), start it (from the project as it is merged, or one of the targets status lists), stop it, restart the whole of it, or read its log. refresh brings the running product up to date now, as Relay does by itself after a merge: the recipe\'s refresh rules (run_recipe_save, refresh), all of them, or those whose "when" matches the paths given; use it rather than running a project\'s reload script yourself. One runs at a time. Commands the user has not allowed Relay to run yet (the first time, and when they change) are put to them on a card in this chat; their click runs it. Tell the user when you start, stop or refresh it.',
    input: z.object({
      do: z.enum(['status', 'start', 'stop', 'restart', 'log', 'refresh']),
      target: z.string().min(1).optional().describe('For start: one of the targets that status lists. Left out: the user\'s own branch.'),
      paths: z.array(z.string().min(1)).optional().describe('For refresh: the changed paths, from the project folder ("backend/scripts/pose.py"); only the rules for them run. Left out: every rule.'),
    }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.product(who, args)),
  }),
  tool({
    name: 'product_services',
    audience: 'chat',
    description: 'The running product\'s services, as Product › Services has them (each container of a Docker Compose product, or the product itself as "app"): list them with their state and port, read one\'s log (newest last), or restart one. Read a stopped service\'s log to tell the user why it stopped; tell them when you restart one.',
    input: z.object({ do: z.enum(['list', 'log', 'restart']), name: z.string().min(1).optional().describe('For log and restart: the service, as list names it.') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.services(who, args)),
  }),
  tool({
    name: 'product_backup',
    audience: 'chat',
    description: 'The backups of the user\'s data, as Product › Your data has them: list them (each with its id, and what is backed up), or take one now. One is taken by itself before any work goes into the project. Only the user\'s own click restores one.',
    input: z.object({ do: z.enum(['list', 'now']) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.backups(who, args)),
  }),
  tool({
    name: 'run_recipe_save',
    audience: 'lead',
    description:
      'Change how the product runs (Relay\'s records, run.json; never in Settings and never in the project): its start and stop commands, its address, where its data is and how it is backed up and restored, and what is done to the running product after a merge (refresh). Give only what changes. Relay checks it before saving (for Docker Compose, `docker compose config` with the command\'s own -f and -p; otherwise that the files it names exist) and keeps the previous one. With prove: true, Relay stops the product and starts it with the new commands; if that fails, it puts the previous way back and starts that.',
    input: z.object({
      start: z.string().min(1).optional().describe('Starts the product and returns once it is up (for Docker: `docker compose up -d`).'),
      stop: z.string().min(1).optional().describe('Stops what start started.'),
      url: z.string().min(1).optional().describe('Where the running product is opened ("http://localhost:5175").'),
      content: z.array(z.string().min(1)).optional().describe('Where the product keeps its data, as paths inside the project.'),
      backup: z.string().min(1).optional().describe('A command that writes a backup of a database into $RELAY_BACKUP_DIR.'),
      restore: z.string().min(1).optional().describe('The command that puts it back from there.'),
      refresh: z
        .array(
          z.object({
            when: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).describe('The changed paths it is for, as globs from the project folder ("backend/scripts/*.py", "physics/**"), or "*" for any change.'),
            run: z.string().min(1).optional().describe('A command run in the project folder that reloads a part ("scripts/dev/reload-daemons.sh --rebuild").'),
            restart: z.union([z.array(z.string().min(1)).min(1), z.literal('all')]).optional().describe('Docker Compose services to restart (["physics"]), or "all": the product stopped and started again.'),
            what: z.string().min(1).optional().describe('What it does, in a few plain words for the user ("reloaded the Blender daemons").'),
          }),
        )
        .optional()
        .describe('What Relay does to the RUNNING product after a merge changes files, so it runs the new code: rules in order, each with "when" and one of "run" or "restart". Only for parts that load code once at start (daemons, workers, containers); [] when everything reloads by itself. Replaces the rules there were.'),
      prove: z.boolean().optional().describe('Stop the product and start it with the new commands, to prove them.'),
    }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.saveRunRecipe(who, args)),
  }),
  tool({
    name: 'build_recipe_save',
    audience: 'lead',
    description:
      'Change how the project is built and tested in Relay\'s copies of it (its recipe): the install commands, the test command ("none" when it has none), the git-ignored folders a copy is linked, the files it is given, the port settings it gets its own of, and its data files. Give only what changes. Relay runs the check that it can be built (the baseline) with it at once, and waits for it: if it passes the recipe is saved; if not, the previous one stays and you are told what failed. A `check-command:` the user set in the project\'s rules still names the test command.',
    input: z.object({
      install: z.array(z.string().min(1)).optional().describe('Commands run once in a fresh copy, in order, to install what it needs.'),
      test: z.string().min(1).optional().describe('The one command that runs its tests, from the top of a copy; "none" when it has no tests.'),
      link: z.array(z.string().min(1)).optional().describe('Git-ignored folders of the project a copy borrows by a link (installed packages, a .venv).'),
      copy: z.array(z.string().min(1)).optional().describe('Git-ignored files a copy is given (a .env).'),
      ports: z.array(z.object({ name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), port: z.number().int().min(1).max(65535) })).optional().describe('The settings that hold a port, each with the port it holds: a copy gets its own in their place.'),
      data: z.array(z.string().min(1)).optional().describe('Data files a copy is given a copy of, as paths inside the project.'),
    }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.saveBuildRecipe(who, args)),
  }),
  tool({
    name: 'slice_stop',
    audience: 'lead',
    description: 'Stop a slice that is being built, or take one out of the queue, as the Board\'s Stop does, only when the user asks for that or the slice should not be built at all. Its work so far is kept in its copy; building it again carries on from there, and anything its job asked the user is withdrawn. Never stop a slice to do its work yourself: you only read; a slice\'s work is done in its own copy by its builder, tested, checked and merged by Relay. When the user answers its question, the answer goes to its builder and the build carries on.',
    input: z.object({ slice: id(SLICE) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.stopSlice(who, args)),
  }),
  tool({
    name: 'slice_revert',
    audience: 'lead',
    description: 'Revert a merged slice, as its Revert button does: a new slice "Revert …" takes what it added back out, built, tested, checked and merged like any slice (the user\'s data is backed up before it goes in).',
    input: z.object({ slice: id(SLICE) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.revertSlice(who, args)),
  }),
  tool({
    name: 'project_setting_set',
    audience: 'lead',
    description:
      'Change one of Relay\'s settings, as the Settings pages do: any of them, by its key. For a global agent (applies across every project): access (read-only, auto or asks), with agent; an agent has no model or fallbacks of its own (it runs on its model tier: set its tier and effort with agent_save). This project\'s: plan.buildAtOnce, plan.tickWhenDone, release.byItself, merge.pullRequests (refused while pull requests cannot be opened), tests.fullRunBudget (minutes). The app\'s: theme (original, graphite, midnight, carbon), startAtLogin, notify, permissions (auto or ask), fallbacks.switchAtPercent, chats.doneAfterDays, health.watch, knowledge.checkSources, knowledge.deepWhenShareFlagged, knowledge.deepPerDay, knowledge.deepBelowUsagePercent, knowledge.quickRunsOn and knowledge.deepRunsOn ("Claude Code/opus", or "usual"), the global model tiers modelTiers.fast, modelTiers.standard and modelTiers.deep (each in order, "Claude Code/haiku, Antigravity/gemini-4-hydrogen", or "none" to empty the pool) and modelTiers.fastEffort, modelTiers.standardEffort and modelTiers.deepEffort (low, medium, high). On and off are "on" and "off". Each value is checked; secrets and sign-ins are never reached.',
    input: z.object({
      setting: z.enum(SETTINGS).describe('The setting, by its key.'),
      agent: z.string().min(1).optional().describe('For access: the agent, by name.'),
      value: z.string().min(1).describe('"on" or "off"; a number; one of its words; or a tier\'s pool, comma separated.'),
    }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.setSetting(who, args)),
  }),
  tool({
    name: 'backup_restore',
    audience: 'lead',
    description: 'Ask the user to restore their data from a backup (product_backup lists them, each with its id). It cannot be undone by you, so it is a card to the user: only their click on "Restore it" restores it, through Relay\'s own restore, which backs up the data as it is first. Returns at once: end your turn; the result arrives as a message.',
    input: z.object({ backup: id('The backup, by its id as product_backup lists it.') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.askRestore(who, args)),
  }),
  tool({
    name: 'release_go',
    audience: 'lead',
    description: 'Ask the user for the go on a milestone\'s prepared release, as a card: only their click on "Release it" releases it, through Relay\'s own release. Refused when no release is prepared for it. Returns at once: end your turn; the result arrives as a message.',
    input: z.object({ milestone: id(MILESTONE) }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.askRelease(who, args)),
  }),
  // ---- The rest of what the owner does in Relay (OWNER_ACTIONS in ownerActions.ts says which tool does which) ----
  tool({
    name: 'slice_move',
    audience: 'lead',
    description: 'Move a slice that was never built to another milestone (or "side-requests"), its plan as it is. A slice that has been built keeps its place: add a new one that follows it instead.',
    input: z.object({ slice: id(SLICE), to: id('The milestone to move it to, by its id.'), after: z.string().min(1).optional().describe('Put it just after this slice of that milestone (its file name), or "first".') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.moveSlice(who, args)),
  }),
];
