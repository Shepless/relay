import * as fs from 'node:fs';
import * as path from 'node:path';
import { Runtime } from '../../runtime/Runtime';
import { agentTools } from '../../plan/agentTools';
import { leadPartsOf } from '../../plan/leadActions';
import { createPlan } from '../../plan/PlanService';
import { planStore } from '../../plan/PlanStore';
import { planRequests } from '../../plan/planRequests';
import { type ChangeEvent } from '../../shared/contracts/runtimeApi';
import { type UpdateTopic } from '../../shared/contracts/webviewProtocol';
import { engineHostEnv, type MainMessage } from './hostEnv';
import { windowRequests } from './windowRequests';
import { restoreKept } from './removal';
import { NodeGitRunner } from '../../runtime/git/Git';
import { shouldNotifyNotice, watchNeeds } from './needsWatch';
import { screenViews } from '../../plan/views';
import { readNeeds } from '../../plan/needsView';
import { watchGit } from './gitWatch';
import { healthHost } from '../../plan/health';
import { knowledgeHost } from '../../plan/knowledge';
import { screenRequests } from '../../plan/screenRequests';
import { subscriptionsHost } from '../../plan/subscriptions';
import { teamHost } from '../../plan/team';
import { prepareStore, type ProjectEntry } from './projects';
import { invalidateAgentConfigs } from '../../config/AgentConfig';
import { installBuiltins } from '../../config/Builtins';
import { runtimeDeps } from '../../plan/runtimeDeps';
import { useRecordsRoot } from '../../runtime/records';
import { relayAgentsSetting, useWorkspace } from '../../utils/Workspace';
import { moveRecordsOutOfProject, recordsImported, RecordsCommitter } from './records';
import { importVsCodeSettings, readExtensionState, SettingsFiles } from './settings';
import { readSettings } from '../../shared/settings';
import { type logTo } from './log';
import { watchReadings } from './readings';
import { watchLoopDelay } from './loopDelay';
import { addingHost, addingRequests } from '../../plan/adding';
import { state } from './engineState';
import { parent, pickFiles, questions, testSlots } from './engineMessages';
import { reportPhase } from './globalEngine';
import { appPrefsFrom, broadcastAppPrefs, themeFrom } from './appPrefs';

/**
 * The phases of a project engine's start (src/app/engine/main.ts), each its own step: it takes what the phase before
 * made and returns what it makes. `main` calls them in order.
 */

type Log = ReturnType<typeof logTo>;
type Store = ReturnType<typeof prepareStore>;
type Env = ReturnType<typeof engineHostEnv>;
const needsOf = new WeakMap<Env, () => ReturnType<typeof readNeeds>>();
type Out = { toWindows(message: unknown): void; toMain(message: MainMessage): void; pickFiles: typeof pickFiles; log: Log };

export interface PreparedRecords {
  recordsDir: string;
  records: RecordsCommitter | undefined;
  ownRecords: boolean;
  /** Files found in the project's `.relay/` that the records did not hold: kept in the records, and said once the engine can say it. */
  keptFromProject: string[];
  settings: SettingsFiles;
}

/** "Preparing project records…": the records moved out of the project (when taken over) and the settings file watched. */
export function prepareRecords(entry: ProjectEntry, home: string, projectLog: Log, takenOver: boolean): PreparedRecords {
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
  let keptFromProject: string[] = [];
  if (takenOver) {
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
  return { recordsDir, records, ownRecords, keptFromProject, settings };
}

/** "Opening project store…": the store, the workspace and the Runtime made, and what an older start left put back. */
export async function openProjectStore(entry: ProjectEntry, home: string, prepared: PreparedRecords, projectLog: Log): Promise<{ store: Store; runtime: Runtime; installRoot: string }> {
  const { settings, keptFromProject, ownRecords } = prepared;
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
  state.takeReading = (reading) => runtime.takeReading(reading);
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
  return { store, runtime, installRoot };
}

/** "Starting runtime & services…": the Runtime started, and its changes and reply words sent to every window. */
export async function startServices(entry: ProjectEntry, runtime: Runtime, store: Store, projectLog: Log): Promise<{ adding: boolean; stopChanges(): void }> {
  reportPhase('Starting runtime & services…');
  await runtime.start();
  // The new core (docs/plans/relay-core.md): every project is adopted at each start, and its baseline started
  // (a folder the owner has just picked through the window: its baseline waits for their "Add", src/plan/adding.ts)
  const adding = store.fresh && process.env.RELAY_APP_ADDING === '1';
  await runtime.newCore.decideDefault(entry.root, adding);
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
      for (const port of state.ports) {
        port.postMessage({ type: 'changes', events });
      }
    }, 30);
  });

  // The words of a reply as they arrive go to every window at once, not gathered: a chat draws them as they come and
  // never waits for the store or a reading of the chat (docs/look-and-feel.md, "A reply is written as it comes")
  runtime.onStream((delta) => {
    for (const port of state.ports) {
      port.postMessage({ type: 'stream', delta });
    }
  });
  const stopChanges = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  return { adding, stopChanges };
}

