import * as fs from 'node:fs';
import * as path from 'node:path';
import { Runtime, type SharedReading } from '../../runtime/Runtime';
import { agentTools } from '../../plan/agentTools';
import { leadPartsOf } from '../../plan/leadActions';
import { createPlan } from '../../plan/PlanService';
import { planStore } from '../../plan/PlanStore';
import { planRequests } from '../../plan/planRequests';
import { RUNTIME_REQUEST_NAMES, type ChangeEvent, type RuntimeRequestName } from '../../shared/contracts/runtimeApi';
import { hostRequests, THEMES, webviewToHostSchema, type HostRequestName, type Theme, type UpdateTopic } from '../../shared/contracts/webviewProtocol';
import { type NotificationEventPrefs } from '../../shared/notifications';
import { validate } from '../../shared/validate';
import { engineHostEnv, type MainMessage } from './hostEnv';
import { tierRequests, windowRequests } from './windowRequests';
import { restoreKept } from './removal';
import { NodeGitRunner } from '../../runtime/git/Git';
import { Questions } from './questions';
import { shouldNotifyNotice, watchNeeds } from './needsWatch';
import { screenViews } from '../../plan/views';
import { watchGit } from './gitWatch';
import type { ViewHub } from '../../runtime/views/ViewHub';
import { healthHost, slowPress, slowRequest } from '../../plan/health';
import { knowledgeHost } from '../../plan/knowledge';
import { globalScreenHandlers, screenRequests } from '../../plan/screenRequests';
import { subscriptionsHost } from '../../plan/subscriptions';
import { teamHost } from '../../plan/team';
import { addProject, listProjects, lockProject, prepareStore, projectHome, type ProjectEntry } from './projects';
import { invalidateAgentConfigs } from '../../config/AgentConfig';
import { installBuiltins } from '../../config/Builtins';
import { runtimeDeps } from '../../plan/runtimeDeps';
import { useRecordsRoot } from '../../runtime/records';
import { relayAgentsSetting, useWorkspace } from '../../utils/Workspace';
import { moveRecordsOutOfProject, recordsImported, RecordsCommitter } from './records';
import { importVsCodeSettings, readExtensionState, SettingsFiles } from './settings';
import { readSettings } from '../../shared/settings';
import { logTo } from './log';
import { watchReadings } from './readings';
import { EngineTestSlots } from './testSlots';
import { addingHost, addingRequests } from '../../plan/adding';
import { resolveParentPort, type MessagePortLike } from './parentTransport';
import { relayDir } from '../../utils/RelayHome';

/**
 * Relay's engine as its own process (docs/plans/relay-app.md, A.1 and A.2): started by the app's main process as
 * an Electron utility process, it holds one Runtime per open project and answers the window directly over a
 * message port, so nothing the engine does can stall the window.
 *
 * One engine per project (A.12): the main process starts one for each project, naming it in RELAY_APP_PROJECT, so
 * nothing of one project (its store, lock, log, agents' tool server, copies) is ever another's. With none named, the
 * first in projects.json.
 */

const parent = resolveParentPort();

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

// Windows can connect before the engine has started: their ports are taken at once, and answered once it has
const ports: MessagePortLike[] = [];
let ready: (runtime: Runtime) => void = () => undefined;
const started = new Promise<Runtime>((resolve) => (ready = resolve));
/** The screens' own requests (`host.*`) the engine answers so far: the plan and the product run (stage 1, step 3). */
let screenHandlers: Partial<Record<HostRequestName, (params: any) => Promise<unknown>>> = {};
let quit: () => Promise<void> = async () => undefined;
let log: ReturnType<typeof logTo> | undefined;
/** What the engine has asked the owner and not yet had answered (the app's dialogs). */
/** The views the screens are kept current with (A.6), and what each window watches. */
let views: ViewHub | undefined;
/** Whether a window is shown, as the main process last said: a window's views are kept up to date only then (`ViewHub.setShown`). */
let windowShown = true;
/** How many agents are mid-step (a turn under way); none until the engine has started. */
let busyNow = () => 0;
/** The agents mid-step right now, by name (a live process with a reply running): what quitting for an update waits for. */
let midStepNow = (): string[] => [];
/**
 * Whether this project reads the AI tools' models and usage on the timers (A.12): one project does, as the main
 * process says, and the others are given its readings. None reads until told, so a start never asks twice.
 */
