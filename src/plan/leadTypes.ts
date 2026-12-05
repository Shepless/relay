import type { Said } from '../runtime/orchestration/relayActions';
import type { Runtime } from '../runtime/Runtime';
import type { AgentEdit, AgentSave, EditScope, Team, TeamAgent } from '../shared/contracts/team';
import type { Subscription } from '../shared/contracts/subscriptions';
import type { HostRequestName } from '../shared/contracts/webviewProtocol';
import type { RelayChange } from '../shared/relayChanged';
import type { KnowledgeArea } from '../team/Knowledge';
import type { TopicSettings } from '../team/TopicEdit';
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
    read(name: string, scope: EditScope): { problem: string } | { problem: null; edit: AgentEdit };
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

/** The locals `leadActions` shares with the groups that live in files of their own. */
export interface LeadShared {
  runtime: Runtime;
  plan: ReturnType<typeof createPlan>;
  rootOf: () => string | undefined;
  parts: LeadParts | undefined;
  tell: (sessionId: string, change: RelayChange) => string;
  project: () => string;
  request: (name: Parameters<Runtime['request']>[0], params: unknown) => Promise<string | null>;
  team: () => Team | undefined;
  agentOf: (name: string) => TeamAgent | undefined;
  topicOf: (name: string) => KnowledgeArea | undefined;
}

export const said = (text: string): Said => ({ problem: null, said: text });
export const refused = (problem: string): Said => ({ problem });
export const names = (list: string[]) => list.join(', ');
