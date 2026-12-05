import type { ProductRefreshDeps } from '../product/ProductRefresh';
import type { RuntimeLog } from '../store/StoreCore';
import type { Worktrees } from '../worktrees/Worktrees';
import type { RuntimeHost } from '../runtimeHost';
import type { RuntimeDeps } from '../runtimeTypes';

/** What bringing the running product up to date is given: how it asks, says and tells Lead. */
export function productRefreshDeps(rt: RuntimeHost, deps: RuntimeDeps, parts: { log: RuntimeLog }): ProductRefreshDeps {
  const { log } = parts;
  return {
    product: rt.product,
    commands: rt.commands,
    log,
    now: () => rt.core.clock.now(),
    state: rt.projectState,
    answers: deps.addressAnswers,
    timing: deps.refreshTiming,
    ask: deps.readFailedStarts === false ? undefined : (project, text) => rt.askAside(deps, project, text),
    // (said afterwards, as a note of Relay's in the project's chat: it asks nothing)
    said: (project, id, text) => {
      if (rt.projectChats.post(project, { id, text, actions: [] })) {
        rt.projectChats.settle(project, id, { state: 'done' });
      }
    },
    sliceEvent: (runId, refreshed) => rt.pipeline.refreshed(runId, refreshed),
    // (Lead is given the work in a chat of its own, the way it works out how the product runs: never the owner)
    askLead: async (project, text, title) => {
      const agents = (deps.agents?.() ?? []).filter((candidate) => candidate.runnerKind);
      const agent = agents.find((candidate) => candidate.name === 'Lead') ?? agents[0];
      if (!agent || rt.startsNothing) {
        return;
      }
      const opened = await rt.sessions.open({ agentName: agent.name, runnerKind: agent.runnerKind, cwd: project });
      if (!opened.ok) {
        return;
      }
      rt.journal.setRunnerInfo(opened.value.id, { runner: { ...(opened.value.runner ?? {}), title } });
      rt.sessions.send(opened.value.id, { source: 'system', from: 'Relay', text });
    },
  };
}

/** A copy removed by any path stops the product running from it first. */
export function leaveProduct(rt: RuntimeHost, worktrees: Worktrees): void {
  worktrees.leaving = async (folder) => {
    await rt.product.stopIfFrom(folder);
    // (and the containers of the copy's own Compose project go with it)
    await rt.newCore.containersDown(folder);
  };
}

/** What the runtime does with a consent card's answer, and with "Keep the changes?". */
export function answerListeners(rt: RuntimeHost): void {
  // A consent card's answer: remembered when it is to stand, and acted on
  rt.sessions.onRuntimeAnswer((_sessionId, question, answer) => {
    const consent = question.payload.consent as { key?: unknown; label?: unknown; worktreeId?: unknown } | undefined;
    if (!consent || typeof consent.key !== 'string' || !('optionId' in answer)) {
      return;
    }
    if (answer.optionId === 'always') {
      rt.consents.set(consent.key, String(consent.label ?? ''), 'allow');
    }
    if ((consent as { check?: unknown }).check) {
      rt.checks.answered(consent.key, answer.optionId === 'always' || answer.optionId === 'once');
    }
    if ((answer.optionId === 'always' || answer.optionId === 'once') && typeof consent.worktreeId === 'string') {
      void rt.worktrees?.runSetup(consent.worktreeId);
    }
  });
  // "Keep the changes?" for an agent that asks first: keep moves the chat's baseline; undo puts the files back and tells the agent
  rt.sessions.onRuntimeAnswer((sessionId, question, answer) => {
    const review = question.payload.changeReview as { files?: unknown } | undefined;
    if (!review || !('optionId' in answer)) {
      return;
    }
    const files = Array.isArray(review.files) ? (review.files as string[]) : [];
    void (async () => {
      if (answer.optionId === 'undo') {
        for (const file of files) {
          await rt.request('session.undo', { sessionId, path: file });
        }
        if (rt.sessions.isLive(sessionId)) {
          rt.sessions.send(sessionId, { source: 'system', from: 'Relay', text: `The user undid the changes you made to: ${files.join(', ')}. The files are as they were before. Ask before changing files.` });
        }
      } else {
        for (const file of files) {
          await rt.request('session.keep', { sessionId, path: file });
        }
      }
    })();
  });
}
