import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { getAgentConfigs, variantName } from '../config/AgentConfig';
import { upkeepHost } from '../host/knowledgeUpkeep';
import { runnerKindOfCommand } from '../runtime/acp/dialects';
import { portOwner } from '../runtime/product/portOwner';
import { recordsRoot } from '../runtime/records';
import type { Tier } from '../runtime/review/risk';
import type { Runtime, RuntimeDeps } from '../runtime/Runtime';
import type { RuntimeLog } from '../runtime/store/StoreCore';
import { CHECK_KIND_WORD, loadWorkspaceRoadmap, readSliceSpec } from '../roadmap/Roadmap';
import { directLaunch } from '../config/directLaunch';
import { DEFAULTS, type ModelTier, type ModelTiersConfig, type readSettings } from '../shared/settings';
import { areasOf, everyoneAreas, projectAreas, rulesForAgents } from '../team/AgentKnowledge';
import { appendNote, createArea } from '../team/Knowledge';
import { fitKnowledge } from '../team/KnowledgeInjection';
import { resolveKnowledge } from '../team/KnowledgeResolver';
import { defaultTierOf, effortForStep, homeRoute, nextTierRoute, pickTierRoute, tierForStep, tierRoutes, untieredRoute, type TierAgent } from '../team/ModelTiers';
import type { RouteQuestion } from '../team/RoutePick';
import { relayDir } from '../utils/RelayHome';
import { workspaceFolders } from '../utils/Workspace';

import { LEAD_TOOLS_NOTE, projectRiskRules, readText, RELAY_TOOLS_NOTE, slicePlanOf } from './toolsNotes';

export { LEAD_TOOLS_NOTE, projectRiskRules, RELAY_TOOLS_NOTE, slicePlanOf } from './toolsNotes';

/** What the engine is given wherever it runs, besides what the shared code reads for itself (agents, knowledge, roadmap). */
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

/**
 * Everything the engine is given about agents, AI tools, knowledge, the roadmap and workflows, by the app
 * (src/app/engine). `runtime` is the engine these deps are for, asked for once it exists (routing reads its usage
 * and its chats).
 */
