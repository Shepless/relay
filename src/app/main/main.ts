import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, MessageChannelMain, nativeImage, net, Notification, protocol, session, shell, Tray, utilityProcess, type UtilityProcess } from 'electron';
import { addProject, forgetProjectData, listProjects, projectHome, projectId, rememberRemoved, removedProjects, removeProject, saveWindowPlace, windowPlace, type ProjectEntry, type WindowPlace } from '../projectList';
import { BUSY_ANSWER_MS, midStepOf, QuitWaiter, type EngineAnswer, type MidStep } from './quitWait';
import { UPDATE_SCHEDULE, Updater, type UpdateState } from './updater';
import { keepOffKeychain } from './keychain';
import { liveNeeds } from './needs';
import { type CachedReading } from './readingsCache';
import { relayFileCorsDecision, resolveRelayFile } from './relayFile';
import { captureShellEnvAsync, fallbackShellEnv, readCachedShellEnv, writeCachedShellEnv } from './shellEnv';
import { buildProjectsSnapshot, EngineCoordinator, recordEngineCrash } from '../supervisorCore';
import { type WarmChat } from '../warmChats';
import { parseJsonc } from '../engine/jsonc';
import { buildRemoteSshUri, normalizeRemoteServerUrl, readDesktopServerProfile, writeDesktopServerProfile, type DesktopServerProfile } from './remoteMode';
import {
  executeAtomicHandover,
  inspectLocalGitForHandover,
  measureProjectHandoverSizes,
  probeRemoteServerAuth,
  pushLocalBranchForHandover,
  type MovePreflightData,
  type MoveProgressEvent,
  type MoveStartOptions,
  type MoveToServerResult,
} from './moveToServer';
import { buildTrayCompanionMenu, formatTrayTitle, type TrayProjectSummary } from './trayCompanion';
import { discoverRelayServers } from '../../server/mdns';

/**
 * Relay's main process (docs/plans/relay-app.md, A.1): windows and what only the operating system can do. It
 * starts one engine for each project, each its own process (A.12), and hands the window a direct message port to
 * the project it shows, so no request passes through here. Home across every project is given a port to each.
 */

const root = path.resolve(__dirname, '..');
/** Relay's own version (from its package.json), not Electron's. */
const version = (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string }).version;
/**
 * One engine per project (A.12), each its own process: nothing one does reaches another's store, agents, copies or
 * files. The one keyed '' is started when Relay has no project yet: it asks for one.
 */
interface Engine {
  entry: ProjectEntry | null;
  child: UtilityProcess;
  /** It has said it is up (its requests are answered). */
  up: boolean;
  /** How many things need the owner (null until it has said), of which kinds, and how many agents are at work. */
  needs: number | null;
  kinds: Record<string, number>;
  working: number;
  /** Why it is not running, when it could not start. */
  problem: string | null;
  /** When it last stopped by itself, for the limit on starting it again. */
  restarts: number[];
}
const engines = new Map<string, Engine>();
/** Posts a message to a live engine process, returning false if it has already exited. */
function sendToEngine(one: Engine | undefined, message: unknown): boolean {
  if (!one || one.child.pid === undefined) {
    return false;
  }
  try {
    one.child.postMessage(message);
    return true;
  } catch {
    return false;
  }
}