let reader = false;
let readNow: () => void = () => undefined;
/** Whether the window is showing or any project is at work, as the main process says (see readings.ts). */
let attend: (on: boolean) => void = () => undefined;
/** A place that shows the AI tools' models was opened (`readings.modelsWanted`). */
let wantModels: () => void = () => undefined;
/** Closes these idle chats: the main process asks, for the app's one warm-chat limit. */
let closeWarm: (ids: string[]) => void = () => undefined;
/** This engine's side of the app's one limit on Relay's own test runs at once: the main process keeps the queue (`SlotQueue`). */
const testSlots = new EngineTestSlots((message) => parent?.postMessage(message));
let takeReading: (reading: SharedReading) => void = () => undefined;
/** Invalidates agent caches and refreshes `team` when another engine updates a shared agent. */
let externalTeamChanged: () => void = () => undefined;
/** Relay watching itself: what is slow or broken on a screen is noted here (once the engine has started). */
let noteHealth: (finding: Parameters<ReturnType<typeof healthHost>['note']>[0]) => void = () => undefined;
const watching = new Map<MessagePortLike, Map<string, () => void>>();
const questions = new Questions(() => ports, { info: (event, facts) => log?.info(event, facts) });

async function answer(port: MessagePortLike, data: unknown): Promise<void> {
  const checked = validate(webviewToHostSchema, data);
  if (!checked.ok) {
    return;
  }
  const message = checked.value;
  if (message.type === 'answer') {
    questions.answer(message.id, message.value);
    return;
  }
  if (message.type === 'slow') {
    noteHealth(slowPress(message.route, message.ms));
    return;
  }
  if (message.type === 'failed') {
    log?.warn(message.fatal ? 'app.screen_broke' : 'app.screen_error', { route: message.route, kind: message.kind, where: message.where, fingerprint: message.fingerprint });
    noteHealth({
      kind: 'screen_broke',
      severity: message.fatal ? 'problem' : 'warning',
      what: message.fatal ? `The ${message.route} screen broke (${message.kind} at ${message.where}).` : `An error on the ${message.route} screen (${message.kind} at ${message.where}).`,
      count: 1,
      ids: [message.fingerprint],
    });
    return;
  }
  if (message.type === 'watch' || message.type === 'unwatch') {
    await started;
    // (a window closed or reloaded while the engine was starting: nothing is watched for it)
    if (!ports.includes(port)) {
      return;
    }
    const mine = watching.get(port) ?? new Map<string, () => void>();
    watching.set(port, mine);
    mine.get(message.view)?.();
    mine.delete(message.view);
    if (message.type === 'watch' && views) {
      mine.set(message.view, views.watch(message.view, (sent) => port.postMessage(sent), { window: true }));
    }
    return;
  }
  // (a place that shows the AI tools' models was opened, Subscriptions, the Agents page or a chat's picker: they are
  // read now when the last reading is old. Asked by name: the project page watches 'subs' and 'team' all the time)
  if (message.type === 'wantModels') {
    await started;
    wantModels();
    return;
  }
  if (message.type !== 'request') {
    return;
  }
  const runtime = await started;
  const began = Date.now();
  const response = await respond(runtime, message.name, message.params);
  port.postMessage({ type: 'response', id: message.id, response });
  const took = Date.now() - began;
  if (slowRequest(message.name, took)) {
    noteHealth({ kind: 'slow_screen', severity: 'warning', what: `A screen waited ${(took / 1000).toFixed(1)} s for ${message.name}.`, count: 1, ids: [message.name] });
  }
}

/** Answered as the extension answers (src/host/chatPanels.ts): checked against the contract, never thrown. */
async function respond(runtime: Runtime, name: string, params: unknown): Promise<unknown> {
  const handler = Object.hasOwn(screenHandlers, name) ? screenHandlers[name as HostRequestName] : undefined;
  if (handler) {
    const checked = validate(hostRequests[name as HostRequestName].params, params);
    if (!checked.ok) {
      return { ok: false, error: { code: 'invalid_params', issues: checked.issues } };
    }
    try {
      const value = await handler(checked.value);
      return value === undefined ? { ok: false, error: { code: 'not_found', issues: [] } } : { ok: true, value };
    } catch (error) {
      log?.warn('app.request_failed', { name, message: error instanceof Error ? error.message : String(error) });
      noteHealth({ kind: 'failed_request', severity: 'problem', what: `Relay's own code failed answering ${name}.`, count: 1, ids: [name] });
      return { ok: false, error: { code: 'failed', issues: [] } };
    }
  }
  if ((RUNTIME_REQUEST_NAMES as string[]).includes(name)) {
    return runtime.request(name as RuntimeRequestName, params);
  }
  // (what the VS Code side answered moves into the engine in stage 1, steps 3 and 4)
  return { ok: false, error: { code: 'unknown_request', issues: [] } };
}

