import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, clipboard, dialog, Menu, MessageChannelMain, nativeImage, net, Notification, protocol, shell, Tray, utilityProcess, type UtilityProcess } from 'electron';

/**
 * Relay's main process (docs/plans/relay-app.md, A.1): windows and what only the operating system can do. It
 * starts the engine as its own process and hands each window a direct message port to it, so no request passes
 * through here.
 *
 * Stage 1, step 1: one window showing today's screens, with VS Code's dark colours until the theme step.
 */

const root = path.resolve(__dirname, '..');
/** Relay's own version (from its package.json), not Electron's. */
const version = (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string }).version;
let engine: UtilityProcess | undefined;
/** The window's title: Relay, and the project it shows once the engine has opened it. */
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
    const chosen = (JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')) as { theme?: unknown }).theme;
    return THEMES.includes(chosen as string) ? (chosen as string) : 'original';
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
function writePage(): string {
  const media = path.join(root, 'dist', 'app');
  const icons = path.join(root, 'resources', 'codicons', 'codicon.css');
  const url = (file: string) => new URL(`file://${file}`).href;
  const boot = JSON.stringify({ route: 'cockpit', version, ...(process.env.RELAY_APP_OPEN ? { open: process.env.RELAY_APP_OPEN } : {}) }).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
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
  const file = path.join(app.getPath('userData'), 'page', 'index.html');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, html);
  return file;
}

type EngineMessage = { type?: string; state?: string; message?: string; url?: string; text?: string; path?: string; command?: string; cwd?: string; line?: number; id?: number };

/** What only the main process can do, asked for by the engine (src/app/engine/hostEnv.ts). */
function doForEngine(message: EngineMessage): void {
  if (message?.type === 'engine' && message.state === 'ready' && typeof (message as { project?: { name?: unknown } }).project?.name === 'string') {
    engineUp = true;
    needsProject = false;
    title = `Relay — ${(message as { project: { name: string } }).project.name}`;
    for (const window of BrowserWindow.getAllWindows()) {
      window.setTitle(title);
      window.webContents.send('relay-title', title);
    }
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
    showNeeds((message as { count: number }).count);
  } else if (message?.type === 'notify') {
    notify(message as unknown as { title: string; body: string; open: { kind: string; sessionId?: string; specPath?: string } });
  } else if (message?.type === 'busy' && typeof message.id === 'number') {
    busyAnswers.get(message.id)?.(Number((message as { count?: unknown }).count) || 0);
    busyAnswers.delete(message.id);
  } else if (message?.type === 'engine' && message.state === 'no_project') {
    // (no project yet: the first time Relay is opened outside development. The owner picks its folder)
    needsProject = true;
    void chooseProject();
  } else if (message?.type === 'engine' && (message.state === 'locked' || message.state === 'failed')) {
    // The engine could not start: the owner is told why, and what each button does (never a bare Retry)
    console.error('Relay engine:', message);
    void engineCouldNotStart(message.state === 'locked' ? `Another Relay (process ${String((message as { heldBy?: unknown }).heldBy ?? '?')}) has this project open. Quit that one first.` : `It stopped with: ${message.message ?? 'an unknown error'}.`);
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
      (picked) => engine?.postMessage({ type: 'mainAnswer', id, value: picked.canceled ? [] : picked.filePaths }),
      () => engine?.postMessage({ type: 'mainAnswer', id, value: [] }),
    );
  } else if (message?.type === 'terminal' && typeof message.command === 'string' && typeof message.cwd === 'string') {
    // Signing in to an AI tool: Terminal opens in the project's folder and runs the tool's own sign-in command
    const quoted = (text: string) => text.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const script = `cd '${message.cwd.replace(/'/g, "'\\''")}' && ${message.command}`;
    execFile('osascript', ['-e', `tell application "Terminal" to do script "${quoted(script)}"`, '-e', 'tell application "Terminal" to activate'], () => undefined);
  }
}

