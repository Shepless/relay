import type { Item } from '../../shared/contracts/journal';
import { linkOf, ownQuestion } from '../../shared/questions';
import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore } from '../store/OrchestrationStore';

/** A question as it is kept: the chat it was asked in, and its item there. */
export interface AskedIn {
  sessionId: string;
  item: Item;
}

const norm = (specPath: string) => specPath.replace(/\\/g, '/');

/**
 * A slice's question to the owner is ONE question (docs/how-relay-works.md, "One question, one place"). An agent at
 * work on a slice (its builder, its reviewer) asks through Relay, and that question belongs to the slice. Which slice a
 * question is about is decided here and nowhere else (`sliceOf`): one asked in a slice's own job is that slice's; one
 * that names its slice (`specPath`), or shows another's card (`linkedTo`), is that one's; one asked elsewhere (Lead,
 * a plain chat) is a slice's only when it repeats a question that slice's job has open (`repeats`).
 */
export class SliceQuestions {
  constructor(private readonly deps: { journal: JournalStore; store: OrchestrationStore }) {}

  /** The slice a chat works on: the latest job that builds a slice, of the chat in charge of it (a helper's own chat counts as its coordinator's). */
  sliceOfSession(sessionId: string): string | undefined {
    const { journal, store } = this.deps;
    let root = journal.getSession(sessionId);
    for (let depth = 0; root?.parentSessionId && depth < 20; depth++) {
      root = journal.getSession(root.parentSessionId) ?? root;
    }
    if (!root) {
      return undefined;
    }
    const id = root.id;
    const builds = store
      .listRuns()
      .filter((run) => run.coordinatorSessionId === id && !!run.specPath)
      .at(-1)?.specPath;
    return builds ? norm(builds) : undefined;
  }

  /** The chats of a slice's jobs: each job's chat in charge, and every agent it gave work to. */
  sessionsOf(specPath: string): Set<string> {
    const { store, journal } = this.deps;
    const wanted = norm(specPath);
    const ids = new Set<string>();
    for (const run of store.listRuns().filter((candidate) => candidate.specPath && norm(candidate.specPath) === wanted)) {
      ids.add(run.coordinatorSessionId);
      for (const dispatch of store.listRunDispatches(run.id)) {
        if (dispatch.sessionId) {
          ids.add(dispatch.sessionId);
        }
      }
    }
    // (an agent a helper started itself, under it)
    for (const session of journal.listSessions()) {
      if (session.parentSessionId && ids.has(session.parentSessionId)) {
        ids.add(session.id);
      }
    }
    return ids;
  }

  /** The questions a slice's own job has open for the owner, oldest first (an agent's own question, not a permission or a gate). */
  openOf(specPath: string): AskedIn[] {
    const sessions = this.sessionsOf(specPath);
    return this.deps.journal
      .allOpenQuestions()
      .filter((item) => sessions.has(item.sessionId) && ownQuestion(item) && !item.payload.linkedTo)
      .map((item) => ({ sessionId: item.sessionId, item }));
  }

  /**
   * Every card still open on a slice's chats, of any kind or origin: an agent's own question, Relay's own held-slice
   * question (`coreHold`), consent, "keep these changes?", a workflow's gate, the owner's go, upkeep. When the slice
   * ends (stopped, merged, put back, deleted) they all end with it (`Runtime.endSliceQuestions`).
   */
  allOpenOf(specPath: string): AskedIn[] {
    const sessions = this.sessionsOf(specPath);
    return this.deps.journal
      .allOpenQuestions()
      .filter((item) => sessions.has(item.sessionId))
      .map((item) => ({ sessionId: item.sessionId, item }));
  }

  /**
   * THE rule: which slice a question is about. Named on it (`specPath`); the card of another question (`linkedTo`):
   * that one's slice; asked in a slice's own job: that slice; else, asked anywhere else, the slice whose job has a
   * question open that it repeats (`repeats`). Undefined: it is about no slice.
   */
  sliceOf(sessionId: string, item: Item): string | undefined {
    const named = item.payload.specPath;
    if (typeof named === 'string' && named) {
      return norm(named);
    }
    const link = linkOf(item);
    if (link) {
      const original = this.deps.journal.getItem(link.sessionId, link.questionId);
      return original ? this.sliceOf(link.sessionId, original) : undefined;
    }
    return this.sliceOfSession(sessionId) ?? this.repeats(sessionId, { text: textOf(item) })?.specPath;
  }