/** Questions to the main process that wait for its answer (a file dialog), by id. */
const mainWaiting = new Map<number, (value: unknown) => void>();
let nextMain = 1;
const pickFiles = (cwd: string | undefined) =>
  new Promise<string[]>((resolve) => {
    if (!parent) {
      return resolve([]);
    }
    const id = nextMain++;
    mainWaiting.set(id, (value) => resolve(Array.isArray(value) ? value.filter((file): file is string => typeof file === 'string' && path.isAbsolute(file)) : []));
    parent.postMessage({ type: 'pickFiles', id, cwd });
  });

let shuttingDown = false;
const shutdownAndExit = () => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  // (asked to quit while still starting: the start is let finish, so what it carried on is frozen properly too)
  void starting.then(() => quit()).finally(() => process.exit(0));
};

// If the parent server process dies unexpectedly under Node IPC, exit cleanly and release the project lock
if (typeof process.send === 'function') {
  process.on('disconnect', () => shutdownAndExit());
}

parent?.on('message', (event) => {
  const message = event.data as { type?: string };
  if (message?.type === 'port' && event.ports[0]) {
    const port = event.ports[0];
    ports.push(port);
    port.on('message', (incoming) => void answer(port, incoming.data));
    // (a window closed or reloaded: what it watched stops, and it is sent nothing more)
    port.on('close', () => {
      watching.get(port)?.forEach((stop) => stop());
      watching.delete(port);
      const idx = ports.indexOf(port);
      if (idx >= 0) {
        ports.splice(idx, 1);
      }
    });
    port.start();
    questions.joined(port);
  } else if (message?.type === 'busy?') {
    // (the main process asks before quitting: who is mid-step, as src/app/main/quitWait.ts counts it)
    const steps = midStepNow();
    parent?.postMessage({ type: 'busy', id: (event.data as { id?: unknown }).id, count: steps.length, steps });
  } else if (message?.type === 'mainAnswer') {
    const answer = event.data as { id?: number; value?: unknown };
    mainWaiting.get(answer.id as number)?.(answer.value);
    mainWaiting.delete(answer.id as number);
  } else if (message?.type === 'reader') {
    const was = reader;
    reader = (event.data as { reader?: unknown }).reader === true;
    if (reader && !was) {
      readNow();
    }
  } else if (message?.type === 'closeWarm') {
    // (the app's one warm-chat limit: these of this engine's idle chats are closed)
    const ids = (event.data as { ids?: unknown }).ids;
    closeWarm(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []);
  } else if (message?.type === 'testSlot') {
    // (the app's one limit on Relay's test runs: this run has its slot, or waits behind another)
    testSlots.told(event.data as { id?: unknown; granted?: unknown; behind?: unknown });
  } else if (message?.type === 'shown') {
    // (the window hidden, put in the Dock or brought back: its views wait while nobody can see them)
    windowShown = (event.data as { shown?: unknown }).shown !== false;
    views?.setShown(windowShown);
  } else if (message?.type === 'attended') {
    attend((event.data as { attended?: unknown }).attended === true);
  } else if (message?.type === 'reading') {
    takeReading((event.data as { reading: SharedReading }).reading);
  } else if (message?.type === 'sharedTeamChanged') {
    void started.then(() => externalTeamChanged()).catch(() => undefined);
  } else if (message?.type === 'quit') {
    shutdownAndExit();
  }
});

const reportPhase = (phase: string) => parent?.postMessage({ type: 'engine', state: 'starting', phase });

function themeFrom(settings: SettingsFiles): Theme {
  const theme = settings.value('theme');
  return (THEMES as readonly unknown[]).includes(theme) ? (theme as Theme) : 'original';
}

function appPrefsFrom(settings: SettingsFiles) {
  return {
    theme: themeFrom(settings),
    startAtLogin: settings.value('startAtLogin') !== false,
    ...settings.notificationPrefs(),
  };
}

function writeAppPrefs(
  settings: SettingsFiles,
  chosen: { startAtLogin?: boolean; notify?: boolean; notifyEvents?: Partial<NotificationEventPrefs> },
): void {
  if (typeof chosen.startAtLogin === 'boolean') {
    settings.write('startAtLogin', chosen.startAtLogin);
  }
  if (typeof chosen.notify === 'boolean') {
    settings.write('notify', chosen.notify);
  }
  if (chosen.notifyEvents && typeof chosen.notifyEvents === 'object' && !Array.isArray(chosen.notifyEvents)) {
    settings.write('notifyEvents', chosen.notifyEvents);
  }
}

