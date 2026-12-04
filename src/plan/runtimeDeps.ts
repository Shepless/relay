import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getAgentConfigs, variantName } from '../config/AgentConfig';
import { listBuiltinAgentStatuses } from '../config/Builtins';
import { upkeepHost } from '../host/knowledgeUpkeep';
import { runnerKindOfCommand } from '../runtime/acp/dialects';
import { portOwner } from '../runtime/product/portOwner';
import { recordsRoot } from '../runtime/records';
import { effortFor, type Tier } from '../runtime/review/risk';
import type { Runtime, RuntimeDeps } from '../runtime/Runtime';
import type { RuntimeLog } from '../runtime/store/StoreCore';
import { CHECK_KIND_WORD, loadWorkspaceRoadmap, readSliceSpec } from '../roadmap/Roadmap';
import { agreeSpec } from '../roadmap/SpecAgree';
import { directLaunch } from '../config/directLaunch';
import { acceptanceItems, checkAcceptance, parseAcceptanceClaims } from '../roadmap/Verification';
import type { readSettings } from '../shared/settings';
import { parseAgentDefinition } from '../team/AgentDefinitions';
import { areaOwners, areasOf, everyoneAreas, projectAreas, rulesForAgents } from '../team/AgentKnowledge';
import { appendNote, createArea } from '../team/Knowledge';
import { fitKnowledge } from '../team/KnowledgeInjection';
import { resolveKnowledge } from '../team/KnowledgeResolver';
import { blockingLimit, isFastTierModel, limitsFor, modelProviderOf, routeOrder, words } from '../team/ModelRouting';
import { nextTierRoute, pickTierRoute, tierForStep, usesTiers } from '../team/ModelTiers';
import { nextRoute, pickRoute, type RouteQuestion } from '../team/RoutePick';
import { relayDir } from '../utils/RelayHome';
import { workspaceFolders } from '../utils/Workspace';

/**
 * Said once to every session: how work moves between agents now. Agent files written for the
 * earlier tools keep working because this says what replaced each of them.
 */
const RELAY_TOOLS_NOTE = `<relay-tools>
Relay's own tools never wait for another agent. A call returns at once; you end your turn; the result arrives later as a new message that starts your next turn. Never wait in a loop and never poll.
- A change to the project, asked for in a chat with the user: write it as a slice with slice_save, in the milestone it belongs to, or in Side Requests when none fits, then start it with slice_build. Relay builds, tests and reviews it, and the user sees it on their Roadmap and Board. However small the change, it is a slice: you never edit the project yourself.
- A slice, once started, is built by Relay itself: the Coder builds it and writes the tests that prove its checks, Relay runs the tests, and a check sized to the change looks at it. You do not start its build, tests or review; you are told when it is done or needs something. Relay runs the project check itself; do not run the full check yourself when it will.
- A mock-up to look at before a build: save_design; a written report: write_report. Both are kept in Relay's records for the project, not in the project, so they need no slice.
- Research, a diagnosis or a design question for another agent: run_create, then task_create, then worker_start. Its report arrives as a message. In a chat with the user, those helpers only look and answer; a change they find is needed becomes a slice.
- A task you were given: finish it the way the task says. A slice Relay gave you to build ends when your reply does; a check Relay gave you ends with one call of the verdict tool. Any other task is reported exactly once with report_done (a review also carries a verdict), even when you could not do it. A question for your coordinator: ask.
- Something lasting you learned about this project that the next agent should know: propose_note (or propose_knowledge for a subject no pack covers). It is added at once: nothing waits for anyone to accept it.
- A question for the user, or a decision only they can make: ask_user.
- What was said earlier in your own chat, when you no longer hold it (you may be started fresh in a long chat, with a hand-over note): chat_history reads it back, by words or the latest messages before the fresh start. Look it up rather than ask the user to repeat themselves.
- When you cannot continue until the user chooses (which design, which approach, go or no go), ask with ask_user and give the choices as its options, so they can answer with one click. Do not only ask in your reply. With several questions, call ask_user once for each before you end your turn: the user answers them together, and you get one message with every answer (one they skipped is said as skipped).
Relay keeps the project's roadmap, and you can work it from a chat with the user as they do from their screens (an agent given a task by another agent can read these, not change them):
- Read: roadmap_status for the whole roadmap; roadmap_item for one slice or milestone in full (its plan, where it stands and why, what failed, the folder its work is in). Read the item before you change or fix it.
- Add or change a milestone or a slice: milestone_save, slice_save. Delete one: milestone_remove, slice_remove (a card only the user's click acts on). The plan is kept by Relay: these are the only way to change it. They check what you give them and show on the user's Roadmap at once; its pages are written from what is saved, and a page changed by hand is written over. (When you are asked to plan a whole roadmap or a whole milestone, write it as that request says.)
- Where an item stands is worked out by Relay from what happened to it; you move it by doing something, not by naming a status. slice_build starts a build. try_again after you have fixed what stopped a failed slice or milestone. A slice is done when Relay merges it, and only then. slice_mark with not_done puts a slice that is being built back to Planned (its copy is removed; it waits to be built from its plan), with a reason the user can check.
- Nothing waits for the user before a merge: a slice that passes its tests and its check is merged by Relay, and the user looks at it once it is in. To change one that is merged, add a new slice that says which it follows. Never ask the user to agree a plan, approve a slice, merge or commit. Releasing is the last step, and the user's: when a milestone's last slice is merged Relay prepares its release and the user says go from their screen. Do not run a release yourself.
- The running product: product_run. The project's tests, on a slice's work, a milestone's combined work or the project as it is: tests_run. What git holds: git_status. Knowledge topics and how each stands: knowledge_status. What Relay noticed going wrong with itself: relay_health.
- Something for the user to look at (a mock-up, a page, a picture, a document): show_file shows it to them in Relay, as a line in your reply that opens it (it does not open by itself: say "I've shown you …"). Do it yourself the moment it is ready; never tell them to run a command or open a path, and never give them a command to run that you can run yourself.
- If you need an installed app (for example Chrome for screenshots), use it; Relay tells the owner beforehand.
When the user asks for something these tools do ("add a slice for X", "that one is fixed, try it again", "run it"), do it with the tool and say in a line what you did. Do not ask them to click a button you can press.
If your instructions mention handoff, handoff_parallel, handoff_wait, review_loop, review_loop_start, signoff_spec, spec_signoff_start, gate_create or submit_result, those are not yours to use: use the tools above. Nobody signs a plan off: one with its checks written is ready to build.
</relay-tools>`;

