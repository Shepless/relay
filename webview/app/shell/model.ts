import type { QuestionUpload, UploadedFileRef } from '../../../src/shared/contracts/items';
import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import { PHASE_WORD, SIDE_REQUESTS } from '../../../src/shared/contracts/slices';
import { SLICE_STATE as STATE_PHASE, milestoneProgress, milestoneStanding, slicePhase, sliceWaits } from '../../../src/shared/needs';
import type { ReplyLink } from '../../../src/shared/touched';
import { numberOf, tagOf } from '../../../src/shared/sliceTag';
import { lastedSaid, nowLine } from '../../../src/shared/core';
import type { DeckAsk } from '../next/Needs';
import { actionOf, type ActionKind } from './modelBoard';
export { ACTION_WORD, BOARD_COLUMNS, actionOf, boardColumnOf, boardMove, startAllOf, type ActionKind, type BoardColumn, type BoardMove } from './modelBoard';
export { chatRows, deletedSaid, oldChats, worksOn, type ChatRow } from './modelChats';
export { LINK_WORD, linksOf, type SliceLinkKind } from './modelLinks';
export { runSaid, serviceSaid } from './modelRun';
export { KIND_WORD, checksOf, onTheWay, reachedAt } from './modelSliceHistory';
export { listedKeys, withQuestions } from './modelQuestions';

/**
 * The phases of a slice, and the only words for where it is (docs/look-and-feel.md). "Check" is the independent check
 * of the change, sized to it (stage 4). Nothing in a slice's way is the owner's: a slice that passes its tests and its
 * check is merged (docs/plans/relay-core.md, decision 1), and they look at it once it is in.
 */
export type Phase = 'plan' | 'build' | 'test' | 'review' | 'merging' | 'done' | 'failed' | 'stopped';
/**
 * The steps of a slice's way, in order, as the row under its title shows them: Plan → Build → Test → Check → Merged.
 * Failing and being stopped are not steps of it; being merged is the last step while it happens (`stepOf`).
 */
export type Step = 'plan' | 'build' | 'test' | 'review' | 'done';
export const PHASES: Step[] = ['plan', 'build', 'test', 'review', 'done'];
/** The step a phase is shown at: a slice being merged is at its last step, which is said as "Merging" until it is in. */
export const stepOf = (phase: Exclude<Phase, 'failed' | 'stopped'>): Step => (phase === 'merging' ? 'done' : phase);
/** (the words themselves are the engine's, said once: PHASE_WORD in src/shared/contracts/slices.ts) */
export const PHASE_NAME: Record<Phase, string> = { plan: PHASE_WORD.planned, build: PHASE_WORD.building, test: PHASE_WORD.checking, review: PHASE_WORD.reviewing, merging: PHASE_WORD.merging, done: PHASE_WORD.done, failed: PHASE_WORD.failed, stopped: PHASE_WORD.stopped };
/** A step's name in the row: the last one is "Merged" (and "Merging" while that is under way). */
export const stepName = (step: Step, merging = false): string => (step === 'done' ? (merging ? PHASE_WORD.merging : 'Merged') : PHASE_NAME[step]);
export const PHASE_MEANS: Record<Step, string> = {
  plan: 'What it is for and what done means, written before any code',
  build: 'Built on its own branch, in its own copy',
  test: "Relay runs the project's tests on exactly what was built",
  review: 'One independent check, sized to the change. Its first question: does each check have a test that really proves it, and did it pass?',
  done: 'Added into your project by Relay once it is proven; a clash is settled by its builder. Done means merged, nothing else',
};

/** (the reading of a slice's record is the shared one: see src/shared/needs.ts) */
export const phaseOf: (slice: Pick<PlanSlice, 'record' | 'checked'>) => Phase = slicePhase;

/** Where a slice is listed: it needs the owner, it is being worked on, it can be started, it is done, or it waits its turn. */
export type Group = 'needs' | 'active' | 'next' | 'done' | 'later';

