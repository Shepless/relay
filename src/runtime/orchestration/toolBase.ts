import { z } from 'zod';
import type { Session } from '../../shared/contracts/journal';
import type { Touch } from '../../shared/touched';
import type { Outcome } from '../store/StoreCore';
import type { Orchestrator } from './Orchestrator';
import type { RelayActions, Said } from './relayActions';

/** A knowledge pack as the tools hand it out (brief, section 12). */
export interface KnowledgePack {
  name: string;
  /** One line: what it covers and when to read it. */
  summary: string;
  text: string;
  hash: string;
  /** False for a pack that is not this agent's own: left out of its first message's list, still readable by name. */
  concerns?: boolean;
}

export interface ToolContext {
  orchestrator: Orchestrator;
  session(id: string): Session | undefined;
  /** The packs that match a session's agent. */
  knowledge(session: Session): KnowledgePack[];
  /** Records that a session was given a pack at a hash; false when it already had it. */
  recordDelivery(sessionId: string, pack: KnowledgePack): boolean;
  /** Adds to the project's knowledge at once; only one that could not be written is kept for the user to deal with. */
  propose(caller: string, input: { kind: 'note' | 'topic'; topic?: string; title?: string; text: string; why?: string }): Outcome<Record<string, unknown>>;
  /** Earlier messages of the caller's own chat, read back: by words, or the latest before it was started fresh. */
  history?(caller: string, input: { search?: string; last?: number }): Outcome<Record<string, unknown>>;
  /** True when the session may coordinate workers of its own (the depth limit). */
  mayCoordinate(session: Session): boolean;
  /**
   * True when the session is building a slice: it, or the chat it works for, is in charge of a slice's job. Only
   * there are builds started by hand; anywhere else a change to the project is a slice (B.1). Without it: anywhere.
   */
  buildsSlice?(session: Session): boolean;
  /** The session's agent is set to read only: it may look at the roadmap and the project through Relay, not change them. */
  readOnly?(session: Session): boolean;
  /**
   * The session is the agent in charge (the team's default agent, Lead) in a chat of its own: the only one given the
   * tools that change how the project runs and is built, its settings, and what the owner must say go to. Without it: none.
   */
  leads?(session: Session): boolean;
  /**
   * The session works on a project of the new core (docs/plans/relay-core.md): its slices are built, checked and
   * merged by Relay's pipeline, so the old ways of building and deciding by hand (`OLD_CORE_TOOLS`) are not offered.
   */
  newCore?(session: Session): boolean;
  /** What Relay's screens can do with the roadmap, the product and the project (see relayActions.ts). Absent without a host. */
  relay?(): RelayActions | undefined;
  /** Told what a call of the caller's that went through touched (`TOUCHES`): kept with its turn, for the links under its reply. */
  touched?(caller: string, touches: Touch[]): void;
  /** The procedures the runtime runs itself: each returns at once and reports by mail. */
  procedures: {
    consult(caller: string, input: { agent: string; question: string }): Outcome<Record<string, unknown>>;
    check(caller: string, input: { runId: string }): Outcome<Record<string, unknown>>;
    roadmapStatus(caller: string): Outcome<Record<string, unknown>>;
    writeReport(caller: string, input: { title: string; content: string }): Outcome<Record<string, unknown>>;
    saveDesign(caller: string, input: { feature: string; files: { name: string; text: string }[] }): Outcome<Record<string, unknown>>;
    taskDone(caller: string, input: { task: number }): Outcome<Record<string, unknown>>;
  };
}

export type Reply = Outcome<Record<string, unknown>> | Promise<Outcome<Record<string, unknown>>>;
/** 'chat': an agent the user talks to (never one given a task by another agent). 'lead': the agent in charge, in such a chat (`leads`). */
export type Audience = 'coordinator' | 'worker' | 'chat' | 'lead' | 'any';

export interface Tool<S extends z.ZodObject = z.ZodObject> {
  name: string;
  audience: Audience;
  description: string;
  input: S;
  run(context: ToolContext, caller: string, args: z.infer<S>): Reply;
}

export const tool = <S extends z.ZodObject>(definition: Tool<S>): Tool => definition as unknown as Tool;
export const id = (what: string) => z.string().min(1).describe(what);
export const SLICE = 'The slice, by the path of its plan file as roadmap_status shows it (".relay/milestones/M1/03-parentheses.md").';
export const MILESTONE = 'The milestone, by its id as roadmap_status shows it ("M1").';

/** Runs one of Relay's own actions for an agent, with who asked. Its answer is plain text. */
export async function relay(context: ToolContext, caller: string, act: (actions: RelayActions, who: { sessionId: string; agent: string; chat: string }) => Promise<Said>): Promise<Outcome<Record<string, unknown>>> {
  const session = context.session(caller);
  const actions = context.relay?.();
  if (!session || !actions) {
    return { ok: false, reason: 'conflict', detail: 'Relay\'s roadmap and project tools are not available here' };
  }
  const said = await act(actions, { sessionId: caller, agent: session.agentName, chat: (typeof session.runner?.title === 'string' && session.runner.title) || session.agentName });
  return said.problem ? { ok: false, reason: 'conflict', detail: said.problem } : { ok: true, value: { text: said.said ?? 'Done.' } };
}

