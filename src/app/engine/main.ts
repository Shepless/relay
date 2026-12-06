import * as path from 'node:path';
import { addProject, listProjects, lockProject, projectHome, type ProjectEntry } from './projects';
import { logTo } from './log';
import { onProcessFaults } from '../../server/processFaults';
import { ENGINE_FREEZE_LIMIT_MS, settledWithin } from './records';
import { state } from './engineState';
import { listenToParent, parent, questions } from './engineMessages';
import { startGlobalOnlyEngine } from './globalEngine';
import { loadPlan, openProjectStore, prepareRecords, startHousekeeping, startServices, watchForOwner, wireScreens } from './projectEngine';

/**
 * Relay's engine as its own process (docs/plans/relay-app.md, A.1 and A.2): started by the app's main process as
 * an Electron utility process, it holds one Runtime per open project and answers the window directly over a
 * message port, so nothing the engine does can stall the window.
 *
 * One engine per project (A.12): the main process starts one for each project, naming it in RELAY_APP_PROJECT, so
 * nothing of one project (its store, lock, log, agents' tool server, copies) is ever another's. With none named, the
 * first in projects.json.
 */

/**
 * Whether the project's records move out of it into Relay's own folder (A.4b): on (owner, 2026-11-26), unless
 * RELAY_APP_TAKE_OVER=0. The move is safe to make at any start (see moveRecordsOutOfProject); with it off, the app
 * reads the project's `.relay/` where it is. Either way the app does all its own work: resuming chats cut off by a quit,
 * adding approved work, keeping knowledge up to date (owner, 2026-11-26: Relay is the app now, not the VS Code
 * extension; the two must not be run on the same project at once).
 */
const TAKEN_OVER = process.env.RELAY_APP_TAKE_OVER !== '0';

function pickProject(): ProjectEntry | undefined {
  const named = process.env.RELAY_APP_PROJECT;
  if (named) {
    return addProject(named);
  }
  return listProjects()[0];
}

const shutdownAndExit = (code = 0) => {
  if (state.shuttingDown) {
    return;
  }
  state.shuttingDown = true;
  // (asked to quit while still starting: the start is let finish, so what it carried on is frozen properly too)
  void starting.then(() => state.quit()).finally(() => process.exit(code));
};

// If the parent server process dies unexpectedly under Node IPC, exit cleanly and release the project lock
if (typeof process.send === 'function') {
  process.on('disconnect', () => shutdownAndExit());
}

listenToParent(() => shutdownAndExit());
process.on('SIGTERM', () => shutdownAndExit());
process.on('SIGINT', () => shutdownAndExit());
// (a fault nobody caught is logged and stops the engine as a quit does, freezing its chats and releasing its lock)
onProcessFaults(
  (line) => {
    console.error(`[engine] ${line}`);
    state.log?.warn('process fault', { fault: line });
  },
  () => shutdownAndExit(1),
);

async function main(): Promise<void> {
  const entry = process.env.RELAY_APP_GLOBAL_ONLY === '1' ? undefined : pickProject();
  if (!entry) {
    if (process.env.RELAY_APP_GLOBAL_ONLY === '1') {
      await startGlobalOnlyEngine();
      return;
    }
    parent?.postMessage({ type: 'engine', state: 'no_project' });
    return;
  }
  const lock = lockProject(entry.id);
  if (!lock.ok) {
    parent?.postMessage({ type: 'engine', state: 'locked', heldBy: lock.heldBy });
    return;
  }
  try {
    const home = projectHome(entry.id);
    const projectLog = logTo(path.join(home, 'relay.log'));
    state.log = projectLog;
    const prepared = prepareRecords(entry, home, projectLog, TAKEN_OVER);
    const { records, settings } = prepared;
    const { store, runtime, installRoot } = await openProjectStore(entry, home, prepared, projectLog);
    const { adding, stopChanges } = await startServices(entry, runtime, store, projectLog);
    const loaded = loadPlan(entry, runtime, settings, home, installRoot, adding, projectLog);
    const { env, toWindows } = loaded;
    startHousekeeping(runtime, env, loaded.subs, projectLog);
    wireScreens(entry, runtime, settings, home, loaded);
    const { stopNeeds, stopWorking } = watchForOwner(entry, runtime, settings, env, projectLog);

    state.quit = async () => {
      stopWorking();
      stopChanges();
      questions.cancelAll();
      stopNeeds();
      state.views?.dispose();
      env.dispose();
      settings.close();
      // (what must not be lost first: chats frozen, store closed, lock released; the records commit last and bounded,
      // as the next start commits whatever it leaves. A freeze past its limit is left as a crash leaves it, which the
      // next start carries on, so the lock is still released before the server's allowance runs out.)
      if (!(await settledWithin(runtime.shutdown(), ENGINE_FREEZE_LIMIT_MS))) {
        projectLog.warn('engine.freeze_gave_up', { limitMs: ENGINE_FREEZE_LIMIT_MS });
      }
      lock.release();
      await records?.stop();
      projectLog.close();
    };
    state.ready(runtime);
    // (for checking the viewer without a person: RELAY_APP_SHOW_FILE=<file> shows it once the window is up)
    if (process.env.RELAY_APP_SHOW_FILE) {
      const shown = process.env.RELAY_APP_SHOW_FILE;
      setTimeout(() => toWindows({ type: 'showFile', path: shown }), 1500);
    }
    parent?.postMessage({ type: 'engine', state: 'ready', project: entry });
  } catch (error) {
    lock.release();
    state.log?.close();
    throw error;
  }
}


/** Settles once the engine's start has ended, however it ended (up, no project, locked, failed). */
const starting = main().catch((error: unknown) => {
  parent?.postMessage({ type: 'engine', state: 'failed', message: error instanceof Error ? error.message : String(error) });
  setTimeout(() => process.exit(1), 50);
});