/** One question as a card answers it: who asks, the question whole, its answers, and (an agent's own question) the owner's own words. */
export interface QuestionAsk {
  /** The question's own id, when it has one: what the screen keeps an answered card hidden by. */
  id?: string;
  who: string;
  text: string;
  options: { id: string; label: string; description?: string }[];
  upload?: QuestionUpload;
  pick(optionId: string, files?: UploadedFileRef[]): void | Promise<boolean>;
  say?(text: string, files?: UploadedFileRef[]): void | Promise<boolean>;
  /** When it was asked. */
  at?: number;
  /** Dismissed without an answer: its agent is told the owner dismissed it (`DISMISS`). */
  dismiss?(): void;
}

export interface SliceEntry {
  slice: PlanSlice;
  milestone: PlanMilestone;
  /** Its number, as its spec file gives it ("04"), or its place in its milestone. */
  n: string;
  phase: Phase;
  group: Group;
  /** When it last moved, when that is known. */
  at: number | null;
  /** Something an agent of its job asks the owner: the slice waits for that answer, whatever else its record says. */
  question?: { key: string; title: string; meta?: string; actions: { label: string; run(): void; quiet?: boolean; title?: string }[]; open?(): void; chat?: { sessionId: string; questionId: string | null }; /** The question, to answer in place (see `InboxRow.ask`). */ ask?: QuestionAsk; /** Several questions at once: how many. Answered together, in the chat they were asked in. */ deck?: number; /** Those questions, each whole, to answer together (see `InboxRow.deckAsk`). */ deckAsk?: DeckAsk };
}

/** (a slice's number and a milestone's tag are the shared rule: src/shared/sliceTag.ts) */
export { numberOf, tagOf };

export function groupOf(slice: PlanSlice, milestone: Pick<PlanMilestone, 'ready'>): Group {
  const phase = phaseOf(slice);
  if (phase === 'done') {
    return 'done';
  }
  // (whether it waits on the owner is decided in one place, for every screen: src/shared/needs.ts)
  if (sliceWaits(slice)) {
    return 'needs';
  }
  // (stopped by the owner: not at work, and ready to be built again from its kept work)
  if (phase === 'stopped') {
    return 'next';
  }
  if (phase !== 'plan') {
    return 'active';
  }
  return milestone.ready.includes(slice.specPath) ? 'next' : 'later';
}

/** Every slice of the roadmap, in its order, with where it is listed. */
export function entriesOf(plan: Plan | undefined): SliceEntry[] {
  return (plan?.milestones ?? []).flatMap((milestone) =>
    milestone.slices.map((slice, index) => ({ slice, milestone, n: numberOf(slice, index), phase: phaseOf(slice), group: groupOf(slice, milestone), at: slice.record?.updatedAt ?? null })),
  );
}

/** The slices of one group, the one that moved last first (done ones: merged last first). */
export function inGroup(entries: SliceEntry[], group: Group): SliceEntry[] {
  const listed = entries.filter((entry) => entry.group === group);
  return group === 'next' || group === 'later' ? listed : [...listed].sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
}

/** A slice's one status line, the same wherever it is shown. */
export function lineOf(slice: Pick<PlanSlice, 'line' | 'record' | 'checked'>): string {
  return slice.line ?? PHASE_NAME[phaseOf(slice)];
}

/** The slice shown when none was picked: the first that needs the owner, else one being worked on, else the next, else the last one done. */
export function firstSlice(entries: SliceEntry[]): string | undefined {
  return (['needs', 'active', 'next', 'done', 'later'] as Group[]).map((group) => inGroup(entries, group)[0]).find(Boolean)?.slice.specPath;
}

