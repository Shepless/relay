import type { FileChange } from '../../../src/shared/contracts/changes';
import { TOUCHED_NOTICE, type Touch } from '../../../src/shared/touched';
import type { Item, Session, Turn } from '../../../src/shared/contracts/journal';
import { noteOf } from '../../../src/shared/notes';
import { builtSlice, shownFile, stepOf, type Step } from './modelSteps';
export { builtSlice, shownFile, stepOf, took, workCounts, type Step, type StepKind } from './modelSteps';
export { keptHelping, readHelping, type Helping } from './modelHelping';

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
  /** The part of its turn after the owner steered it (1, 2…): opened by the message they sent while it worked. */
  part?: number;
  /** Which writing of its changed files this is (the item and its revision), for telling a block that changed. */
  editsSig?: string;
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
    } else if (item.kind === 'user_message' && item.turnId && block.turn && block.opening && block.entries.length > 0) {
      // Sent while it worked, and taken into the reply (steered): the reply goes on under it, as the answer to it.
      // What came before ended there
      const part = (block.part ?? 0) + 1;
      block.turn = { ...block.turn, state: 'ended', endedAt: item.createdAt };
      const next: TurnBlock = { turn: byId.get(item.turnId), opening: item, entries: [], summary: undefined, edits: [], part };
      blocks.push(next);
      blockOf.set(item.turnId, next);
    } else if (item.kind === 'edits') {
      block.edits = Array.isArray(item.payload.files) ? (item.payload.files as FileChange[]) : [];
      block.editsSig = `${item.itemId}:${item.revision}`;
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
    // (a message waiting for the chat's agent to start is not waiting for the owner: it goes when the agent is live)
    held: !busy && queued > 0 && !needsResume && !closed && session.state !== 'starting',
    needsResume,
    closed,
  };
}

/** The foot of the owner's message while it waits to be sent: what it waits for, in the one place it is said. */
export const queuedSaid = (agent: string): string => `Waiting to send · sends when ${agent} finishes`;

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

/**
 * A chat as the owner reads it (signed off 2026-11-27, docs/design/mockups/chat.html): exchanges, each what was
 * sent in, then one reply: its work folded into one line (steps and reasoning in order), the helpers it sent, its
 * answer, what it asks, and one line for anything that happened to it (failed, a slice's result). Nothing is said
 * twice: a failed reply's error is its line, not also its message; an answered question is the answer's.
 */

export type Opening =
  | { kind: 'you'; item: Item; text: string; /** The question this answers, when it answers one. */ answering?: string; /** Several questions answered together (the deck): a line each, one that was skipped with no answer. */ answers?: { question: string; answer: string | null }[] }
  | { kind: 'report'; item: Item; text: string }
  | { kind: 'task'; item: Item; text: string }
  | { kind: 'kickoff'; item: Item; specPath: string | undefined; text: string };

export interface Exchange {
  key: string;
  /**
   * What this exchange was made from, in one line: its turn and how it stands, and each of its items with its
   * revision. Two with the same line draw the same, so one that did not change is not drawn again (`sameExchange`).
   */
  sig: string;
  turn: Turn | undefined;
  opening: Opening | undefined;
  steps: Step[];
  /** Helpers it started (their notices), and the slice build they belong to. */
  helpers: Item[];
  loops: Item[];
  answer: Item[];
  /** Questions still waiting; an answered one belongs to its answer. */
  questions: Item[];
  failure?: { cause: string; raw: string };
  /** A usage limit cut the reply off: Relay's one line for it (what it did, or, with nothing left, what the owner can do). */
  limit?: { text: string; moved: boolean };
  results: Item[];
  /** Anything else worth a line (a notice Relay has wording for, signing in). */
  notes: Item[];
  edits: FileChange[];
  /** On which AI tool it answered, when not its usual one. */
  route?: string;
  /** Files it showed the owner (Relay's "show a file"): a line each in the reply, that opens it. */
  shown: string[];
  /** Slices it started building (Relay's slice_build), by their plans' paths: a card each in the reply (stage 2, B.3). */
  built: string[];
  /** What its calls to Relay's own tools that went through touched: the links under the reply (`linksOf`). */
  touched: Touch[];
  /**
   * A note from Relay in the project's chat (a suggestion with its buttons): it is this whole exchange, in its place
   * in the thread. No message of the owner's and no reply.
   */
  note?: Item;
  /**
   * Where the chat's agent was started fresh (or could not be): a quiet line of Relay's, by itself, in its place in
   * the thread. Everything above it is still there.
   */
  fresh?: Item;
}

