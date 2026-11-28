import type { Dashboard, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { Session } from '../../../src/shared/contracts/journal';
import type { JobView } from '../../../src/shared/contracts/jobView';
import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import { PHASE_WORD, SIDE_REQUESTS, type SliceEvent } from '../../../src/shared/contracts/slices';
import { SLICE_STATE as STATE_PHASE, asksOfSlices, chatStanding, chatsAsking, slicePhase, sliceWaits, type Need } from '../../../src/shared/needs';
import { chatTitle } from '../../../src/shared/title';

/**
 * The phases of a slice, and the only words for where it is (docs/look-and-feel.md). "Code Review"
 * is the agents' reading of the code. "Your Review" is the owner's own look at the outcome, between Code Review
 * and Merging: a slice goes through it only when the owner asked to review each slice (`pathFor`).
 */
export type Phase = 'plan' | 'build' | 'test' | 'review' | 'yours' | 'merging' | 'done' | 'failed' | 'stopped';
/** The steps of a slice's way, in order: failing and being stopped are not steps of it. */
export type Step = Exclude<Phase, 'failed' | 'stopped'>;
export const PHASES: Step[] = ['plan', 'build', 'test', 'review', 'merging', 'done'];
/** The phases a slice goes through: with the owner's own review in its place when they review each slice. */
export const pathFor = (reviewed: boolean): Step[] => (reviewed ? ['plan', 'build', 'test', 'review', 'yours', 'merging', 'done'] : PHASES);
/** (the words themselves are the engine's, said once: PHASE_WORD in src/shared/contracts/slices.ts) */
export const PHASE_NAME: Record<Phase, string> = { plan: PHASE_WORD.planned, build: PHASE_WORD.building, test: PHASE_WORD.checking, review: PHASE_WORD.reviewing, yours: PHASE_WORD.awaiting, merging: PHASE_WORD.merging, done: PHASE_WORD.done, failed: PHASE_WORD.failed, stopped: PHASE_WORD.stopped };
export const PHASE_MEANS: Record<Step, string> = {
  plan: 'What it is for and what done means, written before any code',
  build: 'Built on its own branch, in its own worktree',
  test: "Relay runs the project's tests on exactly what was built",
  review: 'The reviewers read the code and rule on each check; what they find goes back to Build',
  yours: 'You judge whether it does what you asked, from the evidence, and approve it or ask for changes; you are not asked to read code',
  merging: 'Added into your project by Relay once it is proven; a clash is settled by its builder',
  done: 'Merged. Done means merged, nothing else',
};

/** (the reading of a slice's record is the shared one: see src/shared/needs.ts) */
export const phaseOf: (slice: Pick<PlanSlice, 'record' | 'checked'>) => Phase = slicePhase;

/** Where a slice is listed: it needs the owner, it is being worked on, it can be started, it is done, or it waits its turn. */
export type Group = 'needs' | 'active' | 'next' | 'done' | 'later';

export interface SliceEntry {
  slice: PlanSlice;
  milestone: PlanMilestone;
  /** Its number, as its spec file gives it ("04"), or its place in its milestone. */
  n: string;
  phase: Phase;
  group: Group;
  /** When it last moved, when that is known. */
  at: number | null;
  /** The owner reviews each slice's outcome before it is merged. */
  reviewed?: boolean;
  /** Something an agent of its job asks the owner: the slice waits for that answer, whatever else its record says. */
  question?: { key: string; title: string; meta?: string; actions: { label: string; run(): void }[]; open?(): void; chat?: { sessionId: string; questionId: string | null } };
}

/**
 * Each slice with the question its own chat is asking the owner, when there is one: such a slice needs them
 * (to answer), and says that, not "Failed" or "Build". The questions left over belong to no slice.
 */
export function withQuestions<Row extends NonNullable<SliceEntry['question']> & { chat?: { chatId?: string; runId?: string | null; asks?: boolean } }>(entries: SliceEntry[], rows: Row[]): { entries: SliceEntry[]; rest: Row[] } {
  // (which slice a question belongs to is decided in one place: src/shared/needs.ts)
  const tied = asksOfSlices(entries.map((entry) => entry.slice), rows.map((row) => ({ key: row.key, chatId: row.chat?.chatId, runId: row.chat?.runId, asks: row.chat?.asks })));
  const next = entries.map((entry) => {
    const row = rows.find((candidate) => candidate.key === tied.get(entry.slice.specPath));
    return row ? { ...entry, group: 'needs' as const, question: row } : entry;
  });
  return { entries: next, rest: rows.filter((row) => ![...tied.values()].includes(row.key)) };
}

/** What Home lists under "Needs you", by key, as it is drawn: checked against the one list (src/shared/needs.ts) so the two can never drift apart unseen. */
export const listedKeys = (entries: SliceEntry[], others: { key: string }[]): string[] => [...entries.filter((entry) => entry.group === 'needs').map((entry) => `slice:${entry.slice.specPath}`), ...others.map((row) => row.key)];

/** A slice's number: the digits its spec file starts with, or its place in its milestone. */
export function numberOf(slice: Pick<PlanSlice, 'specFile' | 'specPath'>, index: number): string {
  const name = (slice.specFile || slice.specPath).split('/').pop() ?? '';
  const digits = /^(\d{1,3})\b/.exec(name)?.[1] ?? /^(\d{1,3})/.exec(name)?.[1];
  return (digits ?? String(index + 1)).padStart(2, '0');
}

export function groupOf(slice: PlanSlice, milestone: Pick<PlanMilestone, 'ready'>, review: 'required' | 'off' = 'required'): Group {
  const phase = phaseOf(slice);
  if (phase === 'done') {
    return 'done';
  }
  // (whether it waits on the owner is decided in one place, for every screen: src/shared/needs.ts)
  if (sliceWaits(slice, review)) {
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
    milestone.slices.map((slice, index) => ({ slice, milestone, n: numberOf(slice, index), phase: phaseOf(slice), group: groupOf(slice, milestone, plan?.planReview ?? 'required'), reviewed: plan?.outcomeReview === 'slice', at: slice.record?.updatedAt ?? null })),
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

const sentence = (text: string) => (text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}` : '');

export interface TimelineEntry {
  key: number;
  title: string;
  detail: string;
  at: number;
  tone: 'ok' | 'bad' | 'plain';
}

/** A slice's history as its timeline, earliest first: each move, each clash, each retry, in plain words. */
export function timelineOf(events: SliceEvent[]): TimelineEntry[] {
  return [...events]
    .sort((a, b) => a.seq - b.seq)
    .map((event): TimelineEntry => {
      const entry = { key: event.seq, at: event.at };
      if (event.kind === 'clash') {
        const settled = !/could not/.test(event.text);
        return { ...entry, title: settled ? 'Clash settled' : 'Clash not settled', detail: sentence(event.text), tone: settled ? 'plain' : 'bad' };
      }
      if (event.kind === 'retry') {
        return { ...entry, title: 'Retried', detail: sentence(event.text), tone: 'plain' };
      }
      if (event.kind === 'asked') {
        return { ...entry, title: 'Asked for by an agent', detail: sentence(event.text), tone: 'plain' };
      }
      // (the owner's own verdict on a revision: "you approved the outcome of R1", "you asked for changes to R1: …")
      if (event.kind === 'review') {
        const approved = /^you approved/.test(event.text);
        return { ...entry, title: approved ? 'You approved it' : 'You asked for changes', detail: sentence(event.text.replace(/^you (approved the outcome of|asked for changes to) /, '')), tone: approved ? 'ok' : 'plain' };
      }
      const phase = event.state ? STATE_PHASE[event.state] : 'build';
      if (phase === 'failed') {
        return { ...entry, title: 'Failed', detail: sentence(event.text), tone: 'bad' };
      }
      if (phase === 'done') {
        return { ...entry, title: 'Done', detail: sentence(event.text || 'merged'), tone: 'ok' };
      }
      if (phase === 'build' && /^a follow-up\b/.test(event.text)) {
        return { ...entry, title: 'A follow-up was started', detail: sentence(event.text.replace(/^a follow-up /, '')), tone: 'plain' };
      }
      // (back in Build from its tests or its review: "sent back by its review (Reviewer, UIDesigner): try 2 of 3")
      const back = phase === 'build' ? /^sent back(?: by its (tests|review)(?: \(([^)]*)\))?)?: (.+)$/.exec(event.text) : null;
      if (back) {
        const names = (back[2] ?? '').split(', ').filter(Boolean);
        const who = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
        return { ...entry, title: back[1] === 'tests' ? 'The tests failed' : back[1] === 'review' ? 'The review asked for changes' : 'Sent back to be built again', detail: sentence(`${back[1] === 'review' && who ? `${who} sent it back. ` : ''}${back[3].charAt(0).toUpperCase()}${back[3].slice(1)} started`), tone: 'plain' };
      }
      // (what each phase means is on its step, under the slice's title: the timeline says only what happened)
      return { ...entry, title: phase === 'build' && event.text === 'built again' ? 'Build started again' : `Moved to ${PHASE_NAME[phase]}`, detail: '', tone: 'plain' };
    });
}

export interface RevisionStory {
  /** Its number; null for work under way that has not been put up as a revision yet. */
  n: number | null;
  current: boolean;
  commit: string | null;
  at: number;
  /** What happened on the way to it and after it was put up, oldest first. */
  steps: (TimelineEntry & { /** What each reviewer asked for, when this step is a review sending it back. */ words?: { agent: string; said: string | null }[] })[];
}

/**
 * A slice's history told one revision at a time, newest first: for each, what happened on the way to it (built,
 * tested, reviewed, sent back and why), that it was put up, and what followed (the owner's review, the merge).
 * A build started after a revision was put up belongs to the next one.
 */
export function revisionStories(revisions: NonNullable<PlanSlice['revisions']>, events: SliceEvent[], sentBack: NonNullable<NonNullable<PlanSlice['record']>['sentBack']> = []): RevisionStory[] {
  const ordered = [...revisions].sort((a, b) => a.n - b.n);
  const stories: RevisionStory[] = ordered.map((revision) => ({ n: revision.n, current: revision.current, commit: revision.commit, at: revision.at, steps: [] }));
  const next: RevisionStory = { n: null, current: false, commit: null, at: 0, steps: [] };
  let at = 0;
  let back = 0;
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    const startsBuild = event.kind === 'state' && event.state === 'building' && !/^sent back/.test(event.text);
    while (at < ordered.length && startsBuild && event.at > ordered[at].at) {
      at += 1;
    }
    const story = stories[at] ?? next;
    const step: RevisionStory['steps'][number] = timelineOf([event])[0];
    if (event.kind === 'state' && /^sent back by/.test(event.text)) {
      step.words = sentBack[back]?.why === 'review' ? sentBack[back].by : undefined;
      back += 1;
    }
    story.steps.push(step);
    next.at = Math.max(next.at, event.at);
  }
  // (sent back, with no line in its history to hang it on: an older slice. It is said all the same, where it falls in time)
  for (const time of sentBack.slice(back)) {
    const index = ordered.findIndex((revision) => revision.at >= time.at);
    const names = [...new Set(time.by.map((reviewer) => reviewer.agent))];
    (stories[index] ?? next).steps.push({ key: -5000 - time.at, at: time.at, title: time.why === 'tests' ? 'The tests failed' : 'The review asked for changes', detail: time.why === 'tests' ? 'It went back to its builder.' : `${names.join(' and ') || 'A reviewer'} sent it back.`, tone: 'plain', words: time.why === 'review' ? time.by : undefined });
    next.at = Math.max(next.at, time.at);
  }
  ordered.forEach((revision, index) => {
    // (put up the moment its build was approved: said where it happened, among the rest)
    const put: RevisionStory['steps'][number] = { key: -revision.n, at: revision.at, title: `Put up as R${revision.n}`, detail: revision.total ? `${revision.met} of ${revision.total} checks met. Approved by the reviewers.` : 'Approved by the reviewers. Its plan listed no checks.', tone: 'ok' };
    const steps = stories[index].steps;
    const after = steps.findIndex((step) => step.at > revision.at);
    steps.splice(after < 0 ? steps.length : after, 0, put);
    // (the owner's own verdict on it, when its history does not already say it)
    if (revision.outcome && !steps.some((step) => step.title === 'You approved it' || step.title === 'You asked for changes')) {
      steps.push({ key: -1000 - revision.n, at: revision.outcomeAt ?? revision.at, title: revision.outcome === 'approved' ? 'You approved it' : 'You asked for changes', detail: revision.outcome === 'approved' ? '' : `"${revision.outcomeText ?? ''}"`, tone: revision.outcome === 'approved' ? 'ok' : 'plain' });
    }
  });
  return [...(next.steps.length ? [next] : []), ...stories.reverse()];
}

/** When a slice last reached each phase. */
export function reachedAt(events: SliceEvent[]): Partial<Record<Phase, number>> {
  const reached: Partial<Record<Phase, number>> = {};
  for (const event of events) {
    if (event.kind === 'state' && event.state) {
      reached[STATE_PHASE[event.state]] = event.at;
    }
  }
  return reached;
}

/** What a slice went through on the way to where it is, in a sentence: its tries, and any clash. */
export function onTheWay(slice: Pick<PlanSlice, 'record'>, events: SliceEvent[]): string {
  const tries = slice.record?.tries;
  const clashes = events.filter((event) => event.kind === 'clash');
  const retries = events.filter((event) => event.kind === 'retry' || (event.kind === 'state' && event.text === 'built again')).length;
  const parts = [
    tries ? `${tries.n} ${tries.n === 1 ? 'try' : 'tries'} of ${tries.of}.` : '',
    clashes.length ? sentence(clashes.at(-1)?.text ?? '') : '',
    retries ? `Retried ${retries === 1 ? 'once' : `${retries} times`}.` : '',
  ].filter(Boolean);
  return parts.join(' ');
}

/** How many of a slice's checks are met, of how many it has, and whether they have been ruled on at all. */
export function checksOf(slice: Pick<PlanSlice, 'checks'>): { met: number; total: number; ruled: boolean } {
  const checks = slice.checks ?? [];
  return { met: checks.filter((check) => check.status === 'met').length, total: checks.length, ruled: checks.some((check) => check.status !== null) };
}

export const KIND_WORD = { product: 'In the product', tests: 'Tests', hand: 'By hand' } as const;

/**
 * A slice's tasks: its plan's own list, ticked by its builder, when its plan has one; otherwise what its
 * job handed out (build, tests, review).
 */
export function tasksFor(slice: Pick<PlanSlice, 'tasks'>, job: JobView | undefined): TaskRow[] {
  const planned = slice.tasks ?? [];
  return planned.length ? planned.map((task, index) => ({ key: `plan-${index}`, title: task.text, who: '', state: task.done ? 'done' : 'todo' })) : tasksOf(job);
}

export interface TaskRow {
  key: string;
  title: string;
  /** The task's title as its agent wrote it, when the row shows a shorter name. */
  full?: string;
  who: string;
  state: 'done' | 'work' | 'failed' | 'todo';
}

const TONE_STATE = { done: 'done', working: 'work', waiting: 'work', failed: 'failed', idle: 'todo' } as const;

/** What a slice's job has handed out, in order: each piece of work, who has it, and how it stands. */
export function tasksOf(job: JobView | undefined): TaskRow[] {
  let builds = 0;
  return (job?.nodes ?? []).filter((node) => node.kind !== 'lead').map((node) => ({ key: node.id, title: taskName(node, node.role === 'build' && node.kind === 'agent' ? ++builds : 0), full: node.title || node.word, who: node.kind === 'tests' ? 'Relay' : node.agent, state: TONE_STATE[node.tone] }));
}

/**
 * A piece of a job's work in a few plain words. Agents title their tasks after the slice, so every row would
 * repeat its name: what kind of work it is says more. The title as written is kept beside it (`full`).
 */
function taskName(node: JobView['nodes'][number], build: number): string {
  const round = Number(/\(round (\d+)\)\s*$/.exec(node.title)?.[1] ?? 1);
  if (node.kind === 'tests') {
    return 'Run the tests';
  }
  if (node.role === 'build') {
    return build > 1 ? 'Fix what the review found' : 'Build';
  }
  if (node.role === 'review') {
    return round > 1 ? `Code review, try ${round}` : 'Code review';
  }
  if (/^Knowledge:/i.test(node.title)) {
    return 'Update the knowledge';
  }
  if (/^Check the acceptance items/i.test(node.title)) {
    return 'Confirm the checks';
  }
  if (/^Fix a failure/i.test(node.title)) {
    return 'Fix the failing tests';
  }
  if (/^Settle a clash/i.test(node.title)) {
    return 'Settle a merge clash';
  }
  // (anything else an agent asked for: its own title, without the slice's name or number in front, kept short)
  const own = (node.title || node.word).replace(/^[^:]{0,40}:\s+/, '').trim() || node.word;
  return own.length > 48 ? `${own.slice(0, 47).trimEnd()}…` : own;
}

/** The agents on a slice's job, each once, with what it is doing or last did. */
export function agentsOf(job: JobView | undefined): { name: string; line: string; working: boolean; /** Its chat in this job, when it has one. */ sessionId: string | null }[] {
  const seen = new Map<string, { name: string; line: string; working: boolean; sessionId: string | null }>();
  for (const node of job?.nodes ?? []) {
    if (node.kind === 'tests') {
      continue;
    }
    // (its latest piece of work says where it is)
    seen.set(node.agent, { name: node.agent, line: node.tone === 'working' && node.activity ? node.activity : node.kind === 'lead' ? (node.tone === 'working' ? 'Running the job' : 'Ran the job') : `${node.word}${node.title ? `: ${node.title}` : ''}`, working: node.tone === 'working', sessionId: node.sessionId ?? seen.get(node.agent)?.sessionId ?? null });
  }
  return [...seen.values()];
}

export interface ChatRow {
  id: string;
  title: string;
  agent: string;
  at: number;
  /** The slice it builds, when it is a slice's chat. */
  slice: SliceEntry | undefined;
  state: 'needs' | 'work' | 'done' | 'open';
}

/** Every conversation the owner started, newest first. */
export function chatRows(sessions: Session[], entries: SliceEntry[], dashboard: Dashboard | undefined, /** What needs the owner (src/shared/needs.ts): a chat "needs you" when, and only when, something in that list is asked in it. */ needs: Need[]): ChatRow[] {
  // (a chat stands one way, here and at the top of its own page: src/shared/needs.ts. A slice's own question is
  // asked in its chat, so the list of what needs the owner is read too)
  const asks = chatsAsking(needs);
  const works = new Map([...(dashboard?.now ?? []), ...(dashboard?.yourTurn ?? []), ...(dashboard?.recent ?? [])].map((work) => [work.sessionId, work]));
  return sessions
    // (the owner's own chats: one Relay began (a slice's build, knowledge upkeep) opens from its slice or topic)
    .filter((session) => !session.parentSessionId && session.runner?.byOwner !== false)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 300)
    .map((session) => ({
      id: session.id,
      title: chatTitle(session) || 'Untitled chat',
      agent: session.agentName,
      at: session.updatedAt,
      slice: entries.find((entry) => (entry.slice.chatId ?? entry.slice.sessionId) === session.id),
      state: asks.has(session.id) ? 'needs' : chatStanding(works.get(session.id), session),
    }));
}

const WEEK = 7 * 24 * 60 * 60 * 1000;

/** The chats "Delete old chats" would delete: not changed for a week, with no agent at work in them. */
export function oldChats(rows: ChatRow[], now: number): string[] {
  return rows.filter((row) => row.state !== 'work' && row.state !== 'needs' && now - row.at > WEEK).map((row) => row.id);
}

/** The chats an agent is at work in right now, by title. */
export function worksOn(dashboard: Dashboard | undefined, agent: string): string[] {
  const has = (node: WorkNode): boolean => (node.agent === agent && (node.state === 'working' || node.state === 'starting' || node.state === 'waiting')) || node.children.some(has);
  return [...(dashboard?.now ?? []), ...(dashboard?.yourTurn ?? [])].filter((work) => has(work.root)).map((work) => work.title);
}

/** What deleting several chats did, in words. */
export function deletedSaid(result: { deleted: number; kept: string[]; problem: string | null }): { text: string; bad: boolean } | undefined {
  if (result.problem) {
    return { text: result.problem, bad: true };
  }
  if (!result.deleted && !result.kept.length) {
    return undefined;
  }
  const deleted = result.deleted ? `Deleted ${result.deleted} chat${result.deleted === 1 ? '' : 's'}.` : '';
  const kept = result.kept.length ? ` Not deleted: ${result.kept.map((line) => line.replace(/\.?$/, '.')).join(' ')}` : '';
  return { text: `${deleted}${kept}`.trim(), bad: result.kept.length > 0 };
}

/** A slice's one mark, from how it stands: the same mark on every list, never decided a second way. */
export function markOf(entry: Pick<SliceEntry, 'slice' | 'phase' | 'group' | 'question'>): 'done' | 'prob' | 'needs' | 'work' | 'idle' {
  const { tone } = standingOf(entry);
  return tone === 'done' ? 'done' : tone === 'bad' ? 'prob' : tone === 'needs' ? 'needs' : tone === 'work' ? 'work' : 'idle';
}

/** How a slice stands, as one word and a colour, said the same on every list: done, failed, being worked on, or planned (agreed or not). */
export interface SliceStanding {
  word: string;
  tone: 'done' | 'bad' | 'needs' | 'agreed' | 'work' | 'quiet';
}

/** A slice's line without the word its chip already says: what it waits for, why it failed, where it was merged. */
export function detailOf(entry: Pick<SliceEntry, 'slice' | 'group'>): string {
  const line = lineOf(entry.slice);
  const rest = line.includes(' · ') ? line.slice(line.indexOf(' · ') + 3) : '';
  return /^(to agree|agreed, ready to build|ready to build)$/i.test(rest) ? (entry.group === 'next' ? 'Ready to build' : '') : rest ? `${rest.charAt(0).toUpperCase()}${rest.slice(1)}` : '';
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
      return { word: 'Failed', tone: 'bad' };
    case 'stopped':
      return { word: 'Stopped · its work is kept', tone: 'quiet' };
    case 'build':
      return { word: 'Building', tone: 'work' };
    case 'test':
      return { word: 'Testing', tone: 'work' };
    case 'review':
      return { word: 'Code Review', tone: 'work' };
    case 'yours':
      return { word: 'Ready for your review', tone: 'needs' };
    case 'merging':
      return entry.group === 'needs' ? { word: 'Approved, not merged', tone: 'needs' } : { word: 'Merging', tone: 'work' };
    default:
      if (!slice.hasSpec) {
        return { word: 'No plan yet', tone: 'quiet' };
      }
      // (Build when ready: asked for, and started by itself as soon as it can be)
      if (slice.queued) {
        // (one word: what it waits for is on its page, and on the Roadmap's arrows. The owner, 2026-11-27: lean, no repeats)
        return { word: 'Queued', tone: 'work' };
      }
      // (a plan that is not agreed needs the owner only when they agree plans: the one rule, read from where it is listed)
      if (slice.status === 'drifted' || slice.status === 'draft') {
        return entry.group === 'needs' ? { word: slice.status === 'drifted' ? 'Planned · changed since agreed' : 'Planned · not agreed', tone: 'needs' } : { word: 'Planned', tone: 'quiet' };
      }
      return { word: 'Planned · agreed', tone: 'agreed' };
  }
}

/** The Board's columns (the owner, 2026-11-27): where a slice is, from agreed to merged. Plans to agree are at the top of To do. */
export type BoardColumn = 'todo' | 'progress' | 'failed' | 'review' | 'done';
export const BOARD_COLUMNS: { id: BoardColumn; name: string; says: string; empty: string }[] = [
  { id: 'todo', name: 'To do', says: 'plans to agree first', empty: 'Nothing waiting to be built, and every plan is agreed.' },
  { id: 'progress', name: 'In progress', says: 'Relay moves these', empty: 'Nothing is being worked on.' },
  { id: 'failed', name: 'Failed', says: 'Relay could not finish', empty: 'Nothing failed.' },
  { id: 'review', name: 'In review', says: 'waits for you', empty: 'Nothing waits for your approval.' },
  { id: 'done', name: 'Done', says: 'merged', empty: 'Nothing merged yet.' },
];

/**
 * Which column of the Board a slice is in, read from where it stands (its phase). Planned, agreed or not, and stopped
 * by the owner: To do. Being built, tested, reviewed or merged: In progress. Its outcome waits for the owner: In
 * review, and, once they approve it, it stays there while it is merged (the owner, 2026-11-28). It could not be
 * finished: Failed.
 */
export function boardColumnOf(entry: Pick<SliceEntry, 'slice' | 'phase' | 'group' | 'reviewed'>): BoardColumn {
  switch (entry.phase) {
    case 'done':
      return 'done';
    case 'yours':
      return 'review';
    case 'merging':
      return entry.reviewed ? 'review' : 'progress';
    case 'failed':
      return 'failed';
    case 'plan':
    case 'stopped':
      return 'todo';
    default:
      return 'progress';
  }
}

/** What the owner has to do about a slice, by kind, each with its own colour wherever it is shown. Null: nothing. */
export type ActionKind = 'question' | 'plan' | 'review' | 'failed';
/** A milestone's short name as the screens show it: its id, and "Side" for Side Requests (stage 2). */
export const tagOf = (id: string): string => (id === SIDE_REQUESTS.id ? SIDE_REQUESTS.tag : id);

export const ACTION_WORD: Record<ActionKind, string> = { question: 'Question', plan: 'Plan to agree', review: 'Ready to approve', failed: 'Failed' };

/** Which kind of action a slice needs, read from the one rule of what waits for the owner (its group). */
export function actionOf(entry: Pick<SliceEntry, 'phase' | 'group' | 'question'>): ActionKind | null {
  if (entry.question && entry.phase !== 'done') {
    return 'question';
  }
  if (entry.group !== 'needs') {
    return null;
  }
  return entry.phase === 'plan' ? 'plan' : entry.phase === 'failed' ? 'failed' : 'review';
}

/** What dropping a slice's card on a column does: one of the owner's own actions, or nothing, with why. */
export type BoardMove = { do: 'build' | 'stop' | 'retry' | 'approve' | 'changes' } | { no: string | null };

/**
 * A drag on the Board is a real action or it is refused, said once here (the owner, 2026-11-27): To do → In progress
 * builds it (now, or by itself as soon as it can: Build when ready); In progress → To do stops it, keeping its work;
 * Failed → In progress tries it again; In review → Done approves it; In review → In progress asks for changes.
 * Relay alone moves a slice into Failed, In review and Done, and Done is never left. A plan is agreed on its card.
 */
export function boardMove(entry: Pick<SliceEntry, 'slice' | 'phase' | 'group' | 'reviewed'>, to: BoardColumn): BoardMove {
  const from = boardColumnOf(entry);
  if (from === to) {
    return { no: null };
  }
  if (entry.phase === 'merging') {
    return { no: 'It is approved and being merged now: it moves to Done when that finishes.' };
  }
  if (from === 'done') {
    return { no: 'It is in your project. To take it back out, ask Lead for a slice that undoes it.' };
  }
  if (to === 'done') {
    return from === 'review' ? { do: 'approve' } : { no: 'Done means merged: Relay moves a slice there once it is in your project.' };
  }
  if (to === 'review') {
    return { no: 'Relay puts a slice there when its outcome waits for your approval.' };
  }
  if (to === 'failed') {
    return { no: 'Relay puts a slice there when it could not finish it.' };
  }
  if (from === 'failed') {
    return to === 'progress' ? { do: 'retry' } : { no: 'Drag it to In progress to try again, or open it to fix it with Lead.' };
  }
  if (from === 'todo' && to === 'progress') {
    if (!entry.slice.hasSpec) {
      return { no: 'Its plan is not written yet. Lead writes it; then it can be agreed and built.' };
    }
    if (entry.phase === 'plan' && entry.group === 'needs') {
      return { no: 'Agree its plan first: press Agree the plan on its card.' };
    }
    if (entry.slice.queued) {
      return { no: entry.slice.blockedOn.length ? `Already queued: it starts by itself when ${entry.slice.blockedOn.join(' and ')} ${entry.slice.blockedOn.length > 1 ? 'are' : 'is'} in.` : 'Already queued: it starts by itself when a build slot frees.' };
    }
    return { do: 'build' };
  }
  if (from === 'progress' && to === 'todo') {
    return { do: 'stop' };
  }
  if (from === 'review' && to === 'progress') {
    return { do: 'changes' };
  }
  return { no: 'That is not something Relay can do.' };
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
  plan: number;
  review: number;
  failed: number;
}
export function countOf(entries: SliceEntry[]): MilestoneCount {
  const count: MilestoneCount = { total: entries.length, done: 0, working: 0, question: 0, plan: 0, review: 0, failed: 0 };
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

/** What is going on in a milestone, as a list of short parts: "1 being built", "1 for your review". */
export function countParts(count: MilestoneCount): string[] {
  return [
    count.working ? `${count.working} being built` : '',
    count.question ? plural(count.question, 'question for you', 'questions for you') : '',
    count.review ? `${count.review} for your review` : '',
    count.plan ? plural(count.plan, 'plan to agree', 'plans to agree') : '',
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
    const at = milestone.record?.mergedAt ?? Math.max(0, ...entries.filter((entry) => entry.milestone.id === milestone.id).map((entry) => entry.at ?? 0));
    return at ? `Done · ${agoOf(at, now)}` : 'Done';
  }
  const parts = countParts(count);
  return count.done || parts.length ? [`${count.done} of ${count.total} in`, ...parts].join(' · ') : 'Planned · not started';
}

/** The one line at the top of a project's Home: the milestone under way and how far it is, or that all is in. */
export function projectLine(milestones: PlanMilestone[], entries: SliceEntry[]): { milestone: PlanMilestone | null; text: string } {
  if (!milestones.length) {
    return { milestone: null, text: 'No roadmap yet.' };
  }
  const current = milestoneNow(milestones);
  if (!current) {
    const working = entries.some((entry) => entry.group === 'active');
    return { milestone: null, text: `Every planned slice is in: ${entries.length} of ${entries.length} across ${plural(milestones.length, 'milestone', 'milestones')}.${working ? '' : ' Nothing is being built.'}` };
  }
  if (current.planning) {
    return { milestone: current, text: 'is being planned by Lead.' };
  }
  if (!current.slices.length) {
    return { milestone: current, text: 'is next, and not planned yet.' };
  }
  const count = countOf(entries.filter((entry) => entry.milestone.id === current.id));
  const parts = [`${count.done} of ${count.total} slices in`, ...countParts(count)];
  const said = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
  return { milestone: current, text: `${count.done || count.working || count.review || count.failed ? 'is under way' : 'is next'}: ${said}.` };
}

/** A slice's square in its milestone's bar on Home: done, at work, the kind of thing the owner has to do, or not yet. */
export type CellKind = 'done' | 'work' | ActionKind | 'quiet';
export function cellOf(entry: SliceEntry): CellKind {
  if (entry.phase === 'done') {
    return 'done';
  }
  return actionOf(entry) ?? (entry.group === 'active' ? 'work' : 'quiet');
}

/**
 * What comes next, in the roadmap's order: slices queued to start by themselves, ready to build, stopped, or waiting
 * for others; a milestone not planned yet. At most `max`.
 */
export interface NextRow {
  key: string;
  entry?: SliceEntry;
  milestone?: PlanMilestone;
  text: string;
  /** What starts it, when the owner can: build it now, plan the milestone. */
  can?: 'build' | 'plan';
}
export function upNext(milestones: PlanMilestone[], entries: SliceEntry[], max = 6): NextRow[] {
  const rows: NextRow[] = [];
  for (const milestone of milestones) {
    if (milestone.planning) {
      rows.push({ key: `ms:${milestone.id}`, milestone, text: 'Lead is planning it' });
      continue;
    }
    if (!milestone.slices.length && milestone.canPlan) {
      rows.push({ key: `ms:${milestone.id}`, milestone, text: 'Not planned yet', can: 'plan' });
      continue;
    }
    for (const entry of entries.filter((one) => one.milestone.id === milestone.id && (one.group === 'next' || one.group === 'later'))) {
      const { slice } = entry;
      const text = slice.queued
        ? standingOf(entry).word
        : entry.phase === 'stopped'
          ? 'Stopped · its work is kept'
          : !slice.hasSpec
            ? 'Its plan is not written yet'
            : slice.blockedOn.length
              ? `Starts when ${slice.blockedOn.join(' and ')} ${slice.blockedOn.length > 1 ? 'are' : 'is'} in`
              : entry.group === 'next'
                ? 'Ready to build'
                : 'Waits its turn';
      rows.push({ key: slice.specPath, entry, text, can: !slice.queued && entry.group === 'next' ? 'build' : undefined });
    }
  }
  return rows.slice(0, max);
}

/** Done in the last seven days (Home, the owner's decision 2026-11-26), merged last first. */
export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
export function doneThisWeek(entries: SliceEntry[], now: number): SliceEntry[] {
  return inGroup(entries, 'done').filter((entry) => (entry.slice.record?.mergedAt ?? entry.at ?? 0) >= now - WEEK_MS);
}