/** How long ago, in a few characters ("just now", "14m ago", "3h ago", "2d ago"). */
export function agoOf(at: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes}m ago` : minutes < 60 * 24 ? `${Math.floor(minutes / 60)}h ago` : `${Math.floor(minutes / (60 * 24))}d ago`;
}

/** A slice's one mark, from how it stands: the same mark on every list, never decided a second way. */
export function markOf(entry: Pick<SliceEntry, 'slice' | 'phase' | 'group' | 'question'>): 'done' | 'prob' | 'needs' | 'work' | 'idle' {
  const { tone } = standingOf(entry);
  return tone === 'done' ? 'done' : tone === 'bad' ? 'prob' : tone === 'needs' ? 'needs' : tone === 'work' ? 'work' : 'idle';
}

/** How a slice stands, as one word and a colour, said the same on every list: done, failed, being worked on, or planned. */
export interface SliceStanding {
  word: string;
  tone: 'done' | 'bad' | 'needs' | 'work' | 'quiet';
}

/** A slice's line without the word its chip already says: what it waits for, why it failed, where it was merged. */
export function detailOf(entry: Pick<SliceEntry, 'slice' | 'group'>): string {
  const line = lineOf(entry.slice);
  const rest = line.includes(' · ') ? line.slice(line.indexOf(' · ') + 3) : '';
  return /^ready to build$/i.test(rest) ? (entry.group === 'next' ? 'Ready to build' : '') : rest ? `${rest.charAt(0).toUpperCase()}${rest.slice(1)}` : '';
}

export function standingOf(entry: Pick<SliceEntry, 'slice' | 'phase' | 'group' | 'question'>): SliceStanding {
  const { slice, phase } = entry;
  // (an agent of its job asks the owner something: that is what it waits for, whatever its record says)
  if (entry.question && phase !== 'done') {
    return { word: 'Waits for your answer', tone: 'needs' };
  }
  switch (phase) {
    case 'done':
      return { word: 'Done', tone: 'done' };
    case 'failed':
      // (its check and its builder could not settle it: the owner's choice, not a failure to fix)
      return sliceWaits(slice) === 'settle' ? { word: 'Needs you', tone: 'needs' } : { word: 'Failed', tone: 'bad' };
    case 'stopped':
      return { word: 'Stopped · its work is kept', tone: 'quiet' };
    case 'build':
      return { word: 'Building', tone: 'work' };
    case 'test':
      return { word: 'Testing', tone: 'work' };
    case 'review':
      return { word: 'Check', tone: 'work' };
    case 'merging':
      // (in a project that opens pull requests instead of merging: it waits for the project's own checks, and on nobody)
      return slice.record?.pullRequest?.state === 'open' ? { word: 'Pull request open', tone: 'work' } : { word: 'Merging', tone: 'work' };
    default:
      if (!slice.hasSpec) {
        return { word: 'No plan yet', tone: 'quiet' };
      }
      // (Build when ready: asked for, and started by itself as soon as it can be)
      if (slice.queued) {
        // (one word: what it waits for is on its page, and on the Roadmap's arrows. The owner, 2026-11-27: lean, no repeats)
        return { word: 'Queued', tone: 'work' };
      }
      // (a plan with its checks written is ready to build: nothing is agreed first)
      return { word: 'Planned', tone: 'quiet' };
  }
}

/**
 * A project's Home (the owner, 2026-11-27): where each milestone stands, the milestone under way, and the one line
 * that says it, all read from the same entries the Board and the Roadmap draw.
 */
export interface MilestoneCount {
  total: number;
  done: number;
  /** Being built, tested, reviewed or merged. */
  working: number;
  /** Each kind of thing the owner has to do in it. */
  question: number;
  failed: number;
}
export function countOf(entries: SliceEntry[]): MilestoneCount {
  const count: MilestoneCount = { total: entries.length, done: 0, working: 0, question: 0, failed: 0 };
  for (const entry of entries) {
    const action = actionOf(entry);
    if (entry.phase === 'done') {
      count.done += 1;
    } else if (action) {
      count[action] += 1;
    } else if (entry.group === 'active') {
      count.working += 1;
    }
  }
  return count;
}

/** The milestone under way: the first, in the roadmap's order, with a slice not done or not planned yet. */
export function milestoneNow(milestones: PlanMilestone[]): PlanMilestone | undefined {
  return milestones.find((milestone) => !milestone.slices.length || milestone.slices.some((slice) => phaseOf(slice) !== 'done'));
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What is going on in a milestone, as a list of short parts: "1 being built", "1 question for you". */
export function countParts(count: MilestoneCount): string[] {
  return [
    count.working ? `${count.working} being built` : '',
    count.question ? plural(count.question, 'question for you', 'questions for you') : '',
    count.failed ? `${count.failed} failed` : '',
  ].filter(Boolean);
}

/** Where a milestone stands, in a line under its name on Home. */
export function milestoneLine(milestone: PlanMilestone, entries: SliceEntry[], now: number): string {
  if (milestone.planning) {
    return 'Lead is planning it';
  }
  if (!milestone.slices.length) {
    return milestone.canPlan ? 'Not planned yet' : 'No slices yet';
  }
  const count = countOf(entries.filter((entry) => entry.milestone.id === milestone.id));
  if (count.done === count.total) {
    // (its release is its last step: said in the one word every screen uses, `milestoneStanding`)
    const release = milestone.release;
    if (release) {
      const { word } = milestoneStanding(milestone);
      return release.state === 'released' && release.releasedAt ? `${word} · ${agoOf(release.releasedAt, now)}` : word;
    }
    const at = milestone.record?.mergedAt ?? Math.max(0, ...entries.filter((entry) => entry.milestone.id === milestone.id).map((entry) => entry.at ?? 0));
    return at ? `Done · ${agoOf(at, now)}` : 'Done';
  }
  const parts = countParts(count);
  return count.done || parts.length ? [`${count.done} of ${count.total} in`, ...parts].join(' · ') : 'Planned · not started';
}

/**
 * The one line at the top of a project's Home: the milestone under way and how far it is, or that all is in. When
 * nothing needs the owner and nothing is at work it says so here, once: Home then shows no empty parts below it.
 */
export function projectLine(milestones: PlanMilestone[], entries: SliceEntry[], others?: { needs: number; chats: number }): { milestone: PlanMilestone | null; text: string } {
  const working = entries.some((entry) => entry.group === 'active') || (others?.chats ?? 0) > 0;
  // (said only where what needs the owner is known: Home, which then shows no empty parts)
  const quiet = others && !working && !others.needs ? ' Nothing needs you, and nothing is being built.' : '';
  if (!milestones.length) {
    return { milestone: null, text: `No roadmap yet.${quiet}` };
  }
  const current = milestoneNow(milestones);
  if (!current) {
    return { milestone: null, text: `Every planned slice is in: ${entries.length} of ${entries.length} across ${plural(milestones.length, 'milestone', 'milestones')}.${quiet || (working ? '' : ' Nothing is being built.')}` };
  }
  if (current.planning) {
    return { milestone: current, text: `is being planned by Lead.${quiet}` };
  }
  if (!current.slices.length) {
    return { milestone: current, text: `is next, and not planned yet.${quiet}` };
  }
  const count = countOf(entries.filter((entry) => entry.milestone.id === current.id));
  const parts = [`${count.done} of ${count.total} slices in`, ...countParts(count)];
  const said = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
  return { milestone: current, text: `${count.done || count.working || count.question || count.failed ? 'is under way' : 'is next'}: ${said}.${quiet}` };
}

/** Whether a milestone is finished: every slice of it in. Home shows it as one quiet line, not a card with a bar. */
export function milestoneDone(milestone: PlanMilestone, entries: SliceEntry[]): boolean {
  const own = entries.filter((entry) => entry.milestone.id === milestone.id);
  return !!milestone.slices.length && own.length > 0 && own.every((entry) => entry.phase === 'done');
}

/** A slice's square in its milestone's bar on Home: done, at work, the kind of thing the owner has to do, or not yet. */
export type CellKind = 'done' | 'work' | ActionKind | 'quiet';
export function cellOf(entry: SliceEntry): CellKind {
  if (entry.phase === 'done') {
    return 'done';
  }
  return actionOf(entry) ?? (entry.group === 'active' ? 'work' : 'quiet');
}

/** How long something has been going, in a few characters ("4 min", "1 h 12 min"). Never an estimate of what is left. */
export function lastedOf(since: number, now: number): string {
  return lastedSaid(since, now);
}

/**
 * A slice at work, as Home's Working row says it (Part E; stage 5 decision 8): its stage in the word the app says it
 * in ("Check"), what is being done in it ("Coder: fixing 2 findings"), and how long it has been going ("4 min"). Read
 * from the engine's one rule (`sliceProgress`, on its record as `progress`). The Board's card does not say it: a card
 * keeps its height (the owner, 2026-11-30).
 */
export function progressOf(entry: SliceEntry, now: number): { line: string; doing: string | null; lasted: string | null; title?: string } {
  const progress = entry.slice.record?.progress;
  // (a slice of the new core: the words of its "Now:" line, `nowSaid`, the one rule the card and the drawer read too)
  const said = entry.slice.record?.core?.now;
  if (said && !said.done) {
    const shown = nowLine(said, now);
    const since = progress?.since ?? entry.slice.record?.core?.times.startedAt ?? null;
    return { line: shown.text, doing: said.text, lasted: since !== null ? lastedOf(since, now) : null, title: `${said.word} · ${said.whole}` };
  }
  const word = standingOf(progress ? { ...entry, phase: STATE_PHASE[progress.stage] } : entry).word;
  return { line: [word, progress?.doing].filter(Boolean).join(' · '), doing: progress?.doing ?? null, lasted: progress ? lastedOf(progress.since, now) : null };
}

/** Done in the last seven days (Home, the owner's decision 2026-11-26), merged last first. */
export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
export function doneThisWeek(entries: SliceEntry[], now: number): SliceEntry[] {
  return inGroup(entries, 'done').filter((entry) => (entry.slice.record?.mergedAt ?? entry.at ?? 0) >= now - WEEK_MS);
}

/** A milestone as a link names it: "M1 Safety fixes"; Side Requests by its title alone. */
const milestoneName = (milestone: PlanMilestone): string => (milestone.id === SIDE_REQUESTS.id ? milestone.title : `${tagOf(milestone)} ${milestone.title}`);

/** A milestone by its id or its short tag ("M1"), as an agent names it. */
export const milestoneByRef = (milestones: PlanMilestone[], ref: string): PlanMilestone | undefined => milestones.find((milestone) => milestone.id === ref) ?? milestones.find((milestone) => tagOf(milestone).toLowerCase() === ref.toLowerCase());

/**
 * A link under a reply, as it reads now (C): a slice by its tag and number with its word from `standingOf`; a
 * milestone by its tag and title with how far it is ("18 of 19 in", "Done"); a release with its milestone's word
 * (`milestoneStanding`); the Board, the Roadmap, Run and a topic by their names. Undefined when the thing is not in
 * the plan any more: such a link is not shown.
 */
export function replyLinkSaid(link: ReplyLink, milestones: PlanMilestone[], entries: SliceEntry[]): { label: string; word?: string; tone?: SliceStanding['tone'] } | undefined {
  switch (link.to) {
    case 'slice': {
      const want = link.specPath.replace(/\\/g, '/').replace(/^\.\//, '');
      const entry = entries.find((one) => one.slice.specPath === want) ?? entries.find((one) => one.slice.specFile === want || one.slice.specPath.endsWith(`/${want}`));
      if (!entry) {
        return undefined;
      }
      const standing = standingOf(entry);
      return { label: `${tagOf(entry.milestone)} · ${entry.n}`, word: standing.word.split(' · ')[0], tone: standing.tone };
    }
    case 'milestone': {
      const milestone = milestoneByRef(milestones, link.id);
      if (!milestone) {
        return undefined;
      }
      // (its word from the one rule, `milestoneStanding`; only while slices are still going in, how far it is)
      const standing = milestoneStanding(milestone);
      const { done, total } = milestoneProgress(milestone);
      const going = total > 0 && (standing.word === 'Being built' || standing.word === 'In progress' || standing.word === 'Ready to build');
      return going ? { label: milestoneName(milestone), word: `${done} of ${total} in`, tone: standing.tone } : { label: milestoneName(milestone), word: standing.word, tone: standing.tone };
    }
    case 'release': {
      const milestone = milestoneByRef(milestones, link.milestone);
      if (!milestone?.release) {
        return undefined;
      }
      const { word, tone } = milestoneStanding(milestone);
      return { label: `Release · ${milestoneName(milestone)}`, word, tone };
    }
    case 'board':
      return { label: 'Board' };
    case 'roadmap':
      return { label: 'Roadmap' };
    case 'run':
      return { label: 'App Preview' };
    case 'data':
      return { label: 'Your data' };
    case 'settings':
      return { label: 'Project Settings' };
    case 'agents':
      return { label: 'Agents' };
    case 'knowledge':
      return { label: 'Knowledge' };
    case 'git':
      return { label: 'Git' };
    case 'usage':
      return { label: 'Subscriptions' };
    case 'topic':
      return { label: link.name };
  }
}
