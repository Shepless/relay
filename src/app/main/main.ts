import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, net, Notification, shell, Tray } from 'electron';
import { keepOffKeychain } from './keychain';
import { UPDATE_SCHEDULE, Updater } from './updater';
import { captureShellEnvAsync, fallbackShellEnv, readCachedShellEnv, writeCachedShellEnv } from './shellEnv';
import {
  buildRemoteSshUri,
  DEFAULT_REMOTE_SERVER_URL,
  normalizeRemoteServerUrl,
  readDesktopServerProfile,
  writeDesktopServerProfile,
  type DesktopServerProfile,
} from './remoteMode';
import { buildTrayCompanionMenu, formatTrayTitle, type TrayProjectSummary } from './trayCompanion';
import { discoverRelayServers } from '../../server/mdns';

/**
 * Relay's thin macOS Electron client: opens native windows pointing at the remote Relay Server
 * (defaulting to `https://relay.shepless.uk` with a persistent Cloudflare Access session), and
 * bridges safe macOS capabilities (Dock badge, Menu Bar Companion, native notifications, multi-window,
 * Remote-SSH launch, and signed GitHub self-updates).
 */

const root = path.resolve(__dirname, '..');
/** Relay's own version (from its package.json), not Electron's. */
const version = (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string }).version;

const relayHome = () => process.env.RELAY_HOME ?? path.join(app.getPath('home'), '.relay');

let shellEnv: Record<string, string> = {};
async function readShellEnv(): Promise<void> {
  if (!app.isPackaged) {
    return;
  }
  const userShell = process.env.SHELL || '/bin/zsh';
  const cachePath = path.join(relayHome(), 'shell-env.json');
  const refresh = () =>
    captureShellEnvAsync(userShell, 5000).then((fresh) => {
      if (fresh) {
        shellEnv = fresh;
        writeCachedShellEnv(cachePath, userShell, fresh);
      }
      return fresh;
    });
  const cached = readCachedShellEnv(cachePath, userShell);
  if (cached) {
    shellEnv = cached;
    void refresh();
    return;
  }
  const captured = await refresh();
  if (!captured) {
    shellEnv = fallbackShellEnv();
  }
}

let tray: Tray | undefined;
let updater: Updater | undefined;
let quitting = false;
let needsCount = 0;
let workingCount = 0;
let remoteProfile: DesktopServerProfile = { url: DEFAULT_REMOTE_SERVER_URL, sshHost: '' };
let remoteProjects: TrayProjectSummary[] = [];

/** Opens a native Electron window connected to the configured Remote Relay Server (persistent Cloudflare Access session). */
function openRemoteWindow(relativePath = '/all'): BrowserWindow {
  const targetOrigin = remoteProfile.url;
  const cleanPath = relativePath.startsWith('/') && !relativePath.startsWith('//') ? relativePath : '/all';
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 420,
    title: 'Relay',
    backgroundColor: '#181818',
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
      const allowedOrigin = new URL(remoteProfile.url).origin;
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
  win.webContents.on('context-menu', (_event, at) => {
    const items: Electron.MenuItemConstructorOptions[] = [
      ...at.dictionarySuggestions.slice(0, 5).map((word) => ({ label: word, click: () => win.webContents.replaceMisspelling(word) })),
      ...(at.misspelledWord ? [{ label: 'Learn Spelling', click: () => win.webContents.session.addWordToSpellCheckerDictionary(at.misspelledWord) }, { type: 'separator' as const }] : []),
      ...(at.isEditable
        ? [
            { role: 'cut' as const, enabled: at.editFlags.canCut },
            { role: 'copy' as const, enabled: at.editFlags.canCopy },
            { role: 'paste' as const, enabled: at.editFlags.canPaste },
            { type: 'separator' as const },
            { role: 'selectAll' as const },
          ]
        : at.selectionText.trim()
          ? [{ role: 'copy' as const }]
          : []),
      ...(at.linkURL && /^https?:/.test(at.linkURL) ? [{ label: 'Copy Link', click: () => clipboard.writeText(at.linkURL) }] : []),
    ];
    if (items.length) {
      Menu.buildFromTemplate(items).popup({ window: win });
    }
  });
  win.on('close', (event) => {
    // Keep last window alive in menu bar when hidden; extra multi-windows close normally
    if (!quitting && !process.env.RELAY_APP_SHOT && BrowserWindow.getAllWindows().length <= 1) {
      event.preventDefault();
      win.hide();
    }
  });
  void win.loadURL(`${targetOrigin}${cleanPath}`);
  const shot = process.env.RELAY_APP_SHOT;
  if (shot) {
    win.webContents.on('console-message', (event) => console.log(`[window] ${event.level}: ${event.message}`));
    win.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        void win.webContents.capturePage().then((image) => {
          fs.writeFileSync(shot, image.toPNG());
          quitting = true;
          app.quit();
        });
      }, Number(process.env.RELAY_APP_SHOT_WAIT ?? 1500));
    });
  }
  return win;
}

