import { sliceStatusOf, type RpcOutput } from '@relay-v3/contract';
import type { ViewValue } from '../../transport/ws';
import { displaySubject, plainTitle } from '../display-subject';
import type { QuickTask } from '../quick-task-state';

/** The built-in coding agent a pairing conversation talks to. */
export const PAIRING_AGENT = 'Coder';

export type Workspace = ViewValue<'worktrees'>['workspaces'][number];
export function workspaceTitle(workspace: Workspace): string {
  return plainTitle(workspace.title) || workspace.branch;
}

/** The longest title the engine keeps (`chat-writes.ts`), so a typed name is never cut without being seen. */
export const NAME_MAX = 120;
const DERIVED_MAX = 56;
/** List markers opening a line, also inside a heading, quote or bold text: the stop in `1.` would otherwise end the first sentence. */
const LIST_MARKER = /^([ \t>#*_]*)(?:(?:[-*+]|\d+[.)]|\*\*\d+[.)]\*\*)(?:[ \t]+|$)(?:\[[ xX]\][ \t]+)?)+/gm;

/** The owner's name for a new workspace, or a short plain one from the first sentence of what they asked for. */
export function deriveWorkspaceTitle(prompt: string, explicitName = ''): string {
  const subject = displaySubject(prompt.replace(LIST_MARKER, '$1'), 'New worktree', DERIVED_MAX);
  return explicitName.trim() || subject.replace(/(?<!\.)\.$/, '') || 'New worktree';
}

type Settings = RpcOutput<'release.settings'>;

/**
 * Where a pairing workspace stands (`working`, `handed_off`, `discarded`). Read through here because a workspace also
 * carries the `sliceId` its hand-off made, so the slice-status gate would mistake its own `state` for a slice's.
 */
export function workspaceStateOf(workspace: Pick<Workspace, 'state'>): Workspace['state'] {
  return workspace.state;
}

/** Where a hand-off lands: the target branch, or a pull request against it. */
export interface HandOffTarget {
  readonly pullRequest: boolean;
  readonly branch: string;
}

/**
 * Where the engine lands this hand-off (`delivery-target.ts`): `pull_request` delivery opens a pull request, and so does
 * `milestone_branch` delivery for a worktree in no milestone, which has no milestone branch to merge into.
 */
export function targetOf(settings: Settings, milestoneId: string | null): HandOffTarget {
  const mode = settings.settings.deliveryMode;
  return {
    pullRequest: mode === 'pull_request' || (mode === 'milestone_branch' && milestoneId === null),
    branch: mainBranchOf(settings),
  };
}

/** The branch work lands on, the engine's `mainBranch()`. */
export function mainBranchOf(settings: Settings): string {
  // set on the engine's first wake; the checkout is the same branch the engine would pick until then
  return settings.settings.targetBranch ?? settings.status?.checkoutBranch ?? 'the main branch';
}

/** What each hand-off step says, by where the work lands. */
export function handOffWords(target: HandOffTarget) {
  return target.pullRequest
    ? { lands: `Opens a pull request into ${target.branch}`, last: 'A pull request is opened', lastNote: 'Once it is open, the local copy is tidied away for you. It merges when the pull request does.', opened: 'Pull request opened', done: 'Pull request merged' }
    : { lands: `Merges into ${target.branch}`, last: `It merges into ${target.branch}`, lastNote: 'Then the worktree is cleaned up for you.', opened: null, done: `Merged into ${target.branch}` };
}

/** The agent's side of the conversation: working, waiting for a build slot, or quiet. */
export type Reply = 'idle' | 'waiting' | 'working';

/**
 * A running turn means the agent works. A message waiting for a chat slot never streams as a turn (the engine sends only
 * turns with items), only in the chat's `queued`, so queued messages with nothing running mean no slot was free yet.
 */
export function replyOf(turns: ReadonlyMap<number, { readonly state: string }>, queued: readonly unknown[]): Reply {
  for (const turn of turns.values()) if (turn.state === 'running') return 'working';
  return queued.length > 0 ? 'waiting' : 'idle';
}

/** Why Hand off is off, in the words shown beside it; null when it is ready. */
export function handOffBlocker(reply: Reply, changedFiles: number | null): string | null {
  if (reply === 'waiting') return 'You can hand off when it gets a slot and finishes';
  if (reply === 'working') return 'You can hand off when it finishes';
  if (changedFiles === null) return 'Reading the changes…';
  if (changedFiles === 0) return 'Nothing to hand off yet';
  return null;
}

/** The line under the chat: whose turn it is, and the build slot it holds. */
export function slotLine(reply: Reply): string {
  if (reply === 'waiting') return 'Waiting for a free slot';
  if (reply === 'working') return 'Working · 1 build slot in use';
  return 'Your turn · No build slot in use';
}

/**
 * Whether the slice's work is merged. A pull-request slice completes once its pull request is opened, so there only the
 * pull request's own state says it merged.
 */
function isMerged(task: QuickTask): boolean {
  if (task.prState !== null) return task.prState === 'merged';
  return ['merged', 'released'].includes(sliceStatusOf(task).kind);
}

/** Workspaces by where they stand, in the order the list shows them. */
export function groupWorkspaces(workspaces: readonly Workspace[], tasks: readonly QuickTask[]) {
  const merged = (workspace: Workspace) => workspace.sliceId !== null && tasks.some((task) => task.sliceId === workspace.sliceId && isMerged(task));
  return {
    open: workspaces.filter((each) => workspaceStateOf(each) === 'working'),
    handedOff: workspaces.filter((each) => workspaceStateOf(each) === 'handed_off' && !merged(each)),
    merged: workspaces.filter((each) => workspaceStateOf(each) === 'handed_off' && merged(each)),
  };
}

export interface Progress {
  readonly steps: readonly { readonly label: string; readonly state: 'done' | 'now' | 'next' }[];
  /** What is happening now, or what needs the owner. */
  readonly note: string;
  readonly merged: boolean;
  /** The opened pull request's link, while it waits to merge. */
  readonly prUrl: string | null;
}

type Words = ReturnType<typeof handOffWords>;
/** How far the hand-off got: still in checks and review, its pull request opened, or merged. */
type Stage = 'review' | 'opened' | 'merged';

function stageOf(task: QuickTask | undefined): Stage {
  if (task === undefined) return 'review';
  if (isMerged(task)) return 'merged';
  // a completed slice that is not merged has only opened its pull request
  return ['merged', 'released'].includes(sliceStatusOf(task).kind) ? 'opened' : 'review';
}

/** What checks and review are doing, or what they need from the owner. */
function reviewNote(task: QuickTask): string {
  const status = sliceStatusOf(task);
  switch (status.kind) {
    case 'waiting_owner': case 'held': case 'stopped': return `${status.label}: ${status.reason}`;
    case 'building': case 'retrying': return task.currentStep ?? 'Checks and review are running';
    default: return 'Queued for checks and review';
  }
}

/** What is happening to the slice now, or what it needs from the owner. */
function noteOf(task: QuickTask | undefined, stage: Stage, words: Words): string {
  if (task === undefined) return 'Waiting for the review to start';
  if (stage === 'merged') return words.done;
  if (task.prState === 'closed') return 'The pull request was closed without merging';
  return stage === 'opened' ? (words.opened ?? words.done) : reviewNote(task);
}

/** Live review-and-merge progress of the slice a hand-off made: its display status, and in PR mode its pull request's own state. */
export function progressOf(task: QuickTask | undefined, words: Words): Progress {
  const stage = stageOf(task);
  const reviewed = stage !== 'review';
  const opened = words.opened === null ? [] : [{ label: words.opened, state: reviewed ? 'done' : 'next' } as const];
  const last = { review: 'next', opened: 'now', merged: 'done' } as const;
  return {
    merged: stage === 'merged',
    prUrl: stage === 'opened' ? (task?.prUrl ?? null) : null,
    note: noteOf(task, stage, words),
    steps: [
      { label: 'Locked', state: 'done' },
      { label: 'Checks and review', state: reviewed ? 'done' : 'now' },
      ...opened,
      { label: words.done, state: last[stage] },
    ],
  };
}
