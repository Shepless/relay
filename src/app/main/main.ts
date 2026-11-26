import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, clipboard, dialog, MessageChannelMain, net, protocol, shell, utilityProcess, type UtilityProcess } from 'electron';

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

// VS Code's default dark colours, which today's screens are drawn from (the same values the kit gallery uses)
const DARK = '--vscode-foreground:#cccccc;--vscode-descriptionForeground:#9d9d9d;--vscode-sideBar-background:#181818;--vscode-editor-background:#1f1f1f;--vscode-widget-border:#2b2b2b;--vscode-errorForeground:#f85149;--vscode-charts-blue:#3794ff;--vscode-charts-yellow:#cca700;--vscode-charts-green:#89d185;--vscode-input-background:#313131;--vscode-input-foreground:#cccccc;--vscode-textLink-foreground:#4daafc;--vscode-button-foreground:#ffffff;--vscode-button-background:#5b5bd6;--accent:#8f8fff;--vscode-font-family:-apple-system,"Segoe UI",system-ui,sans-serif;--vscode-editor-font-family:Menlo,monospace;color-scheme:dark;';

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
  const boot = JSON.stringify({ route: 'cockpit', version }).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const csp = [`default-src 'none'`, `img-src file: data: blob: relay-file:`, `media-src relay-file: blob:`, `connect-src relay-file:`, `worker-src blob: relay-file:`, `style-src file: 'unsafe-inline'`, `font-src file: data:`, `script-src file: relay-file:`, `frame-src http://127.0.0.1:*`].join('; ');
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${url(icons)}">
<link rel="stylesheet" href="${url(path.join(media, 'app.css'))}">
<style>:root{${DARK}}html,body{margin:0;height:100%;background:#181818;color:#cccccc;font-family:var(--vscode-font-family);font-size:13px;overflow:hidden}
#relay-titlebar{height:34px;box-sizing:border-box;-webkit-app-region:drag;display:flex;align-items:center;justify-content:center;font-size:12px;color:#9d9d9d;background:#181818;border-bottom:1px solid #2b2b2b;user-select:none}
#root{height:calc(100% - 34px)}</style>
</head>
<body>
<div id="relay-titlebar"><span id="relay-titlebar-name">Relay</span></div>
<div id="root" data-boot="${boot}"></div>
<script src="${url(path.join(media, 'app.js'))}"></script>
</body>
</html>`;
  const file = path.join(app.getPath('temp'), 'relay-app', 'index.html');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, html);
  return file;
}

type EngineMessage = { type?: string; state?: string; message?: string; url?: string; text?: string; path?: string; command?: string; cwd?: string; line?: number; id?: number };

/** What only the main process can do, asked for by the engine (src/app/engine/hostEnv.ts). */
function doForEngine(message: EngineMessage): void {
  if (message?.type === 'engine' && message.state === 'ready' && typeof (message as { project?: { name?: unknown } }).project?.name === 'string') {
    title = `Relay — ${(message as { project: { name: string } }).project.name}`;
    for (const window of BrowserWindow.getAllWindows()) {
      window.setTitle(title);
      window.webContents.send('relay-title', title);
    }
  } else if (message?.type === 'engine' && message.state !== 'ready') {
    console.error('Relay engine:', message);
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
  const child = utilityProcess.fork(path.join(__dirname, 'app-engine.js'), [], {
    serviceName: 'Relay engine',
    env: { ...process.env, RELAY_APP_RESOURCES: root, RELAY_APP_VERSION: version },
    stdio: 'inherit',
  });
  child.on('message', (message: EngineMessage) => doForEngine(message));
  return child;
}

function openWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 420,
    title: 'Relay',
    backgroundColor: '#181818',
    // (the window's own bar is drawn by the page: 34px, with the window buttons inside it)
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 12, y: 11 },
    webPreferences: { preload: path.join(__dirname, 'app-preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  // A direct line between this window and the engine
  const { port1, port2 } = new MessageChannelMain();
  engine?.postMessage({ type: 'port' }, [port1]);
  window.webContents.once('did-finish-load', () => {
    window.webContents.postMessage('relay-port', null, [port2]);
    window.webContents.send('relay-title', title);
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

app.whenReady().then(() => {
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
  engine = startEngine();
  openWindow();
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => engine?.postMessage({ type: 'quit' }));