/**
 * Said only to the agent in charge (the team's default agent, Lead), the one offered these tools in a chat of its own
 * (`leads` in the engine's tool context): what it changes through Relay that no other agent can.
 */
export const LEAD_TOOLS_NOTE = `<relay-lead-tools>
As the agent in charge, you manage this Relay project fully: everything the user can do on Relay's screens, you can do with your tools. Each acts at once and Relay says in one line in the chat what changed; do it rather than asking the user to. By page:
- Run: how the product runs, run_recipe_save (Relay's records, never the project; checked, the previous one kept; prove: true restarts with it), including what is done to the running product after a merge so it runs the new code (refresh); how it is built and tested in copies, build_recipe_save.
- Roadmap and Board: slice_stop (only when the user asks or it should not be built at all; what its job asked the user is withdrawn with it), slice_revert, slice_move (a slice never built, to another milestone).
- Agents: agent_read, agent_save (make, change, rename; global across every project), agent_remove, agent_reset.
- Knowledge: topic_save (make or change a topic, the files it points at), topic_write (a topic's file), topic_merge, topic_split, topic_remove.
- Settings: project_setting_set (any setting, by its key), house_rules (with a one-line note), release_recipe_save, project_setup (what is left to set up, Relay's notes, allowances).
- Chats: chat_manage (the project's other chats, and their helpers); needs_dismiss (a problem or cut-off card in Needs you, never a question). Subscriptions: ai_tools. Git: git_tidy. The project: project_remove. One-off operational commands (data cleanup, Docker maintenance, repair scripts — never for code changes, which still go through slices): command_run.
- What cannot be undone, or is the user's own approval, is a card only their click acts on: backup_restore, release_go, failure_settle, project_remove, agent_remove, agent_reset, topic_remove, command_run, and chat_manage's and git_tidy's deletes. They return at once; what came of it arrives as a message.
If the user asks you to do anything in Relay, do it with your tools. If no tool does it, say exactly which and that it is missing; never tell the user to do it in a screen unless it is theirs alone: signing in to an AI tool or adding one, keys and tokens, their own answers to questions, adding a project, restarting Relay.
Never give the user a command to run, a file to edit, or a screen to click for something your tools can do: do it yourself and say in one line that you did. What must happen after a slice merges (restarting a running service, starting the product again) Relay does by itself with the recipe's refresh rules; when they are missing or wrong, set them with run_recipe_save, and restart the one service, or the product, with your tools.
Slices: keep each small and single-purpose (one page or one subsystem, at most about six files). Before saving one, look at the callers, consumers and tests of what it changes and put them in its lanes, or say in its plan which later slice wires them. Saving warns when its plan names files outside its lanes or its scope is too big: fix that before building it.
What you never do yourself:
- You only read, and only plan, explain and coordinate. A slice's work is done in its copy by its builder and goes in through Relay's pipeline: never stop a slice to do its work yourself, and never run a shell command directly that moves, deletes or writes files, in the project or outside it (for a one-off operational command the user asks for, use command_run so they can click "Run it"). Relay refuses direct write commands, and does not run you on an AI tool that could not be held to that. A command Relay refuses is Relay's rule, not the user saying no, and not an error: read the same thing with a plain read (cat, head, grep, ls, sed -n, a for loop of them) or your Relay tools, and carry on. Deleting a slice or a milestone is the user's own click on its card: "Keep" is their answer, not a block.
- A question the agent building a slice asks the user is that slice's one question. Do not ask it again: asking it again tells you it is already asked, shows its card in your chat, and the user's answer goes to that agent, whose build carries on.
How you reply to the user: short, because Relay's screens already say the rest. A slice you start shows as a card that opens its whole plan, and Relay adds links under your reply to what you touched.
- When you act (start, stop or queue a slice, change a plan, a recipe or a setting): one or two sentences, what you did and why it matters now. Never restate a slice's plan, checks, files or code. No headings, no bullet lists, no bold run-ins.
- When you answer a question: answer it directly, in the fewest words that are complete. A list only when the user asked for one or there are three or more truly separate items, and never more than five bullets.
- Never name file paths, SQL, function names or other identifiers unless the user asked about the code: they do not code by hand, so say what it means for the product.
- No closing summary of what was asked and what was done, unless the user's own rules ask for one.
</relay-lead-tools>`;

