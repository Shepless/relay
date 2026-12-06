import type { Session } from '../../shared/contracts/journal';
import type { Dashboard, LimitStop, WorkNode } from '../../shared/contracts/dashboard';
import type { UsageRow } from '../../shared/contracts/usage';
import { relativeInside } from '../../shared/contracts/changes';
import { DISMISS } from '../../shared/needs';
import { buildDashboard, loopStory } from '../board/dashboard';
import { buildMeasures } from '../board/measures';
import type { Kept } from '../changes/pending';
import type { UpkeepTask } from '../knowledge/Upkeep';
import { chatTree, deleteChat } from '../store/deleteChat';
import { ok, refuse } from '../store/StoreCore';
import { KEPT_CHAT, type Handlers, type RuntimeDeps } from '../runtimeTypes';
import type { RuntimeHost } from '../runtimeHost';
import type { RequestParts } from './requestParts';
import { closeFinishedJobs } from '../housekeeping';
import { settleChat } from '../openQuestions';

/**
 * The Dashboard as the owner's screens and the engine's `needs` view read it: one way, so the two never differ on when
 * a quiet chat is done (`doneAfterMs`), what time it is, or which chats a usage limit stopped (a usage limit that has
 * stopped work is one thing for the owner, not a chat "with a problem" each). `only` picks the chats read, from the
 * limits; with none, the chats the Dashboard lists.
 */
export function ownerDashboard(rt: RuntimeHost, doneAfterMs: number | undefined, read: { usage: UsageRow[]; only?: (limits: LimitStop[]) => ReadonlySet<string> }): Dashboard {
  const limits = rt.limitStops();
  const dashboard = buildDashboard(rt.journal, rt.orchestration, read.usage, { recent: 12, doneAfterMs, now: rt.core.clock.now(), limited: new Set(limits.flatMap((limit) => limit.sessions)), only: read.only?.(limits) });
  return { ...dashboard, projectChats: rt.projectChats.all(), limits };
}