function startEngine(): UtilityProcess {
  engineUp = false;
  const child = utilityProcess.fork(path.join(__dirname, 'app-engine.js'), [], {
    serviceName: 'Relay engine',
    env: { ...process.env, ...shellEnv, ...(chosenProject ? { RELAY_APP_PROJECT: chosenProject } : {}), RELAY_APP_RESOURCES: root, RELAY_APP_VERSION: version },
    stdio: 'inherit',
  });
  child.on('message', (message: EngineMessage) => doForEngine(message));
  // If the engine dies (not on quitting), it is started again: its store recovers as on any start, and each window
  // loads again on a new line to it (A.10). Agents carry on as they do after a restart.
  child.on('exit', (code) => {
    if (child !== engine || quitting) {
      return;
    }
    console.error(`Relay engine stopped (${code}); starting it again`);
    // (one that keeps stopping is not started over and over: after three in a minute the owner is told)
    restarts = [...restarts.filter((at) => Date.now() - at < 60_000), Date.now()];
    if (restarts.length > 3) {
      void engineCouldNotStart(`It stopped ${restarts.length} times in a minute (the last time with exit code ${code}).`);
      return;
    }
    setTimeout(() => {
      engine = startEngine();
      for (const window of BrowserWindow.getAllWindows()) {
        window.webContents.reload();
      }
    }, 500);
  });
  return child;
}

// ---- What an installed app needs that a run from a terminal has (A.9) ----

/** Relay's own folder: settings, projects and the control file the release script uses. */
const relayHome = () => process.env.RELAY_HOME ?? path.join(app.getPath('home'), '.relay');

/**
 * The owner's login-shell environment. An app opened from the Dock or at log-in gets a bare PATH, without Homebrew,
 * npx or the AI tools' commands; the engine and everything it starts are given the shell's own, read once at start
 * (5 seconds at most). A run from a terminal already has it.
 */