function broadcastAppPrefs(settings: SettingsFiles, send: (message: unknown) => void): () => void {
  let told = JSON.stringify(appPrefsFrom(settings));
  send({ type: 'prefs', ...appPrefsFrom(settings) });
  return settings.onChange(() => {
    const current = appPrefsFrom(settings);
    const encoded = JSON.stringify(current);
    if (encoded !== told) {
      told = encoded;
      send({ type: 'prefs', ...current });
    }
  });
}

async function startGlobalOnlyEngine(): Promise<void> {
  const globalHome = path.join(relayDir(), 'global');
  fs.mkdirSync(globalHome, { recursive: true });
  const projectLog = logTo(path.join(globalHome, 'relay.log'));
  log = projectLog;
  reportPhase('Opening global settings…');
  const settings = new SettingsFiles(path.join(globalHome, 'settings.json'), () => projectLog.info('app.settings_changed'));
  settings.watch();
  const installRoot = process.env.RELAY_APP_RESOURCES ?? path.resolve(__dirname, '..');
  const appSetting = (key: string) => settings.value(key);
  useWorkspace({ folders: () => [], setting: appSetting, onSettingsChange: (listener) => settings.onChange(listener), onFoldersChange: () => () => undefined });
  installBuiltins(installRoot);

  reportPhase('Starting AI tool runtime…');
  const runtime: Runtime = new Runtime({
    ...runtimeDeps(
      {
        storePath: path.join(globalHome, 'relay.db'),
        log: projectLog,
        version: process.env.RELAY_APP_VERSION ?? '0.0.0',
        installRoot,
        settings: readSettings((key) => appSetting(key)),
        quiet: process.env.RELAY_NO_PROBE === '1',
      },
      () => runtime,
    ),
    ...(parent ? { testSlots } : {}),
  });
  runtime.shareReading = (reading) => parent?.postMessage({ type: 'reading', reading });
  takeReading = (reading) => runtime.takeReading(reading);
  await runtime.start();

  const toWindows = (message: unknown) => ports.forEach((port) => port.postMessage(message));
  const tell = (topic: UpdateTopic) => (toWindows({ type: 'topic', topic }), views?.told(topic));
  const out = { toWindows, toMain: (message: MainMessage) => parent?.postMessage(message), pickFiles, log: projectLog };
  const env = engineHostEnv('', runtime, settings, out, questions, globalHome, installRoot, process.env.RELAY_APP_VERSION ?? '0.0.0');
  const subs = subscriptionsHost(env, runtime, () => tell('subs'));
  const team = teamHost(env, runtime, subs.catalogs, (shared) => {
    tell('team');
    if (shared) {
      parent?.postMessage({ type: 'sharedTeamChanged' });
    }
  });
  externalTeamChanged = () => {
    invalidateAgentConfigs();
    tell('team');
  };
  const readings = watchReadings({
    reader: () => reader,
    working: () => 0,
    readUsage: () => void runtime.readUsage(),
    readModels: () => void subs.readModels(),
    modelsReadAt: () => runtime.offeredAt(),
  });
  env.onDispose(() => readings.stop());
  readNow = () => readings.madeReader();
  if (reader) {
    readings.madeReader();
  }
  attend = (on) => readings.attend(on);
  wantModels = () => readings.modelsWanted();

  screenHandlers = {
    'host.theme.get': async () => ({ theme: themeFrom(settings) }),
    'host.theme.set': async ({ theme }: { theme: Theme }) => {
      settings.write('theme', theme);
      return {};
    },
    'host.app.get': async () => {
      const { startAtLogin, notify, notifyEvents } = appPrefsFrom(settings);
      return { startAtLogin, notify, notifyEvents };
    },
    'host.app.set': async (chosen: { startAtLogin?: boolean; notify?: boolean; notifyEvents?: Partial<NotificationEventPrefs> }) => {
      writeAppPrefs(settings, chosen);
      return { problem: null };
    },
    'host.window.get': async () => ({ show: null, showFile: null }),
    'host.window.full': async () => ({ problem: null }),
    ...tierRequests((key) => settings.value(key), { write: (key, value) => settings.write(key, value), runners: () => Object.keys(relayAgentsSetting()) }),
    ...globalScreenHandlers({ env, subs, team }),
  };

  broadcastAppPrefs(settings, (msg) => parent?.postMessage(msg));

  views = screenViews({ runtime, handler: (name) => screenHandlers[name] }, projectLog);
  views.setShown(windowShown);
  runtime.onChange((event) => views?.changed(event));

  quit = async () => {
    questions.cancelAll();
    views?.dispose();
    env.dispose();
    settings.close();
    await runtime.shutdown();
    projectLog.close();
  };
  ready(runtime);
  parent?.postMessage({ type: 'engine', state: 'ready', global: true });
}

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
  log = projectLog;
  reportPhase('Preparing project records…');
  const imported = importVsCodeSettings();
  if (imported) {
    projectLog.info('app.settings_imported', { keys: imported.length });
  }
  const recordsDir = path.join(home, 'records');
  let records: RecordsCommitter | undefined;
  // (Relay's own folder is used once the records are in it, or when the project has none to bring: a move that failed
  // part-way leaves the project's .relay/ in use, and is tried again on the next start)
  let ownRecords = false;
  /** Files found in the project's `.relay/` that the records did not hold: kept in the records, and said once the engine can say it. */
  let keptFromProject: string[] = [];
  if (TAKEN_OVER) {
    try {
      const moved = moveRecordsOutOfProject(entry.root, recordsDir);
      keptFromProject = moved.moved ? (moved.kept ?? []) : [];
      projectLog.info('app.records', moved);
    } catch (error) {
      projectLog.warn('app.records_move_failed', { message: error instanceof Error ? error.message : String(error) });
    }
    ownRecords = recordsImported(recordsDir) || !fs.existsSync(path.join(entry.root, '.relay'));
  }
  if (ownRecords) {
    // (the same folder however its path is written: git gives the real path, /private/tmp where the project was opened as /tmp)
    const real = (folder: string) => {
      try {
        return fs.realpathSync(folder);
      } catch {
        return path.resolve(folder);
      }
    };
    const rootReal = real(entry.root);
    useRecordsRoot((project) => (real(project) === rootReal ? recordsDir : path.join(project, '.relay')));
    records = new RecordsCommitter(recordsDir, projectLog);
    records.start();
  }
  const settings = new SettingsFiles(path.join(recordsDir, 'settings.json'), () => projectLog.info('app.settings_changed'));
  settings.watch();
  reportPhase('Opening project store…');
  const store = prepareStore(entry);
  if (store.copiedFrom) {
    projectLog.info('app.store_copied', { from: store.copiedFrom });
  }
  const installRoot = process.env.RELAY_APP_RESOURCES ?? path.resolve(__dirname, '..');
  // The folder and settings the shared code reads (agents, knowledge, workflows): this project, and Relay's own files
  const appSetting = (key: string) => settings.value(key);
  useWorkspace({ folders: () => [entry.root], setting: appSetting, onSettingsChange: (listener) => settings.onChange(listener), onFoldersChange: () => () => undefined });
  // The built-in agents, workflows and house rules, as the extension installs them
  installBuiltins(installRoot);
  const runtime: Runtime = new Runtime({
    ...runtimeDeps(
      {
        storePath: store.path,
        log: projectLog,
        version: process.env.RELAY_APP_VERSION ?? '0.0.0',
        installRoot,
        settings: readSettings((key) => appSetting(key)),
        // (work cut off by a quit or a crash is always carried on when Relay starts again; approved work is merged by itself)
        // (RELAY_NO_PROBE=1: no AI tool is started by Relay itself until the owner sends a message; see the app's main.ts)
        quiet: process.env.RELAY_NO_PROBE === '1',
      },
      () => runtime,
    ),
    // Relay's own test runs take a slot of the app's one limit, kept by the main process for every project (`TestSlots`)
    ...(parent ? { testSlots } : {}),
  });
  // A project whose plan is in Relay's store is read from there from the first reading on (docs/plans/relay-core.md, rule 2)
  planStore(runtime, projectLog);
  // (what any project reads of the AI tools is shared with the others through the main process)
  runtime.shareReading = (reading) => parent?.postMessage({ type: 'reading', reading });
  takeReading = (reading) => runtime.takeReading(reading);
  // (the first time: what the extension remembered for this folder comes across too)
  if (store.copiedFrom) {
    const state = readExtensionState(store.copiedFrom);
    for (const [key, value] of Object.entries(state)) {
      runtime.projectState.set(key, value);
    }
    projectLog.info('app.state_imported', { keys: Object.keys(state).length });
  }
  // (what the project's old .relay/ held that the records did not is kept in the records, and said as a note of Relay's)
  runtime.newCore.keptFromProject(entry.root, keptFromProject);
  // Relay's own leftovers in the project's index (`.relay/` entries the records' move left staged) are looked for at
  // every start, for every project whose records are outside it, and taken out: they stopped every merge (tiktok, 2026-11-29)
  if (ownRecords) {
    const unstaged = await runtime.newCore.unstageLeftovers(entry.root);
    if (unstaged) {
      projectLog.info('app.records_unstaged', { entries: unstaged });
    }
  }
  // Work kept for later when the project was removed from Relay is put back first, each copy where it was, so its
  // slice carries on from where it stood (src/app/engine/removal.ts)
  const back = await restoreKept(new NodeGitRunner(), home, (repoRoot, copy) => runtime.worktrees?.core?.prepare(repoRoot, copy) ?? Promise.resolve(undefined)).catch((error: unknown) => ({ restored: [], problems: [error instanceof Error ? error.message : String(error)] }));
  if (back.restored.length || back.problems.length) {
    projectLog.info('app.kept_restored', back);
  }
  reportPhase('Starting runtime & services…');
  await runtime.start();
  // The new core (docs/plans/relay-core.md): on for a project added to Relay from now on, off for one Relay already
  // had, until the owner says otherwise in Settings › General. Said once; never changed here after
  // (a folder the owner has just picked through the window: its baseline waits for their "Add", src/plan/adding.ts)
  const adding = store.fresh && process.env.RELAY_APP_ADDING === '1';
  await runtime.newCore.decideDefault(entry.root, store.fresh, adding);
  projectLog.info('app.engine_started', { project: entry.root, newCore: runtime.newCore.on(entry.root) });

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

  // The words of a reply as they arrive go to every window at once, not gathered: a chat draws them as they come and
  // never waits for the store or a reading of the chat (docs/look-and-feel.md, "A reply is written as it comes")
  runtime.onStream((delta) => {
    for (const port of ports) {
      port.postMessage({ type: 'stream', delta });
    }
  });

  // The screens' parts, as in the extension: the plan, knowledge, team, AI tools and health, on the app's environment
  const toWindows = (message: unknown) => ports.forEach((port) => port.postMessage(message));
  const tell = (topic: UpdateTopic) => (toWindows({ type: 'topic', topic }), views?.told(topic));
  const out = { toWindows, toMain: (message: MainMessage) => parent?.postMessage(message), pickFiles, log: projectLog };
  // (an agent about to start an installed app: the same words as its card in the chat, as a toast in the window)
  runtime.onHeadsUp(({ text }) => toWindows({ type: 'say', text }));
  const env = engineHostEnv(entry.root, runtime, settings, out, questions, home, installRoot, process.env.RELAY_APP_VERSION ?? '0.0.0');
  reportPhase('Loading project plan & repository…');
  const plan = createPlan(env, runtime, () => tell('plan'), projectLog);
  // The plan of a project on the new core is kept in Relay's store: brought over once, here or when the new core is
  // turned on, and only when the store reads exactly as its files do (`PlanStore.move`)
  const moved = plan.movePlan();
  if (moved) {
    projectLog.info('app.plan_move', { state: moved.state });
  }
  // A project Relay already had is switched to the new core by itself, once, when its baseline passes and its plan
  // moves into the store identically (`switchExisting`; nothing is done while `SWITCH_EXISTING` is false)
  void plan
    .switchOver({ closing: () => runtime.sessions.closing })
    .then((outcome) => {
      if (outcome !== 'off' && outcome !== 'decided') {
        projectLog.info('app.core_switch', { outcome });
      }
    })
    .catch((error: unknown) => projectLog.warn('app.core_switch_failed', { message: error instanceof Error ? error.message : String(error) }));
  // Work an older version left in a plain chat's job copy becomes a slice in Side Requests (B.5): once each, at start
  void plan.bringInJobCopies().catch((error: unknown) => projectLog.warn('app.job_copies_failed', { message: error instanceof Error ? error.message : String(error) }));
  // Adding this project (docs/design/mockups/add-project.html): Relay looks at a folder just picked, and the owner
  // checks what it found before it is proved buildable. Carried on after a restart, wherever it was
  const added = addingHost({ env, runtime, plan, tell: () => tell('adding'), removeProject: (said) => out.toMain({ type: 'removeProject', deleteData: true, said }), log: projectLog });
  added.watch();
  void (adding ? added.begin() : added.resume()).catch((error: unknown) => projectLog.warn('app.adding_failed', { message: error instanceof Error ? error.message : String(error) }));
  const subs = subscriptionsHost(env, runtime, () => tell('subs'));
  const team = teamHost(env, runtime, subs.catalogs, (shared) => {
    tell('team');
    if (shared) {
      parent?.postMessage({ type: 'sharedTeamChanged' });
    }
  });
  externalTeamChanged = () => {
    invalidateAgentConfigs();
    tell('team');
  };
  const knowledge = knowledgeHost(env, runtime, () => tell('knowledge'));
  const health = healthHost(env, runtime, () => tell('health'));
  noteHealth = (finding) => health.note(finding);
  // Usage is read every five minutes and what each AI tool offers every fifteen, by the project that reads for all
  // (A.12), while the window shows or agents work (readings.ts); both are read at once when this project is made the one
  const readings = watchReadings({ reader: () => reader, working: () => runtime.working(), readUsage: () => void runtime.readUsage(), readModels: () => void subs.readModels(), modelsReadAt: () => runtime.offeredAt() });
  env.onDispose(() => readings.stop());
  readNow = () => readings.madeReader();
  if (reader) {
    readings.madeReader();
  }
  attend = (on) => readings.attend(on);
  wantModels = () => readings.modelsWanted();
  // Idle chats are closed to free their AI tools' memory, looked at every minute (runtime/sessions/idle.ts: which).
  // How many stay warm is one limit for the whole app: this engine closes what it closes by itself, then tells the
  // main process which idle chats it keeps open, and closes those it is told to (`warmToClose`, src/app/warmChats.ts)
  const trimming = setInterval(
    () =>
      void runtime
        .trimIdle({ keep: Number.MAX_SAFE_INTEGER })
        .then(() => parent?.postMessage({ type: 'warm', chats: runtime.warmChats() }))
        .catch(() => undefined),
    60_000,
  );
  closeWarm = (ids) => void runtime.closeWarm(ids).catch(() => undefined);
  env.onDispose(() => clearInterval(trimming));
  // What usage readings left behind before they stopped leaving anything is cleared, once, a moment after the start
  const pruning = setTimeout(() => void runtime.pruneLeftovers().catch((error: unknown) => projectLog.warn('app.prune_failed', { message: error instanceof Error ? error.message : String(error) })), 20_000);
  env.onDispose(() => clearTimeout(pruning));
  // (and the copies finished jobs left behind, that no record stands for: once, a while after the start)
  const leftovers = setTimeout(() => void runtime.removeLeftoverCopies().catch((error: unknown) => projectLog.warn('app.leftovers_failed', { message: error instanceof Error ? error.message : String(error) })), 45_000);
  env.onDispose(() => clearTimeout(leftovers));
  // (and the pictures and long tool outputs of rows written before are moved to files, in the background, a batch at a time)
  const payloads = setTimeout(() => void runtime.tidyPayloads().catch((error: unknown) => projectLog.warn('app.payloads_failed', { message: error instanceof Error ? error.message : String(error) })), 5_000);
  env.onDispose(() => clearTimeout(payloads));
  const screens = screenRequests({ env, runtime, plan, knowledge, team, subs, health, tell, adding: added });
  // What is left to set up is a note from Relay in the project's chat, kept up to date while Relay runs
  screens.watchNotes();
  // Relay's own actions, as agents are given them: the same as the extension's
  runtime.relayActions = agentTools(runtime, plan, () => entry.root, knowledge, health, async (file, sessionId) => {
    const full = path.isAbsolute(file) ? file : path.resolve(entry.root, file);
    if (!fs.existsSync(full)) {
      return `There is no file at ${file}.`;
    }
    toWindows({ type: 'showFile', path: full, sessionId });
    return null;
  }, {
    // (what the agent in charge may change, as Settings, the Agents and Knowledge pages, Subscriptions and the rest of
    // the window write it: through the same hosts, and the window's own handlers for what has no host of its own)
    ...leadPartsOf({
      root: () => entry.root,
      team,
      knowledge,
      subs,
      host: async (name, params) => screenHandlers[name]?.(params),
      topicsChanged: () => tell('knowledge'),
      setupChanged: () => (screens.invalidateSetup(), tell('plan'), tell('setup')),
    }),
    write: async (key, value) => settings.write(key, value),
    runners: () => Object.keys(relayAgentsSetting()),
    coreSet: (on) => void (on && plan.movePlan()),
  });
  screenHandlers = {
    ...windowRequests(
      env,
      runtime,
      out,
      home,
      { get: () => themeFrom(settings), set: (chosen) => settings.write('theme', chosen) },
      {
        get: () => {
          const { startAtLogin, notify, notifyEvents } = appPrefsFrom(settings);
          return { startAtLogin, notify, notifyEvents };
        },
        set: (key, value) => settings.write(key, value),
      },
      (on) => void (on && plan.movePlan()),
      () => plan.get(),
      { write: (key, value) => settings.write(key, value), runners: () => Object.keys(relayAgentsSetting()) },
    ),
    ...screens.handlers,
    ...addingRequests(added),
    ...planRequests(plan, {
      runtime,
      root: () => entry.root,
      changed: () => tell('plan'),
      setupChanged: () => (screens.invalidateSetup(), tell('setup')),
      writeSetting: async (key, value) => settings.write(key, value),
      settings: settings.read,
      topicTitles: () => new Map(knowledge.get().topics.map((topic) => [topic.name, topic.title])),
    }),
  };

  // The app's own settings (Settings › General / Notifications) go to the main process, which does what they say:
  // the theme, start at log-in, notifications. Told at start, and again whenever one changes (there, or in the file itself)
  broadcastAppPrefs(settings, (msg) => parent?.postMessage(msg));

  // The screens' views, made once here for every window and kept current (A.6)
  views = screenViews({ runtime, handler: (name) => screenHandlers[name], productView: () => runtime.product.view(entry.root) }, projectLog);
  views.setShown(windowShown);
  // (what git holds changes outside Relay too: its views are told when the project's HEAD or refs change, not polled)
  const stopGit = watchGit(entry.root, () => views?.told('git'));
  env.onDispose(stopGit);
  runtime.onChange((event) => views?.changed(event));
  // What needs the owner: its count for the menu bar, and a notification for each new question, decision, plan to
  // agree or thing agents couldn't settle (A.10), unless they are turned off
  const stopNeeds = watchNeeds(views, path.basename(entry.root), {
    count: (count, kinds) => parent?.postMessage({ type: 'needs', count, kinds }),
    notify: (notice) => {
      settings.reload();
      if (shouldNotifyNotice(appPrefsFrom(settings), notice)) {
        parent?.postMessage({ type: 'notify', ...notice });
      }
    },
    withdraw: (keys) => parent?.postMessage({ type: 'withdraw', keys }),
    probeProduct: () => runtime.product.standing(entry.root),
  });
  // (how many agents are mid-step: quitting waits for them when asked to)
  busyNow = () => runtime.journal.countWorking();
  midStepNow = () => runtime.sessions.midStep().map((step) => step.agentName);
  // (and for the project switcher and Home across projects: how many are at work, told when it changes)
  let workingTold = -1;
  const tellWorking = () => {
    const count = busyNow();
    if (count !== workingTold) {
      workingTold = count;
      parent?.postMessage({ type: 'working', count });
    }
  };
  // (told when a chat's state changes, not looked for every few seconds: the owner's morning, docs/plans/performance.md)
  let workingSoon: ReturnType<typeof setTimeout> | undefined;
  const stopWorking = runtime.onChange((event) => {
    if (event.table === 'sessions') {
      workingSoon ??= setTimeout(() => ((workingSoon = undefined), tellWorking()), 250);
    }
  });
  tellWorking();

  quit = async () => {
    stopWorking();
    clearTimeout(workingSoon);
    clearTimeout(timer);
    timer = undefined;
    questions.cancelAll();
    stopNeeds();
    views?.dispose();
    env.dispose();
    settings.close();
    await records?.stop();
    await runtime.shutdown();
    lock.release();
    projectLog.close();
  };
  ready(runtime);
  // (for checking the viewer without a person: RELAY_APP_SHOW_FILE=<file> shows it once the window is up)
  if (process.env.RELAY_APP_SHOW_FILE) {
    const shown = process.env.RELAY_APP_SHOW_FILE;
    setTimeout(() => toWindows({ type: 'showFile', path: shown }), 1500);
  }
  parent?.postMessage({ type: 'engine', state: 'ready', project: entry });
  } catch (error) {
    lock.release();
    log?.close();
    throw error;
  }
}

/** Settles once the engine's start has ended, however it ended (up, no project, locked, failed). */
const starting = main().catch((error: unknown) => {
  parent?.postMessage({ type: 'engine', state: 'failed', message: error instanceof Error ? error.message : String(error) });
  setTimeout(() => process.exit(1), 50);
});