function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** What the engine is given wherever it runs, besides what the shared code reads for itself (agents, knowledge, roadmap). */
/**
 * How a slice's plan says it is built: its title, what it is for (its outcome), the paths it may change (its own,
 * else its roadmap line's), the reviewers Lead named in it, and what Relay wrote on it (`follows`, `reverts`,
 * `restore-data`). Read through the one reader of plans (`readSliceSpec`, `loadWorkspaceRoadmap`): from Relay's store
 * for a project whose plan was moved there, from its files for any other.
 */
export function slicePlanOf(root: string, specPath: string): ReturnType<NonNullable<RuntimeDeps['slicePlan']>> {
  const spec = readSliceSpec(root, specPath);
  if (typeof spec === 'string') {
    return undefined;
  }
  const listed = (() => {
    try {
      return loadWorkspaceRoadmap(root).milestones.flatMap((milestone) => milestone.slices).find((slice) => slice.specPath === specPath.replace(/\\/g, '/'));
    } catch {
      return undefined;
    }
  })();
  return { title: spec.title || listed?.title, ...(spec.outcome ? { outcome: spec.outcome } : {}), ...(spec.follows ? { follows: spec.follows } : {}), lanes: spec.lanes.length ? spec.lanes : (listed?.lanes ?? []), reviewers: spec.reviewers, ...(spec.reverts ? { reverts: spec.reverts } : {}), ...(spec.restoreData ? { restoreData: spec.restoreData } : {}) };
}

export interface RuntimeDepsOptions {
  storePath: string;
  log: RuntimeLog;
  version: string;
  /** Where Relay is installed: the extension's folder, or the app's. */
  installRoot: string;
  settings: ReturnType<typeof readSettings>;
  /** Overrides of what the settings say (the app holds back until it has taken a project over). */
  continueAfterRestart?: boolean;
  autoMerge?: () => boolean;
  /** Start no AI tool by itself until the owner sends a message (RELAY_NO_PROBE=1). */
  quiet?: boolean;
}

/** The project's risk rules from its knowledge packs (`require-review:` and `UIDesigner` owners), read once per call. */
export function projectRiskRules(): { reviewed: string[]; uiPaths: string[] } {
  const areas = projectAreas();
  const ui = new Set([...areaOwners(areas).entries()].filter(([, owners]) => owners.includes('UIDesigner')).map(([name]) => name));
  const isUiOnly = (reviewers: string[] | undefined) => !!reviewers?.length && reviewers.every((agent) => agent === 'UIDesigner');
  return {
    reviewed: areas.filter((area) => (area.requireReview ?? []).some((agent) => agent !== 'UIDesigner')).flatMap((area) => area.include),
    uiPaths: areas.filter((area) => ui.has(area.name) || isUiOnly(area.requireReview)).flatMap((area) => area.include),
  };
}

