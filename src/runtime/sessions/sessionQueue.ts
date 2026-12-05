import type { Session } from '../../shared/contracts/journal';
import type { TurnEnd } from '../runners/RunnerAdapter';
import { accessOf, needsAccessRestart, refreshAccess } from './sessionAccess';
import { freshDue, handOver } from './sessionFresh';
import type { Live, SessionHost } from './sessionTypes';
import { recordTokens } from './turnTokens';

/** How a chat's queued messages are run, one turn at a time (`SessionManager`'s queue). */

export function pump(manager: SessionHost, sessionId: string, live: Live): void {
  if (live.pumping) {
    return;
  }
  live.pumping = runQueue(manager, sessionId, live).finally(() => {
    live.pumping = undefined;
  });
}

export async function runQueue(manager: SessionHost, sessionId: string, live: Live): Promise<void> {
  const { journal, log } = manager.deps;
  // (a runner that has gone runs nothing more: what is queued stays queued for a resume)
  while (!live.held && !live.closing && !live.gone && manager.live.get(sessionId) === live) {
    const [next] = journal.queuedTurns(sessionId);
    if (!next) {
      return;
    }
    // If access tightened on a live Claude Code (to read) or Antigravity (to read/ask) session, restart/resume the
    // adapter cleanly before starting the turn so holdToReadOnly / isolateAntigravityReadOnly / sessionMeta apply.
    const beforeStart = journal.getSession(sessionId);
    if (beforeStart && !journal.isInternal(sessionId)) {
      const nextAccess = accessOf(manager, beforeStart);
      // (a copy of the project made again has no tool in it: that tool is started again, as for access)
      let copyMade = false;
      try {
        copyMade = (await manager.deps.lookCopy?.refresh(beforeStart)) === false;
      } catch (error) {
        // (the copy could not be set: the reply is not sent against a stale copy, and the owner is told why)
        const problem = error instanceof Error ? error.message : String(error);
        journal.upsertItem({ sessionId, turnId: next.id, kind: 'notice', payload: { noticeKind: 'runner_start_failed', text: problem } });
        log.warn('session.look_copy_failed', { sessionId, problem });
        journal.setTurnState(next.id, 'running');
        journal.setTurnState(next.id, 'failed');
        journal.setSessionState(sessionId, 'idle');
        continue;
      }
      if (copyMade || needsAccessRestart(manager, beforeStart, live, nextAccess)) {
        live.closing = true;
        await live.adapter.close().catch(() => undefined);
        await manager.deps.registry.closeSession(sessionId).catch(() => undefined);
        if (manager.frozen) {
          return;
        }
        if (manager.live.get(sessionId) === live) {
          manager.live.delete(sessionId);
        }
        journal.setSessionState(sessionId, 'stopped');
        manager.waiting.add(sessionId);
        log.info('session.access_restarted', { sessionId, access: nextAccess });
        const reopened = manager.resume(sessionId);
        manager.track(sessionId, reopened);
        await reopened;
        return;
      }
    }
    const started = journal.setTurnState(next.id, 'running');
    if (!started.ok) {
      return;
    }
    live.turnId = next.id;
    live.stopRequested = false;
    live.tokens = undefined;
    journal.setSessionState(sessionId, 'working');
    log.info('turn.started', { sessionId, turnId: next.id, source: next.source, ordinal: next.ordinal });
    // (a chat of Relay's own, reading usage in a scratch folder, changes nothing: no snapshot, and so no record kept of its folder)
    const folder = journal.isInternal(sessionId) ? undefined : journal.getSession(sessionId)?.cwd;
    const before = folder ? await manager.deps.changes?.snapshot(folder, { sessionId, turnId: next.id }) : undefined;
    // An agent working in a job's own copy: the project folder is watched too, for files it writes there by mistake
    const project = journal.getSession(sessionId)?.worktreeId ? manager.deps.projectOf?.(journal.getSession(sessionId) as Session) : undefined;
    const watchProject = Boolean(project && folder && project !== folder && manager.deps.changes);
    const projectHeadBefore = watchProject ? await manager.gitHead(project as string) : '';
    const projectBefore = watchProject ? await manager.deps.changes?.snapshot(project as string, { sessionId, turnId: next.id }) : undefined;
    if (before) {
      journal.setTurnTree(next.id, 'before', before);
    }
    // A chat in the project folder of a project on the new core: what its steps change there is put back after the reply
    const asked = journal.getSession(sessionId);
    const watch = folder && before && asked && !asked.worktreeId ? await manager.deps.projectFolder?.watch(asked, folder).catch(() => undefined) : undefined;

    // What the agent may do is read again at every turn: a change in Settings reaches a chat already open
    await refreshAccess(manager, sessionId, live);
    // (a stop that arrived while the snapshot was taken is honoured without bothering the runner)
    const prompt = manager.promptFor(sessionId, next, live);
    journal.setTurnSent(next.id, prompt.sentChars, prompt.preambleChars);
    const end: TurnEnd = live.stopRequested ? { state: 'stopped', stopReason: 'user' } : await live.adapter.sendTurn({ turnId: next.id, parts: prompt.parts });
    if (manager.frozen) {
      return;
    }
    if (project && projectBefore && folder && manager.deps.changes) {
      await manager.keepToCopy(sessionId, next.id, live, project, projectBefore, projectHeadBefore, folder);
    }
    if (folder && before && manager.deps.changes) {
      const after = await manager.deps.changes.snapshot(folder, { sessionId, turnId: next.id });
      if (after) {
        journal.setTurnTree(next.id, 'after', after);
        let files = await manager.deps.changes.diff(folder, before, after);
        if (watch && files.length) {
          const steps = journal
            .listTurnItems(next.id)
            .filter((item) => item.kind === 'tool_call')
            .map((item) => JSON.stringify(item.payload).replace(/\\\\/g, '/'));
          const done = await watch({ before, files, steps });
          if (done.back.length) {
            journal.setTurnTree(next.id, 'after', (await manager.deps.changes.snapshot(folder, { sessionId, turnId: next.id })) ?? after);
            journal.upsertItem({ sessionId, itemId: `${next.id}:project-folder`, turnId: next.id, kind: 'notice', payload: { noticeKind: 'read_only_put_back', files: done.back, projectFolder: true } });
            manager.deps.guarded?.(sessionId);
            log.warn('session.project_folder_put_back', { sessionId, turnId: next.id, files: done.back.length });
          }
          // (what is left is what no step named: said as a change in the folder, and committed as one made outside Relay at the next merge)
          files = done.left;
        }
        // A read-only agent that changed files anyway, in a job's own copy of the project: nobody
        // else works there during its reply, so the files are simply put back as they were.
        const putBack = files.length > 0 && live.readOnly && !!journal.getSession(sessionId)?.worktreeId;
        if (putBack) {
          for (const file of files) {
            await manager.deps.changes.restoreFile(folder, before, file.path);
          }
          journal.setTurnTree(next.id, 'after', (await manager.deps.changes.snapshot(folder, { sessionId, turnId: next.id })) ?? after);
          journal.upsertItem({ sessionId, itemId: `${next.id}:read-only`, turnId: next.id, kind: 'notice', payload: { noticeKind: 'read_only_put_back', files: files.map((file) => file.path) } });
          manager.deps.guarded?.(sessionId);
          log.warn('session.read_only_broken', { sessionId, turnId: next.id, files: files.length, putBack: true });
        } else if (files.length) {
          // In the user's own folder Relay cannot tell the agent's change from one the user made in
          // that minute, so it is said plainly, with the files, and can be undone with one click
          journal.upsertItem({ sessionId, itemId: `${next.id}:edits`, turnId: next.id, kind: 'edits', payload: { files, ...(live.readOnly ? { readOnlyBroken: true } : {}) } });
          if (live.readOnly) {
            journal.upsertItem({ sessionId, itemId: `${next.id}:read-only`, turnId: next.id, kind: 'notice', payload: { noticeKind: 'read_only_broken', files: files.map((file) => file.path) } });
            manager.deps.guarded?.(sessionId);
            log.warn('session.read_only_broken', { sessionId, turnId: next.id, files: files.length });
          } else if (live.access === 'ask' && !journal.getSession(sessionId)?.worktreeId && !journal.listTurnItems(next.id).some((item) => item.kind === 'question' && item.payload.questionKind === 'permission' && item.payload.state === 'answered' && !item.payload.automatic)) {
            // An agent that asks first, on a tool that changed files without asking (measured: Claude Code
            // and Antigravity do): Relay asks instead, once the reply is in. Keep, or put everything back.
            // (Not in a job's own copy of the project: nothing there reaches the user's files until they add it.)
            const names = files.map((file) => file.path);
            manager.askUser(sessionId, {
              title: `${journal.getSession(sessionId)?.agentName ?? 'This agent'} changed ${names.length} file${names.length === 1 ? '' : 's'} without asking: ${names.slice(0, 6).join(', ')}${names.length > 6 ? `, and ${names.length - 6} more` : ''}. Keep the change${names.length === 1 ? '' : 's'}?`,
              options: [
                { id: 'keep', label: 'Keep' },
                { id: 'undo', label: 'Undo' },
              ],
              context: { changeReview: { turnId: next.id, files: names } },
            });
          }
        }
      }
    }
    await recordTokens(manager, sessionId, live, next.id, end);
    const final = manager.finishTurn(sessionId, live, next, end);
    if (final.state === 'stopped') {
      continue;
    }
    // (moved to another AI tool: a new session carries the chat on, and this one's queue ends)
    if (await manager.afterUsageLimit(sessionId, live, next, final)) {
      return;
    }
    // (its AI tool failed inside the reply, or stopped it in silence on a step Relay refused: carried on once by itself)
    manager.carryOnAfter(sessionId, live, next, final);
    // Its memory is nearly full, and it has finished what it was saying: Relay starts it fresh by itself, before
    // anything more is sent to it (what waits is sent to the fresh one)
    if (freshDue(manager, sessionId, live, final)) {
      await handOver(manager, sessionId, live, 'relay');
      return;
    }
  }
}