/** Shared multi-engine coordinator (readings cache, timer reader election, warm-chat LRU, test-slot queue). */
const coordinator = new EngineCoordinator<Engine>(
  (one, message) => sendToEngine(one, message),
  () => {
    const home = process.env.RELAY_HOME ?? path.join(app.getPath('home'), '.relay');
    return (parseJsonc(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')) as Record<string, unknown> | null)?.['tests.runsAtOnce'];
  },
);

/** Whether `text` contains any ASCII control character (`\r`, `\n`, `\0`, etc.). */
function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}
/** What the window shows (a project's id, or 'all'), and the project it talks to: the one shown, or the last one. */
let place: WindowPlace = { shown: 'all', project: null };
const focused = (): Engine | undefined => engines.get(place.project ?? '');
/** Where the window's next page opens ("slice/overview/<path>"), once: a notification about another project was clicked. */
let opening: string | undefined;
/** The window's first page opens where RELAY_APP_OPEN says (development); later ones do not. */
let firstPage = true;
/** The window's title: Relay, and the project it shows once its engine has opened it. */
let title = 'Relay';

/** The four themes (src/shared/contracts/webviewProtocol.ts, THEMES); their colours are in webview/app/theme.css. */
const THEMES = ['original', 'graphite', 'midnight', 'carbon'];
/**
 * The theme to open the window in, read from Relay's global settings before the engine is up, so the window never
 * shows in one theme and then another. The engine says when it changes.
 */
function startingTheme(): string {
  try {
    const home = process.env.RELAY_HOME ?? path.join(app.getPath('home'), '.relay');
    const chosen = (parseJsonc(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')) as { theme?: unknown } | null)?.theme;
    return typeof chosen === 'string' && THEMES.includes(chosen) ? chosen : 'original';
  } catch {
    return 'original';
  }
}
let theme = 'original';
/** Each theme's window colour, shown before the page has drawn (its --r-rail). */
const BACKGROUND: Record<string, string> = { original: '#181818', graphite: '#141312', midnight: '#0a0f18', carbon: '#000000' };

/**
 * Files the window shows (a picture, a PDF, a video) are loaded from `relay-file://local/<path>`: the window's page
 * may load nothing else from the disk but its own code (see the page's rules below).
 */
protocol.registerSchemesAsPrivileged([{ scheme: 'relay-file', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }]);

/** The page the window loads: today's app bundle, booted on the Relay window's route. */
const pageFilePath = () => path.join(app.getPath('userData'), 'page', 'index.html');
function writePage(): string {
  const media = path.join(root, 'dist', 'app');
  const icons = path.join(root, 'resources', 'codicons', 'codicon.css');
  const url = (file: string) => pathToFileURL(file).href;
  const open = opening ?? (firstPage && process.env.RELAY_APP_OPEN !== 'all' ? process.env.RELAY_APP_OPEN : undefined);
  opening = undefined;
  firstPage = false;
  const boot = JSON.stringify({ route: 'cockpit', version, ...(open ? { open } : {}), ...(place.project ? { projectId: place.project } : {}), ...(place.shown === 'all' ? { everyProject: true } : {}) }).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const csp = [`default-src 'none'`, `img-src file: data: blob: relay-file:`, `media-src relay-file: blob:`, `connect-src relay-file:`, `worker-src blob: relay-file:`, `style-src file: 'unsafe-inline'`, `font-src file: data:`, `script-src file: relay-file:`, `frame-src http://127.0.0.1:*`].join('; ');
  const html = `<!DOCTYPE html>
<html lang="en" data-relay-theme="${theme}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${url(icons)}">
<link rel="stylesheet" href="${url(path.join(media, 'app.css'))}">
<style>html,body{margin:0;height:100%;background:var(--r-rail);color:var(--r-fg);font-family:var(--r-font);font-size:13px;overflow:hidden}
#relay-titlebar{height:34px;box-sizing:border-box;-webkit-app-region:drag;display:flex;align-items:center;justify-content:center;font-size:12px;color:var(--r-muted);background:var(--r-rail);border-bottom:1px solid var(--r-line);user-select:none}
#root{height:calc(100% - 34px)}</style>
</head>
<body>
<div id="relay-titlebar"><span id="relay-titlebar-name">Relay</span></div>
<div id="root" data-boot="${boot}"></div>
<script src="${url(path.join(media, 'app.js'))}"></script>
</body>
</html>`;
  // (in this app's own folder: the installed Relay and a development run never share it)
  const file = pageFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, html);
  return file;
}

type EngineMessage = { type?: string; state?: string; message?: string; url?: string; text?: string; path?: string; command?: string; cwd?: string; line?: number; id?: number };

/** What only the main process can do, asked for by the engine (src/app/engine/hostEnv.ts). */
function doForEngine(message: EngineMessage, from: Engine): void {
  if (message?.type === 'engine' && message.state === 'ready' && typeof (message as { project?: { name?: unknown } }).project?.name === 'string') {
    from.up = true;
    from.problem = null;
    needsProject = false;
    recountNeeds();
    showTitle();
    tellProjects();
    // (what the other projects already read, for this one to show at once; then who reads for all)
    coordinator.replayReadingsTo(from);
    if (coordinator.currentReader() && coordinator.currentReader() !== from) {
      sendToEngine(from, { type: 'reader', reader: false });
    }
    tellAttended(from);
    tellShown(from);
    chooseReader();
  } else if (message?.type === 'prefs') {
    // The app's own settings: its theme, whether it starts at log-in (the installed app only: a dev run would add Electron itself)
    const prefs = message as { theme?: unknown; startAtLogin?: unknown };
    if (THEMES.includes(String(prefs.theme)) && prefs.theme !== theme) {
      theme = String(prefs.theme);
      for (const window of BrowserWindow.getAllWindows()) {
        window.webContents.send('relay-theme', theme);
      }
    }
    if (app.isPackaged && typeof prefs.startAtLogin === 'boolean' && app.getLoginItemSettings().openAtLogin !== prefs.startAtLogin) {
      app.setLoginItemSettings({ openAtLogin: prefs.startAtLogin });
    }
  } else if (message?.type === 'needs' && typeof (message as { count?: unknown }).count === 'number') {
    from.needs = (message as { count: number }).count;
    const kinds = (message as { kinds?: unknown }).kinds;
    from.kinds = kinds && typeof kinds === 'object' ? (kinds as Record<string, number>) : {};
    recountNeeds();
    tellProjects();
  } else if (message?.type === 'working' && typeof (message as { count?: unknown }).count === 'number') {
    from.working = (message as { count: number }).count;
    recountNeeds();
    tellProjects();
    tellAttended();
  } else if (message?.type === 'warm' && Array.isArray((message as { chats?: unknown }).chats)) {
    const chats = ((message as { chats: unknown[] }).chats as { id?: unknown; lastActivity?: unknown }[]).filter((chat) => typeof chat.id === 'string' && typeof chat.lastActivity === 'number') as WarmChat[];
    coordinator.recordWarm(from, chats);
  } else if (message?.type === 'testSlot' && typeof message.id === 'number') {
    const asked = message as { id: number; op?: unknown; label?: unknown };
    coordinator.handleTestSlot(from, asked.id, asked.op, String(asked.label ?? 'another test run'), from.entry?.name ?? '');
  } else if (message?.type === 'reading' && (message as { reading?: unknown }).reading && typeof (message as { reading?: unknown }).reading === 'object') {
    coordinator.shareReading((message as { reading: CachedReading }).reading, from, engines.values(), true);
  } else if (message?.type === 'sharedTeamChanged') {
    for (const one of engines.values()) {
      if (one.up && one !== from) {
        sendToEngine(one, { type: 'sharedTeamChanged' });
      }
    }
  } else if (message?.type === 'removeProject' && from.entry) {
    // (the owner chose in the project's drawer, and its engine has done its part: it is taken out of Relay)
    const removing = message as { deleteData?: unknown; said?: unknown };
    void takeOut(from, removing.deleteData === true, typeof removing.said === 'string' ? removing.said : undefined);
  } else if (message?.type === 'notify') {
    notify(message as unknown as { title: string; body: string; key?: string; open: { kind: string; sessionId?: string; specPath?: string } }, from);
  } else if (message?.type === 'withdraw' && Array.isArray((message as { keys?: unknown }).keys)) {
    // (what a notification said no longer needs the owner: it leaves Notification Centre too)
    const keys = (message as { keys: unknown[] }).keys;
    withdrawNotices((notice) => notice.from === from && keys.includes(notice.key));
  } else if (message?.type === 'busy' && typeof message.id === 'number') {
    const said = (message as { steps?: unknown }).steps;
    busyAnswers.get(message.id)?.(Array.isArray(said) ? said.filter((agent): agent is string => typeof agent === 'string') : []);
    busyAnswers.delete(message.id);
  } else if (message?.type === 'engine' && message.state === 'no_project') {
    // (no project yet: the first time Relay is opened outside development. The owner picks its folder)
    needsProject = true;
    void chooseProject();
  } else if (message?.type === 'engine' && (message.state === 'locked' || message.state === 'failed')) {
    // The engine could not start: the owner is told why, and what each button does (never a bare Retry). Another
    // project's engine says so in the project list; only the project on screen asks
    console.error('Relay engine:', from.entry?.name, message);
    from.problem = message.state === 'locked' ? `Another Relay (process ${String((message as { heldBy?: unknown }).heldBy ?? '?')}) has this project open. Quit that one first.` : `It stopped with: ${message.message ?? 'an unknown error'}.`;
    tellProjects();
    if (from === focused()) {
      void engineCouldNotStart(from.problem);
    }
  } else if (message?.type === 'openExternal' && typeof message.url === 'string' && /^https?:\/\//.test(message.url)) {
    // (only web addresses: the engine never opens a file or another program this way)
    void shell.openExternal(message.url);
  } else if (message?.type === 'copy' && typeof message.text === 'string') {
    clipboard.writeText(message.text);
  } else if (message?.type === 'trash' && typeof message.path === 'string' && path.isAbsolute(message.path)) {
    void shell.trashItem(message.path);
  } else if (message?.type === 'openPath' && typeof message.path === 'string' && path.isAbsolute(message.path)) {
    void shell.openPath(message.path);
  } else if (message?.type === 'reveal' && typeof message.path === 'string' && path.isAbsolute(message.path)) {
    shell.showItemInFolder(message.path);
  } else if (message?.type === 'browser' && typeof message.path === 'string' && path.isAbsolute(message.path) && /\.html?$/i.test(message.path)) {
    // (a web page an agent made, in the owner's own browser)
    void shell.openExternal(pathToFileURL(message.path).href);
  } else if (message?.type === 'editor' && typeof message.path === 'string' && path.isAbsolute(message.path)) {
    // Open in VS Code, at the line when there is one; where VS Code is not there, the file's own app
    const at = `vscode://file${pathToFileURL(message.path).pathname}${message.line ? `:${message.line}` : ''}`;
    shell.openExternal(at).catch(() => void shell.openPath(message.path as string));
  } else if (message?.type === 'pickFiles' && typeof message.id === 'number') {
    // The engine waits for the answer: the files picked, or none
    const id = message.id;
    const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const options: Electron.OpenDialogOptions = { title: 'Attach files', buttonLabel: 'Attach', properties: ['openFile', 'multiSelections'], defaultPath: typeof message.cwd === 'string' ? message.cwd : undefined };
    void (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options)).then(
      (picked) => sendToEngine(from, { type: 'mainAnswer', id, value: picked.canceled ? [] : picked.filePaths }),
      () => sendToEngine(from, { type: 'mainAnswer', id, value: [] }),
    );
  } else if (message?.type === 'terminal' && typeof message.command === 'string' && typeof message.cwd === 'string') {
    // Signing in to an AI tool: Terminal opens in the project's folder and runs the tool's own sign-in command
    const cmd = message.command.trim();
    if (cmd && path.isAbsolute(message.cwd) && !hasControlChars(cmd) && !hasControlChars(message.cwd)) {
      const script = `cd -- '${message.cwd.replace(/'/g, "'\\''")}' && ${cmd}`;
      execFile(
        'osascript',
        ['-e', 'on run {cmd}', '-e', 'tell application "Terminal" to do script cmd', '-e', 'tell application "Terminal" to activate', '-e', 'end run', '--', script],
        () => undefined,
      );
    }
  }
}

/**
 * The AI tools are the same in every project (A.12), so one engine reads their models and usage on the timers: the
 * first to be up, kept while it runs (so a start never reads twice), then the first in the list that is up. Every reading any engine makes is passed to the others, and the newest of
 * each is kept here for an engine that starts later.
 */
function chooseReader(): void {
  const preferred = listProjects()
    .map((entry) => engines.get(entry.id))
    .filter((one): one is Engine => Boolean(one));
  coordinator.pickReader(preferred, engines.values(), true);
}
/**
 * Whether the window is showing or any project's agents are at work. The engines read the AI tools' usage and models
 * on their timers only then (src/app/engine/readings.ts): told to an engine when it comes up, and to all when it changes.
 */
let attended: boolean | undefined;
function tellAttended(to?: Engine): void {
  const now = BrowserWindow.getAllWindows().some((window) => !window.isDestroyed() && window.isVisible() && !window.isMinimized()) || [...engines.values()].some((one) => one.working > 0);
  if (now !== attended) {
    attended = now;
    for (const one of engines.values()) {
      if (one.up && one !== to) {
        sendToEngine(one, { type: 'attended', attended: now });
      }
    }
  }
  sendToEngine(to, { type: 'attended', attended: now });
}
/**
 * Whether a window is shown (visible, not in the Dock), whatever the agents are doing: the engines keep a window's
 * views up to date only then (`ViewHub.setShown`). Closing the window only hides it, and a hidden window's screens
 * were otherwise made again all night (the Run button's lsof every 10 s, git and setup). Told to an engine when it
 * comes up, and to all when it changes.
 */
let shownNow: boolean | undefined;
function tellShown(to?: Engine): void {
  const now = BrowserWindow.getAllWindows().some((window) => !window.isDestroyed() && window.isVisible() && !window.isMinimized());
  if (now !== shownNow) {
    shownNow = now;
    for (const one of engines.values()) {
      if (one.up && one !== to) {
        sendToEngine(one, { type: 'shown', shown: now });
      }
    }
  }
  sendToEngine(to, { type: 'shown', shown: now });
}

/**
 * Takes a project out of Relay (A.12): its engine stops as on quitting (agents frozen where they are, carried on if
 * the folder is added again), then it leaves the list. Its folder and records are kept; no other project is touched.
 * The window moves to another project, or, with none left, asks for one.
 */
async function takeOut(one: Engine, deleteData = false, said?: string): Promise<void> {
  const entry = one.entry;
  if (!entry || engines.get(entry.id) !== one) {
    return;
  }
  // (out of the map first: its exit is not taken for a crash to restart)
  engines.delete(entry.id);
  recountNeeds();
  if (one.child.pid !== undefined) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          one.child.kill();
        } catch {
          // (already gone)
        }
        resolve();
      }, 10_000);
      one.child.once('exit', () => (clearTimeout(timer), resolve()));
      if (!sendToEngine(one, { type: 'quit' })) {
        clearTimeout(timer);
        resolve();
      }
    });
  }
  coordinator.forgetEngine(one);
  removeProject(entry.id);
  // (Relay's data for it goes only now, with its engine gone; kept, it is listed to be added again)
  if (deleteData) {
    forgetProjectData(entry.id);
  } else {
    rememberRemoved(entry);
  }
  if (said) {
    told = { at: Date.now(), text: said };
  }
  const left = listProjects().filter((candidate) => engines.has(candidate.id));
  if (!left.length) {
    place = { shown: 'all', project: null };
    saveWindowPlace(place);
    startEngine(null);
  } else {
    place = windowPlace(left);
    saveWindowPlace(place);
  }
  showTitle();
  reloadWindows();
  tellProjects();
  chooseReader();
}