/** Brings the main window forward, creating one if none exists. */
function showWindow(): BrowserWindow {
  const window = BrowserWindow.getAllWindows()[0] ?? openRemoteWindow();
  if (window.isMinimized()) {
    window.restore();
  }
  window.show();
  window.focus();
  return window;
}

/** Updates the menu-bar count/tooltip and macOS Dock badge from the remote server status. */
function showNeeds(count: number): void {
  needsCount = count;
  tray?.setTitle(formatTrayTitle(count, workingCount));
  const parts = [
    count ? `${count} action${count === 1 ? '' : 's'} required` : null,
    workingCount ? `${workingCount} agent${workingCount === 1 ? '' : 's'} active` : null,
  ].filter(Boolean);
  tray?.setToolTip(parts.length ? `Relay: ${parts.join(' · ')}` : 'Relay');
  app.dock?.setBadge(count ? String(count) : '');
}

/** Prompts for a Remote Relay Server URL (pre-populated with LAN Bonjour/mDNS results when found). */
async function promptChangeRemoteServer(): Promise<void> {
  const discovered = await discoverRelayServers(1200).catch(() => []);
  const suggested = remoteProfile.url || discovered[0]?.url || DEFAULT_REMOTE_SERVER_URL;
  const lanHint = discovered.length ? `Found on LAN: ${discovered.map((s) => `${s.name} (${s.url})`).join(', ')}. ` : '';
  const promptText = `${lanHint}Enter your Relay Server URL (e.g. ${DEFAULT_REMOTE_SERVER_URL}):`;
  const pickedUrl = await new Promise<string | null>((resolve) => {
    execFile(
      'osascript',
      [
        '-e',
        'on run {promptText, defaultAns}',
        '-e',
        'return text returned of (display dialog promptText default answer defaultAns with title "Change Relay Server")',
        '-e',
        'end run',
        '--',
        promptText,
        suggested,
      ],
      (err, out) => resolve(err ? null : String(out).trim() || null),
    );
  });
  if (!pickedUrl) {
    return;
  }
  const clean = normalizeRemoteServerUrl(pickedUrl);
  if (!clean) {
    await dialog.showMessageBox({ type: 'warning', message: 'Invalid Relay Server URL', detail: 'Enter an https:// or http:// server address.' });
    return;
  }
  if (clean !== remoteProfile.url) {
    remoteProjects = [];
    workingCount = 0;
    showNeeds(0);
  }
  remoteProfile = writeDesktopServerProfile(relayHome(), { url: clean });
  makeTrayMenu();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      void win.loadURL(`${remoteProfile.url}/all`);
    }
  }
}

function makeTray(): void {
  const image = nativeImage.createFromPath(path.join(root, 'resources', 'app', 'trayTemplate.png'));
  image.setTemplateImage(true);
  tray = new Tray(image);
  tray.setToolTip('Relay');
  makeTrayMenu();
  showNeeds(needsCount);
}

