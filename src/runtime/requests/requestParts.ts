import { ownChanges, type Kept } from '../changes/pending';
import { chatTree } from '../store/deleteChat';
import type { RuntimeHost } from '../runtimeHost';

/** What the runtime's request groups share: the pending files of a chat, its keep-and-undo queue, the slices being started and what the owner picked for a chat. */
export function requestParts(rt: RuntimeHost, projectUploadsDir: string | undefined) {
  const journal = rt.journal;
  const sessions = rt.sessions;
  const changes = rt.changes;
  /** The session's pending files, or a refusal when the session is unknown. */
  const pending = async (id: string) => {
    const session = journal.getSession(id);
    if (!session) {
      return undefined;
    }
    if (!session.cwd || !session.baseTree) {
      return { session, tracked: false, files: [] };
    }
    const now = await changes.snapshot(session.cwd, { sessionId: id });
    const differing = now ? await changes.diff(session.cwd, session.baseTree, now) : [];
    // Which of those files an agent in this chat (or helping in it, in this same folder) changed, and when
    const touched: { path: string; at: number }[] = [];
    for (const member of differing.length ? chatTree(rt.core, id) : []) {
      if (journal.getSession(member)?.cwd !== session.cwd) {
        continue;
      }
      for (const item of journal.listItems(member)) {
        if (item.kind === 'edits' && Array.isArray(item.payload.files)) {
          touched.push(...(item.payload.files as { path: string }[]).map((file) => ({ path: file.path, at: item.createdAt })));
        }
      }
      // (a reply still under way: what has changed since it began counts as its own, as of now)
      const running = journal.listTurns(member).find((turn) => turn.state === 'running');
      if (running?.treeBefore && now) {
        touched.push(...(await changes.diff(session.cwd, running.treeBefore, now)).map((file) => ({ path: file.path, at: Number.MAX_SAFE_INTEGER })));
      }
    }
    return { session, tracked: true, files: ownChanges(differing, touched, (session.runner?.kept as Kept | undefined) ?? {}), now };
  };
  // Keeping and undoing in one chat happen one after another: two close together would each start
  // from the same baseline and the second would lose what the first kept
  const queues = new Map<string, Promise<unknown>>();
  const inTurn = <T,>(sessionId: string, work: () => Promise<T>): Promise<T> => {
    const next = (queues.get(sessionId) ?? Promise.resolve()).then(work, work);
    queues.set(
      sessionId,
      next.catch(() => undefined),
    );
    return next;
  };
  const startingSlices = new Set<string>();
  // What the user picked for a plain chat with an AI tool, when the tool offers it
  const picked = async (sessionId: string, wants: { model?: string; effort?: string }): Promise<void> => {
    for (const [category, wanted] of [['model', wants.model], ['effort', wants.effort]] as const) {
      const options = (journal.getSession(sessionId)?.runner?.options ?? []) as { id: string; category: string; current: string | null; values: { id: string; label: string }[] }[];
      const option = options.find((candidate) => candidate.category === category);
      const value = wanted && option?.values.find((candidate) => candidate.id === wanted || candidate.id.toLowerCase() === wanted.toLowerCase() || candidate.label.toLowerCase() === wanted.toLowerCase());
      if (option && value && option.current !== value.id) {
        await sessions.setOption(sessionId, option.id, value.id);
      }
    }
  };
  return { pending, inTurn, startingSlices, picked, uploadsDir: projectUploadsDir };
}

export type RequestParts = ReturnType<typeof requestParts>;
