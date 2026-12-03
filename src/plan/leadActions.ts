import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { makeBranch } from '../host/projectSetup';
import { withCheckCommand } from '../runtime/checks/projectCheck';
import type { RelayActions, Said, Who } from '../runtime/orchestration/relayActions';
import { dryRunSaid, validateRegistryRecipe } from '../runtime/release/recipe';
import { recordsRoot } from '../runtime/records';
import { loadWorkspaceRoadmap } from '../roadmap/Roadmap';
import type { Runtime } from '../runtime/Runtime';
import type { AgentEdit, AgentSave, EditScope, Team, TeamAgent } from '../shared/contracts/team';
import { MAIN_TARGET } from '../shared/contracts/product';
import type { Subscription } from '../shared/contracts/subscriptions';
import type { HostRequestName } from '../shared/contracts/webviewProtocol';
import { CHANGED_NOTICE, changeSaid, type AgentWhere, type RelayChange } from '../shared/relayChanged';
import { chatTitle } from '../shared/title';
import { areaSlug, createArea, refreshContents, type KnowledgeArea } from '../team/Knowledge';
import { projectAreas } from '../team/AgentKnowledge';
import { relayDir } from '../utils/RelayHome';
import { rulesTemplate } from '../team/HouseRules';
import { topicSettings, type TopicSettings } from '../team/TopicEdit';
import type { createPlan } from './PlanService';

/**
 * What the agent in charge (Lead) is given of Relay's screens to manage the project it runs in (docs/how-relay-works.md,
 * "Lead manages the project"): the Agents page, the Knowledge page, the house rules, the AI tools, Relay's set-up
 * notes, and the window's own handlers for the rest. Each is the same path the owner's button takes. What the app
 * gives (src/app/engine/main.ts) and what a test gives are the same parts.
 */
export interface LeadParts {
  /** The Agents page (`teamHost`): the team as it shows it, and its edits. Every edit tells the page at once. */
  team?: {
    read(name: string, scope: 'project_change' | EditScope): { problem: string } | { problem: null; edit: AgentEdit };
    save(save: AgentSave): { problem: string | null };
    get?(): Team;
    remove?(name: string, scope: EditScope): { problem: string | null };
    reset?(name: string): { problem: string | null };
  };
  /** The Knowledge page (`knowledgeHost`): this project's topics, made, saved and removed as the page does. */
  topics?: {
    list(): KnowledgeArea[];
    create(title: string, description: string): { name: string } | { problem: string };
    save(name: string, settings: TopicSettings): { problem: string | null };
    /** Removed without asking again: the owner's click on Lead's card was the asking. Its folder goes to the bin. */
    remove(name: string): Promise<{ problem: string | null }>;
    /** Tells the page its topics changed (a file written, moved). */
    changed?(): void;
  };
  /** The house rules' files: this project's, and every project's (`rulesFiles`). */
  rulesFile?(scope: 'project' | 'app'): string | undefined;
  /** Called when house rules or the test command change, to clear setup caches and notify screens. */
  setupChanged?(): void;
  /** The Subscriptions page (`subscriptionsHost`): the AI tools that are set up. */
  subs?: {
    list(): Subscription[];
    update(name: string, version?: string): Promise<void>;
    readModels(name?: string): Promise<void>;
    /** Removed without asking again (the owner's click on Lead's card was the asking). */
    remove(name: string): Promise<void>;
  };
  /** The window's own handler for a request, answered as the window's button is: for what has no part of its own here. */
  host?(name: HostRequestName, params: Record<string, unknown>): Promise<unknown>;
}

/** What Lead may never remove: Relay runs the project with them (Lead leads, Coder builds every slice, Reviewer checks it). */
export const KEPT_AGENTS = ['Lead', 'Coder', 'Reviewer'];

/** A card's steps: what the owner's click does, each through the path its button takes. Kept on the card, so a restart loses nothing. */
type Step =
  | { do: 'agent_remove'; name: string; scope: EditScope }
  | { do: 'agent_reset'; name: string }
  | { do: 'topic_remove'; name: string }
  | { do: 'chat_delete'; sessionId: string }
  | { do: 'chat_undo'; sessionId: string; path: string }
  | { do: 'tool_remove'; name: string }
  | { do: 'stash_drop'; stash: string }
  | { do: 'copy_discard'; worktreeId: string }
  | { do: 'commit'; message: string }
  | { do: 'settle'; specPath?: string; milestoneId?: string; action: 'switch' | 'allow' }
  | { do: 'project_remove'; work: 'later' | 'merge' | 'discard'; data: 'keep' | 'delete'; name: string }
  | { do: 'slice_delete'; specPath: string }
  | { do: 'milestone_delete'; id: string }
  /** The run recipe's commands allowed as the card showed them; then, when given, the product started, stopped or restarted. */
  | { do: 'run'; start: string; stop: string; then?: 'start' | 'stop' | 'restart'; target?: string }
  /** A one-off operational shell command the owner clicked "Run it" on. */
  | { do: 'command'; command: string; cwd?: string };
/**
 * A card an agent put up for what only the owner's click does (`what`: "remove the agents A and B from tiktok"; `did`:
 * what is true once it is done; `next`: what the agent is told to do then, when there is more). The ONE way an agent's
 * action is put to the owner: never the app's dialog, which a missing window would lose. It waits in the chat and in
 * Needs you until the owner clicks, through a reload or a restart.
 */
export interface OwnerCard {
  act: 'card';
  steps: Step[];
  what: string;
  did: string;
  yes: string;
  no: string;
  next?: string;
}
/** Puts an owner's-click card up in the agent's chat and says, in one line, that it waits for the owner's click. */
export type PutCard = (who: Who, made: Omit<OwnerCard, 'act'>, title: string) => Said;
/** What an agent is told when its card is up: it waits for the owner's click, never "the user did not confirm". */
export const cardWaits = (yes: string) => `Waiting for the owner's click on the card in this chat: only "${yes}" does it, and nothing is done yet. End your turn: what came of it arrives as a message.`;

const said = (text: string): Said => ({ problem: null, said: text });
const refused = (problem: string): Said => ({ problem });
const names = (list: string[]) => list.join(', ');
const AGENT_FIELDS: Record<string, string> = { instructions: 'instructions', description: 'description', icon: 'icon', runs_on: 'AI tool', model: 'model', effort: 'effort', access: 'access', fallbacks: 'fallbacks', handoffs: 'hand-offs', knowledge: 'knowledge', max_rounds: 'tries', default: 'default', native_subagents: 'own helpers' };
const AGENT_KEYS: Record<string, string> = { description: 'description', icon: 'icon', runs_on: 'agent', model: 'model', effort: 'effort', access: 'access', fallbacks: 'fallbacks', handoffs: 'handoffs', knowledge: 'knowledge', max_rounds: 'max-rounds', default: 'default', native_subagents: 'native-subagents' };
const SCOPE_OF: Record<AgentWhere, EditScope> = { project: 'project', app: 'shared', project_change: 'project_change' };
const TOPIC_FIELDS: Record<string, string> = { title: 'its name', description: 'what it covers', covers: 'the files it points at', everyone: 'who gets it', review_every: 'how often it is confirmed', min_effort: 'the least effort', reviewers: 'who must review' };

/** A fallback list is checked as `project_setting_set` checks one: each an AI tool this computer has set up, and a model. */
export function fallbacksProblem(entries: string[], runners: string[] | undefined): string | null {
  const wrong = entries.find((entry) => !/^([\w .-]+\/)?[\w.:[\]-]{1,80}$/.test(entry) || (entry.includes('/') && runners && !runners.includes(entry.slice(0, entry.indexOf('/')).trim())));
  return !entries.length || wrong ? `${wrong ? `"${wrong}" is not` : 'that is not'} an AI tool and a model this computer has set up, as "Antigravity/gemini-4-argon"${runners ? ` (set up: ${runners.join(', ')})` : ''}` : null;
}

export type LeadActions = Pick<
  RelayActions,
  'agents' | 'saveAgent' | 'removeAgents' | 'resetAgent' | 'saveTopic' | 'writeTopicFile' | 'mergeTopics' | 'splitTopic' | 'removeTopics' | 'rules' | 'releaseRecipe' | 'chats' | 'dismissNeed' | 'aiTools' | 'setup' | 'gitTidy' | 'settleFailure' | 'removeProject' | 'moveSlice' | 'removeSlice' | 'removeMilestone' | 'runCommand'
>;