/** Starts a project's engine (or, with none, the one that asks for a project), in place of any it had. */
function startEngine(entry: ProjectEntry | null, /** A folder the owner has just picked, new to Relay: its engine begins by adding it (src/plan/adding.ts). */ adding = false): Engine {
  const key = entry?.id ?? '';
  const env: Record<string, string | undefined> = { ...process.env, ...shellEnv, RELAY_APP_RESOURCES: root, RELAY_APP_VERSION: version };
  // (a quiet start is the app's to ask for, whatever the owner's shell says: see RELAY_APP_SHOT below)
  if (process.env.RELAY_NO_PROBE === '1') {
    env.RELAY_NO_PROBE = '1';
  } else {
    delete env.RELAY_NO_PROBE;
  }
  if (entry) {
    env.RELAY_APP_PROJECT = entry.root;
  } else {
    delete env.RELAY_APP_PROJECT;
  }
  if (adding) {
    env.RELAY_APP_ADDING = '1';
  } else {
    delete env.RELAY_APP_ADDING;
  }
  const child = utilityProcess.fork(path.join(__dirname, 'app-engine.js'), [], { serviceName: entry ? `Relay engine: ${entry.name}` : 'Relay engine', env: env as Record<string, string>, stdio: 'inherit' });
  const one: Engine = { entry, child, up: false, needs: null, kinds: {}, working: 0, problem: null, restarts: engines.get(key)?.restarts ?? [] };
  engines.set(key, one);
  child.on('message', (message: EngineMessage) => doForEngine(message, one));
  // If an engine dies (not on quitting), it is started again: its store recovers as on any start, and the window
  // loads again on a new line to it (A.10). Agents carry on as they do after a restart.
  child.on('exit', (code) => {
    // (what it kept warm went with it, and the test slots it held or waited for)
    coordinator.forgetEngine(one);
    if (engines.get(key) !== one || quitting) {
      return;
    }
    one.up = false;
    recountNeeds();
    chooseReader();
    console.error(`Relay engine for ${entry?.name ?? 'no project'} stopped (${code}); starting it again`);
    // (one that keeps stopping is not started over and over: after three in a minute it says why, and waits)
    const crash = recordEngineCrash(one.restarts);
    one.restarts = crash.next;
    if (crash.crashedOut) {
      one.problem = `It stopped ${one.restarts.length} times in a minute (the last time with exit code ${code}).`;
      tellProjects();
      if (one === focused()) {
        void engineCouldNotStart(one.problem);
      }
      return;
    }
    setTimeout(() => {
      if (engines.get(key) !== one || quitting) {
        return;
      }
      const again = startEngine(entry);
      // (the window talks to it: it loads again; Home across projects has a line to every engine)
      if (again === focused() || place.shown === 'all') {
        reloadWindows();
      } else {
        tellProjects();
      }
    }, 500);
  });
  return one;
}

/** Stops an engine and waits for it to be gone (five seconds at most), so a new one can take its project's lock. */
function stopEngine(one: Engine): Promise<void> {
  return new Promise((resolve) => {
    if (one.child.pid === undefined) {
      return resolve();
    }
    const timer = setTimeout(resolve, 5000);
    one.child.once('exit', () => (clearTimeout(timer), resolve()));
    one.child.kill();
  });
}

function reloadWindows(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    void window.loadFile(writePage());
  }
}

/** The window's title: the project it shows, or every project. */
function showTitle(): void {
  const entry = focused()?.entry;
  title = place.shown === 'all' ? 'Relay — All projects' : entry ? `Relay — ${entry.name}` : 'Relay';
  for (const window of BrowserWindow.getAllWindows()) {
    window.setTitle(title);
    window.webContents.send('relay-title', title);
  }
}

/** Every project with what its engine last said, for the switcher and Home across projects; in the list's order. */
/** The line said after a project was removed: shown once, by the window that loads next (kept a short while). */
let told: { at: number; text: string } | undefined;
const TOLD_MS = 15_000;
function projectsNow() {
  return buildProjectsSnapshot({
    shown: place.shown,
    project: place.project,
    listed: listProjects(),
    removed: removedProjects(),
    engineFor: (id) => engines.get(id),
    includeMissing: false,
    lastSaid: told,
    saidTtlMs: TOLD_MS,
  });
}
function tellProjects(): void {
  const now = projectsNow();
  for (const window of BrowserWindow.getAllWindows()) {
    window.webContents.send('relay-projects', now);
  }
  workingCount = [...engines.values()].reduce((sum, one) => sum + one.working, 0);
  showNeeds(needsCount);
  makeTrayMenu();
}

/**
 * The window shows another project, or every project ('all'): it loads again on a line to that project's engine.
 * What it opens on can be named ("slice/overview/<path>"). The choice is kept, so Relay opens there next time.
 */
function switchTo(shown: string, open?: string): void {
  if (shown !== 'all' && !engines.has(shown)) {
    return;
  }
  if (shown === place.shown && !open) {
    return;
  }
  place = { shown, project: shown === 'all' ? place.project : shown };
  saveWindowPlace(place);
  opening = open;
  showTitle();
  const window = showWindow();
  void window.loadFile(writePage());
}

// ---- What an installed app needs that a run from a terminal has (A.9) ----

/** Relay's own folder: settings, projects and the control file the release script uses. */
const relayHome = () => process.env.RELAY_HOME ?? path.join(app.getPath('home'), '.relay');

/**
 * The owner's login-shell environment. An app opened from the Dock or at log-in gets a bare PATH, without Homebrew,
 * npx or the AI tools' commands; the engine and everything it starts are given the shell's own. A fresh cache in
 * `~/.relay/shell-env.json` loads immediately without blocking startup and refreshes asynchronously in the background.
 * On first launch (no cache yet), it captures asynchronously with a 5-second bound. A run from a terminal already has it.
 */
let shellEnv: Record<string, string> = {};
async function readShellEnv(): Promise<void> {
  if (!app.isPackaged) {
    return;
  }
  const shell = process.env.SHELL || '/bin/zsh';
  const cachePath = path.join(relayHome(), 'shell-env.json');
  const refresh = () =>
    captureShellEnvAsync(shell, 5000).then((fresh) => {
      if (fresh) {
        shellEnv = fresh;
        writeCachedShellEnv(cachePath, shell, fresh);
      }
      return fresh;
    });
  const cached = readCachedShellEnv(cachePath, shell);
  if (cached) {
    shellEnv = cached;
    void refresh();
    return;
  }
  const captured = await refresh();
  if (!captured) {
    // (without it: the bare PATH, plus Homebrew's usual places)
    shellEnv = fallbackShellEnv();
  }
}

/** No project yet, and none picked: opening Relay again asks again. */
let needsProject = false;
let choosing = false;
/**
 * A project folder is picked and added to Relay: the first time Relay is opened with none, or from "Add a project…".
 * Its engine starts, and the window shows it.
 */
