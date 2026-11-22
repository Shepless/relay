import type { Dashboard, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { Session } from '../../../src/shared/contracts/journal';
import type { JobView } from '../../../src/shared/contracts/jobView';
import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import type { SliceEvent } from '../../../src/shared/contracts/slices';
import { chatTitle } from '../../../src/shared/title';

/**
 * The phases of a slice, and the only words for where it is (docs/look-and-feel.md). "Code Review"
 * is the agents' reading of the code. "Your Review" is the owner's own look at the outcome, between Code Review
 * and Merging: a slice goes through it only when the owner asked to review each slice (`pathFor`).
 */
export type Phase = 'plan' | 'build' | 'test' | 'review' | 'yours' | 'merging' | 'done' | 'failed';
export const PHASES: Exclude<Phase, 'failed'>[] = ['plan', 'build', 'test', 'review', 'merging', 'done'];
/** The phases a slice goes through: with the owner's own review in its place when they review each slice. */
export const pathFor = (reviewed: boolean): Exclude<Phase, 'failed'>[] => (reviewed ? ['plan', 'build', 'test', 'review', 'yours', 'merging', 'done'] : PHASES);
export const PHASE_NAME: Record<Phase, string> = { plan: 'Plan', build: 'Build', test: 'Test', review: 'Code Review', yours: 'Your Review', merging: 'Merging', done: 'Done', failed: 'Failed' };
export const PHASE_MEANS: Record<Exclude<Phase, 'failed'>, string> = {
  plan: 'What it is for and what done means, written before any code',
  build: 'Built on its own branch, in its own worktree',
  test: "Relay runs the project's tests on exactly what was built",
  review: 'The reviewers read the code and rule on each check; what they find goes back to Build',
  yours: 'You judge whether it does what you asked, from the evidence, and approve it or ask for changes; you are not asked to read code',
  merging: "Merged into its milestone's branch by Relay; a clash is settled by its builder",
  done: 'Merged. Done means merged, nothing else',
};

const STATE_PHASE = { building: 'build', checking: 'test', reviewing: 'review', awaiting: 'yours', merging: 'merging', done: 'done', failed: 'failed' } as const;

export function phaseOf(slice: Pick<PlanSlice, 'record' | 'checked'>): Phase {
  return slice.record ? STATE_PHASE[slice.record.state] : slice.checked ? 'done' : 'plan';
}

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
  const taken = new Set<string>();
  const chatOf = (entry: SliceEntry) => entry.slice.chatId ?? entry.slice.sessionId;
  const open = entries.filter((entry) => entry.phase !== 'done');
  const next = entries.map((entry) => {
    const chat = chatOf(entry);
    const runId = entry.slice.record?.runId;
    // A question (not a chat that was cut off or failed) asked in this slice's own job; or, when the question names
    // no job, in its chat, as long as no other slice that is still open shares that chat
    const row =
      entry.phase !== 'done'
        ? rows.find(
            (candidate) =>
              candidate.chat?.asks !== false &&
              !taken.has(candidate.key) &&
              (candidate.chat?.runId ? candidate.chat.runId === runId : !!chat && candidate.chat?.chatId === chat && open.filter((other) => chatOf(other) === chat).length === 1),
          )
        : undefined;
    if (!row) {
      return entry;
    }
    taken.add(row.key);
    return { ...entry, group: 'needs' as const, question: row };
  });
  return { entries: next, rest: rows.filter((row) => !taken.has(row.key)) };
}

/** A slice's number: the digits its spec file starts with, or its place in its milestone. */
export function numberOf(slice: Pick<PlanSlice, 'specFile' | 'specPath'>, index: number): string {
  const name = (slice.specFile || slice.specPath).split('/').pop() ?? '';
  const digits = /^(\d{1,3})\b/.exec(name)?.[1] ?? /^(\d{1,3})/.exec(name)?.[1];
  return (digits ?? String(index + 1)).padStart(2, '0');
}

const toAgree = (slice: PlanSlice) => slice.hasSpec && (slice.status === 'draft' || slice.status === 'drifted');

export function groupOf(slice: PlanSlice, milestone: Pick<PlanMilestone, 'ready'>, review: 'required' | 'off' = 'required'): Group {
  const phase = phaseOf(slice);
  if (phase === 'done') {
    return 'done';
  }
  // (failed, or approved by the reviewers and waiting for the owner's own review)
  if (phase === 'failed' || phase === 'yours') {
    return 'needs';
  }
  if (phase !== 'plan') {
    // (approved, with merging by itself turned off: it waits for the owner)
    return phase === 'merging' && /^waiting for you/.test(slice.record?.detail ?? '') ? 'needs' : 'active';
  }
  // (with plan review off, a plan is taken as written: nothing waits on the owner)
  // (a plan to agree waits on the owner whether or not it also waits for another slice: agreeing it now is what lets it start when its turn comes)
  if (review === 'required' && toAgree(slice)) {
    return 'needs';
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

/** A slice's history as its timeline, newest first: each move, each clash, each retry, in plain words. */
export function timelineOf(events: SliceEvent[]): TimelineEntry[] {
  return [...events]
    .sort((a, b) => b.seq - a.seq)
    .map((event): TimelineEntry => {
      const entry = { key: event.seq, at: event.at };
      if (event.kind === 'clash') {
        const settled = !/could not/.test(event.text);
        return { ...entry, title: settled ? 'Clash settled' : 'Clash not settled', detail: sentence(event.text), tone: settled ? 'plain' : 'bad' };
      }
      if (event.kind === 'retry') {
        return { ...entry, title: 'Retried', detail: sentence(event.text), tone: 'plain' };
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

/** Every conversation the owner started, newest first: slice chats and free ones. */
export function chatRows(sessions: Session[], entries: SliceEntry[], dashboard: Dashboard | undefined): ChatRow[] {
  const asks = new Set([...(dashboard?.needsYou ?? []).map((need) => need.chatId), ...(dashboard?.yourTurn ?? []).filter((work) => work.asks).map((work) => work.sessionId)]);
  const working = new Set((dashboard?.now ?? []).map((work) => work.sessionId));
  return sessions
    .filter((session) => !session.parentSessionId)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 300)
    .map((session) => ({
      id: session.id,
      title: chatTitle(session) || 'Untitled chat',
      agent: session.agentName,
      at: session.updatedAt,
      slice: entries.find((entry) => (entry.slice.chatId ?? entry.slice.sessionId) === session.id),
      state: asks.has(session.id) || session.state === 'needs_user' ? 'needs' : working.has(session.id) || session.state === 'working' || session.state === 'starting' ? 'work' : session.doneAt ? 'done' : 'open',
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
  return (dashboard?.now ?? []).filter((work) => has(work.root)).map((work) => work.title);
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
      return slice.status === 'drifted' ? { word: 'Planned · changed since agreed', tone: 'needs' } : slice.status === 'draft' ? { word: 'Planned · not agreed', tone: 'needs' } : { word: 'Planned · agreed', tone: 'agreed' };
  }
}
