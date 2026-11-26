import * as fs from 'node:fs';
import * as path from 'node:path';
import { Runtime } from '../../runtime/Runtime';
import { RUNTIME_REQUEST_NAMES, type ChangeEvent, type RuntimeRequestName } from '../../shared/contracts/runtimeApi';
import { relayDir } from '../../utils/RelayHome';
import { addProject, listProjects, lockProject, prepareStore, projectHome, type ProjectEntry } from './projects';
import { importVsCodeSettings, readExtensionState, SettingsFiles } from './settings';

/**
 * Relay's engine as its own process (docs/plans/relay-app.md, A.1 and A.2): started by the app's main process as
 * an Electron utility process, it holds one Runtime per open project and answers the window directly over a
 * message port, so nothing the engine does can stall the window.
 *
 * Stage 1, step 1: one project at a time (the one named by RELAY_APP_PROJECT, or the first in projects.json).
 */

interface ParentPort {
  on(event: 'message', listener: (event: { data: unknown; ports: MessagePortLike[] }) => void): void;
  postMessage(message: unknown): void;
}
interface MessagePortLike {
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
  postMessage(message: unknown): void;
  start(): void;
}

const parent = (process as unknown as { parentPort?: ParentPort }).parentPort;

/** Off until the extension steps aside for projects the app has taken over (A.11, stage 1). */
const ACTS_ON_ITS_OWN = false;

/** The log is kept to 5 MB: past that it is moved to `relay.log.1` (one older log kept) and a new one begun. */
const LOG_LIMIT = 5 * 1024 * 1024;

function logTo(file: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const write = (level: string) => (event: string, facts?: unknown) => {
    try {
      if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > LOG_LIMIT) {
        fs.renameSync(file, `${file}.1`);
      }
      fs.appendFileSync(file, `${new Date().toISOString()} ${level} ${event}${facts ? ' ' + JSON.stringify(facts) : ''}\n`);
    } catch {
      // (a log that can't be written never stops the engine)
    }
  };
  return { info: write('info'), warn: write('warn') };
}

function pickProject(): ProjectEntry | undefined {
  const named = process.env.RELAY_APP_PROJECT;
  if (named) {
    return addProject(named);
  }
  return listProjects()[0];
}

// Windows can connect before the engine has started: their ports are taken at once, and answered once it has
const ports: MessagePortLike[] = [];
let ready: (runtime: Runtime) => void = () => undefined;
const started = new Promise<Runtime>((resolve) => (ready = resolve));
let quit: () => Promise<void> = async () => undefined;

async function answer(port: MessagePortLike, data: unknown): Promise<void> {
  const message = data as { type?: string; id?: number; name?: string; params?: unknown };
  if (message?.type !== 'request' || typeof message.id !== 'number' || typeof message.name !== 'string') {
    return;
  }
  const runtime = await started;
  const response = (RUNTIME_REQUEST_NAMES as string[]).includes(message.name)
    ? await runtime.request(message.name as RuntimeRequestName, message.params)
    : // (what the VS Code side answered moves into the engine in stage 1, steps 3 and 4)
      { ok: false, error: { code: 'unknown_request', issues: [] } };
  port.postMessage({ type: 'response', id: message.id, response });
}

parent?.on('message', (event) => {
  const message = event.data as { type?: string };
  if (message?.type === 'port' && event.ports[0]) {
    const port = event.ports[0];
    ports.push(port);
    port.on('message', (incoming) => void answer(port, incoming.data));
    port.start();
  } else if (message?.type === 'quit') {
    void quit().finally(() => process.exit(0));
  }
});

async function main(): Promise<void> {
  const entry = pickProject();
  if (!entry) {
    parent?.postMessage({ type: 'engine', state: 'no_project' });
    return;
  }
  const lock = lockProject(entry.id);
  if (!lock.ok) {
    parent?.postMessage({ type: 'engine', state: 'locked', heldBy: lock.heldBy });
    return;
  }
  const home = projectHome(entry.id);
  const log = logTo(path.join(home, 'relay.log'));
  const imported = importVsCodeSettings();
  if (imported) {
    log.info('app.settings_imported', { keys: imported.length });
  }
  const settings = new SettingsFiles(path.join(home, 'records', 'settings.json'), () => log.info('app.settings_changed'));
  settings.watch();
  const store = prepareStore(entry);
  if (store.copiedFrom) {
    log.info('app.store_copied', { from: store.copiedFrom });
  }
  const resources = process.env.RELAY_APP_RESOURCES ?? path.resolve(__dirname, '..');
  const runtime = new Runtime({
    storePath: store.path,
    log,
    clientInfo: { name: 'relay', version: process.env.RELAY_APP_VERSION ?? '0.0.0' },
    projects: () => [entry.root],
    permissions: settings.read.permissions(),
    chatsDoneAfterMs: settings.read.chatsDoneAfterMs(),
    outcomeReview: () => settings.read.outcomeReview(),
    // (until the VS Code extension steps aside for a project the app has taken over (A.11), the app neither resumes
    // cut-off chats nor adds work by itself: both would otherwise act on the same project at once)
    continueAfterRestart: ACTS_ON_ITS_OWN && settings.read.continueAfterRestart(),
    autoMerge: () => ACTS_ON_ITS_OWN && settings.read.addWhenChecked(),
    worktreesHome: path.join(relayDir(), 'worktrees'),
    recordsHome: path.join(relayDir(), 'records'),
    mcpServer: { script: path.join(resources, 'dist', 'mcp', 'server.js'), command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } },
  });
  // (the first time: what the extension remembered for this folder comes across too)
  if (store.copiedFrom) {
    const state = readExtensionState(store.copiedFrom);
    for (const [key, value] of Object.entries(state)) {
      runtime.projectState.set(key, value);
    }
    log.info('app.state_imported', { keys: Object.keys(state).length });
  }
  await runtime.start();
  log.info('app.engine_started', { project: entry.root });

  // Store changes go to every window, gathered for 30 ms (as the extension's host does)
  let pending: ChangeEvent[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  runtime.onChange((event) => {
    pending.push(event);
    timer ??= setTimeout(() => {
      const events = pending;
      pending = [];
      timer = undefined;
      for (const port of ports) {
        port.postMessage({ type: 'changes', events });
      }
    }, 30);
  });

  quit = async () => {
    settings.close();
    await runtime.shutdown();
    lock.release();
  };
  ready(runtime);
  parent?.postMessage({ type: 'engine', state: 'ready', project: entry });
}

void main().catch((error: unknown) => {
  parent?.postMessage({ type: 'engine', state: 'failed', message: error instanceof Error ? error.message : String(error) });
});