async function chooseProject(): Promise<void> {
  if (choosing) {
    return;
  }
  choosing = true;
  const window = showWindow();
  const first = !listProjects().length;
  const picked = await dialog.showOpenDialog(window, { title: first ? 'Choose a project for Relay' : 'Add a project to Relay', buttonLabel: first ? 'Open in Relay' : 'Add to Relay', message: 'Pick the project folder. Relay keeps each project apart: its own agents, copies and records.', properties: ['openDirectory', 'createDirectory'] });
  choosing = false;
  if (picked.canceled || !picked.filePaths[0]) {
    return;
  }
  await addFolder(picked.filePaths[0]);
}

/** A folder added to Relay: its engine starts (finding any data kept for it), and the window shows it. */
async function addFolder(folder: string): Promise<void> {
  needsProject = false;
  // (a folder already in Relay is shown, and said to be; one new to Relay, with no data kept for it, is added from the adding screen)
  const targetId = projectId(folder);
  const known = listProjects().find((one) => one.id === targetId);
  const fresh = !known && !fs.existsSync(projectHome(targetId));
  if (known) {
    told = { at: Date.now(), text: `${known.name} is already in Relay.` };
  }
  const entry = addProject(folder);
  // (the engine that asked for a project has done its job)
  const asking = engines.get('');
  if (asking) {
    engines.delete('');
    await stopEngine(asking);
  }
  if (!engines.has(entry.id)) {
    startEngine(entry, fresh);
  }
  place = { shown: entry.id, project: entry.id };
  saveWindowPlace(place);
  showTitle();
  reloadWindows();
}

/**
 * The release script asks a running Relay to make way for an update by writing `update` into Relay's control folder:
 * Relay waits for agents to finish the step under way (A.10), then quits; the script then replaces the app and
 * opens it again. Nothing is cut off by an update.
 */
function watchForUpdates(): void {
  const dir = path.join(relayHome(), 'control');
  const file = path.join(dir, 'update');
  fs.mkdirSync(dir, { recursive: true });
  const look = () => {
    if (fs.existsSync(file)) {
      fs.rmSync(file, { force: true });
      quitWhenIdle();
    }
  };
  look();
  fs.watch(dir, () => look());
}

// ---- The menu bar, the Dock, notifications (A.10) ----

let tray: Tray | undefined;
/** The "engine could not start" question is open. */
let stuckAsked = false;
let needsCount = 0;
let workingCount = 0;
let desktopProfile: DesktopServerProfile = { mode: 'local', url: '', sshHost: '' };
let remoteProjects: TrayProjectSummary[] = [];

/** Opens a native Electron window connected to the configured Remote Relay Server (persistent Cloudflare Access session). */
function openRemoteWindow(relativePath = '/all'): BrowserWindow {
  const targetOrigin = desktopProfile.url;
  const cleanPath = relativePath.startsWith('/') && !relativePath.startsWith('//') ? relativePath : '/all';
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 420,
    title: 'Relay — Remote',
    backgroundColor: BACKGROUND[theme] ?? '#181818',
    webPreferences: {
      preload: path.join(__dirname, 'app-remote-preload.js'),
      partition: 'persist:relay-remote',
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    try {
      const u = new URL(url);
      const allowedOrigin = new URL(targetOrigin).origin;
      const isCfAccess = u.hostname.endsWith('.cloudflareaccess.com') || u.hostname.endsWith('.cloudflare.com');
      if (u.origin !== allowedOrigin && !isCfAccess) {
        event.preventDefault();
        if (u.protocol === 'https:' || u.protocol === 'http:') {
          void shell.openExternal(url);
        }
      }
    } catch {
      event.preventDefault();
    }
  });
  win.on('close', (event) => {
    // Keep last window alive in menu bar when hidden; extra multi-windows close normally
    if (!quitting && BrowserWindow.getAllWindows().length <= 1) {
      event.preventDefault();
      win.hide();
    }
  });
  void win.loadURL(`${targetOrigin}${cleanPath}`);
  return win;
}

/** The one window, shown and brought forward (made again when it was closed for good). */
function showWindow(): BrowserWindow {
  const window = BrowserWindow.getAllWindows()[0] ?? (desktopProfile.mode === 'remote' ? openRemoteWindow() : openWindow());
  if (window.isMinimized()) {
    window.restore();
  }
  window.show();
  window.focus();
  return window;
}

/** How many things need the owner: on the menu-bar icon and the Dock icon, the same number Home shows. */
function showNeeds(count: number): void {
  needsCount = count;
  tray?.setTitle(formatTrayTitle(count, workingCount, quitWaiter.waiting));
  const parts = [
    count ? `${count} action${count === 1 ? '' : 's'} required` : null,
    workingCount ? `${workingCount} agent${workingCount === 1 ? '' : 's'} active` : null,
  ].filter(Boolean);
  tray?.setToolTip(parts.length ? `Relay: ${parts.join(' · ')}` : 'Relay');
  app.dock?.setBadge(count ? String(count) : '');
}

/** Prompts for a Remote Relay Server URL (pre-populated with LAN Bonjour/mDNS results when found). */
async function promptRemoteServerUrl(titleText: string): Promise<string | null> {
  const discovered = await discoverRelayServers(1200);
  const current = readDesktopServerProfile(relayHome());
  const suggested = current.url || discovered[0]?.url || 'https://relay.shepless.uk';
  const lanHint = discovered.length ? `Found on LAN: ${discovered.map((s) => `${s.name} (${s.url})`).join(', ')}. ` : '';
  const pickedUrl = await new Promise<string | null>((resolve) => {
    execFile(
      'osascript',
      [
        '-e',
        `text returned of (display dialog "${lanHint}Enter your Relay Server URL (e.g. https://relay.shepless.uk):" default answer "${suggested.replace(/"/g, '\\"')}" with title "${titleText.replace(/"/g, '\\"')}")`,
      ],
      (err, out) => resolve(err ? null : String(out).trim() || null),
    );
  });
  if (!pickedUrl) {
    return null;
  }
  const clean = normalizeRemoteServerUrl(pickedUrl);
  if (!clean) {
    await dialog.showMessageBox({ type: 'warning', message: 'Invalid Relay Server URL', detail: 'Enter an https:// or http:// server address.' });
    return null;
  }
  return clean;
}

/** Prompts for a Remote Relay Server URL and switches Electron into Remote Server mode. */
async function promptConnectRemote(): Promise<void> {
  const clean = await promptRemoteServerUrl('Connect Relay to Remote Server');
  if (!clean) {
    return;
  }
  writeDesktopServerProfile(relayHome(), { mode: 'remote', url: clean });
  app.relaunch();
  quitNow();
}

/**
 * Ensures the `persist:relay-remote` Electron session has a valid Cloudflare Access cookie for `serverUrl`.
 * If not authenticated yet, opens a compact native sign-in window and closes it automatically once signed in.
 */
async function ensureRemoteServerSession(serverUrl: string): Promise<boolean> {
  const remoteSession = session.fromPartition('persist:relay-remote');
  const fetchFn = (u: string, init?: RequestInit) => remoteSession.fetch(u, init);
  if (await probeRemoteServerAuth(serverUrl, fetchFn)) {
    return true;
  }
  const allowedOrigin = new URL(serverUrl).origin;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      if (!authWin.isDestroyed()) {
        authWin.close();
      }
      resolve(ok);
    };
    const authWin = new BrowserWindow({
      width: 560,
      height: 720,
      title: 'Sign in to Relay Server',
      backgroundColor: BACKGROUND[theme] ?? '#181818',
      webPreferences: {
        partition: 'persist:relay-remote',
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    const checkNow = async () => {
      if (settled) {
        return;
      }
      try {
        const cur = authWin.webContents.getURL();
        if (cur && new URL(cur).origin === allowedOrigin && (await probeRemoteServerAuth(serverUrl, fetchFn))) {
          finish(true);
        }
      } catch {
        // still navigating through Cloudflare Access
      }
    };
    authWin.webContents.on('did-finish-load', () => void checkNow());
    authWin.webContents.on('did-navigate', () => void checkNow());
    authWin.on('closed', () => finish(false));
    void authWin.loadURL(`${allowedOrigin}/all`);
  });
}

let movingProject = false;
let activeMoveAbort: AbortController | null = null;