/**
 * The whole of a reply as its agent wrote it, to copy: every part of its message in the turn, in order, as the
 * markdown it was written in. Never its steps, its links or the line on what changed.
 */
export const replyText = (exchange: Pick<Exchange, 'answer'>): string =>
  exchange.answer
    .map((item) => (typeof item.payload.text === 'string' ? item.payload.text.trim() : ''))
    .filter(Boolean)
    .join('\n\n');

/** Notices that are not the owner's to act on: Relay already put things right (they are in Health), or they are drawn elsewhere. */
const NOT_IN_CHAT = new Set(['outside_copy', 'read_only_put_back', 'read_only_broken', 'knowledge_outside', 'continued_after_restart', 'plan', 'worker', 'loop', 'slice_result', 'turn_failed', 'usage_limit', 'route']);

/** Relay's own request to a chat it started ("Build the roadmap slice specified in …"), read for the slice it names. */
const KICKOFF = /^Build the roadmap slice specified in (\S+?\.md)/;
/** An answer given on a question's card, as the agent receives it. */
const ANSWERED = /^The user answered "([\s\S]+?)":\s*\n+([\s\S]*)$/;

export function exchangesOf(blocks: TurnBlock[], cwd: string | null, title: (item: Item) => string): Exchange[] {
  const out: Exchange[] = [];
  let route: string | undefined;
  /** A question answered in the chat: the next thing the owner says answers it. */
  let asked: string | undefined;
  const take = (target: Exchange, item: Item) => {
    // (a reply or a thought being written grows ahead of its revision, on the live line: its length is part of it)
    target.sig += `|${item.itemId}:${item.revision}${(item.kind === 'assistant_message' || item.kind === 'reasoning') && typeof item.payload.text === 'string' ? `:${item.payload.text.length}` : ''}`;
    if (item.kind === 'tool_call' || item.kind === 'reasoning') {
      const step = stepOf(item, cwd, title);
      if (step) {
        target.steps.push(step);
      }
      // (a file it showed the owner is also said in its reply, where it can be opened again)
      const shown = shownFile(item);
      if (shown && !target.shown.includes(shown)) {
        target.shown.push(shown);
      }
      const built = builtSlice(item);
      if (built && !target.built.includes(built)) {
        target.built.push(built);
      }
    } else if (item.kind === 'assistant_message') {
      target.answer.push(item);
    } else if (item.kind === 'question') {
      if (item.payload.state === 'open') {
        target.questions.push(item);
      } else if (item.payload.questionKind !== 'permission' && item.payload.inChat === true) {
        // (only a question answered in the chat itself is answered by the owner's next plain message; card and deck answers carry their own attribution)
        asked = String(item.payload.title ?? '');
      }
    } else if (item.kind === 'notice') {
      const kind = String(item.payload.noticeKind ?? '');
      if (kind === 'worker') {
        target.helpers.push(item);
      } else if (kind === 'loop') {
        target.loops.push(item);
      } else if (kind === 'slice_result') {
        target.results.push(item);
      } else if (kind === 'usage_limit') {
        // (said once: the AI tool's own error for it is kept unseen by the engine, `SessionManager.afterUsageLimit`)
        target.limit = { text: typeof item.payload.text === 'string' ? item.payload.text : '', moved: item.payload.moved === true };
      } else if (kind === 'turn_failed') {
        const text = typeof item.payload.text === 'string' ? item.payload.text : '';
        const failure = target.failure ?? { cause: '', raw: '' };
        // (the AI tool's own words for why, without "Internal error:" and its advice about its own settings page)
        failure.cause = text.replace(/^Internal error:\s*/i, '').split(/\.\s/)[0].replace(/\.$/, '');
        failure.raw = [failure.raw, text].filter(Boolean).join('\n\n');
        target.failure = failure;
      } else if (kind === 'route') {
        target.route = typeof item.payload.text === 'string' ? item.payload.text : target.route;
      } else if (kind === TOUCHED_NOTICE) {
        target.touched.push(...(Array.isArray(item.payload.touched) ? (item.payload.touched as Touch[]) : []));
      } else if (!NOT_IN_CHAT.has(kind)) {
        target.notes.push(item);
      }
    } else if (item.kind === 'user_message') {
      // (a message that arrived while the reply was under way: said where it arrived)
      target.notes.push(item);
    }
  };
  for (const block of blocks) {
    // Notices that belong to no reply: the tool it moved to goes with the next reply; the rest with the last one
    if (!block.turn && !block.opening) {
      for (const item of block.entries) {
        if (item.kind === 'notice' && (item.payload.noticeKind === 'fresh_start' || item.payload.noticeKind === 'fresh_failed')) {
          out.push({ key: item.itemId, sig: `fresh|${item.itemId}:${item.revision}`, turn: undefined, opening: undefined, steps: [], helpers: [], loops: [], answer: [], questions: [], results: [], notes: [], edits: [], shown: [], built: [], touched: [], fresh: item });
        } else if (noteOf(item)) {
          // (a note from Relay stands by itself, where it was left)
          out.push({ key: item.itemId, sig: `note|${item.itemId}:${item.revision}`, turn: undefined, opening: undefined, steps: [], helpers: [], loops: [], answer: [], questions: [], results: [], notes: [], edits: [], shown: [], built: [], touched: [], note: item });
        } else if (item.kind === 'notice' && item.payload.noticeKind === 'route') {
          route = typeof item.payload.text === 'string' ? item.payload.text : route;
        } else if (out.length) {
          take(out[out.length - 1], item);
        }
      }
      continue;
    }
    const exchange: Exchange = { key: block.part ? `${block.turn?.id}:${block.part}` : block.turn?.id ?? block.opening?.itemId ?? `x${out.length}`, sig: '', turn: block.turn, opening: undefined, steps: [], helpers: [], loops: [], answer: [], questions: [], results: [], notes: [], edits: block.edits, route, shown: [], built: [], touched: [] };
    exchange.sig = [block.turn ? `${block.turn.id}:${block.turn.state}:${block.turn.startedAt}:${block.turn.endedAt}` : '', route ?? '', block.editsSig ?? '', block.opening ? `${block.opening.itemId}:${block.opening.revision}` : ''].join('|');
    route = undefined;
    if (block.opening) {
      exchange.opening = openingOf(block.opening, block.turn, asked);
      // (what it answers is part of how it is drawn)
      exchange.sig += `|re:${exchange.opening.kind === 'you' ? (exchange.opening.answering ?? '') : ''}`;
      if (exchange.opening.kind === 'you') {
        asked = undefined;
      }
    }
    for (const item of block.entries) {
      take(exchange, item);
    }
    out.push(exchange);
  }
  for (const exchange of out) {
    // A reply a usage limit cut off is Relay's one line for it: not also the AI tool's error, nor its short words for it as the reply
    if (exchange.limit) {
      const raw = exchange.failure?.raw ?? '';
      exchange.answer = exchange.answer.filter((item) => {
        const said = typeof item.payload.text === 'string' ? item.payload.text.trim() : '';
        return !(said && (raw.includes(said.slice(0, 60)) || (said.length < 300 && /limit|usage|quota/i.test(said))));
      });
      exchange.failure = undefined;
    } else if (exchange.failure) {
      // A failed reply's text is its error again: said once, in its line
      const raw = exchange.failure.raw;
      exchange.answer = exchange.answer.filter((item) => typeof item.payload.text !== 'string' || !raw.includes(item.payload.text.trim().slice(0, 60)));
      if (!exchange.failure.cause) {
        exchange.failure.cause = 'the AI tool stopped with an error';
      }
    } else if (exchange.turn?.state === 'failed') {
      exchange.failure = { cause: 'the AI tool stopped with an error', raw: '' };
    }
  }
  // A question still waiting is the last thing in the chat, whatever arrived after it
  const waiting = out.slice(0, -1).flatMap((exchange) => exchange.questions);
  if (waiting.length && out.length) {
    for (const exchange of out.slice(0, -1)) {
      // (a question moved out of its exchange changes how that one is drawn, and the one it went to)
      exchange.sig += exchange.questions.length ? '|asked-below' : '';
      exchange.questions = [];
    }
    out[out.length - 1].questions = [...waiting, ...out[out.length - 1].questions];
    out[out.length - 1].sig += `|asked:${waiting.map((item) => `${item.itemId}:${item.revision}`).join(',')}`;
  }
  return out;
}

