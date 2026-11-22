import type { FileChange } from '../../../src/shared/contracts/changes';
import type { Item, Session, Turn } from '../../../src/shared/contracts/journal';

/** One turn as the chat draws it. */
export interface TurnBlock {
  turn: Turn | undefined;
  /** The message that opened the turn (the user's, or mail). */
  opening: Item | undefined;
  /** Everything the agent did, in order: messages, reasoning, tool calls, questions, notices. */
  entries: Item[];
  /** The end-of-turn Requested → Done summary: always shown whole, never folded with tool activity. */
  summary: Item | undefined;
  /** The files the turn changed. */
  edits: FileChange[];
}

/**
 * Groups a session's items by turn, in transcript order. Items without a turn (session notices)
 * get a block of their own where they occurred. Hidden items are left out. A queued turn is a block
 * with only its opening message.
 */
export function buildTranscript(turns: Turn[], items: Item[]): TurnBlock[] {
  const byId = new Map(turns.map((turn) => [turn.id, turn]));
  const blocks: TurnBlock[] = [];
  const blockOf = new Map<string, TurnBlock>();
  for (const item of [...items].sort((a, b) => a.ordinal - b.ordinal)) {
    if (item.hidden) {
      continue;
    }
    let block = item.turnId ? blockOf.get(item.turnId) : undefined;
    if (!block) {
      block = { turn: item.turnId ? byId.get(item.turnId) : undefined, opening: undefined, entries: [], summary: undefined, edits: [] };
      blocks.push(block);
      if (item.turnId) {
        blockOf.set(item.turnId, block);
      }
    }
    if (item.kind === 'user_message' && !block.opening && block.entries.length === 0) {
      block.opening = item;
    } else if (item.kind === 'edits') {
      block.edits = Array.isArray(item.payload.files) ? (item.payload.files as FileChange[]) : [];
    } else if (item.kind === 'summary') {
      block.summary = item;
    } else {
      block.entries.push(item);
    }
  }
  // Running and finished turns in the order they ran; queued ones after them, in the order they will run
  const rank = (block: TurnBlock) => (block.turn?.state === 'queued' ? 1 : 0);
  return blocks
    .map((block, index) => ({ block, index }))
    .sort((a, b) => rank(a.block) - rank(b.block) || a.index - b.index)
    .map(({ block }) => block);
}

export interface ChatStatus {
  /** A turn is running: the composer shows Stop. */
  busy: boolean;
  /** Questions waiting for the user. */
  openQuestions: number;
  /** Turns waiting behind the running one, or held after a stop or a restart. */
  queued: number;
  /** Queued turns are waiting for the user to say continue (nothing is running). */
  held: boolean;
  /** The runner is not running: the session must be resumed before it can be sent to. */
  needsResume: boolean;
  /** Its agent was closed (the chat was marked done, or sat idle): a message starts it again. */
  closed: boolean;
}

export function chatStatus(session: Session, turns: Turn[], items: Item[]): ChatStatus {
  const busy = turns.some((turn) => turn.state === 'running');
  const queued = turns.filter((turn) => turn.state === 'queued').length;
  const closed = session.state === 'stopped';
  const needsResume = session.state === 'failed' || session.state === 'interrupted';
  return {
    busy,
    queued,
    openQuestions: items.filter((item) => item.kind === 'question' && item.payload.state === 'open').length,
    held: !busy && queued > 0 && !needsResume && !closed,
    needsResume,
    closed,
  };
}

/** How a turn's end is said, when it needs saying. */
export function turnEndLabel(turn: Turn | undefined): string | undefined {
  switch (turn?.state) {
    case 'stopped':
      return 'Stopped';
    case 'failed':
      return 'Failed';
    case 'interrupted':
      return 'Cut off when the window closed';
    case 'queued':
      return 'Waiting to send';
    default:
      return undefined;
  }
}

/** "+3 −1", or "binary" when git has no line counts. */
export function changeCounts(change: FileChange): string {
  return change.added === null || change.removed === null ? 'binary' : `+${change.added} −${change.removed}`;
}

/**
 * The turns of a chat as they are shown, with a question that is still open moved to the end of the last one. A
 * question is asked once, in the chat itself; while it waits it is the last thing there, whatever arrived after
 * it (a helper reporting back, a note from Relay), so it is never left behind up the page.
 */
export function withOpenQuestionsLast(blocks: TurnBlock[]): TurnBlock[] {
  const open = (item: Item) => item.kind === 'question' && item.payload.state === 'open';
  const last = blocks.at(-1);
  const moved = blocks.slice(0, -1).flatMap((block) => block.entries.filter(open));
  if (!last || !moved.length) {
    return blocks;
  }
  return [...blocks.slice(0, -1).map((block) => ({ ...block, entries: block.entries.filter((item) => !open(item)) })), { ...last, entries: [...last.entries, ...moved] }];
}