/** "Loading project plan & repository…": the plan, and the screens' hosts (adding, AI tools, team, knowledge, health). */
export function loadPlan(entry: ProjectEntry, runtime: Runtime, settings: SettingsFiles, home: string, installRoot: string, adding: boolean, projectLog: Log) {
  // The screens' parts, as in the extension: the plan, knowledge, team, AI tools and health, on the app's environment
  const toWindows = (message: unknown) => state.ports.forEach((port) => port.postMessage(message));
  const tell = (topic: UpdateTopic) => (toWindows({ type: 'topic', topic }), state.views?.told(topic));
  const out: Out = { toWindows, toMain: (message: MainMessage) => parent?.postMessage(message), pickFiles, log: projectLog };
  // (an agent about to start an installed app: the same words as its card in the chat, as a toast in the window)
  runtime.onHeadsUp(({ text }) => toWindows({ type: 'say', text }));
  const env = engineHostEnv(entry.root, runtime, settings, out, questions, home, installRoot, process.env.RELAY_APP_VERSION ?? '0.0.0');
  reportPhase('Loading project plan & repository…');
  const plan = createPlan(env, runtime, () => tell('plan'), projectLog);
  needsOf.set(env, () => readNeeds(runtime, plan, env.settings.chatsDoneAfterMs()));
  // The plan of a project on the new core is kept in Relay's store: brought over once, here or when the new core is
  // turned on, and only when the store reads exactly as its files do (`PlanStore.move`)
  const moved = plan.movePlan();
  if (moved) {
    projectLog.info('app.plan_move', { state: moved.state });
  }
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
  state.externalTeamChanged = () => {
    invalidateAgentConfigs();
    tell('team');
  };
  const knowledge = knowledgeHost(env, runtime, () => tell('knowledge'));
  const health = healthHost(env, runtime, () => tell('health'));
  state.noteHealth = (finding) => health.note(finding);
  return { toWindows, tell, out, env, plan, added, subs, team, knowledge, health };
}

type Loaded = ReturnType<typeof loadPlan>;

/** The readings of usage and models, idle chats closed, and the tidying a while after the start, all stopped with the env. */
export function startHousekeeping(runtime: Runtime, env: Env, subs: Loaded['subs'], projectLog: Log): void {
  // Usage is read every five minutes and what each AI tool offers every fifteen, by the project that reads for all
  // (A.12), while the window shows or agents work (readings.ts); both are read at once when this project is made the one
  const readings = watchReadings({ reader: () => state.reader, working: () => runtime.working(), readUsage: () => void runtime.readUsage(), readModels: () => void subs.readModels(), modelsReadAt: () => runtime.offeredAt() });
  env.onDispose(() => readings.stop());
  state.readNow = () => readings.madeReader();
  if (state.reader) {
    readings.madeReader();
  }
  state.attend = (on) => readings.attend(on);
  state.wantModels = () => readings.modelsWanted();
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
  state.closeWarm = (ids) => void runtime.closeWarm(ids).catch(() => undefined);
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
  // How long the engine's own thread kept requests waiting, read each minute: logged, and judged by Health (loopDelay.ts)
  const loopDelay = watchLoopDelay({ log: projectLog, onReading: (reading) => runtime.health.blocked(reading) });
  env.onDispose(() => loopDelay.stop());
}

/** The screens' requests and Relay's own actions for agents: both on the same hosts. */
export function wireScreens(entry: ProjectEntry, runtime: Runtime, settings: SettingsFiles, home: string, loaded: Loaded): void {
  const { env, plan, knowledge, team, subs, health, tell, added, toWindows, out } = loaded;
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
      host: async (name, params) => state.screenHandlers[name]?.(params),
      topicsChanged: () => tell('knowledge'),
      setupChanged: () => (screens.invalidateSetup(), tell('plan'), tell('setup')),
    }),
    write: async (key, value) => settings.write(key, value),
    runners: () => Object.keys(relayAgentsSetting()),
  });
  state.screenHandlers = {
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
}

/** The app's preferences, the screens' views, git, what needs the owner and how many agents work, told to the main process. */
export function watchForOwner(entry: ProjectEntry, runtime: Runtime, settings: SettingsFiles, env: Env, projectLog: Log): { stopNeeds(): void; stopWorking(): void } {
  // The app's own settings (Settings › General / Notifications) go to the main process, which does what they say:
  // the theme, start at log-in, notifications. Told at start, and again whenever one changes (there, or in the file itself)
  broadcastAppPrefs(settings, (msg) => parent?.postMessage(msg));

  // The screens' views, made once here for every window and kept current (A.6); what needs the owner from its own small view (`needsOf`, from `loadPlan`)
  state.views = screenViews({ runtime, handler: (name) => state.screenHandlers[name], productView: () => runtime.product.view(entry.root), needs: needsOf.get(env) }, projectLog);
  state.views.setShown(state.windowShown);
  // (what git holds changes outside Relay too: its views are told when the project's HEAD or refs change, not polled)
  const stopGit = watchGit(entry.root, () => state.views?.told('git'));
  env.onDispose(stopGit);
  runtime.onChange((event) => state.views?.changed(event));
  // What needs the owner: its count for the menu bar, and a notification for each new question, decision, plan to
  // agree or thing agents couldn't settle (A.10), unless they are turned off
  const stopNeeds = watchNeeds(state.views, path.basename(entry.root), {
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
  state.busyNow = () => runtime.journal.countWorking();
  state.midStepNow = () => runtime.sessions.midStep().map((step) => step.agentName);
  // (and for the project switcher and Home across projects: how many are at work, told when it changes)
  let workingTold = -1;
  const tellWorking = () => {
    const count = state.busyNow();
    if (count !== workingTold) {
      workingTold = count;
      parent?.postMessage({ type: 'working', count });
    }
  };
  // (told when a chat's state changes, not looked for every few seconds: the owner's morning, docs/plans/performance.md)
  let workingSoon: ReturnType<typeof setTimeout> | undefined;
  const stopSessions = runtime.onChange((event) => {
    if (event.table === 'sessions') {
      workingSoon ??= setTimeout(() => ((workingSoon = undefined), tellWorking()), 250);
    }
  });
  tellWorking();
  const stopWorking = () => {
    stopSessions();
    clearTimeout(workingSoon);
  };
  return { stopNeeds, stopWorking };
}