function openingOf(item: Item, turn: Turn | undefined, asked: string | undefined): Opening {
  const text = typeof item.payload.text === 'string' ? item.payload.text : '';
  const source = typeof item.payload.source === 'string' ? item.payload.source : turn?.source === 'mail' || turn?.source === 'dispatch' || turn?.source === 'system' ? turn.source : 'user';
  if (source === 'mail') {
    // ("[worker_done] Researcher finished: …" and its ids: the first line, without its kind)
    return { kind: 'report', item, text: text.split('\n')[0].replace(/^\[\w+\]\s*/, '') };
  }
  if (source === 'dispatch') {
    return { kind: 'task', item, text: text.split('\n')[0].replace(/^\[\w+\]\s*/, '') };
  }
  // (what the owner answered on a card is theirs, though Relay words it for the agent: their answer, and what it answers)
  const answered = source === 'system' && item.payload.from === 'user';
  if (source === 'system' && !answered) {
    // (its first line without Relay's own kind, as a report's and a task's: "[restart] You were cut off" showed its tag)
    return { kind: 'kickoff', item, specPath: KICKOFF.exec(text)?.[1], text: text.split('\n')[0].replace(/^\[\w+\]\s*/, '') };
  }
  const answers = Array.isArray(item.payload.answers) ? (item.payload.answers as { question: string; answer: string | null }[]).filter((entry) => typeof entry?.question === 'string') : [];
  if (answers.length) {
    return { kind: 'you', item, text: '', answering: answers.length === 1 ? answers[0].question : `${answers.length} questions`, answers };
  }
  const answer = ANSWERED.exec(text);
  return answer ? { kind: 'you', item, text: answer[2].trim(), answering: answer[1] } : { kind: 'you', item, text, answering: asked };
}

