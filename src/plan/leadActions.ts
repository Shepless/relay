import * as nodePath from 'node:path';
import type { RelayActions } from '../runtime/orchestration/relayActions';
import { recordsRoot } from '../runtime/records';
import type { Runtime } from '../runtime/Runtime';
import type { AgentEdit, AgentSave, EditScope, Team, TeamAgent } from '../shared/contracts/team';
import type { Subscription } from '../shared/contracts/subscriptions';
import { CHANGED_NOTICE, changeSaid, type RelayChange } from '../shared/relayChanged';
import { createArea, type KnowledgeArea } from '../team/Knowledge';
import { projectAreas } from '../team/AgentKnowledge';
import { relayDir } from '../utils/RelayHome';
import type { TopicSettings } from '../team/TopicEdit';
import type { createPlan } from './PlanService';
import { listenForCards, putCard, type PutCard } from './leadCards';
import type { LeadParts, LeadShared } from './leadTypes';
import { agentActions } from './leadAgents';
import { topicActions } from './leadTopics';
import { chatActions } from './leadChats';
import { setupActions } from './leadSetup';
import { planActions } from './leadPlanActs';

export type { LeadParts, LeadShared } from './leadTypes';
export { cardWaits, doStep, listenForCards, putCard, type OwnerCard, type PutCard, type Step } from './leadCards';

export { fallbacksProblem, KEPT_AGENTS } from './leadAgents';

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
export function leadActions(runtime: Runtime, plan: ReturnType<typeof createPlan>, rootOf: () => string | undefined, parts: LeadParts | undefined, tell: (sessionId: string, change: RelayChange) => string, _runners: () => string[] | undefined): LeadActions & { card: PutCard } {
  const project = () => nodePath.basename(rootOf() ?? '') || 'the project';
  const request = async (name: Parameters<Runtime['request']>[0], params: unknown): Promise<string | null> => {
    const answer = await runtime.request(name, params);
    if (!answer.ok) {
      return answer.error.issues[0] || 'it could not be done';
    }
    const value = answer.value as { problem?: unknown } | null;
    return value && typeof value === 'object' && typeof value.problem === 'string' ? value.problem : null;
  };

  // ---- The Agents page -----------------------------------------------------------------------------------
  const team = () => parts?.team?.get?.();
  const agentOf = (name: string): TeamAgent | undefined => team()?.agents.find((agent) => agent.name === name) ?? team()?.agents.find((agent) => agent.name.toLowerCase() === name.trim().toLowerCase());

  // ---- The Knowledge page --------------------------------------------------------------------------------
  const topicOf = (name: string): KnowledgeArea | undefined => {
    const all = parts?.topics?.list() ?? [];
    return all.find((area) => area.name === name) ?? all.find((area) => area.title.toLowerCase() === name.trim().toLowerCase());
  };
  const shared: LeadShared = { runtime, plan, rootOf, parts, tell, project, request, team, agentOf, topicOf };
  const card = putCard(shared);
  listenForCards(shared);

  return {
    card,
    ...agentActions(shared, card),

    ...topicActions(shared, card),

    ...setupActions(shared, card),

    ...chatActions(shared, card),

    ...planActions(shared, card),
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
