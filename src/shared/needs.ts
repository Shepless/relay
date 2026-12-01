import type { Dashboard, LimitStop, NeedsYou, Work } from './contracts/dashboard';
import type { Plan, PlanMilestone, PlanSlice } from './contracts/plan';

/**
 * What needs the owner: THE list, and the only rules for it (docs/plans/relay-core.md, rule 5). It is exactly: a
 * question an agent asks; a milestone that is ready to release (their go is the final approval); a usage limit that
 * has stopped work; and a failure Relay could not settle after its own tries. Nothing waits for the owner before a
 * merge: no plan to agree, no review, no merge to start, no commit to
 * make first. "Needs you", every count, the chat and agent lists and the menu bar read this and decide nothing
 * themselves. A rule about what waits on the owner is written here or nowhere (docs/how-relay-works.md).
 */
export interface Need {
  /** The same key wherever it is listed: `slice:<plan>`, `milestone:<id>`, `release:<milestone>`, `limit:<AI tool>`, or `need:<chat>:<what>` for what an agent asks. */
  key: string;
  about: 'slice' | 'milestone' | 'chat' | 'limit';
  /**
   * Why it waits: a failure Relay could not settle, a slice its check and its builder could not settle (a new plan,
   * or stop it), a milestone ready to release (or whose release failed), a usage limit that has stopped work, or what an agent asks (an answer, a decision, a chat that was
   * cut off or stopped). Never a suggestion of Relay's own: that is a note in the project's chat.
   */
  why: 'failed' | 'settle' | 'release' | 'limit' | NeedsYou['kind'];
  specPath?: string;
  milestoneId?: string;
  /** The usage limit that stopped work, when that is what it is. */
  limit?: LimitStop;
  /** What an agent asks, when that is what is waited on: a slice whose own job asks carries it too. */
  ask?: NeedsYou;
  /** Several questions of one agent's own, open at once: one thing to answer, together (`ask` is the first of them). */
  deck?: NeedsYou[];
}

// (`awaiting` is a state only a store from before 2026-11-29 can hold, when a slice could wait for the owner's review
// before its merge: such a slice is merged when Relay starts, and is shown as being merged until then)
export const SLICE_STATE = { building: 'build', checking: 'test', reviewing: 'review', awaiting: 'merging', merging: 'merging', done: 'done', failed: 'failed', stopped: 'stopped' } as const;
export type SlicePhase = 'plan' | (typeof SLICE_STATE)[keyof typeof SLICE_STATE];

/** Where a slice is, from its record: the one reading of it. */
export function slicePhase(slice: Pick<PlanSlice, 'record' | 'checked'>): SlicePhase {
  return slice.record ? SLICE_STATE[slice.record.state] : slice.checked ? 'done' : 'plan';
}

/**
 * Why a slice waits on the owner by its own standing, or null when it does not: only when it failed and Relay could
 * not settle it by itself. A plan is never theirs to agree, and nothing waits for them before a merge.
 */
export function sliceWaits(slice: Pick<PlanSlice, 'record' | 'checked'>): 'failed' | 'settle' | null {
  if (slicePhase(slice) !== 'failed') {
    return null;
  }
  // (its check and its builder could not settle it: not a failure to fix, a choice between a new plan and stopping)
  return slice.record?.failure?.owner === 'settle' ? 'settle' : 'failed';
}