/** Preflights a local project before showing the in-app Move to Server modal (zero OS popups). */
async function preflightMoveToServer(id: string): Promise<MovePreflightData> {
  const one = engines.get(id);
  const entry = one?.entry;
  if (!one || !entry) {
    return {
      ok: false,
      error: 'Project is not currently loaded.',
      projectName: 'Project',
      remoteUrl: null,
      branch: null,
      uncommittedCount: 0,
      unpushedCount: 0,
      hasUpstream: false,
      busy: false,
      envFiles: [],
      sizes: { dbBytes: 0, recordsBytes: 0, blobsBytes: 0 },
      defaultServerUrl: 'https://relay.shepless.uk',
      discoveredServers: [],
    };
  }
  const [busySteps, gitInfo, discovered] = await Promise.all([
    busyNow(),
    inspectLocalGitForHandover(entry.root, shellEnv),
    discoverRelayServers(800).catch(() => []),
  ]);
  const busy = busySteps.some((step) => step.project === path.basename(entry.root));
  const current = readDesktopServerProfile(relayHome());
  const defaultServerUrl = current.url || discovered[0]?.url || 'https://relay.shepless.uk';
  const sizes = measureProjectHandoverSizes(projectHome(entry.id));
  return {
    ok: gitInfo.ok,
    error: gitInfo.error,
    projectName: entry.name,
    remoteUrl: gitInfo.remoteUrl,
    branch: gitInfo.branch,
    uncommittedCount: gitInfo.uncommittedCount,
    unpushedCount: gitInfo.unpushedCount,
    hasUpstream: gitInfo.hasUpstream,
    busy,
    envFiles: gitInfo.envFiles,
    sizes,
    defaultServerUrl,
    discoveredServers: discovered.map((s) => ({ name: s.name, url: s.url })),
  };
}

/** Broadcasts live Move to Server progress events to every renderer window. */
function emitMoveProgress(ev: MoveProgressEvent): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) {
      w.webContents.send('relay-move-progress', ev);
    }
  }
}

/**
 * In-app Move to Server execution: streams live progress back to the MoveToServerModal, supports
 * clean cancellation via AbortController, uses zero OS popups (only opens Cloudflare Access login
 * window if `persist:relay-remote` isn't signed in yet), and restarts local engine on failure/cancel.
 */
async function startMoveProjectToServer(id: string, opts: MoveStartOptions): Promise<MoveToServerResult> {
  if (movingProject) {
    return { ok: false, message: 'A project handover is already in progress.' };
  }
  const one = engines.get(id);
  const entry = one?.entry;
  if (!one || !entry) {
    return { ok: false, message: 'Project is not currently loaded.' };
  }
  const cleanUrl = normalizeRemoteServerUrl(opts.serverUrl ?? '');
  if (!cleanUrl) {
    return { ok: false, message: 'Enter a valid https:// or http:// Relay Server URL.' };
  }
  movingProject = true;
  const ac = new AbortController();
  activeMoveAbort = ac;
  try {
    const busy = (await busyNow()).filter((step) => step.project === path.basename(entry.root));
    if (busy.length > 0) {
      return { ok: false, message: 'Wait for the running agent step in this project to finish first.' };
    }

    const gitInfo = await inspectLocalGitForHandover(entry.root, shellEnv);
    if (!gitInfo.ok) {
      return { ok: false, message: gitInfo.error ?? 'Git remote check failed.' };
    }

    if (opts.pushCommits && gitInfo.unpushedCount > 0) {
      emitMoveProgress({
        phase: 'push',
        label: `Pushing ${gitInfo.unpushedCount} commit${gitInfo.unpushedCount === 1 ? '' : 's'} to GitHub…`,
        detail: gitInfo.branch ?? undefined,
        percent: 3,
      });
      const pushed = await pushLocalBranchForHandover(entry.root, gitInfo.branch, gitInfo.hasUpstream, shellEnv, ac.signal);
      if (!pushed.ok) {
        return { ok: false, canceled: ac.signal.aborted, message: ac.signal.aborted ? 'Canceled.' : `git push failed: ${pushed.error}` };
      }
    }

    if (ac.signal.aborted) {
      return { ok: false, canceled: true, message: 'Canceled.' };
    }

    writeDesktopServerProfile(relayHome(), { url: cleanUrl });
    emitMoveProgress({ phase: 'auth', label: 'Checking Relay Server sign-in…', detail: cleanUrl, percent: 6 });
    const signedIn = await ensureRemoteServerSession(cleanUrl);
    if (!signedIn || ac.signal.aborted) {
      return { ok: false, canceled: true, message: 'Server sign-in was canceled.' };
    }

    const remoteSession = session.fromPartition('persist:relay-remote');
    const fetchFn = (u: string, init?: RequestInit) => remoteSession.fetch(u, init);
    const stopLocal = async () => {
      engines.delete(entry.id);
      recountNeeds();
      if (one.child.pid !== undefined) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            try {
              one.child.kill();
            } catch {
              // already gone
            }
            resolve();
          }, 10_000);
          one.child.once('exit', () => (clearTimeout(timer), resolve()));
          if (!sendToEngine(one, { type: 'quit' })) {
            clearTimeout(timer);
            resolve();
          }
        });
      }
      coordinator.forgetEngine(one);
    };
    const restartLocal = () => {
      if (!engines.has(entry.id)) {
        startEngine(entry);
      }
      tellProjects();
      reloadWindows();
    };

    const uploaded = await executeAtomicHandover({
      entry,
      projectHomeDir: projectHome(entry.id),
      serverUrl: cleanUrl,
      includeEnvFiles: Boolean(opts.includeEnvFiles),
      includeBlobs: opts.includeBlobs !== false,
      stopLocalEngine: stopLocal,
      restartLocalEngine: restartLocal,
      fetchFn,
      signal: ac.signal,
      onProgress: emitMoveProgress,
    });

    if (!uploaded.ok) {
      return {
        ok: false,
        canceled: uploaded.canceled,
        message: uploaded.canceled ? 'Move canceled. Your local project was restarted.' : uploaded.error,
      };
    }

    const remoteProjectUrl = `${cleanUrl}${uploaded.url}`;
    if (opts.removeLocalAfter) {
      removeProject(entry.id);
      rememberRemoved(entry);
      told = { at: Date.now(), text: `${entry.name} was moved to ${cleanUrl}. Its folder on this Mac was kept.` };
      const left = listProjects().filter((candidate) => engines.has(candidate.id));
      if (!left.length) {
        place = { shown: 'all', project: null };
        saveWindowPlace(place);
        startEngine(null);
      } else {
        place = windowPlace(left);
        saveWindowPlace(place);
      }
      showTitle();
      tellProjects();
      return { ok: true, removedLocal: true, serverProjectUrl: remoteProjectUrl, message: `${entry.name} is now live on ${cleanUrl}.` };
    }

    restartLocal();
    return { ok: true, removedLocal: false, serverProjectUrl: remoteProjectUrl, message: `${entry.name} was copied to ${cleanUrl}.` };
  } finally {
    movingProject = false;
    activeMoveAbort = null;
  }
}

function switchToLocalMode(): void {
  writeDesktopServerProfile(relayHome(), { mode: 'local' });
  app.relaunch();
  quitNow();
}

/**
 * The menu-bar icon: Relay's circle mark, with how many things need the owner. A click opens its menu and nothing
 * else: Relay comes to the front only from "Open Relay" (the owner, 2026-11-26).
 */
function makeTray(): void {
  // (a template image, black on clear: macOS colours it for a light or dark menu bar; the @2x beside it is used on Retina)
  const image = nativeImage.createFromPath(path.join(root, 'resources', 'app', 'trayTemplate.png'));
  image.setTemplateImage(true);
  tray = new Tray(image);
  tray.setToolTip('Relay');
  makeTrayMenu();
  showNeeds(needsCount);
}

/**
 * The app's own menu, in place of Electron's: it has no Reload or Force Reload (⌘R, ⇧⌘R), which threw the window
 * away mid-task (the owner, 2026-11-27). Relay reloads its window itself when it must. Edit keeps copy and paste
 * working in its fields; the developer tools are there only when not installed.
 */
function makeAppMenu(): void {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: 'appMenu' },
      {
        label: 'File',
        submenu: [
          ...(desktopProfile.mode === 'remote'
            ? [{ label: 'New Window', accelerator: 'CmdOrCtrl+N', click: () => void openRemoteWindow('/all') }]
            : []),
          { label: desktopProfile.mode === 'remote' ? 'Change Remote Server…' : 'Connect to Remote Server…', click: () => void promptConnectRemote() },
          ...(desktopProfile.mode === 'remote'
            ? [{ label: 'Switch to Local Mac Mode', click: () => switchToLocalMode() }]
            : []),
        ],
      },
      { role: 'editMenu' },
      {
        label: 'View',
        submenu: [
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
          ...(app.isPackaged ? [] : [{ type: 'separator' as const }, { role: 'toggleDevTools' as const }]),
        ],
      },
      { role: 'windowMenu' },
    ]),
  );
}