  /**
   * For a question asked by a chat that works on no slice (Lead, a plain chat): the open question of a slice's job
   * that it repeats. It names the slice (`slice`, the plan's path), or its words name it: its plan's path or file
   * name, its title, or "slice N" for the slice whose plan is numbered N. Only slices whose job has a question open
   * are candidates, and only one may match. Undefined for a chat that works on a slice itself: its question is that
   * slice's own.
   */
  repeats(sessionId: string, input: { text: string; slice?: string; titleOf?: (specPath: string) => string | undefined }): { specPath: string; asked: AskedIn } | undefined {
    if (this.sliceOfSession(sessionId)) {
      return undefined;
    }
    const open = this.deps.journal.allOpenQuestions().filter((item) => item.sessionId !== sessionId && ownQuestion(item) && !item.payload.linkedTo);
    const bySlice = new Map<string, AskedIn>();
    for (const item of open) {
      const specPath = this.sliceOfSession(item.sessionId);
      if (specPath && !bySlice.has(specPath)) {
        bySlice.set(specPath, { sessionId: item.sessionId, item });
      }
    }
    if (input.slice) {
      const wanted = norm(input.slice);
      const hit = [...bySlice.entries()].find(([specPath]) => specPath === wanted || specPath.endsWith(`/${wanted}`) || stemOf(specPath) === stemOf(wanted));
      return hit && { specPath: hit[0], asked: hit[1] };
    }
    const text = input.text.toLowerCase();
    const hits = [...bySlice.entries()].filter(([specPath]) => {
      const stem = stemOf(specPath);
      const title = input.titleOf?.(specPath)?.toLowerCase();
      const words = stem.replace(/^\d+-/, '').replace(/-/g, ' ');
      const number = /^(\d+)-/.exec(stem)?.[1];
      return text.includes(specPath.toLowerCase()) || text.includes(stem) || (!!title && text.includes(title)) || (words.length > 12 && text.includes(words)) || (!!number && new RegExp(`\\bslice\\s*#?0*${Number(number)}\\b`).test(text));
    });
    return hits.length === 1 ? { specPath: hits[0][0], asked: hits[0][1] } : undefined;
  }

  /**
   * The other open records of the same question as this one: the question its card shows (`linkedTo`), the cards
   * that show it, and any other question of the same slice still open in its job or repeating it elsewhere (old
   * data: Lead asked the builder's question again before there was one place for it). Answering one answers them all.
   */
  twins(sessionId: string, item: Item): AskedIn[] {
    const { journal } = this.deps;
    const specPath = this.sliceOf(sessionId, item);
    const link = linkOf(item);
    const same = (other: Item) => other.sessionId !== sessionId || other.itemId !== item.itemId;
    const open = journal.allOpenQuestions().filter((other) => same(other) && (ownQuestion(other) || !!other.payload.linkedTo));
    const out = open.filter((other) => {
      const theirs = linkOf(other);
      // (a card of this one, the one this card shows, or another card of that one)
      if ((theirs && theirs.sessionId === sessionId && theirs.questionId === item.itemId) || (link && other.sessionId === link.sessionId && other.itemId === link.questionId) || (link && theirs && theirs.sessionId === link.sessionId && theirs.questionId === link.questionId)) {
        return true;
      }
      return !!specPath && this.sliceOf(other.sessionId, other) === specPath;
    });
    return out.map((other) => ({ sessionId: other.sessionId, item: other }));
  }
}

const stemOf = (specPath: string) => norm(specPath).replace(/^.*\//, '').replace(/\.md$/i, '').toLowerCase();

/** A question's words, as a match reads them: its title and what each choice means. */
function textOf(item: Item): string {
  const options = Array.isArray(item.payload.options) ? (item.payload.options as { label?: unknown; description?: unknown }[]) : [];
  return [String(item.payload.title ?? ''), ...options.flatMap((option) => [String(option.label ?? ''), String(option.description ?? '')])].join('\n');
}