export function runtimeDeps(options: RuntimeDepsOptions, runtime: () => Runtime): RuntimeDeps {
  const { settings } = options;
  /** The tiers as set now; with every pool emptied by the owner, three empty pools at the tiers' own efforts (every step takes the last resort). */
  const tiersNow = (): ModelTiersConfig =>
    settings.modelTiers?.() ?? { fast: [], standard: [], deep: [], effort: { fast: DEFAULTS['modelTiers.fastEffort'], standard: DEFAULTS['modelTiers.standardEffort'], deep: DEFAULTS['modelTiers.deepEffort'] } };
  /** The AI tools that are set up (the `relay.agents` entries that are not agents). */
  const runnersOf = (configs: ReturnType<typeof getAgentConfigs>) => Object.entries(configs).filter(([, config]) => !config.definition).map(([name]) => name);
  /** An agent as far as its tier and effort go. */
  const tierAgentOf = (agentName: string, definition: { tier?: TierAgent['tier']; isDefault?: boolean; effort?: string }): TierAgent => ({ name: agentName, tier: definition.tier, isDefault: definition.isDefault, effort: definition.effort });
  /** The first model the agent's own tier names for an AI tool, or nothing (the tool's own choice). */
  const tierModelFor = (tiers: ModelTiersConfig, agent: TierAgent, runner: string) => tierRoutes(tiers, defaultTierOf(agent), [runner])[0]?.model;
  /**
   * Where a chat runs: the route it was given; one with none recorded runs on its agent's tier's home route, else the
   * first set-up tool. Only an old chat whose owner hand-picked a model (`chosen.model`, not 'default') stays on the
   * AI tool of its `runnerKind`, at the first model its agent's tier names for it. Nothing for an agent that is gone.
   */
  const launchRouteOf = (session: { agentName: string; runnerKind?: string; runner: Record<string, unknown> | null }): { runner: string; model?: string } | undefined => {
    const routed = session.runner?.route as { runner?: unknown; model?: unknown } | undefined;
    if (typeof routed?.runner === 'string') {
      return { runner: routed.runner, model: typeof routed.model === 'string' ? routed.model : undefined };
    }
    const configs = getAgentConfigs();
    const definition = configs[session.agentName]?.definition;
    if (!definition) {
      return undefined;
    }
    const runners = runnersOf(configs);
    const tiers = tiersNow();
    const agent = tierAgentOf(session.agentName, definition);
    const picked = (session.runner?.chosen as { model?: unknown } | undefined)?.model;
    const handPicked = typeof picked === 'string' && picked !== '' && picked !== 'default';
    const kept = handPicked && session.runnerKind ? runners.find((name) => runnerKindOfCommand(configs[name].command, configs[name].args ?? []) === session.runnerKind) : undefined;
    if (kept) {
      return { runner: kept, model: tierModelFor(tiers, agent, kept) };
    }
    const home = homeRoute(tiers, defaultTierOf(agent), runners);
    return home ? { runner: home.runner, model: home.model } : runners[0] ? { runner: runners[0] } : undefined;
  };
  /** The runner a chat is started on: its agent on the AI tool it runs on (`launchRouteOf`), through the agent's copy on that tool. */
  const configOf = (session: { agentName: string; runnerKind?: string; runner: Record<string, unknown> | null }) => {
    const configs = getAgentConfigs();
    const own = configs[session.agentName];
    const runner = own?.definition ? launchRouteOf(session)?.runner : undefined;
    return runner && own?.definition && runner !== own.runner ? (configs[variantName(session.agentName, runner)] ?? own) : own;
  };
  /** What the route pickers need to know about an agent: the AI tools set up, their usage, and the models the tiers name. */
  const routeQuestion = (agentName: string) => {
    const configs = getAgentConfigs();
    const definition = configs[agentName]?.definition;
    if (!definition || definition.variantOf) {
      return undefined;
    }
    const tiers = tiersNow();
    const runners = runnersOf(configs);
    const kindOf = (runner: string) => runnerKindOfCommand(configs[runner]?.command ?? '', configs[runner]?.args ?? []);
    const usage = runtime().usage.list();
    const named = [...tiers.fast, ...tiers.standard, ...tiers.deep];
    const question: Omit<RouteQuestion, 'agent'> & { agentName: string } = {
      agentName,
      runners,
      switchAtPercent: settings.switchAtPercent(),
      limitsOf: (runner) => usage.filter((row) => row.runnerKind === kindOf(runner)).map((row) => ({ label: row.label, usedPercent: row.usedPercent, resetsAt: row.resetsAt ?? undefined, status: row.status ?? undefined })),
      modelsOf: (runner) => named.flatMap((entry) => (entry.startsWith(`${runner}/`) && entry.slice(runner.length + 1).trim() ? [entry.slice(runner.length + 1).trim()] : [])),
    };
    const agent = tierAgentOf(agentName, definition);
    /** The tiers with the agent's own effort on its own tier (`effortForStep`), so every pick and its words say it. */
    const tiersFor = (tier: ModelTier): ModelTiersConfig => ({ ...tiers, effort: { ...tiers.effort, [tier]: effortForStep(tiers, agent, tier) } });
    return { question, kindOf, agent, tiers, tiersFor };
  };
  /** A chat's `canUse` as the tier pickers ask it: why a tool is skipped, or nothing when the chat can use it. */
  const unusableFor = (canUse: ((runner: string, runnerKind: string) => boolean) | undefined, kindOf: (runner: string) => string) =>
    canUse && ((runner: string) => (canUse(runner, kindOf(runner)) ? undefined : 'this chat cannot use it'));
  /** How the agent list says where an agent runs: "Deep tier · medium". */
  const runsOnOf = (name: string, definition: { tier?: TierAgent['tier']; isDefault?: boolean; effort?: string }) => {
    const agent = tierAgentOf(name, definition);
    const tier = defaultTierOf(agent);
    return `${tier[0].toUpperCase()}${tier.slice(1)} tier · ${effortForStep(tiersNow(), agent, tier)}`;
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
            runsOn: config.definition ? runsOnOf(name, config.definition) : undefined,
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
      },
      // How a slice's plan says it is built (`slicePlanOf`): asked by the pipeline that builds it
      slicePlan: slicePlanOf,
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
      // How a chat thinks and what it may do: its agent's effort, else its tier's (`effortForStep`), at the model it runs on
      settingsFor: (session) => {
        const definition = getAgentConfigs()[session.agentName]?.definition;
        if (!definition) {
          return undefined;
        }
        const agent = tierAgentOf(session.agentName, definition);
        // (the team's lead, the agent chats start with, plans and never edits the project: whatever its file says, it
        // only reads; a change is a slice that a builder makes (stage 2, docs/plans/relay-app.md B.1))
        return { model: launchRouteOf(session)?.model, effort: effortForStep(tiersNow(), agent, defaultTierOf(agent)), access: definition.isDefault ? 'read' : definition.access };
      },
      // Which AI tool and model a new chat starts on: THE rule is the step's tier (`tierForStep`), its pool and the
      // pools after it (`pickTierRoute`, quota first, another model family for a check), at `effortForStep`. The small
      // fixes after an approval ask only the Fast pool and otherwise carry on where the builder is. When no pool names
      // a set-up AI tool, the first set-up tool at its own model.
      routeFor: (agentName, need: { differFromSession?: string; secondOpinion?: boolean; tier?: Tier; round?: number; step?: 'build' | 'fix'; canUse?: (runner: string, runnerKind: string) => boolean }) => {
        const asked = routeQuestion(agentName);
        if (!asked) {
          return undefined;
        }
        const { question, kindOf, agent, tiersFor } = asked;
        const builder = need.differFromSession ? runtime().journal.getSession(need.differFromSession) : undefined;
        const builtOn = builder ? launchRouteOf(builder) : undefined;
        question.differFrom = builtOn;
        const chosen = tierForStep({ agent, review: need.tier, round: need.round, step: need.step });
        const tiers = tiersFor(chosen.tier);
        const spill = need.step !== 'fix';
        const unusable = unusableFor(need.canUse, kindOf);
        // (a second opinion first works out where the first reviewer runs, then keeps away from that family too)
        const first = need.secondOpinion ? pickTierRoute(question, tiers, chosen, { spill, unusable }) : undefined;
        const on = pickTierRoute({ ...question, avoid: first && { runner: first.runner, model: first.model } }, tiers, chosen, { spill, unusable });
        if (on) {
          return { ...on, runnerKind: kindOf(on.runner) };
        }
        if (!spill) {
          return undefined;
        }
        const last = untieredRoute(question, tiers, chosen, { unusable });
        return last && { ...last, runnerKind: kindOf(last.runner) };
      },
      // Where a chat carries on when a usage limit cut its reply off: the next route with room in the pools, from its
      // step's tier on (`nextTierRoute`); the small fixes after an approval keep to the pool they are on
      nextRouteFor: (session, tried, canUse) => {
        const asked = routeQuestion(session.agentName);
        const on = launchRouteOf(session);
        if (!asked || !on) {
          return undefined;
        }
        // (a model the owner picked in the chat is what it is on now)
        const picked = (session.runner?.chosen as { model?: string } | undefined)?.model;
        const current = picked ? { ...on, model: picked } : on;
        // (the pool the chat was started in is searched first: the need it was routed for is kept on it)
        const need = session.runner?.routeNeed as { tier?: Tier; round?: number; step?: 'build' | 'fix' } | undefined;
        const preferred = tierForStep({ agent: asked.agent, review: need?.tier, round: need?.round, step: need?.step }).tier;
        const next = nextTierRoute(asked.question, asked.tiersFor(preferred), preferred, current, tried, { spill: need?.step !== 'fix', unusable: unusableFor(canUse, asked.kindOf) });
        return next && { ...next, runnerKind: asked.kindOf(next.runner) };
      },
      // An AI tool the owner picked for a chat in its picker: where that runs, at the model named, else the first its
      // agent's tier names for that tool, on the agent's effort or its tier's
      routeTo: (session, runner, model) => {
        const configs = getAgentConfigs();
        const tool = configs[runner];
        if (!tool || tool.definition) {
          return undefined;
        }
        const definition = configs[session.agentName]?.definition;
        const tiers = tiersNow();
        const agent = definition && tierAgentOf(session.agentName, definition);
        const on = model ?? (agent ? tierModelFor(tiers, agent, runner) : undefined);
        const label = `${runner}${on ? ` · ${on}` : ''}`;
        return { runner, runnerKind: runnerKindOfCommand(tool.command, tool.args ?? []), model: on, effort: agent ? effortForStep(tiers, agent, defaultTierOf(agent)) : undefined, why: `You moved ${session.agentName} to ${label}.`, tag: `moved to ${label}` };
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