/**
 * Lead's tools for what the owner does on the Agents and Knowledge pages, in the house rules, on Subscriptions, in
 * other chats, in Relay's set-up notes, on the Git page and in the project menu. Each acts as the button does and says
 * ONE line in the chat (`changeSaid`); what cannot be undone is a card (`OwnerCard`), and only the owner's click on it
 * acts. `tell` keeps the line with the reply under way.
 */
export function leadActions(runtime: Runtime, plan: ReturnType<typeof createPlan>, rootOf: () => string | undefined, parts: LeadParts | undefined, tell: (sessionId: string, change: RelayChange) => string, runners: () => string[] | undefined): LeadActions & { card: PutCard } {
  const project = () => nodePath.basename(rootOf() ?? '') || 'the project';
  const request = async (name: Parameters<Runtime['request']>[0], params: unknown): Promise<string | null> => {
    const answer = await runtime.request(name, params);
    if (!answer.ok) {
      return answer.error.issues[0] || 'it could not be done';
    }
    const value = answer.value as { problem?: unknown } | null;
    return value && typeof value === 'object' && typeof value.problem === 'string' ? value.problem : null;
  };

  // ---- Cards: what only the owner's click does -------------------------------------------------------------
  const card: PutCard = (who, made, title) => {
    const go: OwnerCard = { act: 'card', ...made };
    const asked = runtime.sessions.askUser(who.sessionId, { title, options: [{ id: 'yes', label: made.yes }, { id: 'no', label: made.no }], context: { ownerGo: go } });
    if (!asked.ok) {
      return refused(asked.detail ?? 'the question could not be put to the user');
    }
    tell(who.sessionId, { kind: 'asked', what: made.what });
    return said(cardWaits(made.yes));
  };
  const doStep = async (step: Step): Promise<string | { problem: string | null; output?: string } | null> => {
    const root = rootOf();
    switch (step.do) {
      case 'agent_remove':
        return parts?.team?.remove?.(step.name, step.scope).problem ?? (parts?.team?.remove ? null : 'agents cannot be removed here');
      case 'agent_reset':
        return parts?.team?.reset?.(step.name).problem ?? (parts?.team?.reset ? null : 'agents cannot be reset here');
      case 'topic_remove':
        return parts?.topics ? (await parts.topics.remove(step.name)).problem : 'topics cannot be removed here';
      case 'chat_delete':
        return request('session.delete', { sessionId: step.sessionId });
      case 'chat_undo':
        return request('session.undo', { sessionId: step.sessionId, path: step.path });
      case 'tool_remove':
        return parts?.subs ? (await parts.subs.remove(step.name), null) : 'AI tools cannot be removed here';
      case 'stash_drop':
        return root ? request('git.drop', { cwd: root, stash: step.stash }) : 'no project folder is open';
      case 'copy_discard':
        return request('worktree.remove', { worktreeId: step.worktreeId, discard: true });
      case 'commit':
        return root ? request('project.commitFirst', { project: root, message: step.message }) : 'no project folder is open';
      case 'settle':
        return plan.settleFailure({ specPath: step.specPath, milestoneId: step.milestoneId, action: step.action });
      case 'project_remove': {
        const done = parts?.host ? ((await parts.host('host.project.remove', { work: step.work, data: step.data, name: step.name })) as { problem: string | null } | undefined) : undefined;
        return done ? done.problem : 'the project cannot be removed from here';
      }
      // (asked at the click again: it may have gone, or begun to be worked on, since the card was put up)
      case 'slice_delete':
        return plan.deleteSlice(step.specPath, true);
      case 'milestone_delete':
        return plan.deleteMilestone(step.id, true);
      case 'run': {
        plan.allowCommands({ start: step.start, stop: step.stop });
        if (!step.then) {
          return null;
        }
        // (through the Run page's own paths, as an agent: what changed since the card is said, never asked in a dialog)
        const problem = step.then === 'start' ? await plan.runStart(step.target ?? MAIN_TARGET, true) : step.then === 'stop' ? await plan.runStop(true) : await plan.runRestart(true);
        const now = problem || step.then === 'stop' ? undefined : (await plan.runGet()).run;
        return problem ?? (now?.state === 'failed' ? `it could not be started: ${now.reason ?? 'no reason was given'}` : null);
      }
      case 'command': {
        const cwd = step.cwd ? nodePath.resolve(root ?? process.cwd(), step.cwd) : root;
        if (!cwd || !fs.existsSync(cwd)) {
          return { problem: `the folder ${step.cwd ?? '(none)'} does not exist` };
        }
        const ran = await runtime.commands.run({ cwd, command: step.command, timeoutMs: 120_000, tailChars: 4000 });
        const tail = ran.tail.trim();
        if (ran.timedOut) {
          return { problem: 'the command timed out after 2 minutes', output: tail };
        }
        if (ran.code !== 0) {
          return { problem: `the command exited with code ${ran.code ?? 'none'}`, output: tail };
        }
        return { problem: null, output: tail };
      }
    }
  };
  runtime.sessions.onRuntimeAnswer((sessionId, question, answer) => {
    const go = question.payload.ownerGo as OwnerCard | undefined;
    if (go?.act !== 'card' || !('optionId' in answer)) {
      return;
    }
    void (async () => {
      if (answer.optionId !== 'yes') {
        tell(sessionId, { kind: 'card_kept', what: go.what });
        runtime.orchestrator.tellChat(sessionId, `The user chose "${go.no}": nothing was done. Do not ask again unless they tell you to.`);
        return;
      }
      const cmdStep = go.steps.find((step): step is Extract<Step, { do: 'command' }> => step.do === 'command');
      const runStep = go.steps.find((step): step is Extract<Step, { do: 'run' }> => step.do === 'run' && !!step.then);
      if (cmdStep) {
        runtime.journal.upsertItem({ sessionId, turnId: runtime.journal.runningTurn(sessionId)?.id ?? null, kind: 'notice', payload: { noticeKind: 'card_running', text: `Running \`${cmdStep.command}\`…` } });
      } else if (runStep) {
        const verb = runStep.then === 'start' ? 'Starting' : runStep.then === 'stop' ? 'Stopping' : 'Restarting';
        runtime.journal.upsertItem({ sessionId, turnId: runtime.journal.runningTurn(sessionId)?.id ?? null, kind: 'notice', payload: { noticeKind: 'card_running', text: `${verb} ${project()}…` } });
      }
      const problems: string[] = [];
      const outputs: string[] = [];
      for (const step of go.steps) {
        const result = await doStep(step).catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
        if (typeof result === 'string') {
          problems.push(result);
        } else if (result) {
          if (result.problem) {
            problems.push(result.problem);
          }
          if (result.output) {
            outputs.push(result.output);
          }
        }
      }
      const problem = problems.length ? problems.join('; ') : null;
      const outputBlock = outputs.length ? `\n\nOutput:\n\`\`\`\n${outputs.join('\n').slice(-4000)}\n\`\`\`` : '';
      tell(sessionId, { kind: 'card_done', did: go.did, problem });
      runtime.orchestrator.tellChat(sessionId, problem ? `The user said "${go.yes}", and it did not all go through: ${problem}${outputBlock}` : `The user said "${go.yes}": ${go.did}.${go.next ? ` ${go.next}` : ''}${outputBlock}`);
    })().catch(() => undefined);
  });

  // ---- The Agents page -----------------------------------------------------------------------------------
  const team = () => parts?.team?.get?.();
  const agentOf = (name: string): TeamAgent | undefined => team()?.agents.find((agent) => agent.name === name) ?? team()?.agents.find((agent) => agent.name.toLowerCase() === name.trim().toLowerCase());
  const builtIn = (agent: TeamAgent) => agent.source === 'builtin' || agent.source === 'builtin_changed';
  const whereOf = (agent: TeamAgent): AgentWhere => (agent.source === 'project' ? 'project' : agent.source === 'project_change' ? 'project_change' : 'app');
  const noAgent = (name: string) => refused(`there is no agent called ${name}. The agents: ${names(team()?.agents.map((agent) => agent.name) ?? [])}`);
  const agentLine = (agent: TeamAgent) => `- ${agent.name}${agent.isDefault ? ' (in charge)' : ''}: ${agent.source === 'project' ? 'this project only' : agent.source === 'project_change' ? 'changed for this project' : builtIn(agent) ? `built in${agent.source === 'builtin_changed' ? ', changed' : ''}` : 'every project'}. Runs on ${agent.runsOn}${agent.model ? ` · ${agent.model}` : ''}${agent.effort ? ` · ${agent.effort}` : ''}; access ${agent.access === 'read' ? 'read only' : agent.access === 'ask' ? 'asks' : agent.access === 'auto' ? 'auto' : 'Relay\'s own'}${agent.fallbacks.length ? `; fallbacks ${names(agent.fallbacks)}` : ''}${agent.handoffs.length ? `; hands to ${names(agent.handoffs)}` : ''}${agent.knowledge.length ? `; knowledge ${names(agent.knowledge)}` : ''}.${agent.description ? ` ${agent.description}` : ''}${agent.checks.length ? ` Will not work as written: ${agent.checks.join(' ')}` : ''}`;

  // ---- The Knowledge page --------------------------------------------------------------------------------
  const topicOf = (name: string): KnowledgeArea | undefined => {
    const all = parts?.topics?.list() ?? [];
    return all.find((area) => area.name === name) ?? all.find((area) => area.title.toLowerCase() === name.trim().toLowerCase());
  };
  const noTopic = (name: string) => refused(`there is no knowledge topic "${name}". Topics: ${names((parts?.topics?.list() ?? []).map((area) => area.name)) || 'none'}`);
  /** A topic file's name from what Lead called it: a slug ending .md, never the topic's front page. */
  const fileName = (file: string) => `${areaSlug(file.replace(/\.md$/i, ''))}.md`;
  const moveFile = (from: string, toDir: string): string => {
    let target = nodePath.join(toDir, nodePath.basename(from));
    for (let n = 2; fs.existsSync(target); n++) {
      target = nodePath.join(toDir, `${nodePath.basename(from, '.md')}-${n}.md`);
    }
    fs.renameSync(from, target);
    return target;
  };
  const ownFiles = (area: KnowledgeArea) => area.files.filter((file) => file.path.startsWith(area.dir + nodePath.sep) && nodePath.basename(file.path) !== 'README.md');

  /**
   * The project's chats Lead manages: those in its folder, and the helpers of Lead's own chats and of the project's
   * slice jobs (a helper works in a copy of its own, so its folder is not the project's), each with who started it.
   */
  const chatsOf = (lead?: string) => {
    const root = rootOf();
    const every = runtime.journal.listSessions();
    const byId = new Map(every.map((session) => [session.id, session]));
    const own = every.filter((session) => session.dispatchId === null && (!root || !session.cwd || nodePath.resolve(session.cwd) === nodePath.resolve(root) || session.cwd.startsWith(root + nodePath.sep)));
    const mine = new Set(own.map((session) => session.id));
    /** Who started a helper: the chat it helps (its parent, or its job's chat in charge), and the slice that job builds. */
    const startedBy = (session: (typeof every)[number]) => {
      const dispatch = session.dispatchId ? runtime.orchestration.getDispatch(session.dispatchId) : undefined;
      const task = dispatch && runtime.orchestration.getTask(dispatch.taskId);
      const run = task && runtime.orchestration.getRun(task.runId);
      const parent = byId.get(session.parentSessionId ?? run?.coordinatorSessionId ?? '');
      return { parent, specPath: run?.specPath ?? null };
    };
    const helpers = every
      .filter((session) => !mine.has(session.id) && (session.dispatchId !== null || session.parentSessionId !== null))
      .flatMap((session) => {
        const { parent, specPath } = startedBy(session);
        // (Lead's own chats are those with Lead, or the one it is in)
        const ofLead = !!parent && mine.has(parent.id) && (parent.agentName === leadName(lead) || parent.id === lead);
        return ofLead || specPath ? [{ ...session, startedBy: specPath ? `the job building ${nodePath.basename(specPath)}` : `${parent?.agentName ?? 'an agent'} in "${parent ? titleOf(parent) : ''}"` }] : [];
      });
    return [...own.map((session) => ({ ...session, startedBy: undefined as string | undefined })), ...helpers];
  };
  const leadName = (lead?: string) => (lead ? (runtime.journal.getSession(lead)?.agentName ?? 'Lead') : 'Lead');
  const titleOf = (session: { id: string; agentName: string; runner: Record<string, unknown> | null }) => chatTitle(session) ?? `${session.agentName}'s chat`;

  return {
    card,
    async agents(_who, input) {
      const now = team();
      if (!now) {
        return refused('the Agents page cannot be read here');
      }
      if (!input.name) {
        return said([`The agents (${now.agents.length}):`, ...now.agents.map(agentLine), ...(now.problems.length ? ['', `Problems: ${now.problems.join(' ')}`] : []), '', `AI tools set up: ${names(now.runners)}.`].join('\n'));
      }
      const agent = agentOf(input.name);
      if (!agent) {
        return noAgent(input.name);
      }
      const read = parts?.team?.read(agent.name, SCOPE_OF[whereOf(agent)]);
      const edit = read && read.problem === null ? read.edit : undefined;
      return said([agentLine(agent), '', 'Its instructions:', '', (edit ? [edit.baseInstructions, edit.instructions].filter(Boolean).join('\n\n') : '') || '(none)'].join('\n'));
    },
    async saveAgent(who, input) {
      if (!parts?.team?.get || !parts.team.remove) {
        return refused('agents cannot be changed from a chat here');
      }
      const name = input.name.trim();
      const existing = agentOf(name);
      if (input.new && existing) {
        return refused(`there is already an agent called ${existing.name}. Leave "new" out to change it`);
      }
      if (!input.new && !existing) {
        return refused(`there is no agent called ${name}. Give new: true to make one. The agents: ${names(team()?.agents.map((agent) => agent.name) ?? [])}`);
      }
      const where: AgentWhere = input.where ?? (existing ? whereOf(existing) : 'project');
      const scope = SCOPE_OF[where];
      const real = existing?.name ?? name;
      if (input.rename_to !== undefined) {
        if (existing && (builtIn(existing) || KEPT_AGENTS.includes(existing.name))) {
          return refused(`${existing.name} is built in: Relay knows it by that name, so it cannot be renamed. Make a new agent instead`);
        }
        if (where === 'project_change') {
          return refused('a change for this project to a shared agent takes that agent\'s name; rename the shared agent itself (where: "app")');
        }
        if (agentOf(input.rename_to)) {
          return refused(`there is already an agent called ${input.rename_to}`);
        }
      }
      const read = parts.team.read(real, scope);
      if (read.problem !== null) {
        return refused(read.problem);
      }
      const values: Record<string, string> = { ...read.edit.own };
      const fields: string[] = [];
      for (const [key, file] of Object.entries(AGENT_KEYS)) {
        const given = (input as unknown as Record<string, unknown>)[key];
        if (given === undefined) {
          continue;
        }
        if (key === 'model' && !/^[\w.:[\]-]{1,80}$/.test(String(given).trim())) {
          return refused(`"${String(given)}" is not a model's name`);
        }
        if (key === 'fallbacks') {
          const problem = fallbacksProblem((given as string[]).map((entry) => entry.trim()).filter(Boolean), runners());
          if (problem && (given as string[]).length) {
            return refused(problem);
          }
        }
        if ((key === 'handoffs' || key === 'knowledge') && team()) {
          const known = key === 'handoffs' ? team()?.agents.map((agent) => agent.name) : team()?.topics.map((topic) => topic.name);
          const wrong = (given as string[]).find((entry) => known && !known.includes(entry.trim()) && entry.trim() !== input.rename_to);
          if (wrong) {
            return refused(`"${wrong}" is not ${key === 'handoffs' ? 'an agent' : 'a knowledge topic'} of this project. ${key === 'handoffs' ? 'The agents' : 'The topics'}: ${names(known ?? [])}`);
          }
        }
        values[file] = Array.isArray(given) ? given.map((entry) => String(entry).trim()).filter(Boolean).join(', ') : String(given);
        fields.push(AGENT_FIELDS[key]);
      }
      if (input.instructions !== undefined) {
        fields.unshift('instructions');
      }
      if (!fields.length && input.rename_to === undefined && !input.new) {
        return refused('say what changes: instructions, runs_on, model, effort, access, fallbacks, handoffs, knowledge, description, icon, max_rounds, default or native_subagents');
      }
      const instructions = input.instructions ?? read.edit.instructions;
      if (input.rename_to !== undefined) {
        const to = input.rename_to.trim();
        const made = parts.team.save({ name: to, scope, values, instructions, isNew: true });
        if (made.problem) {
          return refused(made.problem);
        }
        const gone = parts.team.remove(real, scope);
        if (gone.problem) {
          return refused(`${to} is made, but ${real} could not be removed: ${gone.problem}`);
        }
        const handing = team()?.agents.filter((agent) => agent.handoffs.includes(real)).map((agent) => agent.name) ?? [];
        return said(`${tell(who.sessionId, { kind: 'agent_saved', name: to, where, added: false, fields, renamedFrom: real })}${handing.length ? ` ${names(handing)} still hand${handing.length === 1 ? 's' : ''} work to ${real} by that name: change their handoffs with agent_save.` : ''}`);
      }
      const saved = parts.team.save({ name: real, scope, values, instructions, ...(input.new ? { isNew: true } : {}) });
      if (saved.problem) {
        return refused(saved.problem);
      }
      return said(tell(who.sessionId, { kind: 'agent_saved', name: real, where, added: !!input.new, fields }));
    },
    async removeAgents(who, input) {
      if (!parts?.team?.get || !parts.team.remove) {
        return refused('agents cannot be removed from a chat here');
      }
      const steps: Step[] = [];
      const here: string[] = [];
      const everywhere: string[] = [];
      const changes: string[] = [];
      for (const asked of [...new Set(input.agents.map((name) => name.trim()).filter(Boolean))]) {
        const agent = agentOf(asked);
        if (!agent) {
          return noAgent(asked);
        }
        const where = input.where ?? whereOf(agent);
        if (where !== 'project_change' && (KEPT_AGENTS.includes(agent.name) || agent.isDefault)) {
          return refused(`${agent.name} is never removed: Relay runs every project with Lead, Coder and Reviewer (Lead leads, Coder builds each slice, Reviewer checks it). Nothing was asked`);
        }
        if (where !== 'project_change' && builtIn(agent)) {
          return refused(`${agent.name} is built in, so it is not removed: it can be put back to the file Relay ships with agent_reset. Nothing was asked`);
        }
        if (where === 'project_change' && agent.source !== 'project_change') {
          return refused(`this project does not change ${agent.name}, so there is no change of this project's to remove`);
        }
        steps.push({ do: 'agent_remove', name: agent.name, scope: SCOPE_OF[where] });
        (where === 'project' ? here : where === 'app' ? everywhere : changes).push(agent.name);
      }
      if (!steps.length) {
        return refused('say which agents to remove');
      }
      const one = steps.length === 1;
      const parts1 = [here.length ? `${names(here)} from ${project()}` : '', everywhere.length ? `${names(everywhere)} from every project` : '', changes.length ? `this project's changes to ${names(changes)}` : ''].filter(Boolean);
      const what = `remove ${here.length + everywhere.length ? `the agent${one ? '' : 's'} ` : ''}${parts1.join(', and ')}`;
      const removed = (list: string[], from: string) => `The agent${list.length === 1 ? '' : 's'} ${names(list)} ${list.length === 1 ? 'is' : 'are'} removed from ${from}`;
      const did = [here.length ? removed(here, project()) : '', everywhere.length ? removed(everywhere, 'every project') : '', changes.length ? `This project's changes to ${names(changes)} are removed` : ''].filter(Boolean).join('; ');
      return card(who, { steps, what, did, yes: one ? 'Remove it' : 'Remove them', no: one ? 'Keep it' : 'Keep them' }, `${what.charAt(0).toUpperCase()}${what.slice(1)}?`);
    },
    async resetAgent(who, input) {
      const agent = agentOf(input.name);
      if (!agent) {
        return noAgent(input.name);
      }
      if (!builtIn(agent) && agent.source !== 'project_change') {
        return refused(`${agent.name} is not built in, so there is no file Relay ships to put it back to`);
      }
      // (a built-in changed for every project is put back; one only this project changes has that change removed)
      const shared = parts?.team?.read(agent.name, 'shared');
      const sharedChanged = !!shared && shared.problem === null && shared.edit.canReset;
      if (!sharedChanged && agent.source === 'project_change') {
        return this.removeAgents(who, { agents: [agent.name], where: 'project_change' });
      }
      if (!sharedChanged) {
        return refused(`${agent.name} is already as Relay ships it`);
      }
      const what = `put ${agent.name} back to the file Relay ships (your changes to it are lost)`;
      return card(who, { steps: [{ do: 'agent_reset', name: agent.name }], what, did: `${agent.name} is back to the file Relay ships`, yes: 'Reset it', no: 'Keep it as it is' }, `Put ${agent.name} back to the file Relay ships? Your changes to it are lost.`);
    },

    async saveTopic(who, input) {
      if (!parts?.topics) {
        return refused('knowledge topics cannot be changed from a chat here');
      }
      let area = input.topic ? topicOf(input.topic) : undefined;
      if (input.topic && !area) {
        return noTopic(input.topic);
      }
      let added = false;
      if (!area) {
        if (!input.title || !input.description) {
          return refused('a new topic needs its title and one line on what it covers (description)');
        }
        if ((parts.topics.list() ?? []).some((candidate) => candidate.name === areaSlug(input.title as string) || candidate.title.toLowerCase() === (input.title as string).trim().toLowerCase())) {
          return refused(`there is already a topic called "${input.title}"`);
        }
        const made = parts.topics.create(input.title.trim(), input.description.trim());
        if ('problem' in made) {
          return refused(made.problem);
        }
        area = topicOf(made.name);
        added = true;
        if (!area) {
          return refused('the topic could not be made');
        }
      }
      const now = topicSettings(area);
      const next: TopicSettings = {
        title: input.title ?? now.title,
        description: input.description ?? now.description,
        covers: input.covers ?? now.covers,
        everyone: input.everyone ?? now.everyone,
        reviewEvery: input.review_every ?? now.reviewEvery,
        minEffort: input.min_effort === undefined ? now.minEffort : input.min_effort === 'none' ? '' : input.min_effort,
        reviewers: input.reviewers ?? now.reviewers,
      };
      const fields = Object.keys(TOPIC_FIELDS).filter((key) => (input as Record<string, unknown>)[key] !== undefined).map((key) => TOPIC_FIELDS[key]);
      if (!added && !fields.length) {
        return refused('say what changes: title, description, covers, everyone, review_every, min_effort or reviewers');
      }
      const saved = parts.topics.save(area.name, next);
      if (saved.problem) {
        return refused(saved.problem);
      }
      return said(`${tell(who.sessionId, { kind: 'topic_saved', title: next.title, added, fields })}${added ? ` Its name is ${area.name}; write its files with topic_write.` : ''}`);
    },
    async writeTopicFile(who, input) {
      const area = parts?.topics ? topicOf(input.topic) : undefined;
      if (!area) {
        return parts?.topics ? noTopic(input.topic) : refused('knowledge topics cannot be changed from a chat here');
      }
      const name = fileName(input.file);
      if (name.toLowerCase() === 'readme.md') {
        return refused('the topic\'s front page is Relay\'s (its name, what it covers, its contents): change those with topic_save, and write the knowledge in files of its own');
      }
      // (a file it has already, by any case of its name, is written over; else a new one)
      const file = ownFiles(area).find((one) => nodePath.basename(one.path).toLowerCase() === name.toLowerCase())?.path ?? nodePath.join(area.dir, name);
      const added = !fs.existsSync(file);
      const text = input.text.trim();
      fs.mkdirSync(area.dir, { recursive: true });
      fs.writeFileSync(file, /^#\s/.test(text) ? `${text}\n` : `# ${input.file.replace(/\.md$/i, '')}\n\n${text}\n`);
      refreshContents(area.dir, area.scope, area.root);
      parts?.topics?.changed?.();
      return said(tell(who.sessionId, { kind: 'topic_file', topic: area.title, file: nodePath.basename(file), added }));
    },
    async mergeTopics(who, input) {
      const from = parts?.topics ? topicOf(input.from) : undefined;
      const into = parts?.topics ? topicOf(input.into) : undefined;
      if (!parts?.topics) {
        return refused('knowledge topics cannot be changed from a chat here');
      }
      if (!from || !into) {
        return noTopic(!from ? input.from : input.into);
      }
      if (from.dir === into.dir) {
        return refused('those are the same topic');
      }
      // (its notes are added to the notes of the topic it goes into, not kept as a second notes file)
      const notes = (file: { path: string }) => nodePath.basename(file.path).toLowerCase() === 'notes.md';
      const files = ownFiles(from).filter((file) => !notes(file));
      for (const file of files) {
        moveFile(file.path, into.dir);
      }
      for (const file of ownFiles(from).filter(notes)) {
        const kept = fs.readFileSync(file.path, 'utf8').replace(/^#[^\n]*\n+(Learnings kept[^\n]*\n+)?/, '').trim();
        const target = nodePath.join(into.dir, nodePath.basename(file.path));
        if (kept && fs.existsSync(target)) {
          fs.appendFileSync(target, `\n${kept}\n`);
        } else if (kept) {
          moveFile(file.path, into.dir);
        }
      }
      // (its front page goes with its folder, to the bin: what it covered is added to the topic it went into)
      const covers = [...new Set([...topicSettings(into).covers, ...topicSettings(from).covers])];
      parts.topics.save(into.name, { ...topicSettings(into), covers });
      refreshContents(into.dir, into.scope, into.root);
      const gone = await parts.topics.remove(from.name);
      if (gone.problem) {
        return refused(`its files moved into "${into.title}", but "${from.title}" could not be removed: ${gone.problem}`);
      }
      const owners = team()?.agents.filter((agent) => agent.knowledge.includes(from.name)).map((agent) => agent.name) ?? [];
      return said(`${tell(who.sessionId, { kind: 'topic_merged', from: from.title, into: into.title, files: files.length })}${owners.length ? ` ${names(owners)} had "${from.title}" as their own: give them "${into.name}" with agent_save (knowledge).` : ''}`);
    },
    async splitTopic(who, input) {
      const from = parts?.topics ? topicOf(input.from) : undefined;
      if (!parts?.topics) {
        return refused('knowledge topics cannot be changed from a chat here');
      }
      if (!from) {
        return noTopic(input.from);
      }
      const own = ownFiles(from);
      const picked = input.files.map((wanted) => own.find((file) => file.rel === wanted || nodePath.basename(file.path) === wanted || nodePath.basename(file.path) === fileName(wanted)));
      const missing = input.files.filter((_wanted, index) => !picked[index]);
      if (missing.length) {
        return refused(`"${from.title}" has no file ${names(missing)}. Its files: ${names(own.map((file) => nodePath.basename(file.path))) || 'none'}`);
      }
      if (picked.length === own.length) {
        return refused('that is every file of the topic: rename it with topic_save instead');
      }
      const made = parts.topics.create(input.title.trim(), input.description.trim());
      if ('problem' in made) {
        return refused(made.problem);
      }
      const into = topicOf(made.name);
      if (!into) {
        return refused('the new topic could not be made');
      }
      for (const file of picked) {
        moveFile((file as { path: string }).path, into.dir);
      }
      refreshContents(from.dir, from.scope, from.root);
      refreshContents(into.dir, into.scope, into.root);
      parts.topics.changed?.();
      return said(`${tell(who.sessionId, { kind: 'topic_split', from: from.title, into: input.title.trim(), files: picked.length })} Its name is ${into.name}.`);
    },
    async removeTopics(who, input) {
      if (!parts?.topics) {
        return refused('knowledge topics cannot be removed from a chat here');
      }
      const found: KnowledgeArea[] = [];
      for (const name of input.topics) {
        const area = topicOf(name);
        if (!area) {
          return noTopic(name);
        }
        found.push(area);
      }
      const one = found.length === 1;
      const titles = names(found.map((area) => `"${area.title}"`));
      const what = `delete the knowledge topic${one ? '' : 's'} ${titles}`;
      return card(who, { steps: found.map((area) => ({ do: 'topic_remove', name: area.name })), what, did: `The knowledge topic${one ? '' : 's'} ${titles} ${one ? 'is' : 'are'} deleted (${one ? 'its files are' : 'their files are'} in your computer's bin)`, yes: 'Delete', no: 'Keep' }, `Delete the knowledge topic${one ? '' : 's'} ${titles}? ${one ? 'Its files go' : 'Their files go'} to your computer's bin.`);
    },

    async rules(who, input) {
      const file = parts?.rulesFile?.(input.scope);
      if (!file) {
        return refused(input.scope === 'project' ? 'no project folder is open' : 'the house rules cannot be read here');
      }
      const now = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      if (input.text === undefined) {
        return said(now.trim() ? `The house rules ${input.scope === 'project' ? `for ${project()}` : 'for every project'}, as written:\n\n${now.trim()}` : `There are no house rules ${input.scope === 'project' ? 'for this project' : 'for every project'} yet.`);
      }
      if (!input.note?.trim()) {
        return refused('say in one line what you changed (note): it is what the user reads in the chat');
      }
      const text = input.text.trim();
      const title = rulesTemplate(input.scope === 'project' ? 'project' : 'shared', project()).split('\n')[0];
      fs.mkdirSync(nodePath.dirname(file), { recursive: true });
      fs.writeFileSync(file, /^#\s/.test(text) ? `${text}\n` : `${title}\n\n${text}\n`);
      parts?.setupChanged?.();
      return said(`${tell(who.sessionId, { kind: 'rules', scope: input.scope, note: input.note.trim() })} Every agent is given them from its next start.`);
    },
    async releaseRecipe(who, input) {
      const root = rootOf();
      if (!root) {
        return refused('no project folder is open');
      }
      const found = await runtime.request('release.recipe', { project: root });
      const suggestion = found.ok ? found.value.suggestion : null;
      let recipe:
        | { kind: 'tag' }
        | { kind: 'none' }
        | { kind: 'command'; command: string }
        | { kind: 'registry'; registry: string; image: string; dockerfile?: string }
        | undefined;
      if (input.how === 'found') {
        recipe = suggestion?.recipe;
        if (!recipe) {
          return refused('Relay found no way of releasing in the project (no release script, no version tags): give tag, command, registry or none');
        }
      } else if (input.how === 'tag') {
        recipe = { kind: 'tag' };
      } else if (input.how === 'none') {
        recipe = { kind: 'none' };
      } else if (input.how === 'registry') {
        const checked = validateRegistryRecipe(root, {
          registry: input.registry?.trim() || process.env.RELAY_REGISTRY,
          image: input.image,
          dockerfile: input.dockerfile,
        });
        if ('problem' in checked) {
          return refused(checked.problem);
        }
        recipe = checked.recipe;
      } else {
        if (!input.command?.trim()) {
          return refused('give the command that releases it (command)');
        }
        recipe = { kind: 'command', command: input.command.trim() };
      }
      const saved = await runtime.request('release.saveRecipe', { project: root, recipe, from: input.how === 'found' && suggestion ? suggestion.why : `${who.agent} set it` });
      if (!saved.ok) {
        return refused('how it is released could not be saved');
      }
      const how =
        recipe.kind === 'none'
          ? 'it is not released'
          : recipe.kind === 'tag'
            ? 'by tagging the version and pushing'
            : recipe.kind === 'registry'
              ? `by tagging and publishing to \`${recipe.registry}/${recipe.image}\``
              : `with \`${recipe.command}\``;
      return said(`${tell(who.sessionId, { kind: 'release_recipe', how })} ${dryRunSaid(saved.value.proved)} Nothing was published.`);
    },

    async chats(who, input) {
      const all = chatsOf(who.sessionId);
      if (input.do === 'list') {
        const rows = all.filter((session) => session.id !== who.sessionId);
        return said(rows.length ? rows.map((session) => `- ${session.id}: "${titleOf(session)}" with ${session.agentName}, ${session.state}${session.runner?.done ? ', done' : ''}${session.startedBy ? `, a helper started by ${session.startedBy}` : ''}`).join('\n') : 'There are no other chats in this project.');
      }
      if (input.do === 'stop_run') {
        if (!input.run) {
          return refused('say which run to stop (run)');
        }
        const problem = await request('run.stop', { runId: input.run });
        return problem ? refused(problem) : said(tell(who.sessionId, { kind: 'chat', title: input.run, did: 'stopped every agent of the job behind' }));
      }
      const wanted = input.chats ?? [];
      if (!wanted.length) {
        return refused('say which chats, by their ids as list gives them (chats)');
      }
      const picked = wanted.map((id) => all.find((session) => session.id === id || titleOf(session).toLowerCase() === id.trim().toLowerCase()));
      const missing = wanted.filter((_id, index) => !picked[index]);
      if (missing.length) {
        return refused(`there is no chat ${names(missing)} in this project. Use list to see them`);
      }
      const chats = picked as NonNullable<(typeof picked)[number]>[];
      if (chats.some((session) => session.id === who.sessionId) && input.do !== 'read') {
        return refused('that is this chat, your own: it is not changed from inside it');
      }
      if (input.do === 'read') {
        const items = runtime.journal.listItems(chats[0].id).filter((item) => (item.kind === 'user_message' || item.kind === 'assistant_message') && !item.hidden).slice(-12);
        return said(items.length ? items.map((item) => `${item.kind === 'user_message' ? String(item.payload.from ?? 'The user') : chats[0].agentName}: ${String(item.payload.text ?? '').slice(0, 1500)}`).join('\n\n') : 'Nothing has been said in it yet.');
      }
      if (input.do === 'delete') {
        const one = chats.length === 1;
        const titles = names(chats.map((session) => `"${titleOf(session)}"`));
        return card(who, { steps: chats.map((session) => ({ do: 'chat_delete', sessionId: session.id })), what: `delete the chat${one ? '' : 's'} ${titles}`, did: `The chat${one ? '' : 's'} ${titles} ${one ? 'is' : 'are'} deleted`, yes: 'Delete', no: 'Keep' }, `Delete the chat${one ? '' : 's'} ${titles}? Their messages and the records of their jobs go; your files are not touched.`);
      }
      if (input.do === 'undo') {
        if (!input.path) {
          return refused('say which file to put back (path)');
        }
        return card(who, { steps: chats.map((session) => ({ do: 'chat_undo', sessionId: session.id, path: input.path as string })), what: `undo the changes ${titleOf(chats[0])} made to ${input.path}`, did: `${input.path} is back as it was before that chat changed it`, yes: 'Undo them', no: 'Keep them' }, `Undo the changes the chat "${titleOf(chats[0])}" made to ${input.path}? This cannot be undone.`);
      }
      const did: string[] = [];
      for (const session of chats) {
        const title = titleOf(session);
        let problem: string | null = null;
        let line = '';
        let to: string | undefined;
        switch (input.do) {
          case 'stop':
            problem = await request('session.stop', { sessionId: session.id });
            line = 'stopped';
            break;
          case 'steer':
          case 'tell': {
            if (!input.text?.trim()) {
              return refused('say what to tell it (text)');
            }
            if (input.do === 'steer') {
              await request('session.stop', { sessionId: session.id });
            }
            if (!runtime.sessions.isLive(session.id)) {
              const resumed = await runtime.sessions.resume(session.id);
              problem = resumed.ok ? null : (resumed.detail ?? 'it could not be started again');
            }
            const sent = problem ? undefined : runtime.sessions.send(session.id, { source: 'system', from: who.agent, text: input.text.trim() });
            problem = problem ?? (sent && !sent.ok ? (sent.detail ?? 'the message could not be sent') : null);
            line = input.do === 'steer' ? 'stopped and redirected' : 'wrote in';
            break;
          }
          case 'fresh':
            problem = await request('session.fresh', { sessionId: session.id });
            line = 'started fresh';
            break;
          case 'move':
            if (!input.runner) {
              return refused('say which AI tool to move it to (runner), and the model if not its usual one');
            }
            problem = await request('session.move', { sessionId: session.id, runner: input.runner, ...(input.model ? { model: input.model } : {}) });
            line = 'moved';
            to = `${input.runner}${input.model ? ` · ${input.model}` : ''}`;
            break;
          case 'option':
            if (!input.option || input.value === undefined) {
              return refused('say which of its picker\'s options (option, as "model" or "effort") and to what (value)');
            }
            problem = await request('session.setOption', { sessionId: session.id, optionId: input.option, value: input.value });
            line = `set ${input.option} to ${input.value} in`;
            break;
          case 'title':
            problem = await request('session.setTitle', { sessionId: session.id, title: input.text ?? '' });
            line = 'renamed';
            to = `"${input.text ?? ''}"`;
            break;
          case 'done':
          case 'reopen':
            problem = await request('session.setDone', { sessionId: session.id, done: input.do === 'done' });
            line = input.do === 'done' ? 'marked done' : 'opened again';
            break;
          case 'close':
            problem = await request('session.close', { sessionId: session.id });
            line = 'closed';
            break;
          case 'resume':
            problem = await request('session.resume', { sessionId: session.id });
            line = 'started again';
            break;
          case 'continue':
            problem = await request('session.continue', { sessionId: session.id });
            line = 'let the waiting messages run in';
            break;
          case 'keep':
            problem = await request('session.keep', { sessionId: session.id, ...(input.path ? { path: input.path } : {}) });
            line = `kept the changes${input.path ? ` to ${input.path}` : ''} of`;
            break;
        }
        if (problem) {
          return refused(`${did.length ? `${names(did)} went through, but ` : ''}"${title}": ${problem}`);
        }
        did.push(tell(who.sessionId, { kind: 'chat', title, did: line, ...(to ? { to } : {}) }));
      }
      return said(did.join(' '));
    },

    async dismissNeed(who, input) {
      const session = chatsOf(who.sessionId).find((one) => one.id === input.chat || titleOf(one).toLowerCase() === input.chat.trim().toLowerCase());
      if (!session) {
        return refused(`there is no chat ${input.chat} in this project. Use chat_manage's list to see them`);
      }
      const done = runtime.dismissNeed({ sessionId: session.id, ...(input.question ? { questionId: input.question } : {}) }, 'lead');
      return done.ok ? said(tell(who.sessionId, { kind: 'chat', title: titleOf(session), did: 'dismissed the problem card of' })) : refused(done.detail ?? 'it could not be dismissed');
    },

    async aiTools(who, input) {
      if (!parts?.subs) {
        return refused('the AI tools cannot be reached from a chat here');
      }
      const tools = parts.subs.list();
      if (input.do === 'list') {
        return said(
          tools.length
            ? tools.map((tool) => `- ${tool.name} (${tool.kind}): ${tool.version.current ?? tool.version.kind}${tool.version.available ? `, ${tool.version.available} available` : ''}; ${tool.working} at work; ${tool.models.length ? `models ${names(tool.models.map((model) => model.id))}` : `models ${tool.modelsState}`}${tool.limits.length ? `; usage ${tool.limits.map((limit) => `${limit.label} ${Math.round(limit.usedPercent)}%`).join(', ')}` : ''}`).join('\n')
            : 'No AI tool is set up.',
        );
      }
      if (input.do === 'refresh_usage' || input.do === 'carry_on') {
        if (input.do === 'refresh_usage') {
          const problem = await request('usage.refresh', input.name ? { runnerKind: tools.find((tool) => tool.name === input.name)?.kind ?? input.name } : {});
          return problem ? refused(problem) : said('Usage is read again; list shows it.');
        }
        const answer = await runtime.request('usage.carryOn', input.name ? { runnerKind: tools.find((tool) => tool.name === input.name)?.kind ?? input.name } : {});
        if (!answer.ok) {
          return refused(answer.error.issues[0] || 'they could not be carried on');
        }
        return said(tell(who.sessionId, { kind: 'ai_tool', did: `carried on ${answer.value.carriedOn} chat${answer.value.carriedOn === 1 ? '' : 's'} a usage limit had stopped` }));
      }
      if (input.do === 'read_models') {
        void parts.subs.readModels(input.name).catch(() => undefined);
        return said('Their models are being read again; list shows them in a moment.');
      }
      const tool = tools.find((candidate) => candidate.name === input.name);
      if (!tool) {
        return refused(`there is no AI tool "${input.name ?? ''}". Set up: ${names(tools.map((candidate) => candidate.name)) || 'none'}`);
      }
      if (input.do === 'update') {
        void parts.subs.update(tool.name, input.version).catch(() => undefined);
        return said(`${tell(who.sessionId, { kind: 'ai_tool', did: `is trying ${tool.name} on ${input.version ?? tool.version.available ?? 'its listed version'}: it moves to it only if it starts` })} list says how it went in a minute.`);
      }
      const users = team()?.agents.filter((agent) => agent.runsOn === tool.name).map((agent) => agent.name) ?? [];
      return card(who, { steps: [{ do: 'tool_remove', name: tool.name }], what: `remove the AI tool ${tool.name}`, did: `${tool.name} is removed`, yes: 'Remove it', no: 'Keep it' }, `Remove the AI tool ${tool.name}?${users.length ? ` ${names(users)} run${users.length === 1 ? 's' : ''} on it and will not start until moved to another.` : ''}`);
    },

    async setup(who, input) {
      const root = rootOf();
      if (!root || !parts?.host) {
        return refused('Relay\'s set-up for this project cannot be reached here');
      }
      const host = parts.host;
      if (input.do === 'list') {
        const setup = (await host('host.setup.get', {})) as { items: { id: string; title: string; detail: string; state: string; actions: { id: string; label: string }[] }[] };
        const notes = runtime.projectChats.notes(root).filter((note) => note.state === 'open');
        const allowed = await runtime.request('answers.list', {});
        return said(
          [
            'Left to set up (fix with its id):',
            ...(setup.items.filter((item) => item.state === 'todo').map((item) => `- ${item.id}: ${item.title}. ${item.detail} Buttons: ${item.actions.map((action) => `${action.id} (${action.label})`).join(', ')}`) || []),
            '',
            'Relay\'s notes waiting in the project\'s chat (press with note, id and action):',
            ...notes.map((note) => `- ${note.id}: ${note.text} Buttons: ${note.actions.map((action) => `${action.id} (${action.label})`).join(', ')}, not_now`),
            '',
            'Things the user allowed once (forget with its key):',
            ...(allowed.ok ? allowed.value.map((row) => `- ${row.key}: ${row.label} (${row.value})`) : []),
          ].join('\n'),
        );
      }
      if (input.do === 'hide') {
        await host('host.setup.hide', {});
        return said(tell(who.sessionId, { kind: 'setup', did: 'put what is left to set up away until something else is' }));
      }
      if (input.do === 'forget') {
        if (!input.id) {
          return refused('say which allowance to forget, by its key');
        }
        const problem = await request('answers.remove', { key: input.id });
        return problem ? refused(problem) : said(tell(who.sessionId, { kind: 'setup', did: `made Relay ask again before "${input.id}"` }));
      }
      if (!input.id) {
        return refused('say which item or note (id), from list');
      }
      // (what the window asks the owner in a dialog is given here as value: the test command, a branch's name)
      const action = input.do === 'fix' ? input.id : input.action;
      if (action === 'setCheck') {
        if (!input.value?.trim()) {
          return refused('give the command that runs the project\'s tests (value)');
        }
        const rules = nodePath.join(recordsRoot(root), 'rules.md');
        fs.mkdirSync(nodePath.dirname(rules), { recursive: true });
        fs.writeFileSync(rules, withCheckCommand(fs.existsSync(rules) ? fs.readFileSync(rules, 'utf8') : '', input.value.trim()));
        parts?.setupChanged?.();
        if (input.do === 'note') {
          runtime.projectChats.settle(root, input.id, { state: 'done', chose: 'Set the test command', did: `The test command is \`${input.value.trim()}\`.` });
        }
        return said(tell(who.sessionId, { kind: 'setup', did: `set the project's test command to \`${input.value.trim()}\`` }));
      }
      if (action === 'branch') {
        if (!input.value?.trim() || !/^[\w./-]+$/.test(input.value.trim())) {
          return refused('give the new branch\'s name (value): letters, numbers, / . - and _ only');
        }
        const problem = await makeBranch(root, input.value.trim());
        return problem ? refused(problem) : said(tell(who.sessionId, { kind: 'setup', did: `made the branch ${input.value.trim()} for Relay to add finished work to` }));
      }
      if (action === 'releaseOther') {
        return refused('use release_recipe_save with the command');
      }
      if (action === 'scm') {
        return refused('that button only opens the owner\'s git view; read git_status instead');
      }
      const done = (input.do === 'fix' ? await host('host.setup.fix', { id: input.id }) : await host('host.note.act', { id: input.id, action: input.do === 'not_now' ? 'not_now' : (input.action ?? '') })) as { problem: string | null };
      if (done.problem) {
        return refused(done.problem);
      }
      return said(tell(who.sessionId, { kind: 'setup', did: input.do === 'not_now' ? `put Relay's note "${input.id}" away (not now)` : `pressed "${action}" on Relay's ${input.do === 'fix' ? 'set-up' : `note "${input.id}"`}` }));
    },

    async gitTidy(who, input) {
      const root = rootOf();
      if (!root) {
        return refused('no project folder is open');
      }
      if (input.do === 'drop_stash') {
        if (!input.stash) {
          return refused('say which put-aside changes to drop (stash), as git_status names them');
        }
        return card(who, { steps: [{ do: 'stash_drop', stash: input.stash }], what: `drop the changes Relay put aside as ${input.stash}`, did: `The changes put aside as ${input.stash} are dropped`, yes: 'Drop them', no: 'Keep them' }, `Drop the changes Relay put aside as ${input.stash}? They cannot be got back.`);
      }
      if (input.do === 'commit_first') {
        if (!input.message?.trim()) {
          return refused('give the commit message (message)');
        }
        return card(who, { steps: [{ do: 'commit', message: input.message.trim() }], what: `commit everything uncommitted in ${project()} as "${input.message.trim()}"`, did: `Everything uncommitted is committed as "${input.message.trim()}", and the merge that waited carries on`, yes: 'Commit them', no: 'Not now' }, `Commit everything uncommitted in ${project()} as "${input.message.trim()}", so the merge that waits can carry on?`);
      }
      if (!input.copy) {
        return refused('say which copy to remove (copy), by its id or its branch');
      }
      const copy = (runtime.worktrees?.list() ?? []).find((one) => one.id === input.copy || one.branch === input.copy || one.path === input.copy);
      if (!copy) {
        return refused(`there is no copy "${input.copy}". Read git_status for the copies Relay made`);
      }
      const removed = await runtime.request('worktree.remove', { worktreeId: copy.id });
      if (removed.ok) {
        return said(tell(who.sessionId, { kind: 'setup', did: `removed the copy on ${copy.branch}, which held nothing that was not added` }));
      }
      return card(who, { steps: [{ do: 'copy_discard', worktreeId: copy.id }], what: `throw away the copy on ${copy.branch}, with work in it that was never added`, did: `The copy on ${copy.branch} is thrown away`, yes: 'Throw it away', no: 'Keep it' }, `The copy on ${copy.branch} still holds work that was never added to ${project()}. Throw it away? This cannot be undone.`);
    },
    async settleFailure(who, input) {
      const what = input.action === 'switch' ? `switch ${project()} back to the branch it is built on, and try again` : `let Relay run the project's tests, and try again`;
      const target = input.slice ?? input.milestone ?? '';
      if (!target) {
        return refused('say which slice or milestone');
      }
      const found = input.slice ? plan.get().milestones.flatMap((one) => one.slices).find((slice) => slice.specPath === input.slice || slice.specFile === input.slice) : undefined;
      if (input.slice && !found) {
        return refused(`${input.slice} is not a slice of this project's roadmap`);
      }
      return card(who, { steps: [{ do: 'settle', specPath: found?.specPath, milestoneId: input.milestone, action: input.action }], what, did: input.action === 'switch' ? `${project()} is back on its branch, and it is being tried again` : 'The tests may run, and it is being tried again', yes: input.action === 'switch' ? 'Switch back' : 'Allow them', no: 'Not now' }, `${what.charAt(0).toUpperCase()}${what.slice(1)}?`);
    },
    async removeProject(who, input) {
      const root = rootOf();
      if (!root || !parts?.host) {
        return refused('this project cannot be removed from a chat here');
      }
      const name = nodePath.basename(root);
      const work = { later: 'its unfinished work kept for later', merge: 'its unfinished work merged first', discard: 'its unfinished work thrown away' }[input.work];
      const data = input.data === 'delete' ? "Relay's data for it permanently deleted (its chats, roadmap, records and backups cannot be got back)" : 'its chats, roadmap and records kept';
      const what = `remove ${name} from Relay (${work}; ${data}; its folder is not touched)`;
      return card(who, { steps: [{ do: 'project_remove', work: input.work, data: input.data, name }], what, did: `${name} is removed from Relay`, yes: input.data === 'delete' ? 'Remove and delete data' : 'Remove it', no: 'Keep it' }, `Remove ${name} from Relay? ${work.charAt(0).toUpperCase()}${work.slice(1)}; ${data}. Its folder is not touched.`);
    },

    // ---- The roadmap: deleting is the owner's click on a card (never a window's dialog: with no window open it was
    // cancelled at once, and Lead was told the owner refused; with one open and nobody at it, Lead's reply waited on it)
    async removeSlice(who, input) {
      const want = input.slice.replace(/\\/g, '/').replace(/^\.\//, '');
      const milestone = plan.get().milestones.find((one) => one.slices.some((slice) => slice.specPath === want || slice.specFile === want));
      const slice = milestone?.slices.find((one) => one.specPath === want) ?? milestone?.slices.find((one) => one.specFile === want);
      if (!milestone || !slice) {
        return refused(`${input.slice} is not a slice of this project's roadmap. Read roadmap_status for the slices there are.`);
      }
      const problem = plan.deleteSliceProblem(slice.specPath);
      if (problem) {
        return refused(problem);
      }
      const merged = runtime.sliceRecords.get(rootOf() ?? '', slice.specPath)?.state === 'done';
      return card(who, { steps: [{ do: 'slice_delete', specPath: slice.specPath }], what: `delete the slice "${slice.title}" from ${project()}`, did: `The slice "${slice.title}" is deleted${merged ? ' (the work it merged stays in the project)' : ''}`, yes: 'Delete', no: 'Keep' }, `Delete the slice "${slice.title}"? Its plan file and its line in ${milestone.title} are removed.${merged ? ' The work it merged stays in your project.' : ''}`);
    },
    async removeMilestone(who, input) {
      const milestones = plan.get().milestones;
      const milestone = milestones.find((one) => one.id === input.id);
      if (!milestone) {
        return refused(`there is no milestone "${input.id}". Milestones: ${names(milestones.map((one) => one.id)) || 'none'}`);
      }
      const problem = plan.deleteMilestoneProblem(milestone.id);
      if (problem) {
        return refused(problem);
      }
      const count = `${milestone.slices.length} slice plan${milestone.slices.length === 1 ? '' : 's'}`;
      return card(who, { steps: [{ do: 'milestone_delete', id: milestone.id }], what: `delete the milestone "${milestone.title}" from ${project()}`, did: `The milestone "${milestone.title}" is deleted (work already merged stays in the project)`, yes: 'Delete', no: 'Keep' }, `Delete the milestone "${milestone.title}"? Its entry in the roadmap and its ${count} are removed. Work already merged stays in your project.`);
    },
    async moveSlice(who, input) {
      const root = rootOf();
      const milestones = plan.get().milestones;
      const from = milestones.find((one) => one.slices.some((slice) => slice.specPath === input.slice || slice.specFile === input.slice));
      const slice = from?.slices.find((one) => one.specPath === input.slice || one.specFile === input.slice);
      if (!root || !from || !slice) {
        return refused(`${input.slice} is not a slice of this project's roadmap. Read roadmap_status for the slices there are.`);
      }
      const to = milestones.find((one) => one.id === input.to);
      if (!to && !/^side[\s_-]?requests$/i.test(input.to)) {
        return refused(`there is no milestone "${input.to}". Milestones: ${names(milestones.map((one) => one.id))}`);
      }
      if (to?.id === from.id) {
        return refused(`it is in ${from.id} already: change its place with slice_save (after)`);
      }
      if (runtime.sliceRecords.get(root, slice.specPath)) {
        return refused('it has been built, so moving it would lose its history: add a new slice in the other milestone that follows it instead');
      }
      const spec = plan.spec(slice.specPath) ?? '';
      const body = spec.replace(/^﻿?---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n/, '').trim();
      const lanes = loadWorkspaceRoadmap(root).milestones.flatMap((one) => one.slices).find((one) => one.specPath === slice.specPath)?.lanes ?? [];
      const saved = await plan.saveSlice({ milestone: to?.id ?? input.to, title: slice.title, plan: body, lanes, ...(input.after ? { after: input.after } : {}) }, `${who.agent}, in the chat "${who.chat}"`);
      if (saved.problem || !saved.specPath) {
        return refused(saved.problem ?? 'it could not be added to the other milestone');
      }
      const gone = await plan.deleteSlice(slice.specPath, true);
      if (gone) {
        return refused(`it is in ${to?.id ?? input.to} now, but the old one could not be taken out of ${from.id}: ${gone}`);
      }
      return said(`${tell(who.sessionId, { kind: 'slice_moved', title: slice.title, to: to ? to.title : 'Side Requests' })} It is ${saved.specPath} now; slices of ${from.id} that needed it first no longer wait for it.`);
    },

    async runCommand(who, input) {
      const command = input.command.trim();
      const summary = input.summary.trim();
      if (!command) {
        return refused('give the command to run');
      }
      if (!summary) {
        return refused('give a plain-English summary of what this command does');
      }
      const root = rootOf();
      const cwd = input.cwd?.trim() ? nodePath.resolve(root ?? process.cwd(), input.cwd.trim()) : root;
      if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
        return refused(`the folder ${input.cwd?.trim() || '(none)'} does not exist`);
      }
      const cleanSummary = summary.replace(/[.!\s]+$/, '');
      const differentFolder = !!input.cwd?.trim() && (!root || nodePath.resolve(cwd) !== nodePath.resolve(root));
      const inFolder = differentFolder ? `\nFolder: ${cwd}` : '';
      return card(
        who,
        {
          steps: [{ do: 'command', command, ...(input.cwd?.trim() ? { cwd } : {}) }],
          what: `run \`${command}\``,
          did: `Ran \`${command}\``,
          yes: 'Run it',
          no: "Don't run",
        },
        `${cleanSummary}?\n\n\`${command}\`${inFolder}`,
      );
    },
  };
}

/** The line kept in the chat, as `agentTools` keeps it: `changeSaid`, a `relay_changed` notice of the reply under way. */
export function tellIn(runtime: Runtime) {
  return (sessionId: string, change: RelayChange): string => {
    const text = changeSaid(change);
    runtime.journal.upsertItem({ sessionId, turnId: runtime.journal.runningTurn(sessionId)?.id ?? null, kind: 'notice', payload: { noticeKind: CHANGED_NOTICE, text } });
    return text;
  };
}

/**
 * The parts Lead is given, made from the screens' own hosts (the Agents page's `teamHost`, the Knowledge page's
 * `knowledgeHost`, Subscriptions' `subscriptionsHost`) and the window's handlers: the app's (src/app/engine/main.ts)
 * and a test's are made here alike, so what Lead does is what the page does.
 */
export function leadPartsOf(input: {
  root(): string | undefined;
  team: { get(): Team; read(name: string, scope: EditScope): { problem: string | null; edit?: AgentEdit }; save(save: AgentSave): { problem: string | null }; remove(name: string, scope: EditScope): { problem: string | null }; reset(name: string): { problem: string | null } };
  knowledge: { save(name: string, settings: TopicSettings): { problem: string | null }; remove(name: string, asked?: boolean): Promise<boolean> };
  subs?: { get(): Subscription[]; update(name: string, version?: string): Promise<void>; readModels(name?: string): Promise<void>; remove(name: string, asked?: boolean): Promise<void> };
  host?: LeadParts['host'];
  topicsChanged?(): void;
  setupChanged?(): void;
}): LeadParts {
  return {
    team: {
      read: (name, scope) => {
        const read = input.team.read(name, scope);
        return read.problem === null && read.edit ? { problem: null, edit: read.edit } : { problem: read.problem ?? `${name} cannot be read` };
      },
      save: (save) => ({ problem: input.team.save(save).problem }),
      get: () => input.team.get(),
      remove: (name, scope) => ({ problem: input.team.remove(name, scope).problem }),
      reset: (name) => ({ problem: input.team.reset(name).problem }),
    },
    topics: {
      list: () => projectAreas(),
      create: (title, description) => {
        const root = input.root();
        if (!root) {
          return { problem: 'no project folder is open' };
        }
        const created = createArea(nodePath.join(recordsRoot(root), 'knowledge'), title, description, 'project', root);
        input.topicsChanged?.();
        return { name: created.name };
      },
      save: (name, settings) => input.knowledge.save(name, settings),
      remove: async (name) => ((await input.knowledge.remove(name, true)) ? { problem: null } : { problem: `there is no topic ${name}` }),
      ...(input.topicsChanged ? { changed: input.topicsChanged } : {}),
    },
    rulesFile: (scope) => (scope === 'app' ? nodePath.join(relayDir(), 'rules.md') : input.root() ? nodePath.join(recordsRoot(input.root() as string), 'rules.md') : undefined),
    ...(input.setupChanged ? { setupChanged: input.setupChanged } : {}),
    ...(input.subs ? { subs: { list: () => (input.subs as NonNullable<typeof input.subs>).get(), update: (name: string, version?: string) => (input.subs as NonNullable<typeof input.subs>).update(name, version), readModels: (name?: string) => (input.subs as NonNullable<typeof input.subs>).readModels(name), remove: (name: string) => (input.subs as NonNullable<typeof input.subs>).remove(name, true) } } : {}),
    ...(input.host ? { host: input.host } : {}),
  };
}
