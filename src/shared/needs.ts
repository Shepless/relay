import type { ChatCopy, Dashboard, NeedsYou, Work } from './contracts/dashboard';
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
  why: 'agree' | 'review' | 'merge' | 'failed' | 'commit' | 'add' | NeedsYou['kind'];
  specPath?: string;
  milestoneId?: string;
  /** What an agent asks, when that is what is waited on: a slice whose own job asks carries it too. */
  ask?: NeedsYou;
  /** For 'add': the copy whose work, from a plain chat, is ready to be added to the project or thrown away. */
  copy?: ChatCopy;
}

export const SLICE_STATE = { building: 'build', checking: 'test', reviewing: 'review', awaiting: 'yours', merging: 'merging', done: 'done', failed: 'failed', stopped: 'stopped' } as const;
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
    return slice.record?.mergeWaits ? 'merge' : null;
  }
  // (with plan review off, a plan is taken as written: nothing waits on the owner)
  return phase === 'plan' && review === 'required' && slice.hasSpec && (slice.status === 'draft' || slice.status === 'drifted') ? 'agree' : null;
}

/** Why a milestone waits on the owner, or null: it is theirs to review, a commit is needed first, or it could not be merged. */
export function milestoneWaits(milestone: Pick<PlanMilestone, 'record'>): 'review' | 'commit' | 'failed' | null {
  const state = milestone.record?.state;
  return state === 'awaiting' ? 'review' : state === 'failed' ? (milestone.record?.failure?.owner === 'commit' ? 'commit' : 'failed') : null;
}

/**
 * How far a milestone is, counted one way for every screen: a slice is done when it is merged (or was ticked off
 * before slices had records). It is complete when every slice is done and its own merge, if it has a record, is done.
 */
export function milestoneProgress(milestone: Pick<PlanMilestone, 'slices' | 'record'>): { done: number; total: number; complete: boolean } {
  const total = milestone.slices.length;
  const done = milestone.slices.filter((slice) => slicePhase(slice) === 'done').length;
  return { done, total, complete: total > 0 && done === total && (!milestone.record || milestone.record.state === 'done') };
}

/**
 * How a milestone stands, as one word and a colour, the same on every screen. `unplanned` is what to say of one
 * with no slices yet (the roadmap's own word for it: "Later", "Up next", "Needs planning").
 */
export function milestoneStanding(milestone: Pick<PlanMilestone, 'slices' | 'record'>, unplanned = 'Not planned yet'): { word: string; tone: 'done' | 'needs' | 'bad' | 'work' | 'quiet' } {
  const { done, total, complete } = milestoneProgress(milestone);
  const state = milestone.record?.state;
  // (merged, then given a new slice: it is not merged as it stands, whatever its record still says until that slice starts)
  if (complete) {
    return { word: state === 'done' ? 'Merged' : 'Done', tone: 'done' };
  }
  if (state === 'merging') {
    return { word: 'Merging', tone: 'work' };
  }
  const waits = milestoneWaits(milestone);
  if (waits) {
    return waits === 'review' ? { word: 'Ready for your review', tone: 'needs' } : waits === 'commit' ? { word: 'Commit first', tone: 'needs' } : { word: 'Not merged', tone: 'bad' };
  }
  if (!total) {
    return { word: unplanned, tone: 'quiet' };
  }
  const phases = milestone.slices.map(slicePhase);
  if (phases.some((phase) => phase === 'build' || phase === 'test' || phase === 'review' || phase === 'merging')) {
    return { word: 'Being built', tone: 'work' };
  }
  return done ? { word: 'In progress', tone: 'work' } : { word: 'Ready to build', tone: 'quiet' };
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
  // Work a plain chat's job finished in its own copy: only the owner adds it to the project (or throws it away)
  // (not one already asked for, waiting its turn or on its way in: shown as such, and nothing to do)
  for (const copy of workToAdd(dashboard).filter((candidate) => !beingAdded(candidate))) {
    needs.push({ key: `add:${copy.runId}`, about: 'chat', why: 'add', copy });
  }
  return needs;
}

/** The copies whose work, from a plain chat, waits for the owner to add it or throw it away: at rest, holding files. */
export const workToAdd = (dashboard: Dashboard | undefined): ChatCopy[] => (dashboard?.copies ?? []).filter((copy) => !copy.working && copy.files > 0);

/** Of those, the ones the owner has already asked to add, waiting their turn or on their way in: nothing is asked of them. */
export const beingAdded = (copy: ChatCopy): boolean => copy.landing?.state === 'waiting' || copy.landing?.state === 'adding';

/** The plain chats with an agent at work: what Home lists under Active beside the slices being built. A slice's own chat is shown as its slice. */
export const chatsAtWork = (dashboard: Dashboard | undefined): Work[] => (dashboard?.now ?? []).filter((work) => !work.slice);

/**
 * How a chat stands, said one way on its row in the list and at the top of its own page: something in it is asked
 * of the owner, an agent in it is working, it is done, or it is simply open. `work` is the engine's reading of
 * the chat (the Dashboard's); a chat too old to be in it stands by its own record.
 */
export type ChatStanding = 'needs' | 'work' | 'done' | 'open';
export function chatStanding(work: { stage: 'working' | 'your_turn' | 'done'; asks: boolean } | undefined, session: { state: string; doneAt?: number | null }): ChatStanding {
  if (work) {
    return work.asks && work.stage !== 'done' ? 'needs' : work.stage === 'working' ? 'work' : work.stage === 'done' ? 'done' : 'open';
  }
  return session.state === 'working' || session.state === 'starting' ? 'work' : session.doneAt ? 'done' : 'open';
}
export const CHAT_WORD: Record<ChatStanding, string> = { needs: 'Needs you', work: 'Working', done: 'Done', open: 'Open' };

/** The chats the owner started in which something is asked of them, or whose work waits for them to add it. */
export const chatsAsking = (needs: Need[]): Set<string> => new Set(needs.flatMap((need) => (need.ask ? [need.ask.chatId] : need.copy ? [need.copy.chatId] : [])));
/** The agents that ask the owner something. */
export const agentsAsking = (needs: Need[]): Set<string> => new Set(needs.flatMap((need) => (need.ask ? [need.ask.agent] : [])));

/**
 * What the owner has to do about a need, by kind, each in its own colour wherever it is shown (the owner,
 * 2026-11-27): something that failed, a question, something to review or add, a plan to agree. The same kinds as
 * Home's action cards; the project switcher and the menu bar colour their dots by them.
 */
export type NeedKind = 'failed' | 'question' | 'review' | 'plan';
/** Most pressing first: what is stuck, what an agent waits on, then the owner's yes. */
export const NEED_KINDS: NeedKind[] = ['failed', 'question', 'review', 'plan'];
export function needKindOf(need: Need): NeedKind {
  if (need.about === 'chat') {
    return need.why === 'add' ? 'review' : 'question';
  }
  if (need.ask) {
    return 'question';
  }
  return need.why === 'failed' ? 'failed' : need.why === 'agree' ? 'plan' : 'review';
}

/** How many needs there are of each kind. */
export function needKinds(needs: Need[]): Record<NeedKind, number> {
  const count: Record<NeedKind, number> = { failed: 0, question: 0, review: 0, plan: 0 };
  for (const need of needs) {
    count[needKindOf(need)] += 1;
  }
  return count;
}