/**
 * An answer without its "Requested → Done" block, wherever the agent put it (some write it mid-answer, where Relay
 * does not lift it out): the chat does not say what was done twice (the owner, 2026-11-27).
 */
export function withoutSummary(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    if (/^\s*(#{1,6}\s*)?\**\s*Requested\s*(→|->)\s*Done\s*\**\s*:?\s*$/i.test(lines[index])) {
      // (its points: list items, what is indented under them, and blank lines between them)
      let next = index + 1;
      while (next < lines.length && (/^\s*([-*]|\d+\.)\s/.test(lines[next]) || /^\s+\S/.test(lines[next]) || (!lines[next].trim() && next + 1 < lines.length && /^\s*([-*]|\d+\.)\s|^\s+\S/.test(lines[next + 1])) || (!lines[next].trim() && next === index + 1))) {
        next++;
      }
      index = next - 1;
      continue;
    }
    out.push(lines[index]);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** A file's folder as a chat says it: inside the chat's folder, from there; else as it is, home written as ~. */
export function folderOf(path: string, cwd: string | null): string {
  const folder = path.replace(/[\\/][^\\/]*$/, '');
  const base = cwd?.replace(/\/+$/, '');
  return base && (folder === base || folder.startsWith(`${base}/`)) ? folder.slice(base.length + 1) : folder.replace(/^\/Users\/[^/]+/, '~');
}
