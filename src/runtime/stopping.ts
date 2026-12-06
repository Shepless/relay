import type { RuntimeHost } from './runtimeHost';

/** Closes every live session and its processes, then the store. */
export async function shutdown(rt: RuntimeHost): Promise<void> {
  await rt.freeze();
  rt.close();
}

/**
 * Everything under way is left exactly as it stands, as on quitting (the next start carries it on), with the store
 * still open: what quitting does, and what a project being removed from Relay does before its copies go.
 */
export async function freeze(rt: RuntimeHost): Promise<void> {
  rt.stopping = true;
  rt.refresh.stop();
  rt.usageSoon.forEach((timer) => clearTimeout(timer));
  rt.usageSoon.clear();
  rt.upkeep.stop();
  rt.sliceRecords.stop();
  rt.pipeline.stop();
  rt.newCore.stop();
  clearTimeout(rt.relaySoon);
  clearInterval(rt.fullRunTimer);
  clearInterval(rt.limitTimer);
  clearTimeout(rt.releaseSoon);
  rt.pullRequests.stop();
  rt.milestones.stop();
  rt.toolServer.stop();
  // Work under way is not ended, it is left exactly as it stands: the loops and workflows stop
  // driving, the runners are ended without a word written, and the next start carries everything
  // on as it does after a crash. Nothing here may read as "the user stopped it" or "it failed".
  rt.checks.cancelWaiting();
  rt.commands.abortAll?.();
  await rt.sessions.freezeAll();
  // (what the procedures were in the middle of gets a moment to notice and step back)
  await new Promise((resolve) => setTimeout(resolve, 20));
}

export function close(rt: RuntimeHost): void {
  rt.stopping = true;
  rt.processes.stop();
  rt.refresh.stop();
  rt.usageSoon.forEach((timer) => clearTimeout(timer));
  rt.usageSoon.clear();
  rt.upkeep.stop();
  rt.sliceRecords.stop();
  rt.pipeline.stop();
  rt.newCore.stop();
  clearTimeout(rt.relaySoon);
  clearInterval(rt.fullRunTimer);
  clearInterval(rt.limitTimer);
  clearTimeout(rt.releaseSoon);
  rt.pullRequests.stop();
  rt.milestones.stop();
  rt.toolServer.stop();
  rt.core.close();
}