/**
 * Everything the engine is given about agents, AI tools, knowledge, the roadmap and workflows: the same in the
 * VS Code extension (src/host/runtimeHost.ts) and the app (src/app/engine). `runtime` is the engine these deps are
 * for, asked for once it exists (routing reads its usage and its chats).
 */
export function runtimeDeps(options: RuntimeDepsOptions, runtime: () => Runtime): RuntimeDeps {
  const { settings } = options;
  /** The runner a chat was started on: its agent's own, or the other AI tool it was routed to. */
  const configOf = (session: { agentName: string; runner: Record<string, unknown> | null }) => {
    const configs = getAgentConfigs();
    const routed = (session.runner?.route as { runner?: unknown } | undefined)?.runner;
    const own = configs[session.agentName];
    return typeof routed === 'string' && own?.definition && routed !== own.definition.agent ? (configs[variantName(session.agentName, routed)] ?? own) : own;
  };
  /**
   * Whether the owner chose an agent's model or effort themselves: a custom agent, or a built-in whose
   * `model` or `effort` differs from what Relay ships it with. Their choice wins over size-based scaling (D.7).
   */
  const shipped = new Map(
    listBuiltinAgentStatuses(options.installRoot).map((status) => {
      const parsed = parseAgentDefinition(status.shippedText, status.sharedFile);
      return [status.name, typeof parsed === 'string' ? undefined : { agent: parsed.agent, model: parsed.model, effort: parsed.effort, fallbacks: parsed.fallbacks }];
    }),
  );
  const ownModel = (agentName: string, model: string | undefined) => {
    const base = shipped.get(agentName);
    return !base || base.model !== model;
  };
  const ownEffort = (agentName: string, effort: string | undefined) => {
    const base = shipped.get(agentName);
    return !base || base.effort !== effort;
  };
  /**
   * Whether the owner pinned an agent to its own route, so it keeps it over the global model tiers (unless its file
   * names a `tier:` of its own): every agent of their own (not one Relay ships), and a built-in whose AI tool, model,
   * effort or fallbacks differ from what Relay ships it with.
   */
  const pinned = (agentName: string, definition: { agent: string; model?: string; effort?: string; fallbacks: string[] }) => {
    const base = shipped.get(agentName);
    if (!base) {
      return true;
    }
    const same = (a: string | undefined, b: string | undefined) => (a ?? '').toLowerCase() === (b ?? '').toLowerCase();
    return !same(base.agent, definition.agent) || !same(base.model, definition.model) || !same(base.effort, definition.effort) || !same(base.fallbacks.join('\n'), definition.fallbacks.join('\n'));
  };
  /** What the route picker needs to know about an agent: its options, the AI tools set up, and their usage. */
  const routeQuestion = (agentName: string) => {
    const configs = getAgentConfigs();
    const definition = configs[agentName]?.definition;
    if (!definition || definition.variantOf) {
      return undefined;
    }
    const runners = Object.entries(configs).filter(([, config]) => !config.definition).map(([name]) => name);
    const kindOf = (runner: string) => runnerKindOfCommand(configs[runner]?.command ?? '', configs[runner]?.args ?? []);
    const usage = runtime().usage.list();
    const question: RouteQuestion = {
      agent: definition,
      runners,
      switchAtPercent: settings.switchAtPercent(),
      limitsOf: (runner) => usage.filter((row) => row.runnerKind === kindOf(runner)).map((row) => ({ label: row.label, usedPercent: row.usedPercent, resetsAt: row.resetsAt ?? undefined, status: row.status ?? undefined })),
      modelsOf: (runner) =>
        Object.values(configs)
          .flatMap((config) => (config.definition && !config.definition.variantOf ? [config.definition.agent === runner ? config.definition.model : undefined, ...config.definition.fallbacks.map((entry) => (entry.startsWith(`${runner}/`) ? entry.slice(runner.length + 1) : config.definition?.agent === runner && !entry.includes('/') ? entry : undefined))] : []))
          .filter((model): model is string => !!model),
    };
    return { question, kindOf, definition };
  };
  return {
      storePath: options.storePath,
      log: options.log,
      quiet: options.quiet,
      clientInfo: { name: 'relay', version: options.version },
      agents: () =>
        Object.entries(getAgentConfigs())
          .filter(([, config]) => !config.definition?.variantOf)
          .map(([name, config]) => ({
            name,
            runnerKind: runnerKindOfCommand(config.command, config.args ?? []),
            description: config.definition?.description,
            icon: config.definition?.icon,
            plain: !config.definition,
            runsOn: config.definition ? [config.definition.agent, config.definition.model, config.definition.effort].filter(Boolean).join(' · ') : undefined,
            isDefault: config.definition?.isDefault,
            handoffs: config.definition?.handoffs,
            maxRounds: config.definition?.maxRounds,
          })),
      launchFor: (session) => {
        const config = configOf(session);
        // (an exact npx package npx already has is started straight from its own program, with node: `directLaunch`)
        return config && { ...directLaunch(config.command, config.args ?? []), env: config.env, shell: 'login', nativeSubagents: config.definition?.nativeSubagents ?? true };
      },
      // (the tool that start is on: read from the same config, so the two never disagree)
      launchKindFor: (session) => {
        const config = configOf(session);
        return config && runnerKindOfCommand(config.command, config.args ?? []);
      },
      chatsDoneAfterMs: () => settings.chatsDoneAfterMs(),
      worktreesHome: path.join(relayDir(), 'worktrees'),
      // (beside the project's store and log: ~/.relay/projects/<id>/backups, the id as the app names the project)
      backupsOf: (project) => path.join(relayDir(), 'projects', createHash('sha1').update(path.resolve(project)).digest('hex').slice(0, 12), 'backups'),
      portOwner,
      recordsHome: path.join(relayDir(), 'records'),
      // (each agent's own profile root, in its environment: the browsers it starts are ended with it)
      profilesHome: path.join(relayDir(), 'agent-profiles'),
      // (the Relay home this is: what it starts carries it, and at start it acts only on what it started itself)
      relayHome: relayDir(),
      // The agent tools: one small Node program per session, run by this same binary as plain Node
      mcpServer: { script: path.join(options.installRoot, 'dist', 'mcp', 'server.js'), command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } },
      // The packs that concern an agent: the ones every agent gets, then its own. Indexed in its
      // first turn; read in full with knowledge_get.
      knowledgeFor: (session) => {
        const all = projectAreas();
        const mine = new Set([...everyoneAreas(all), ...areasOf(getAgentConfigs()[session.agentName]?.definition, all).filter((area) => !area.everyone)].map((area) => area.name));
        // Every pack can be read by name; only the agent's own and the ones for everyone are listed in its first message
        return all.map((area) => {
          const text = area.files.map((file) => `## ${file.rel}\n\n${readText(file.path)}`).join('\n\n');
          return { name: area.name, summary: area.description ?? area.title, text, hash: createHash('sha256').update(text).digest('hex').slice(0, 16), concerns: mine.has(area.name) };
        });
      },
      // The knowledge a worker starts a task with: found from the task's words and the files it names
      // (a named pack, a path a pack covers, files that change together), each with its reason
      // A slice's acceptance items, and the ruling on what a verifier claims: met only with evidence
      // that exists in the job's folder and tests that passed. The spec is read from the project.
      acceptance: {
        items: ({ root, specPath }) => {
          const spec = readSliceSpec(root, specPath);
          return typeof spec === 'string' || !spec.acceptance.length ? undefined : { spec: spec.bodyHash, items: spec.acceptance.map((item, index) => ({ n: index + 1, text: item.text, id: item.id, ...(item.kind ? { proof: CHECK_KIND_WORD[item.kind].toLowerCase() } : {}) })) };
        },
        tasks: ({ root, specPath }) => {
          const spec = readSliceSpec(root, specPath);
          return typeof spec === 'string' ? [] : spec.tasks.map((task) => task.text);
        },
        rule: ({ root, folder, specPath, reply, checkPassed }) => {
          const spec = readSliceSpec(root, specPath);
          if (typeof spec === 'string') {
            return undefined;
          }
          const results = checkAcceptance({ items: acceptanceItems(spec), claims: parseAcceptanceClaims(reply), checkPassed, pathExists: (relative) => fs.existsSync(path.join(folder, relative)) });
          return { spec: spec.bodyHash, verifier: '', results };
        },
      },
      // How a slice's plan says it is built (`slicePlanOf`): asked by whatever builds it, the old loop and the new core's pipeline alike
      slicePlan: slicePlanOf,
      // Reviewers approved a spec: it is marked as agreed, unless it was edited after they read it
      specApproved: ({ root, specPath, specText }) => {
        const problem = agreeSpec(root, specPath, specText);
        if (problem) {
          options.log.warn('plan.signed_off_not_agreed', {});
        }
      },
      agreeSpec: ({ root, specPath }) => agreeSpec(root, specPath),
      // (no workflow files are read: the slice pipeline is the only workflow, docs/plans/relay-core.md decision 7)
      knowledgeUpkeep: upkeepHost,
      // A note or topic an agent gave (added at once), or one the user accepted after it could not be: a note is added to its topic's notes; a new topic gets its folder and front page
      // The projects open here: their `.relay/` is kept committed by Relay itself
      projects: () => workspaceFolders(),
      applyProposal: async (proposal) => {
        try {
          const root = workspaceFolders()[0];
          if (proposal.kind === 'note') {
            const area = projectAreas().find((candidate) => candidate.name === proposal.topic);
            if (!area) {
              return `The topic "${proposal.topic}" is no longer there.`;
            }
            appendNote(area, proposal.text, proposal.agent);
            return null;
          }
          if (!root) {
            return 'Open a project folder first: a knowledge topic is kept in the project.';
          }
          createArea(path.join(recordsRoot(root), 'knowledge'), proposal.title ?? 'New topic', proposal.text, 'project', root);
          return null;
        } catch (error) {
          return `It could not be written: ${error instanceof Error ? error.message : String(error)}`;
        }
      },
      knowledgeForTask: async ({ session, taskText, role }) => {
        const root = workspaceFolders()[0];
        const areas = projectAreas();
        if (!areas.length) {
          return [];
        }
        const resolution = await resolveKnowledge({ root, areas, taskText, receipts: [] });
        return fitKnowledge(resolution, areasOf(getAgentConfigs()[session.agentName]?.definition, areas), role);
      },
      // Explicit path rules only: a pack that names reviewers (`require-review:`) requires them for
      // changes under the paths it covers (`include:`). Never a loose match on a pack's text.
      requiredReviewersFor: (files) => {
        const required: { agent: string; reason: string }[] = [];
        for (const area of projectAreas()) {
          const hit = (area.requireReview ?? []).length ? files.find((file) => area.include.some((covered) => file === covered || file.startsWith(`${covered.replace(/\/+$/, '')}/`))) : undefined;
          for (const agent of hit ? (area.requireReview ?? []) : []) {
            if (!required.some((entry) => entry.agent === agent)) {
              required.push({ agent, reason: `pack "${area.name}" requires ${agent} for ${hit}` });
            }
          }
        }
        return required;
      },
      // The size of a check (D.4) reads the same path rules, and the paths of the topics the UI designer looks after
      riskRules: () => projectRiskRules(),
      // A window reload or close mid-job does not end the job: Relay carries on when the window is back
      // (always: the setting that turned it off was removed, 2026-11-27; tests may still turn it off)
      continueAfterRestart: options.continueAfterRestart ?? true,
      // Agents get on with the work: nothing asks "allow?" unless the user turns that on (relay.permissions)
      permissions: () => settings.permissions(),
      // Approved work of a slice is merged by the engine itself (the setting can turn this off)
      // (a slice that passed its tests and its check is merged, always: nothing waits for the owner before a merge)
      autoMerge: () => (options.autoMerge ? options.autoMerge() : true),
      // (the owner's two choices about how work leaves Relay, each a project's own: Settings › Approvals)
      releaseByItself: () => settings.releaseByItself(),
      pullRequestMode: () => settings.pullRequests(),
      fullRunBudget: () => settings.fullRunBudget(),
      // The project's roadmap as its files say it now: which milestone a slice belongs to, and when a milestone's slices are all done
      roadmapFor: (project) => {
        try {
          const { milestones } = loadWorkspaceRoadmap(project);
          return milestones.map((milestone) => ({ key: milestone.id, title: milestone.title, slices: milestone.slices.map((slice) => slice.specPath), ticked: milestone.slices.filter((slice) => slice.checked).map((slice) => slice.specPath), titles: Object.fromEntries(milestone.slices.map((slice) => [slice.specPath, slice.title])) }));
        } catch {
          return undefined;
        }
      },
      // Antigravity prints its usage for `<its command> -p /usage`
      runnerCommandFor: (kind) => Object.values(getAgentConfigs()).find((config) => runnerKindOfCommand(config.command, config.args ?? []) === kind)?.command,
      // (an AI tool by the name the owner set it up under: "Claude Code")
      toolNameFor: (kind) => Object.entries(getAgentConfigs()).find(([, config]) => !config.definition && runnerKindOfCommand(config.command, config.args ?? []) === kind)?.[0],
      // The agent file decides what a chat runs on, and whether its agent may only look
      settingsFor: (session) => {
        const definition = getAgentConfigs()[session.agentName]?.definition;
        // (the team's lead, the agent chats start with, plans and never edits the project: whatever its file says, it
        // only reads; a change is a slice that a builder makes (stage 2, docs/plans/relay-app.md B.1))
        return definition && { model: definition.model, effort: definition.effort, access: definition.isDefault ? 'read' : definition.access };
      },
      // Which AI tool and model a new chat starts on: the agent's own, unless its usage is running
      // out (then its fallbacks, in order), or it reviews work built on the same model family
      routeFor: (agentName, need: { differFromSession?: string; secondOpinion?: boolean; tier?: Tier; round?: number; step?: 'build' | 'fix' }) => {
        const asked = routeQuestion(agentName);
        if (!asked) {
          return undefined;
        }
        const { question, kindOf, definition } = asked;
        const builder = need.differFromSession ? runtime().journal.getSession(need.differFromSession) : undefined;
        const built = builder && configOf(builder)?.definition;
        const builtOn = builder?.runner?.route as { runner: string; model?: string } | undefined;
        question.differFrom = builtOn ? { runner: builtOn.runner, model: builtOn.model } : built ? { runner: built.agent, model: built.model } : undefined;
        // The global model tiers, when set and the agent is not pinned to its own: the step decides the tier, the
        // tier's pool where it runs (quota first, another model family for a check), at the tier's effort
        const tiers = settings.modelTiers?.();
        if (usesTiers(tiers, definition, pinned(agentName, definition))) {
          const { agent: _agent, ...rest } = question;
          const asking = { ...rest, agentName };
          const chosen = tierForStep({ agent: { name: agentName, tier: definition.tier, isDefault: definition.isDefault }, review: need.tier, round: need.round, step: need.step });
          const firstOnTier = need.secondOpinion ? pickTierRoute(asking, tiers, chosen) : undefined;
          const onTier = pickTierRoute({ ...asking, avoid: firstOnTier && { runner: firstOnTier.runner, model: firstOnTier.model } }, tiers, chosen);
          if (onTier) {
            return { ...onTier, runnerKind: kindOf(onTier.runner) };
          }
          // (an empty pool for this tier: the agent's own model and fallbacks, as before)
        }
        // (the small fixes after an approval move only onto the Fast pool: with no tiers, a pinned builder or an empty
        // pool, they carry on where the builder is)
        if (need.step === 'fix') {
          return undefined;
        }
        // (a second opinion first works out where the first reviewer runs, then keeps away from that family too)
        const first = need.secondOpinion ? (pickRoute(question) ?? { runner: definition.agent, model: definition.model }) : undefined;
        const pick = pickRoute({ ...question, avoid: first && { runner: first.runner, model: first.model } });
        const round = need.round ?? 1;
        // A check's effort follows its size and round (D.7):
        // - Round 2+ re-checks scale to fast low/medium effort (capped at any lower configured effort)
        // - Round 1 small checks scale only when neither model nor effort is user-chosen
        // - Round 1 risky checks scale to high only when effort is not user-chosen (and effortFor keeps low/medium intact)
        const sized = (() => {
          if (!settings.effortFollowsSize()) {
            return undefined;
          }
          if (round > 1) {
            return effortFor('review', need.tier, { round, effort: definition.effort });
          }
          if (need.tier === 'small') {
            return !ownModel(agentName, definition.model) && !ownEffort(agentName, definition.effort)
              ? effortFor('review', need.tier, { round, effort: definition.effort })
              : undefined;
          }
          if (need.tier === 'risky') {
            return !ownEffort(agentName, definition.effort)
              ? effortFor('review', need.tier, { round, effort: definition.effort })
              : undefined;
          }
          return undefined;
        })();
        if (sized?.fast) {
          const modelWords = ['opus', 'sonnet', 'haiku', 'fable', 'mythos', 'gemini', 'flash', 'pro', 'argon', 'neon', 'carbon', 'hydrogen', 'gpt', 'codex', 'mini'];
          const isAvailable = (route: { runner: string; model?: string }) => {
            const runnerWords = new Set([...modelWords, ...question.modelsOf(route.runner).flatMap(words)]);
            return !blockingLimit(limitsFor(question.limitsOf(route.runner), runnerWords, new Set(words(route.model ?? ''))), question.switchAtPercent);
          };
          // The agent's own fast option first, else an available fast model on a configured AI tool
          const candidates = [
            ...routeOrder(definition, question.runners).filter((route) => question.runners.includes(route.runner) && isFastTierModel(route.model)),
            ...(question.runners.includes(definition.agent) ? question.modelsOf(definition.agent).filter((model) => isFastTierModel(model)).map((model) => ({ runner: definition.agent, model })) : []),
            ...question.runners.flatMap((runner) => question.modelsOf(runner).filter((model) => isFastTierModel(model)).map((model) => ({ runner, model }))),
          ];
          const avoidProvider = first ? modelProviderOf(first) : undefined;
          const fast = (avoidProvider ? candidates.find((route) => isAvailable(route) && modelProviderOf(route) !== avoidProvider) : undefined) ?? candidates.find(isAvailable);
          const fallbackRunner = question.runners.includes(definition.agent) ? definition.agent : (question.runners[0] ?? definition.agent);
          const on = fast || pick || { runner: fallbackRunner, model: fallbackRunner === definition.agent ? definition.model : undefined };
          const effort = sized.effort ?? 'low';
          const label = [on.runner, on.model].filter(Boolean).join(' · ');
          if (round > 1) {
            return { runner: on.runner, runnerKind: kindOf(on.runner), model: on.model, effort, why: `Verifying prior findings (round ${round}): ${definition.name} runs on ${label} at ${effort} effort.`, tag: `round ${round} re-check` };
          }
          return { runner: on.runner, runnerKind: kindOf(on.runner), model: on.model, effort, why: `A quick evidence check: ${definition.name} runs on ${label} at ${effort} effort.`, tag: 'quick evidence check' };
        }
        if (sized?.effort) {
          const fallbackRunner = question.runners.includes(definition.agent) ? definition.agent : (question.runners[0] ?? definition.agent);
          const on = pick ?? { runner: fallbackRunner, model: fallbackRunner === definition.agent ? definition.model : undefined, why: '', tag: '' };
          return { ...on, runnerKind: kindOf(on.runner), effort: sized.effort, why: `${on.why ? `${on.why} ` : ''}A risky change is checked at high effort.`, tag: on.tag || 'a risky change, at high effort' };
        }
        return pick && { ...pick, runnerKind: kindOf(pick.runner) };
      },
      // Where a chat carries on when a usage limit cut its reply off: the agent's next option with room
      // (the agent's fallback list, in its order: `nextRoute`)
      nextRouteFor: (session, tried) => {
        const asked = routeQuestion(session.agentName);
        if (!asked) {
          return undefined;
        }
        const on = session.runner?.route as { runner: string; model?: string } | undefined;
        // (a model the owner picked in the chat is what it is on now)
        const chosen = (session.runner?.chosen as { model?: string } | undefined)?.model;
        const current = on ? { runner: on.runner, model: on.model } : { runner: asked.definition.agent, model: asked.definition.model };
        // (a chat on a tier's pool carries on in that pool; one on a route no pool holds, on the agent's own fallbacks)
        const tiers = settings.modelTiers?.();
        if (usesTiers(tiers, asked.definition, pinned(session.agentName, asked.definition))) {
          const { agent: _agent, ...rest } = asked.question;
          // (the pool the chat was started in is searched first: the need it was routed for is kept on it)
          const need = session.runner?.routeNeed as { tier?: Tier; round?: number; step?: 'build' | 'fix' } | undefined;
          const preferred = tierForStep({ agent: { name: session.agentName, tier: asked.definition.tier, isDefault: asked.definition.isDefault }, review: need?.tier, round: need?.round, step: need?.step }).tier;
          const onTier = nextTierRoute({ ...rest, agentName: session.agentName }, tiers, preferred, chosen ? { ...current, model: chosen } : current, tried);
          if (onTier) {
            return { ...onTier, runnerKind: asked.kindOf(onTier.runner) };
          }
        }
        const next = nextRoute(asked.question, chosen ? { ...current, model: chosen } : current, tried);
        return next && { ...next, runnerKind: asked.kindOf(next.runner) };
      },
      // An AI tool the owner picked for a chat in its picker: where that runs, on the agent's own effort when it is its own tool
      routeTo: (session, runner, model) => {
        const configs = getAgentConfigs();
        const tool = configs[runner];
        if (!tool || tool.definition) {
          return undefined;
        }
        const definition = configs[session.agentName]?.definition;
        const label = `${runner}${model ? ` · ${model}` : ''}`;
        return { runner, runnerKind: runnerKindOfCommand(tool.command, tool.args ?? []), model, effort: definition && definition.agent === runner ? definition.effort : undefined, why: `You moved ${session.agentName} to ${label}.`, tag: `moved to ${label}` };
      },
      // Told once, ahead of the session's first turn: the rules, then the agent's own instructions
      preambleFor: (session) => {
        const definition = getAgentConfigs()[session.agentName]?.definition;
        const rules = rulesForAgents();
        const parts = [
          rules ? `<house-rules>\n${rules}\n</house-rules>` : '',
          definition?.instructions ? `<agent-instructions name="${definition.name}">\n${definition.instructions}\n</agent-instructions>` : '',
          RELAY_TOOLS_NOTE,
          definition?.isDefault ? LEAD_TOOLS_NOTE : '',
        ].filter(Boolean);
        return parts.length ? parts.join('\n\n') : undefined;
      },
    };
}