let shellEnv: Record<string, string> = {};
function readShellEnv(): void {
  if (!app.isPackaged) {
    return;
  }
  try {
    const shell = process.env.SHELL || '/bin/zsh';
    // (interactive as well as login: nvm, and the AI tools' own installs, are usually set up in ~/.zshrc. Whatever the
    // shell's setup prints comes before the marker, and is skipped)
    const out = execFileSync(shell, ['-i', '-l', '-c', 'printf "\\n__RELAY_ENV__\\n"; env -0'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    const marker = out.lastIndexOf('__RELAY_ENV__\n');
    if (marker < 0) {
      throw new Error('no environment');
    }
    for (const line of out.slice(marker + '__RELAY_ENV__\n'.length).split('\0')) {
      const at = line.indexOf('=');
      if (at > 0 && !/^(_|SHLVL|PWD|OLDPWD|ELECTRON_RUN_AS_NODE)$/.test(line.slice(0, at))) {
        shellEnv[line.slice(0, at)] = line.slice(at + 1);
      }
    }
  } catch {
    // (without it: the bare PATH, plus Homebrew's usual places)
    shellEnv = { PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}` };
  }
}

/** The project picked the first time Relay is opened with none (several projects come with A.12). */
let chosenProject: string | undefined;
/** No project yet, and none picked: opening Relay again asks again. */
let needsProject = false;
let choosing = false;
async function chooseProject(): Promise<void> {
  if (choosing) {
    return;
  }
  choosing = true;
  const window = showWindow();
  const picked = await dialog.showOpenDialog(window, { title: 'Choose a project for Relay', buttonLabel: 'Open in Relay', message: 'Relay works on one project folder at a time for now. Pick the one to open.', properties: ['openDirectory', 'createDirectory'] });
  choosing = false;
  if (picked.canceled || !picked.filePaths[0]) {
    return;
  }
  needsProject = false;
  chosenProject = picked.filePaths[0];
  const old = engine;
  engine = startEngine();
  old?.kill();
  window.webContents.reload();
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
/** The engine has said it is up (requests are answered). */
let engineUp = false;
/** When the engine last stopped by itself, for the limit on starting it again. */
let restarts: number[] = [];
/** The "engine could not start" question is open. */
let stuckAsked = false;
let needsCount = 0;

/** The one window, shown and brought forward (made again when it was closed for good). */
function showWindow(): BrowserWindow {
  const window = BrowserWindow.getAllWindows()[0] ?? openWindow();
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
  tray?.setTitle(count ? ` ${count}` : '');
  tray?.setToolTip(count ? `Relay: ${count} action${count === 1 ? '' : 's'} required` : 'Relay');
  app.dock?.setBadge(count ? String(count) : '');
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

/** The menu-bar icon's menu: while Relay waits for agents to quit, a way to change one's mind. */
function makeTrayMenu(): void {
  tray?.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open Relay', click: () => void showWindow() },
      { type: 'separator' },
      waitingToQuit ? { label: "Don't quit: keep Relay running", click: () => stopWaitingToQuit() } : { label: 'Quit Relay', click: () => app.quit() },
    ]),
  );
}

/**
 * The engine could not start (another Relay has the project, it failed, or it keeps stopping): the owner is told
 * why, where the log is, and what each choice does.
 */
async function engineCouldNotStart(why: string): Promise<void> {
  if (stuckAsked) {
    return;
  }
  stuckAsked = true;
  const window = showWindow();
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    message: "Relay's engine could not start",
    detail: `${why}\n\nIts log is in ${path.join(relayHome(), 'projects')} (relay.log in the project's folder). Start it again tries once more; Quit Relay closes the app.`,
    buttons: ['Start it again', 'Quit Relay'],
    defaultId: 0,
    cancelId: 1,
  });
  stuckAsked = false;
  if (response === 1) {
    return quitNow();
  }
  restarts = [];
  const old = engine;
  engine = startEngine();
  old?.kill();
  window.webContents.reload();
}

/** A notification for one thing that needs the owner; clicking it opens Relay on that thing. */
function notify(notice: { title: string; body: string; open: { kind: string; sessionId?: string; specPath?: string } }): void {
  if (!Notification.isSupported() || typeof notice.title !== 'string' || typeof notice.body !== 'string') {
    return;
  }
  const shown = new Notification({ title: notice.title, body: notice.body });
  // (kept until it is clicked or closed: a notification nothing holds on to stops answering clicks)
  shownNotices.add(shown);
  shown.on('close', () => shownNotices.delete(shown));
  shown.on('click', () => {
    shownNotices.delete(shown);
    const window = showWindow();
    const open = notice.open;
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
let waitingToQuit = false;
let nextBusy = 1;
const busyAnswers = new Map<number, (count: number | null) => void>();
/** Notifications still on screen. */
const shownNotices = new Set<Notification>();

/**
 * How many agents are mid-step, asked of the engine. Null when it does not answer in three seconds (it can be busy
 * with git or the store): that is not taken for "none", so nothing is cut off because the engine was slow to say.
 * An engine that is not running, or not up yet, has nobody mid-step.
 */
function busyCount(): Promise<number | null> {
  return new Promise((resolve) => {
    if (!engine || !engineUp) {
      return resolve(0);
    }
    const id = nextBusy++;
    busyAnswers.set(id, resolve);
    engine.postMessage({ type: 'busy?', id });
    setTimeout(() => (busyAnswers.delete(id), resolve(null)), 3000);
  });
}

/** Quits for good: the engine stops its work as it stands (agents frozen, carried on at the next start), then the app. */
function quitNow(): void {
  if (quitting) {
    return;
  }
  quitting = true;
  const child = engine;
  if (!child) {
    return app.exit(0);
  }
  const done = () => app.exit(0);
  child.once('exit', done);
  child.postMessage({ type: 'quit' });
  // (an engine that does not stop in ten seconds is not waited for)
  setTimeout(done, 10_000);
}

/** Quit when no agent is mid-step: looked at every second, until they are done or the owner says not to quit. */
function quitWhenIdle(): void {
  if (waitingToQuit) {
    return;
  }
  waitingToQuit = true;
  tray?.setTitle(' waiting to quit');
  makeTrayMenu();
  const look = async () => {
    if (!waitingToQuit) {
      return;
    }
    const busy = await busyCount();
    if (!waitingToQuit) {
      return;
    }
    return busy === 0 ? quitNow() : void setTimeout(() => void look(), 1000);
  };
  void look();
}

/** The owner changed their mind while Relay waited to quit. */
function stopWaitingToQuit(): void {
  waitingToQuit = false;
  showNeeds(needsCount);
  makeTrayMenu();
}

/** Quitting asks first when agents are mid-step: wait for them, quit now (they carry on next start), or don't quit. */
async function askToQuit(): Promise<void> {
  // (asked once: a second Cmd-Q while the question is open, or while Relay waits, does not ask again)
  if (asking || waitingToQuit) {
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
  const busy = await busyCount();
  if (busy === 0) {
    return quitNow();
  }
  const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find((one) => one.isVisible());
  const options: Electron.MessageBoxOptions = {
    type: 'question',
    message: busy === null ? 'Agents may be finishing a step' : busy === 1 ? 'An agent is finishing a step' : `${busy} agents are finishing a step`,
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
  // A direct line between this window and the engine, made each time the page loads (it loads again after the engine restarts)
  window.webContents.on('did-finish-load', () => {
    const { port1, port2 } = new MessageChannelMain();
    engine?.postMessage({ type: 'port' }, [port1]);
    window.webContents.postMessage('relay-port', null, [port2]);
    window.webContents.send('relay-title', title);
    // (the page file was written with the theme of its moment: a reload is told the theme as it is now)
    window.webContents.send('relay-theme', theme);
  });
  // Closing the window hides it: Relay keeps running in the menu bar, and agents keep working (A.10)
  window.on('close', (event) => {
    if (!quitting && !process.env.RELAY_APP_SHOT) {
      event.preventDefault();
      window.hide();
    }
  });
  void window.loadFile(writePage());
  // (a screenshot for checking the window without a person looking: RELAY_APP_SHOT=<file.png>)
  const shot = process.env.RELAY_APP_SHOT;
  if (shot) {
    // (and what the page logs, for seeing why something did not show)
    window.webContents.on('console-message', (event) => console.log(`[window] ${event.level}: ${event.message}`));
    window.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        void window.webContents.capturePage().then((image) => {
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
// Its version, from Relay's package when it was built: in development Electron would give its own (45.3.0)
declare const RELAY_VERSION: string;
app.setAboutPanelOptions({ applicationName: 'Relay', applicationVersion: RELAY_VERSION, version: RELAY_VERSION });

// One Relay at a time: opened again, the one running comes forward
if (!app.requestSingleInstanceLock()) {
  app.exit(0);
}
app.on('second-instance', () => (needsProject ? void chooseProject() : void showWindow()));

app.whenReady().then(() => {
  theme = startingTheme();
  readShellEnv();
  // (only a file named by its whole path, never a folder; read as it is now)
  protocol.handle('relay-file', async (request) => {
    const file = decodeURIComponent(new URL(request.url).pathname);
    if (!path.isAbsolute(file) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      return new Response('Not found', { status: 404 });
    }
    // (the window's page is another origin: it may read what it is given here, a PDF and the PDF reader's own code)
    const found = await net.fetch(pathToFileURL(file).href);
    const headers = new Headers(found.headers);
    headers.set('Access-Control-Allow-Origin', '*');
    if (file.endsWith('.mjs') || file.endsWith('.js')) {
      headers.set('Content-Type', 'text/javascript');
    }
    return new Response(found.body, { status: found.status, headers });
  });
  makeAppMenu();
  engine = startEngine();
  openWindow();
  if (!process.env.RELAY_APP_SHOT) {
    makeTray();
    watchForUpdates();
  }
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