/** The runtime's answers to session and gate requests: asking an AI tool what it offers, deleting, marking and closing a chat, its pending files, its workers, the Dashboard and answering a gate. */
export function sessionRequests(rt: RuntimeHost, deps: RuntimeDeps, parts: RequestParts) {
  const journal = rt.journal;
  const orchestration = rt.orchestration;
  const sessions = rt.sessions;
  const changes = rt.changes;
  const log = rt.core.log;
  const { pending, inTurn } = parts;
  return {
  'runners.probe': async (params) => {
    // (a quiet start: no AI tool is started to be asked what it offers)
    if (rt.quietStart) {
      return { read: false };
    }
    if (params.launch) {
      rt.trials.set(params.name, params.launch);
    }
    const opened = await sessions.open({ agentName: params.name, runnerKind: params.runnerKind, cwd: params.cwd, internal: true }).finally(() => rt.trials.delete(params.name));
    const id = opened.ok ? opened.value.id : journal.listInternalSessions().filter((session) => session.agentName === params.name).at(-1)?.id;
    if (opened.ok) {
      await sessions.close(opened.value.id);
    }
    // One reading per tool is kept: the newest that worked. A reading that failed leaves the last good one in place.
    for (const earlier of journal.listInternalSessions().filter((session) => session.agentName === params.name && !sessions.isLive(session.id))) {
      if (opened.ok ? earlier.id !== id : earlier.state === 'failed') {
        deleteChat(rt.core, earlier.id);
      }
    }
    log.info('runner.probed', { runner: params.runnerKind, read: opened.ok });
    const options = opened.ok ? journal.getSession(opened.value.id)?.runner?.options : undefined;
    if (Array.isArray(options)) {
      rt.shareReading({ kind: 'offered', name: params.name, options, at: rt.now() });
    }
    return { read: opened.ok };
  },
  'session.delete': async (params) => {
    // (a chat already deleted whose row is kept for the jobs it was in charge of is not there to delete)
    const ids = journal.getSession(params.sessionId) && !journal.isInternal(params.sessionId) ? chatTree(rt.core, params.sessionId) : [];
    if (!ids.length) {
      return undefined;
    }
    if (rt.projectChats.is(params.sessionId)) {
      return refuse('conflict', KEPT_CHAT);
    }
    const tree = ids.map((id) => journal.getSession(id) as Session);
    const busy = tree.find((session) => session.state === 'working' || session.state === 'starting');
    if (busy) {
      return refuse('conflict', `${busy.agentName} is still working in this chat. Stop it first.`);
    }
    for (const session of tree) {
      if (sessions.isLive(session.id)) {
        await sessions.close(session.id);
      }
      await rt.lookCopies.remove(session).catch(() => undefined);
      // (the snapshot kept for "what did this chat change" goes with it)
      if (session.cwd && session.baseTree) {
        await rt.changes.unpin(session.cwd, `sessions/${session.id}`).catch(() => undefined);
      }
    }
    const removed = deleteChat(rt.core, params.sessionId);
    log.info('session.deleted', { sessionId: params.sessionId, sessions: removed.sessions, runs: removed.runs });
    return { sessions: ids };
  },
  'knowledge.upkeep': async (params) => {
    if (rt.quietStart) {
      return refuse('conflict', 'Relay was started to start no AI tool by itself (RELAY_NO_PROBE)');
    }
    if (rt.othersStore) {
      return refuse('conflict', 'this project\'s store was made by another Relay: its knowledge is that Relay\'s to build');
    }
    const session = await rt.upkeep.startAlone(params.task as UpkeepTask, params.cwd);
    return session ? { sessionId: session.id } : refuse('conflict', 'the agent for this knowledge task could not be started');
  },
  'proposals.list': () => orchestration.listProposals(),
  'proposals.resolve': async (params) => {
    const proposal = orchestration.listProposals().find((candidate) => candidate.id === params.id);
    if (!proposal) {
      return { problem: 'That suggestion has already been dealt with.' };
    }
    // Accepted: written to the knowledge files first, and only marked accepted when that worked
    const problem = !params.accept ? null : deps.applyProposal ? await deps.applyProposal(proposal) : 'Relay does not know where this project keeps its knowledge.';
    if (problem) {
      return { problem };
    }
    orchestration.resolveProposal(proposal.id, params.accept ? 'accepted' : 'rejected');
    return { problem: null };
  },
  'session.setDone': (params) => {
    const session = journal.getSession(params.sessionId);
    if (!session || session.parentSessionId) {
      return session ? refuse('conflict', 'only a chat you started yourself can be marked done; a helper goes with the chat it helped in') : undefined;
    }
    if (rt.projectChats.is(session.id)) {
      return refuse('conflict', KEPT_CHAT);
    }
    if (params.done) {
      const busy = chatTree(rt.core, session.id).map((id) => journal.getSession(id)).find((member) => member?.state === 'working' || member?.state === 'starting');
      if (busy) {
        return refuse('conflict', `${busy.agentName} is still working in this chat. Wait for it, or stop it first.`);
      }
    }
    const marked = journal.setDone(session.id, params.done ? rt.core.clock.now() : null);
    if (marked.ok && params.done) {
      closeFinishedJobs(rt, session.id);
      // Nothing is left for its agents to do: they are closed now rather than after sitting idle, and a
      // message to the chat starts its agent again
      for (const id of chatTree(rt.core, session.id)) {
        if (sessions.isLive(id) && journal.getSession(id)?.state === 'idle') {
          void sessions.close(id).then(() => sessions.markRetired([id]));
        }
      }
    }
    return marked;
  },
  'session.setTitle': (params) => {
    const session = journal.getSession(params.sessionId);
    if (session && rt.projectChats.is(session.id)) {
      return refuse('conflict', KEPT_CHAT);
    }
    // (an empty title goes back to what was first asked)
    return session ? journal.setRunnerInfo(session.id, { runner: { ...(session.runner ?? {}), title: params.title.trim().slice(0, 80) } }) : undefined;
  },
  // (a chat that stopped with a problem or was cut off has no agent to close: closing it leaves it as it is, so it
  // is no longer asked about)
  'session.close': async (params) => {
    const closed = await sessions.close(params.sessionId);
    if (closed.ok && settleChat(rt, params.sessionId, DISMISS.closed)) {
      return ok(journal.getSession(params.sessionId) as Session);
    }
    return closed;
  },
  'session.resume': (params) => sessions.resume(params.sessionId),
  'session.signIn': (params) => sessions.signIn(params.sessionId, params.methodId),
  'session.setDraft': (params) => {
    if (!journal.getSession(params.sessionId)) {
      return undefined;
    }
    journal.setDraft(params.sessionId, params.text);
    return {};
  },
  'session.changes': async (params) => {
    const found = await pending(params.sessionId);
    return found && { tracked: found.tracked, files: found.files };
  },
  'session.keep': (params) =>
    inTurn(params.sessionId, async () => {
    const found = await pending(params.sessionId);
    if (!found) {
      return undefined;
    }
    const { session } = found;
    if (!session.cwd || !session.baseTree || !found.now) {
      return refuse('conflict', 'this session\'s folder is not tracked by git');
    }
    const base = params.path === undefined ? found.now : await changes.keepFile(session.cwd, session.baseTree, params.path);
    if (!base) {
      return refuse('conflict', 'that file is not inside the session\'s folder');
    }
    journal.setBaseTree(session.id, base);
    // When it was kept is remembered, so a later change by someone else is not taken for this chat's
    const kept = (session.runner?.kept as Kept | undefined) ?? {};
    const at = rt.core.clock.now();
    const inside = params.path === undefined ? undefined : (relativeInside(session.cwd, params.path) ?? params.path);
    journal.setRunnerInfo(session.id, { runner: { ...(journal.getSession(session.id)?.runner ?? {}), kept: inside === undefined ? { all: at } : { ...kept, files: { ...(kept.files ?? {}), [inside]: at } } } });
    await changes.pin(session.cwd, `sessions/${session.id}`, base);
    return { files: (await pending(session.id))?.files ?? [] };
    }),
  'session.undo': (params) =>
    inTurn(params.sessionId, async () => {
    const found = await pending(params.sessionId);
    if (!found) {
      return undefined;
    }
    const { session } = found;
    if (!session.cwd || !session.baseTree) {
      return refuse('conflict', 'this session\'s folder is not tracked by git');
    }
    // Only a file that is pending can be undone: never a path outside the folder, never an unchanged file
    const inside = relativeInside(session.cwd, params.path);
    if (!inside || !found.files.some((file) => file.path === inside)) {
      return refuse('conflict', 'that file has no pending change in this session');
    }
    await changes.restoreFile(session.cwd, session.baseTree, inside);
    // (marked on the chat, as a keep is, so every screen that lists its changes reads them again)
    journal.setRunnerInfo(session.id, { runner: { ...(journal.getSession(session.id)?.runner ?? {}), undoneAt: rt.core.clock.now() } });
    return { files: (await pending(session.id))?.files ?? [] };
    }),
  'session.fileAtBase': async (params) => {
    const session = journal.getSession(params.sessionId);
    if (!session) {
      return undefined;
    }
    const text = session.cwd && session.baseTree ? await changes.fileAt(session.cwd, session.baseTree, params.path) : undefined;
    return { text: text ?? null };
  },
  'session.workers': (params) => {
    if (!journal.getSession(params.sessionId)) {
      return undefined;
    }
    return orchestration
      .listRuns()
      .filter((run) => run.coordinatorSessionId === params.sessionId)
      .flatMap((run) =>
        orchestration.listRunDispatches(run.id).map((dispatch) => {
          const task = orchestration.getTask(dispatch.taskId);
          const worker = dispatch.sessionId ? journal.getSession(dispatch.sessionId) : undefined;
          const summary = worker ? journal.lastOfKind(worker.id, 'summary') : undefined;
          const report = typeof task?.result?.summary === 'string' && task.result.dispatchId === dispatch.id ? task.result.summary : undefined;
          return {
            dispatchId: dispatch.id,
            taskId: dispatch.taskId,
            runId: run.id,
            title: task?.title ?? '',
            agent: dispatch.agentName,
            sessionId: dispatch.sessionId,
            dispatchState: dispatch.state,
            taskState: task?.state ?? 'pending',
            sessionState: worker?.state ?? null,
            lastResult: typeof summary?.payload.text === 'string' ? summary.payload.text : (report ?? null),
          };
        }),
      );
  },
  'run.stop': (params) => rt.orchestrator.stopRun(params.runId),
  'run.measures': (params) => (orchestration.getRun(params.runId) ? buildMeasures(rt.core, params.runId) : undefined),
  'dashboard.get': () => {
    // Usage of a tool that is no longer set up is not shown: its last figures stay in the store, unseen
    const kinds = deps.agents ? new Set(deps.agents().map((agent) => agent.runnerKind)) : undefined;
    return ownerDashboard(rt, deps.chatsDoneAfterMs?.(), { usage: rt.usage.list().filter((row) => !kinds || kinds.has(row.runnerKind)) });
  },
  'session.work': (params) => {
    // (a helper's own tree is found from its top-level chat down; only that chat and its helpers are read)
    let top = journal.getSession(params.sessionId);
    for (let depth = 0; top?.parentSessionId && depth < 12; depth++) {
      top = journal.getSession(top.parentSessionId);
    }
    if (!top) {
      return undefined;
    }
    // (read with the same limits as the Dashboard: a chat's own page and the lists can never differ on whether it is done)
    const all = buildDashboard(journal, orchestration, [], { recent: Number.MAX_SAFE_INTEGER, only: new Set(chatTree(rt.core, top.id)), doneAfterMs: deps.chatsDoneAfterMs?.(), now: rt.core.clock.now() });
    const works = [...all.now, ...all.yourTurn, ...all.recent];
    const own = works.find((work) => work.sessionId === params.sessionId);
    if (own) {
      return own;
    }
    const find = (node: WorkNode): WorkNode | undefined => (node.sessionId === params.sessionId ? node : node.children.map(find).find(Boolean));
    for (const work of works) {
      const node = find(work.root);
      if (node) {
        return { ...work, sessionId: node.sessionId, title: node.headline ?? work.title, root: node, loops: orchestration.listRuns().filter((run) => run.coordinatorSessionId === node.sessionId).flatMap((run) => orchestration.listLoops(run.id).map((loop) => loopStory(loop, orchestration, orchestration.listTasks(run.id)))) };
      }
    }
    return undefined;
  },
  'gate.resolve': (params) => {
    const resolved = rt.orchestrator.gateResolve('user', params);
    return resolved.ok ? { gateId: params.gateId, state: 'resolved' } : resolved;
  },
  } satisfies Partial<Handlers>;
}