/** Why a milestone waits on the owner, or null: only when work an earlier version left on its branch could not be merged. */
export function milestoneWaits(milestone: Pick<PlanMilestone, 'record'>): 'failed' | null {
  return milestone.record?.state === 'failed' ? 'failed' : null;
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
export function milestoneStanding(milestone: Pick<PlanMilestone, 'slices' | 'record' | 'release'>, unplanned = 'Not planned yet'): { word: string; tone: 'done' | 'needs' | 'bad' | 'work' | 'quiet' } {
  const { done, total, complete } = milestoneProgress(milestone);
  const state = milestone.record?.state;
  // (merged, then given a new slice: it is not merged as it stands, whatever its record still says until that slice starts)
  if (complete) {
    // Every slice is in: its release is the last step (rule 7). Ready until the owner's go; "Not yet" keeps it ready, quietly
    const release = milestone.release;
    if (release) {
      return release.state === 'released'
        ? { word: `Released${release.version ? ` ${release.version}` : ''}`, tone: 'done' }
        : release.state === 'releasing'
          ? { word: 'Releasing', tone: 'work' }
          : release.state === 'failed'
            ? { word: 'Release failed', tone: 'bad' }
            : { word: 'Ready to release', tone: release.notYet ? 'quiet' : 'needs' };
    }
    return { word: state === 'done' ? 'Merged' : 'Done', tone: 'done' };
  }
  if (state === 'merging') {
    return { word: 'Merging', tone: 'work' };
  }
  if (milestoneWaits(milestone)) {
    return { word: 'Not merged', tone: 'bad' };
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

/**
 * Every word of dismissing a card in "Needs you", decided here only (the owner, 2026-11-30: every card can be
 * dismissed). A question dismissed is cancelled and its agent told `answer`; a chat that has a problem or was cut off
 * is left as it is (settled), with one quiet line in it. `helperEnded` is the line of a helper whose job ended first.
 */
export const DISMISS = {
  label: 'Dismiss',
  /** What the control says on hover, on a question's card and on a problem's. */
  question: 'Dismiss: the agent is told you won\'t answer',
  problem: 'Dismiss: the chat is left as it is',
  /** What the agent that asked is told. */
  answer: 'The owner dismissed this question.',
  /** The quiet lines in the chat that was left as it was. */
  dismissed: 'Dismissed, so it was left as it was.',
  helperEnded: 'Its job ended, so it was left as it was.',
  closed: 'Closed, so it was left as it was.',
  /** Lead may dismiss a problem or a cut-off chat, never a question: the owner's answer is theirs. */
  ownersOnly: 'a question is the owner\'s to answer or dismiss: Lead never does either for them',
} as const;

/** The key of something an agent asks: the same in the list and on every row made from it. */
export const askKey = (need: Pick<NeedsYou, 'sessionId' | 'questionId' | 'gateId' | 'kind'>): string => `need:${need.sessionId}:${need.questionId ?? need.gateId ?? need.kind}`;

/** The key of several questions one agent asks at once: one thing in the list, whichever of them is first. */
export const deckKey = (sessionId: string): string => `need:${sessionId}:questions`;

/**
 * What agents ask, each thing once, in the order asked: one by one, except that several questions of one agent's
 * own that are open at once (`own`: asked with its `ask_user`, not a card that guards something) are one thing, a
 * deck, answered together. Never what the agent in charge asks in the project's own chat (`projectAsks`).
 */
export function asksOf(dashboard: Dashboard | undefined): { key: string; ask: NeedsYou; deck?: NeedsYou[] }[] {
  const own = new Set(dashboard?.projectChats ?? []);
  const asks = (dashboard?.needsYou ?? []).filter((ask) => !own.has(ask.sessionId));
  const together = (ask: NeedsYou) => (ask.own === true && ask.kind === 'answer' ? asks.filter((other) => other.own === true && other.kind === 'answer' && other.sessionId === ask.sessionId) : [ask]);
  const out: { key: string; ask: NeedsYou; deck?: NeedsYou[] }[] = [];
  for (const ask of asks) {
    const deck = together(ask);
    if (deck.length < 2) {
      out.push({ key: askKey(ask), ask });
    } else if (deck[0] === ask) {
      out.push({ key: deckKey(ask.sessionId), ask, deck });
    }
  }
  return out;
}

/** The key of a milestone's release that waits for the owner's go (or failed). */
export const releaseKey = (milestoneId: string): string => `release:${milestoneId}`;

/**
 * Whether a milestone's release waits on the owner: it is ready, or it failed, and they have not said "Not yet".
 * Decided on read from the milestone as it stands: one given a slice since it was prepared does not wait.
 */
export const releaseWaits = (milestone: Pick<PlanMilestone, 'release' | 'slices' | 'record'>): boolean => !!milestone.release && !milestone.release.notYet && (milestone.release.state === 'ready' || milestone.release.state === 'failed') && milestoneProgress(milestone).complete;

/** The key of a usage limit that has stopped work: one for each AI tool. */
export const limitKey = (runnerKind: string): string => `limit:${runnerKind}`;

/** Something asked, as far as tying it to a slice goes. */
export interface Asked {
  key: string;
  chatId?: string;
  runId?: string | null;
  /** A question or a decision (true), not a chat that was cut off or stopped. */
  asks?: boolean;
  /** The slice the chat it was asked in builds (`NeedsYou.specPath`): it is that slice's, and no other's. */
  specPath?: string;
}

/**
 * Which slice each thing asked belongs to, decided here only: a question (not a chat that was cut off or failed)
 * asked in a chat that builds a slice is that slice's (`specPath`); else one asked in a slice's own job; or, when it
 * names no job, in its chat, as long as no other slice that is still open shares that chat. A slice takes one. What
 * is left belongs to no slice, and is filed under "Chat". A slice that is done or stopped asks nothing: its questions
 * are withdrawn with it (the engine, `Runtime.withdrawSliceQuestions`), and none is ever shown on it as waiting.
 */
export function asksOfSlices(slices: Pick<PlanSlice, 'specPath' | 'record' | 'checked' | 'chatId' | 'sessionId'>[], asked: Asked[]): Map<string, string> {
  const taken = new Set<string>();
  const tied = new Map<string, string>();
  const chatOf = (slice: (typeof slices)[number]) => slice.chatId ?? slice.sessionId;
  const open = slices.filter((slice) => slicePhase(slice) !== 'done' && slicePhase(slice) !== 'stopped');
  for (const slice of open) {
    const chat = chatOf(slice);
    const runId = slice.record?.runId;
    const mine = asked.find((candidate) => candidate.asks !== false && !taken.has(candidate.key) && (candidate.specPath ? candidate.specPath === slice.specPath : candidate.runId ? candidate.runId === runId : !!chat && candidate.chatId === chat && open.filter((other) => chatOf(other) === chat).length === 1));
    if (mine) {
      taken.add(mine.key);
      tied.set(slice.specPath, mine.key);
    }
  }
  return tied;
}

/**
 * What the agent in charge itself asks in the project's own chat (or that this chat was cut off or has a problem).
 * It is read and answered in the conversation on the Project page, where it was asked, so it is no card in "Needs
 * you"; it adds one to the count on the rail's Project, and to nothing else.
 */
export function projectAsks(dashboard: Dashboard | undefined): NeedsYou[] {
  const own = new Set(dashboard?.projectChats ?? []);
  return (dashboard?.needsYou ?? []).filter((ask) => own.has(ask.sessionId));
}

/** How many things wait on the owner in a project, as the rail's Project, the project switcher and the menu bar count them: the cards of "Needs you", and one more while the agent in charge itself asks in the project's chat. */
export const needsCount = (needs: Need[], dashboard: Dashboard | undefined): number => needs.length + (projectAsks(dashboard).length ? 1 : 0);

/**
 * Everything that needs the owner, each thing once: slices in the roadmap's order, then milestones (one that could not
 * be merged, one ready to release), then a usage limit that has stopped work, then what agents ask that is no slice's. What the agent in charge asks in the
 * project's own chat is answered there (`projectAsks`), and what Relay itself suggests is a note in that chat.
 */
export function needsOf(plan: Plan | undefined, dashboard: Dashboard | undefined): Need[] {
  const asks = asksOf(dashboard).map(({ key, ask, deck }) => ({ key, chatId: ask.chatId, runId: ask.runId, specPath: ask.specPath, asks: ask.kind === 'answer' || ask.kind === 'decision', ask, deck }));
  const slices = (plan?.milestones ?? []).flatMap((milestone) => milestone.slices);
  const tied = asksOfSlices(slices, asks);
  const needs: Need[] = [];
  for (const slice of slices) {
    const asked = asks.find((candidate) => candidate.key === tied.get(slice.specPath));
    const why = asked ? asked.ask.kind : sliceWaits(slice);
    if (why) {
      needs.push({ key: `slice:${slice.specPath}`, about: 'slice', why, specPath: slice.specPath, ...(asked ? { ask: asked.ask, ...(asked.deck ? { deck: asked.deck } : {}) } : {}) });
    }
  }
  for (const milestone of plan?.milestones ?? []) {
    const why = milestoneWaits(milestone);
    if (why) {
      needs.push({ key: `milestone:${milestone.id}`, about: 'milestone', why, milestoneId: milestone.id });
    }
  }
  // (a milestone whose last slice is merged: ready to release, the owner's go; or its release failed)
  for (const milestone of (plan?.milestones ?? []).filter(releaseWaits)) {
    needs.push({ key: releaseKey(milestone.id), about: 'milestone', why: 'release', milestoneId: milestone.id });
  }
  // (a usage limit that has stopped work: one thing for each AI tool that is out, whoever was stopped by it)
  for (const limit of dashboard?.limits ?? []) {
    needs.push({ key: limitKey(limit.runnerKind), about: 'limit', why: 'limit', limit });
  }
  const taken = new Set(tied.values());
  for (const asked of asks.filter((candidate) => !taken.has(candidate.key))) {
    needs.push({ key: asked.key, about: 'chat', why: asked.ask.kind, ask: asked.ask, ...(asked.deck ? { deck: asked.deck } : {}) });
  }
  return needs;
}

/**
 * The plain chats with an agent at work: what the Project page lists under "Working now" beside the slices being
 * built. A slice's own chat is shown as its slice; the project's own chat is the conversation beside the list.
 */
export const chatsAtWork = (dashboard: Dashboard | undefined): Work[] => (dashboard?.now ?? []).filter((work) => !work.slice && !(dashboard?.projectChats ?? []).includes(work.sessionId));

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

/** The chats the owner started in which something is asked of them. */
export const chatsAsking = (needs: Need[]): Set<string> => new Set(needs.flatMap((need) => (need.ask ? [need.ask.chatId] : [])));
/** The agents that ask the owner something. */
export const agentsAsking = (needs: Need[]): Set<string> => new Set(needs.flatMap((need) => (need.ask ? [need.ask.agent] : [])));

/**
 * What the owner has to do about a need, by kind, each in its own colour wherever it is shown (the owner,
 * 2026-11-27; the kinds as they are since 2026-11-29): something that failed, a usage limit that has stopped work,
 * a question, a milestone ready to release. The same kinds as the cards of "Needs you"; the project switcher and the menu bar colour their dots
 * by them.
 */
export type NeedKind = 'failed' | 'question' | 'limit' | 'release';
/** Most pressing first: what is stuck, what has stopped, what an agent waits on, then the owner's go. */
export const NEED_KINDS: NeedKind[] = ['failed', 'limit', 'question', 'release'];
/** What a chat's need is: a question or a decision is a question; a chat that was cut off or has a problem, a failure (red). */
export const chatNeedKind = (kind: NeedsYou['kind']): 'question' | 'failed' => (kind === 'cut_off' || kind === 'failed' ? 'failed' : 'question');
export function needKindOf(need: Need): NeedKind {
  if (need.about === 'limit') {
    return 'limit';
  }
  if (need.why === 'release') {
    return 'release';
  }
  if (need.about === 'chat' && need.ask) {
    return chatNeedKind(need.ask.kind);
  }
  if (need.about === 'chat' || need.ask || need.why === 'settle') {
    return 'question';
  }
  return 'failed';
}

/** How many needs there are of each kind. */
export function needKinds(needs: Need[]): Record<NeedKind, number> {
  const count: Record<NeedKind, number> = { failed: 0, question: 0, limit: 0, release: 0 };
  for (const need of needs) {
    count[needKindOf(need)] += 1;
  }
  return count;
}

/**
 * Everything waiting on the owner in one project, counted and classified one way (for the rail, the project switcher,
 * the menu bar and notifications): the cards of "Needs you", plus one more while the project's own chat asks or has a
 * problem (classified via `chatNeedKind`: `'failed'` if any ask in it failed or was cut off, else `'question'`).
 */
export function projectNeedsSummary(plan: Plan | undefined, dashboard: Dashboard | undefined): { count: number; kinds: Record<NeedKind, number>; asks: NeedsYou[] } {
  const needs = needsOf(plan, dashboard);
  const asks = projectAsks(dashboard);
  const kinds = needKinds(needs);
  if (asks.length) {
    if (asks.some((ask) => chatNeedKind(ask.kind) === 'failed')) {
      kinds.failed += 1;
    } else {
      kinds.question += 1;
    }
  }
  return { count: needs.length + (asks.length ? 1 : 0), kinds, asks };
}