/** The macOS Menu Bar Companion: live mode, per-project status rows, multi-window, and mode switching. */
function makeTrayMenu(): void {
  const projects: TrayProjectSummary[] =
    desktopProfile.mode === 'remote'
      ? remoteProjects
      : listProjects()
          .filter((entry) => engines.has(entry.id))
          .map((entry) => {
            const one = engines.get(entry.id) as Engine;
            return { id: entry.id, name: entry.name, root: entry.root, up: one.up, needs: one.needs, working: one.working, problem: one.problem };
          });
  const template = buildTrayCompanionMenu({
    profile: desktopProfile,
    projects,
    hasUpdater: Boolean(updater),
    waitingToQuit: quitWaiter.waiting,
    onOpenRelay: () => void showWindow(),
    onNewRemoteWindow: desktopProfile.mode === 'remote' ? () => void openRemoteWindow('/all') : undefined,
    onSelectProject: (row) => {
      if (desktopProfile.mode === 'remote') {
        const win = showWindow();
        void win.loadURL(`${desktopProfile.url}/p/${encodeURIComponent(row.id)}`);
      } else {
        switchTo(row.id);
      }
    },
    onOpenRemoteSsh: desktopProfile.sshHost
      ? (row) => {
          const uri = buildRemoteSshUri(desktopProfile.sshHost, row.root);
          if (uri) {
            void shell.openExternal(uri);
          }
        }
      : undefined,
    onSwitchToRemote: () => void promptConnectRemote(),
    onSwitchToLocal: () => switchToLocalMode(),
    onCheckUpdates: () => void updater?.checkIfDue('asked'),
    onCancelQuit: () => stopWaitingToQuit(),
    onQuit: () => app.quit(),
  });
  tray?.setContextMenu(Menu.buildFromTemplate(template));
}

/**
 * The engine could not start (another Relay has the project, it failed, or it keeps stopping): the owner is told
 * why, where the log is, and what each choice does.
 */
async function engineCouldNotStart(why: string): Promise<void> {
  // (a screenshot run never asks: it says why where it was started, and ends, so it never sits on the owner's screen)
  if (process.env.RELAY_APP_SHOT) {
    console.error(`Relay engine could not start: ${why}`);
    return quitNow();
  }
  if (stuckAsked) {
    return;
  }
  stuckAsked = true;
  const window = showWindow();
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    message: focused()?.entry ? `Relay could not start ${focused()?.entry?.name}` : "Relay's engine could not start",
    detail: `${why}\n\nIts log is in ${path.join(relayHome(), 'projects', focused()?.entry?.id ?? '')} (relay.log). Start it again tries once more; Quit Relay closes the app.`,
    buttons: ['Start it again', 'Quit Relay'],
    defaultId: 0,
    cancelId: 1,
  });
  stuckAsked = false;
  if (response === 1) {
    return quitNow();
  }
  const old = focused();
  if (!old) {
    return;
  }
  old.restarts = [];
  engines.delete(old.entry?.id ?? '');
  recountNeeds();
  await stopEngine(old);
  startEngine(old.entry);
  void window.loadFile(writePage());
}

/** A notification for one thing that needs the owner; clicking it opens Relay on that thing. */
function notify(notice: { title: string; body: string; key?: string; open: { kind: string; sessionId?: string; specPath?: string } }, from: Engine): void {
  if (!Notification.isSupported() || typeof notice.title !== 'string' || typeof notice.body !== 'string') {
    return;
  }
  const shown = new Notification({ title: notice.title, body: notice.body, ...(engines.size > 1 && from.entry ? { subtitle: from.entry.name } : {}) });
  // (kept until it is clicked or closed: a notification nothing holds on to stops answering clicks)
  shownNotices.set(shown, { from, key: notice.key });
  shown.on('close', () => shownNotices.delete(shown));
  shown.on('click', () => {
    shownNotices.delete(shown);
    const open = notice.open;
    // (about a project the window is not showing: it switches to it, on that thing)
    if (from.entry && place.shown !== from.entry.id) {
      return switchTo(from.entry.id, open.kind === 'chat' && open.sessionId ? `chat/${open.sessionId}` : open.kind === 'slice' && open.specPath ? `slice/overview/${open.specPath}` : undefined);
    }
    const window = showWindow();
    const message = open.kind === 'chat' && open.sessionId ? { type: 'show', sessionId: open.sessionId } : open.kind === 'slice' && open.specPath ? { type: 'showSlice', specPath: open.specPath } : undefined;
    if (message) {
      window.webContents.send('relay-inject', message);
    }
  });
  shown.show();
}

// ---- Quitting: never cutting an agent off mid-step unless asked to (A.10) ----

let quitting = false;
/** The quit question is open, or Relay waits for agents to finish their step before quitting. */
let asking = false;
let nextBusy = 1;
const busyAnswers = new Map<number, (agents: string[] | null) => void>();
/** Notifications still on screen: the engine each came from, and the need it is about. */
const shownNotices = new Map<Notification, { from: Engine; key?: string }>();

/** Takes notifications off the screen and out of Notification Centre. */
function withdrawNotices(which: (notice: { from: Engine; key?: string }) => boolean): void {
  for (const [shown, notice] of shownNotices) {
    if (which(notice)) {
      shownNotices.delete(shown);
      shown.close();
    }
  }
}

/**
 * The Dock and menu-bar count, worked out again whenever an engine says its count or the set of engines changes (one
 * taken out, stopped, or up): only engines that are up count. A project taken out takes its notifications with it.
 */
function recountNeeds(): void {
  workingCount = [...engines.values()].reduce((sum, one) => sum + (one.up ? one.working : 0), 0);
  showNeeds(liveNeeds(engines.values()));
  withdrawNotices((notice) => ![...engines.values()].includes(notice.from));
}

/**
 * Who is mid-step in every project, asked of each engine (src/app/main/quitWait.ts): a live agent process with a reply
 * running. An engine that does not answer in BUSY_ANSWER_MS has nobody it can say, and is logged; one that is not up
 * has nobody mid-step.
 */
function busyNow(): Promise<MidStep[]> {
  const asked = [...engines.values()].map((one) => {
    const project = one.entry ? path.basename(one.entry.root) : 'Relay';
    return new Promise<EngineAnswer>((resolve) => {
      if (!one.up || one.child.pid === undefined) {
        return resolve({ project, steps: [] });
      }
      const id = nextBusy++;
      busyAnswers.set(id, (agents) => resolve({ project, steps: agents === null ? null : agents.map((agent) => ({ agent, project })) }));
      if (!sendToEngine(one, { type: 'busy?', id })) {
        busyAnswers.delete(id);
        return resolve({ project, steps: [] });
      }
      setTimeout(() => (busyAnswers.delete(id), resolve({ project, steps: null })), BUSY_ANSWER_MS);
    });
  });
  return Promise.all(asked).then((answers) => {
    const { steps, silent } = midStepOf(answers);
    if (silent.length) {
      logUpdate('quit.engine_silent', { projects: silent });
    }
    return steps;
  });
}

/** Quits for good: every engine stops its work as it stands (agents frozen, carried on at the next start), then the app. */
function quitNow(): void {
  if (quitting) {
    return;
  }
  quitting = true;
  const live = [...engines.values()].filter((one) => one.child.pid !== undefined);
  if (!live.length) {
    return app.exit(0);
  }
  let exited = false;
  const done = () => {
    if (exited) {
      return;
    }
    exited = true;
    app.exit(0);
  };
  let left = live.length;
  for (const one of live) {
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        if (--left <= 0) {
          done();
        }
      }
    };
    one.child.once('exit', finish);
    try {
      one.child.postMessage({ type: 'quit' });
    } catch {
      finish();
    }
  }
  // (an engine that does not stop in ten seconds is killed and not waited for)
  setTimeout(() => {
    for (const one of live) {
      if (one.child.pid !== undefined) {
        try {
          one.child.kill();
        } catch {
          // (already gone)
        }
      }
    }
    done();
  }, 10_000);
}

/**
 * Waiting to quit (src/app/main/quitWait.ts): until nobody is mid-step, QUIT_CEILING_MS passes (then it quits anyway:
 * agents freeze where they are and carry on at the next start), or the owner presses "Update now". While it waits,
 * the update control says who it waits for (`waitingSaid`).
 */
const quitWaiter = new QuitWaiter({ busy: busyNow, quit: quitNow, tell: tellUpdate, log: logUpdate, now: Date.now, later: (run, ms) => void setTimeout(run, ms) });

/** Quit when no agent is mid-step (`quitWaiter`). */
function quitWhenIdle(): void {
  if (quitWaiter.waiting) {
    return;
  }
  quitWaiter.start();
  tray?.setTitle(' waiting to quit');
  makeTrayMenu();
}

/** The owner changed their mind while Relay waited to quit. */
function stopWaitingToQuit(): void {
  // (and an update waiting for the quit is called off: its swap script stopped, its lock let go)
  updater?.disarm();
  quitWaiter.cancel();
  showNeeds(needsCount);
  makeTrayMenu();
}