function makeAppMenu(): void {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: 'appMenu' },
      {
        label: 'File',
        submenu: [
          { label: 'New Window', accelerator: 'CmdOrCtrl+N', click: () => void openRemoteWindow('/all') },
          { label: 'Change Remote Server…', click: () => void promptChangeRemoteServer() },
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

function makeTrayMenu(): void {
  const readyUpdateVersion = updater?.state()?.version ?? null;
  const template = buildTrayCompanionMenu({
    profile: remoteProfile,
    projects: remoteProjects,
    hasUpdater: Boolean(updater),
    readyUpdateVersion,
    onOpenRelay: () => void showWindow(),
    onNewWindow: () => void openRemoteWindow('/all'),
    onSelectProject: (row) => {
      const win = showWindow();
      void win.loadURL(`${remoteProfile.url}/p/${encodeURIComponent(row.id)}`);
    },
    onOpenRemoteSsh: remoteProfile.sshHost
      ? (row) => {
          const uri = buildRemoteSshUri(remoteProfile.sshHost, row.root);
          if (uri) {
            void shell.openExternal(uri);
          }
        }
      : undefined,
    onChangeServer: () => void promptChangeRemoteServer(),
    onCheckUpdates: () => void updater?.checkIfDue('asked'),
    onInstallUpdate: updater
      ? () => {
          const bundle = path.resolve(app.getPath('exe'), '..', '..', '..');
          updater?.install(
            bundle,
            process.pid,
            () => {
              quitting = true;
              app.quit();
            },
            (said) => void dialog.showMessageBox({ type: 'info', message: 'Relay cannot update right now', detail: said, buttons: ['OK'] }),
          );
        }
      : undefined,
    onQuit: () => app.quit(),
  });
  tray?.setContextMenu(Menu.buildFromTemplate(template));
}

function watchForUpdates(): void {
  const dir = path.join(relayHome(), 'control');
  const file = path.join(dir, 'update');
  fs.mkdirSync(dir, { recursive: true });
  const look = () => {
    if (fs.existsSync(file)) {
      fs.rmSync(file, { force: true });
      quitting = true;
      app.quit();
    }
  };
  look();
  fs.watch(dir, () => look());
}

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
    token: () =>
      new Promise((resolve) =>
        execFile('gh', ['auth', 'token'], { timeout: 10_000, env: { ...process.env, ...shellEnv } }, (error, out) =>
          resolve(error ? undefined : String(out).trim() || undefined),
        ),
      ),
    fetch: (input, init) => net.fetch(String(input), init as RequestInit),
    tell: () => makeTrayMenu(),
    log: logUpdate,
  });
  makeTrayMenu();
  setTimeout(() => void updater?.checkIfDue('start'), UPDATE_SCHEDULE.firstMs).unref();
  setInterval(() => void updater?.checkIfDue('timer'), UPDATE_SCHEDULE.everyMs).unref();
  if (UPDATE_SCHEDULE.onFocus) {
    app.on('browser-window-focus', () => void updater?.checkIfDue('focus'));
  }
}

app.setName('Relay');
app.setAboutPanelOptions({ applicationName: 'Relay', applicationVersion: version, version });

if (process.env.RELAY_APP_SHOT) {
  app.setPath('userData', path.join(app.getPath('temp'), `relay-shot-${process.pid}`));
}
// Relay never asks for the macOS keychain: Chromium is given a stand-in one (`keepOffKeychain`), before the app is ready
keepOffKeychain(app);
if (!app.requestSingleInstanceLock()) {
  app.exit(0);
}
app.on('second-instance', () => void showWindow());

app.whenReady().then(async () => {
  remoteProfile = readDesktopServerProfile(relayHome());
  makeAppMenu();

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
        void win.loadURL(`${remoteProfile.url}${payload.url}`);
      }
    });
    n.show();
  });

  ipcMain.on('relay-remote-new-window', (_event, rel: unknown) => {
    openRemoteWindow(typeof rel === 'string' ? rel : '/all');
  });

  ipcMain.on('relay-remote-open-ssh', (_event, folder: unknown) => {
    if (typeof folder === 'string' && remoteProfile.sshHost) {
      const uri = buildRemoteSshUri(remoteProfile.sshHost, folder);
      if (uri) {
        void shell.openExternal(uri);
      }
    }
  });

  await readShellEnv();
  openRemoteWindow('/all');
  if (!process.env.RELAY_APP_SHOT) {
    makeTray();
    watchForUpdates();
    checkForUpdates();
  }
});

app.on('activate', () => void showWindow());
app.on('window-all-closed', () => undefined);
app.on('before-quit', () => {
  quitting = true;
});
