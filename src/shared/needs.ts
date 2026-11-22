import type { Dashboard, NeedsYou } from './contracts/dashboard';
import type { Plan, PlanMilestone, PlanSlice } from './contracts/plan';

/**
 * What needs the owner: THE list, and the only rules for it. A slice, a milestone, or something an agent asks.
 * Home's "Needs you", every count, the chat and agent lists and the status bar read this and decide nothing
 * themselves. A rule about what waits on the owner is written here or nowhere (docs/how-relay-works.md).
 */
export interface Need {
  /** The same key wherever it is listed: `slice:<plan>`, `milestone:<id>`, or `need:<chat>:<what>` for what an agent asks. */
  key: string;
  about: 'slice' | 'milestone' | 'chat';
  /**
   * Why it waits: a plan to agree, the owner's review, a merge only they can start, a failure, a commit to make first,
   * or what an agent asks (an answer, a decision, a chat that was cut off or stopped).
   */
  why: 'agree' | 'review' | 'merge' | 'failed' | 'commit' | NeedsYou['kind'];
  specPath?: string;
  milestoneId?: string;
  /** What an agent asks, when that is what is waited on: a slice whose own job asks carries it too. */
  ask?: NeedsYou;
}

export const SLICE_STATE = { building: 'build', checking: 'test', reviewing: 'review', awaiting: 'yours', merging: 'merging', done: 'done', failed: 'failed' } as const;
export type SlicePhase = 'plan' | (typeof SLICE_STATE)[keyof typeof SLICE_STATE];

/** Where a slice is, from its record: the one reading of it. */
export function slicePhase(slice: Pick<PlanSlice, 'record' | 'checked'>): SlicePhase {
  return slice.record ? SLICE_STATE[slice.record.state] : slice.checked ? 'done' : 'plan';
}

/**
 * Why a slice waits on the owner by its own standing, or null when it does not: it failed, it waits for their
 * review, it is approved with merging by itself turned off, or its plan is theirs to agree (whether or not it
 * also waits for another slice: agreeing it now is what lets it start when its turn comes).
 */
export function sliceWaits(slice: Pick<PlanSlice, 'record' | 'checked' | 'hasSpec' | 'status'>, review: 'required' | 'off' = 'required'): 'failed' | 'review' | 'merge' | 'agree' | null {
  const phase = slicePhase(slice);
  if (phase === 'failed') {
    return 'failed';
  }
  if (phase === 'yours') {
    return 'review';
  }
  if (phase === 'merging') {
    return /^waiting for you/.test(slice.record?.detail ?? '') ? 'merge' : null;
  }
  // (with plan review off, a plan is taken as written: nothing waits on the owner)
  return phase === 'plan' && review === 'required' && slice.hasSpec && (slice.status === 'draft' || slice.status === 'drifted') ? 'agree' : null;
}

/** Why a milestone waits on the owner, or null: it is theirs to review, a commit is needed first, or it could not be merged. */
export function milestoneWaits(milestone: Pick<PlanMilestone, 'record'>): 'review' | 'commit' | 'failed' | null {
  const state = milestone.record?.state;
  return state === 'awaiting' ? 'review' : state === 'failed' ? (/^commit first\b/i.test(milestone.record?.reason ?? '') ? 'commit' : 'failed') : null;
}

/** The key of something an agent asks: the same in the list and on every row made from it. */
export const askKey = (need: Pick<NeedsYou, 'sessionId' | 'questionId' | 'gateId' | 'kind'>): string => `need:${need.sessionId}:${need.questionId ?? need.gateId ?? need.kind}`;

/** Something asked, as far as tying it to a slice goes. */
export interface Asked {
  key: string;
  chatId?: string;
  runId?: string | null;
  /** A question or a decision (true), not a chat that was cut off or stopped. */
  asks?: boolean;
}

/**
 * Which slice each thing asked belongs to: a question (not a chat that was cut off or failed) asked in a slice's
 * own job; or, when it names no job, in its chat, as long as no other slice that is still open shares that chat.
 * A slice takes one. What is left belongs to no slice.
 */
export function asksOfSlices(slices: Pick<PlanSlice, 'specPath' | 'record' | 'checked' | 'chatId' | 'sessionId'>[], asked: Asked[]): Map<string, string> {
  const taken = new Set<string>();
  const tied = new Map<string, string>();
  const chatOf = (slice: (typeof slices)[number]) => slice.chatId ?? slice.sessionId;
  const open = slices.filter((slice) => slicePhase(slice) !== 'done');
  for (const slice of open) {
    const chat = chatOf(slice);
    const runId = slice.record?.runId;
    const mine = asked.find((candidate) => candidate.asks !== false && !taken.has(candidate.key) && (candidate.runId ? candidate.runId === runId : !!chat && candidate.chatId === chat && open.filter((other) => chatOf(other) === chat).length === 1));
    if (mine) {
      taken.add(mine.key);
      tied.set(slice.specPath, mine.key);
    }
  }
  return tied;
}

/** Everything that needs the owner, each thing once: slices in the roadmap's order, then milestones, then what agents ask that is no slice's. */
export function needsOf(plan: Plan | undefined, dashboard: Dashboard | undefined): Need[] {
  const asks = (dashboard?.needsYou ?? []).map((ask) => ({ key: askKey(ask), chatId: ask.chatId, runId: ask.runId, asks: ask.kind === 'answer' || ask.kind === 'decision', ask }));
  const slices = (plan?.milestones ?? []).flatMap((milestone) => milestone.slices);
  const tied = asksOfSlices(slices, asks);
  const needs: Need[] = [];
  for (const slice of slices) {
    const asked = asks.find((candidate) => candidate.key === tied.get(slice.specPath));
    const why = asked ? asked.ask.kind : slicePhase(slice) === 'done' ? null : sliceWaits(slice, plan?.planReview ?? 'required');
    if (why) {
      needs.push({ key: `slice:${slice.specPath}`, about: 'slice', why, specPath: slice.specPath, ...(asked ? { ask: asked.ask } : {}) });
    }
  }
  for (const milestone of plan?.milestones ?? []) {
    const why = milestoneWaits(milestone);
    if (why) {
      needs.push({ key: `milestone:${milestone.id}`, about: 'milestone', why, milestoneId: milestone.id });
    }
  }
  const taken = new Set(tied.values());
  for (const asked of asks.filter((candidate) => !taken.has(candidate.key))) {
    needs.push({ key: asked.key, about: 'chat', why: asked.ask.kind, ask: asked.ask });
  }
  return needs;
}

/** The chats the owner started in which something is asked of them. */
export const chatsAsking = (needs: Need[]): Set<string> => new Set(needs.flatMap((need) => (need.ask ? [need.ask.chatId] : [])));
/** The agents that ask the owner something. */
export const agentsAsking = (needs: Need[]): Set<string> => new Set(needs.flatMap((need) => (need.ask ? [need.ask.agent] : [])));