/** Quitting asks first when agents are mid-step: wait for them, quit now (they carry on next start), or don't quit. */
async function askToQuit(): Promise<void> {
  // (asked once: a second Cmd-Q while the question is open, or while Relay waits, does not ask again)
  if (asking || quitWaiter.waiting) {
    return;
  }
  asking = true;
  try {
    await askToQuitOnce();
  } finally {
    asking = false;
  }
}
async function askToQuitOnce(): Promise<void> {
  const busy = (await busyNow()).length;
  if (busy === 0) {
    return quitNow();
  }
  const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find((one) => one.isVisible());
  const options: Electron.MessageBoxOptions = {
    type: 'question',
    message: busy === 1 ? 'An agent is finishing a step' : `${busy} agents are finishing a step`,
    detail: "Quit when they're done waits for the step under way, then quits. Quit now stops them where they are; they carry on when Relay next starts.",
    buttons: ["Quit when they're done", 'Quit now', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
  };
  const { response } = await (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options));
  if (response === 0) {
    quitWhenIdle();
  } else if (response === 1) {
    quitNow();
  }
}

function openWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 420,
    title: 'Relay',
    backgroundColor: BACKGROUND[theme] ?? '#181818',
    // (the window's own bar is drawn by the page: 34px, with the window buttons inside it)
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 12, y: 11 },
    webPreferences: { preload: path.join(__dirname, 'app-preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  const pageUrl = pathToFileURL(path.resolve(pageFilePath())).href;
  // Never allow the renderer to spawn new Electron windows or navigate away from Relay's own page
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (url !== pageUrl) {
      event.preventDefault();
    }
  });
  // A direct line between this window and the engine, made each time the page loads (it loads again after the engine restarts)
  window.webContents.on('did-finish-load', () => {
    const one = focused();
    if (one && one.child.pid !== undefined) {
      const { port1, port2 } = new MessageChannelMain();
      try {
        one.child.postMessage({ type: 'port' }, [port1]);
        window.webContents.postMessage('relay-port', null, [port2]);
      } catch {
        port1.close();
        port2.close();
      }
    }
    window.webContents.send('relay-title', title);
    window.webContents.send('relay-projects', projectsNow());
    window.webContents.send('relay-update', updateShown());
    // (the page file was written with the theme of its moment: a reload is told the theme as it is now)
    window.webContents.send('relay-theme', theme);
  });
  // A right click: the Mac's own menu for text, which Electron leaves out (nothing happened). Spelling fixes first,
  // then Cut, Copy and Paste where they apply; nothing on a part of the page with no text to act on
  window.webContents.on('context-menu', (_event, at) => {
    const items: Electron.MenuItemConstructorOptions[] = [
      ...at.dictionarySuggestions.slice(0, 5).map((word) => ({ label: word, click: () => window.webContents.replaceMisspelling(word) })),
      ...(at.misspelledWord ? [{ label: 'Learn Spelling', click: () => window.webContents.session.addWordToSpellCheckerDictionary(at.misspelledWord) }, { type: 'separator' as const }] : []),
      ...(at.isEditable ? [{ role: 'cut' as const, enabled: at.editFlags.canCut }, { role: 'copy' as const, enabled: at.editFlags.canCopy }, { role: 'paste' as const, enabled: at.editFlags.canPaste }, { type: 'separator' as const }, { role: 'selectAll' as const }] : at.selectionText.trim() ? [{ role: 'copy' as const }] : []),
      ...(at.linkURL && /^https?:/.test(at.linkURL) ? [{ label: 'Copy Link', click: () => clipboard.writeText(at.linkURL) }] : []),
    ];
    if (items.length) {
      Menu.buildFromTemplate(items).popup({ window });
    }
  });
  // If the page crashes or is killed, it is loaded again (A.10): the engines never notice, and agents keep working.
  // One that keeps crashing is left as it is after three in a minute, rather than loaded over and over
  let crashes: number[] = [];
  window.webContents.on('render-process-gone', (_event, details) => {
    if (quitting || details.reason === 'clean-exit') {
      return;
    }
    crashes = [...crashes.filter((at) => Date.now() - at < 60_000), Date.now()];
    console.error(`Relay window stopped (${details.reason}); ${crashes.length > 3 ? 'it keeps stopping, so it is not loaded again' : 'loading it again'}`);
    if (crashes.length <= 3 && !window.isDestroyed()) {
      void window.loadFile(writePage());
    }
  });
  // (shown, hidden, put in the Dock or brought back: the engines are told whether anyone is looking)
  for (const change of ['show', 'hide', 'minimize', 'restore'] as const) {
    window.on(change as 'show', () => {
      tellAttended();
      tellShown();
    });
  }
  // Closing the window hides it: Relay keeps running in the menu bar, and agents keep working (A.10)
  window.on('close', (event) => {
    if (!quitting && !process.env.RELAY_APP_SHOT) {
      event.preventDefault();
      window.hide();
    }
  });
  void window.loadFile(writePage());
  // (a screenshot for checking the window without a person looking: RELAY_APP_SHOT=<file.png>)
  // (with RELAY_NO_PROBE=1 beside it, the engines start no AI tool by themselves: nothing reads what a tool offers or
  // its usage, asks an agent aside, keeps knowledge up to date or times the full test run until the owner sends a
  // message. A throwaway copy started for a screenshot then starts no AI tool, so macOS does not ask the owner for
  // file and network permissions on behalf of a development build. It is passed to every engine: startEngine.)
  const shot = process.env.RELAY_APP_SHOT;
  if (shot) {
    // (and what the page logs, for seeing why something did not show)
    window.webContents.on('console-message', (event) => console.log(`[window] ${event.level}: ${event.message}`));
    // (and RELAY_APP_SHOT_SWITCH=<project id|all>: the window switches there first, to check switching itself)
    const switching = process.env.RELAY_APP_SHOT_SWITCH;
    if (switching) {
      setTimeout(() => switchTo(switching), 3000);
    }
    window.webContents.once('did-finish-load', () => {
      // (and RELAY_APP_SHOT_JS=<script>: run in the page first, to open what is checked, a menu or a panel)
      const first = process.env.RELAY_APP_SHOT_JS;
      setTimeout(() => {
        void (first ? window.webContents.executeJavaScript(first).catch(() => undefined).then(() => (window.webContents.invalidate(), new Promise((done) => setTimeout(done, 2000)))) : Promise.resolve())
          .then(() => window.webContents.capturePage())
          .then((image) => {
            fs.writeFileSync(shot, image.toPNG());
            app.quit();
          });
      }, Number(process.env.RELAY_APP_SHOT_WAIT ?? 4000));
    });
  }
  return window;
}

// Its name everywhere, also in development, where Electron would call it "Electron" in the app menu (About, Hide,
// Quit) because it runs from dist/ and not from Relay's package (the owner, 2026-11-27). Set first: the one-at-a-time
// lock and the app's own folder go by it.
app.setName('Relay');
// Its version, Relay's own: in development Electron would give its own (45.3.0)
app.setAboutPanelOptions({ applicationName: 'Relay', applicationVersion: version, version });

// (a screenshot run has its own app folder: it never meets, or stops, a Relay the owner has open)
if (process.env.RELAY_APP_SHOT) {
  app.setPath('userData', path.join(app.getPath('temp'), `relay-shot-${process.pid}`));
}
// Relay never asks for the macOS keychain: Chromium is given a stand-in one (`keepOffKeychain`), before the app is ready
keepOffKeychain(app);
// One Relay at a time: opened again, the one running comes forward
if (!app.requestSingleInstanceLock()) {
  app.exit(0);
}
app.on('second-instance', () => (needsProject ? void chooseProject() : void showWindow()));

app.whenReady().then(async () => {
  theme = startingTheme();
  desktopProfile =
    process.env.RELAY_APP_SHOT || process.env.RELAY_APP_PROJECT
      ? { mode: 'local', url: '', sshHost: '' }
      : readDesktopServerProfile(relayHome());
  makeAppMenu();

  if (desktopProfile.mode === 'remote' && desktopProfile.url) {
    ipcMain.on('relay-remote-status', (_event, payload: { totalNeeds?: number; working?: number; projects?: TrayProjectSummary[] }) => {
      if (Array.isArray(payload?.projects)) {
        remoteProjects = payload.projects;
      }
      workingCount = typeof payload?.working === 'number' ? payload.working : 0;
      showNeeds(typeof payload?.totalNeeds === 'number' ? payload.totalNeeds : 0);
      makeTrayMenu();
    });
    ipcMain.on('relay-remote-notify', (_event, payload: { title?: string; body?: string; url?: string }) => {
      if (!Notification.isSupported() || typeof payload?.title !== 'string') {
        return;
      }
      const n = new Notification({ title: payload.title, body: String(payload.body ?? '') });
      n.on('click', () => {
        const win = showWindow();
        if (typeof payload.url === 'string' && payload.url.startsWith('/') && !payload.url.startsWith('//')) {
          void win.loadURL(`${desktopProfile.url}${payload.url}`);
        }
      });
      n.show();
    });
    ipcMain.on('relay-remote-new-window', (_event, rel: unknown) => {
      openRemoteWindow(typeof rel === 'string' ? rel : '/all');
    });
    ipcMain.on('relay-remote-open-ssh', (_event, folder: unknown) => {
      if (typeof folder === 'string' && desktopProfile.sshHost) {
        const uri = buildRemoteSshUri(desktopProfile.sshHost, folder);
        if (uri) {
          void shell.openExternal(uri);
        }
      }
    });
    openRemoteWindow('/all');
    makeTray();
    checkForUpdates();
    return;
  }

  // (only files inside Relay's allowlisted roots, canonicalized via realpath; `.js`/`.mjs` only from `dist/app`)
  protocol.handle('relay-file', async (request) => {
    const cors = relayFileCorsDecision(request.headers.get('origin'));
    if (!cors.allow) {
      return new Response('Forbidden', { status: 403 });
    }
    const resolved = resolveRelayFile(request.url, { appRoot: root, relayHome: relayHome(), projects: listProjects() });
    if (!resolved.ok) {
      return new Response(resolved.status === 400 ? 'Bad request' : resolved.status === 403 ? 'Forbidden' : 'Not found', { status: resolved.status });
    }
    const found = await net.fetch(pathToFileURL(resolved.file).href);
    const headers = new Headers(found.headers);
    headers.delete('access-control-allow-origin');
    if (cors.origin) {
      headers.set('Access-Control-Allow-Origin', cors.origin);
      headers.set('Vary', 'Origin');
    }
    headers.set('X-Content-Type-Options', 'nosniff');
    if (resolved.isScript) {
      headers.set('Content-Type', 'text/javascript');
    }
    return new Response(found.body, { status: found.status, headers });
  });
  makeAppMenu();
  await readShellEnv();
  // Every project's engine starts, so agents work on every project at once; the window opens where it was left
  // (in development, RELAY_APP_PROJECT names the project to show, and RELAY_APP_OPEN=all shows every project)
  const named = process.env.RELAY_APP_PROJECT ? addProject(process.env.RELAY_APP_PROJECT) : undefined;
  const projects = listProjects();
  place = windowPlace(projects);
  if (named) {
    place = { shown: named.id, project: named.id };
  }
  if (process.env.RELAY_APP_OPEN === 'all' && projects.length > 1) {
    place = { ...place, shown: 'all' };
  }
  if (!projects.length) {
    startEngine(null);
  }
  for (const entry of projects) {
    startEngine(entry);
  }
  ipcMain.on('relay-switch', (_event, to: unknown, open: unknown) => typeof to === 'string' && switchTo(to, typeof open === 'string' ? open : undefined));
  ipcMain.on('relay-add-project', () => void chooseProject());
  ipcMain.handle('relay-move-preflight', (_event, id: unknown) =>
    typeof id === 'string' ? preflightMoveToServer(id) : { ok: false, error: 'Missing project id.' },
  );
  ipcMain.handle('relay-move-start', (_event, id: unknown, opts: unknown) =>
    typeof id === 'string' && opts && typeof opts === 'object'
      ? startMoveProjectToServer(id, opts as MoveStartOptions)
      : { ok: false, message: 'Invalid move options.' },
  );
  ipcMain.on('relay-move-cancel', () => {
    activeMoveAbort?.abort();
  });
  ipcMain.on('relay-move-finish-reload', () => {
    reloadWindows();
  });
  ipcMain.on('relay-move-open-url', (_event, target: unknown) => {
    if (typeof target === 'string' && /^https?:\/\//.test(target)) {
      void shell.openExternal(target);
    }
  });
  // "Add it again", for a project removed with its data kept: the same folder, so its data is found again
  ipcMain.on('relay-add-again', (_event, root: unknown) => typeof root === 'string' && removedProjects().some((entry) => entry.root === root) && void addFolder(root));
  // (Home across every project: a line of its own to each project's engine)
  ipcMain.on('relay-project-port', (event, id: unknown) => {
    const one = typeof id === 'string' ? engines.get(id) : undefined;
    if (!one || one.child.pid === undefined) {
      return;
    }
    const { port1, port2 } = new MessageChannelMain();
    try {
      one.child.postMessage({ type: 'port' }, [port1]);
      event.sender.postMessage('relay-project-port', id, [port2]);
    } catch {
      port1.close();
      port2.close();
    }
  });
  openWindow();
  if (!process.env.RELAY_APP_SHOT) {
    makeTray();
    watchForUpdates();
    checkForUpdates();
  }
});

// ---- Updates from GitHub (docs/plans/relay-app.md, "Updates from GitHub") ----

/** Relay updating itself: only the installed app, never one run from source (the dev window). */
let updater: Updater | undefined;
/** While Relay waits to quit: who it waits for, as the update control says it (`waitingSaid`). */
let waiting: string | undefined;

/** What the window's update control shows: the update ready, and, while Relay waits to quit for it, who it waits for. */
function updateShown(): (NonNullable<UpdateState> & { waiting?: string }) | null {
  const ready = updater?.state() ?? null;
  // (a wait for `npm run app:install`'s control file has no update downloaded here: it is said all the same)
  return ready ? { ...ready, ...(waiting ? { waiting } : {}) } : waiting ? { version: '', waiting } : null;
}

/** Tells every window what the update control shows now. */
function tellUpdate(said: string | undefined): void {
  waiting = said;
  BrowserWindow.getAllWindows().forEach((window) => window.webContents.send('relay-update', updateShown()));
}

/** The update's own log (`~/.relay/updates/update.log`): every look, and every quit for one, can be explained from it. */
function logUpdate(event: string, facts?: Record<string, unknown>): void {
  const line = `${new Date().toISOString()} ${event}${facts ? ` ${JSON.stringify(facts)}` : ''}`;
  console.log(`[update] ${line}`);
  try {
    fs.mkdirSync(path.join(relayHome(), 'updates'), { recursive: true });
    fs.appendFileSync(path.join(relayHome(), 'updates', 'update.log'), `${line}\n`);
  } catch {
    // (a log that cannot be written is not a reason to stop)
  }
}

function checkForUpdates(): void {
  if (!app.isPackaged) {
    return;
  }
  updater = new Updater({
    version: app.getVersion(),
    folder: path.join(relayHome(), 'updates'),
    swapScript: path.join(root, 'resources', 'app', 'swap-app.sh'),
    // (the owner's choice: the gh command's own sign-in reads the private repository's releases)
    // (with the owner's shell PATH: opened from the Dock, Relay's own PATH has no /opt/homebrew/bin, so gh was never
    // found, no check ever reached GitHub, and "Update to" never appeared)
    token: () => new Promise((resolve) => execFile('gh', ['auth', 'token'], { timeout: 10_000, env: { ...process.env, ...shellEnv } }, (error, out) => resolve(error ? undefined : String(out).trim() || undefined))),
    fetch: (input, init) => net.fetch(String(input), init as RequestInit),
    tell: () => tellUpdate(waiting),
    log: logUpdate,
  });
  // (the menu-bar menu gains "Check for updates" now that there is an updater to ask)
  makeTrayMenu();
  // (fast, without the owner asking: soon after start, every few minutes, and whenever the window comes to the front)
  setTimeout(() => void updater?.checkIfDue('start'), UPDATE_SCHEDULE.firstMs).unref();
  setInterval(() => void updater?.checkIfDue('timer'), UPDATE_SCHEDULE.everyMs).unref();
  if (UPDATE_SCHEDULE.onFocus) {
    app.on('browser-window-focus', () => void updater?.checkIfDue('focus'));
  }
}

// (the owner pressed "Update to x.y.z": Relay waits for agents to finish their step, quits, and is replaced)
// ("Update now" while Relay waits: it quits at once, as any quit does)
ipcMain.on('relay-update-now', () => void quitWaiter.now());
ipcMain.on('relay-install-update', () => {
  const bundle = path.resolve(app.getPath('exe'), '..', '..', '..');
  // (refused because another install is under way: said, never a button that does nothing)
  updater?.install(bundle, process.pid, quitWhenIdle, (said) => void dialog.showMessageBox({ type: 'info', message: 'Relay cannot update right now', detail: said, buttons: ['OK'] }));
});

// (the Dock icon clicked, or Relay opened again while running: the window comes back)
app.on('activate', () => (needsProject ? void chooseProject() : void showWindow()));
// (with its window hidden Relay keeps running; only Quit ends it)
app.on('window-all-closed', () => undefined);
app.on('before-quit', (event) => {
  if (quitting) {
    return;
  }
  event.preventDefault();
  // (a screenshot run quits at once)
  if (process.env.RELAY_APP_SHOT) {
    return quitNow();
  }
  void askToQuit();
});
