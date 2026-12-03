import { contextBridge, ipcRenderer } from 'electron';

/**
 * The one thing the window gets from outside (docs/plans/relay-app.md, A.9): a message port to the engine,
 * and a little remembered state. The page runs sandboxed, without Node; webview/app/bridge.ts uses this in place
 * of VS Code's acquireVsCodeApi().
 */
let port: MessagePort | undefined;
const queued: unknown[] = [];
const handlers = new Set<(data: unknown) => void>();

ipcRenderer.on('relay-port', (event) => {
  port = event.ports[0];
  port.onmessage = (message) => handlers.forEach((handler) => handler(message.data));
  for (const message of queued.splice(0)) {
    port.postMessage(message);
  }
});

// The window's title, shown in the bar the page draws at its top
ipcRenderer.on('relay-title', (_event, title: string) => {
  const name = document.getElementById('relay-titlebar-name');
  if (name) {
    name.textContent = title;
  }
  document.title = title;
});

// The theme, changed in Settings › General: every colour on the page follows it (webview/app/theme.css)
ipcRenderer.on('relay-theme', (_event, theme: string) => {
  document.documentElement.dataset.relayTheme = theme;
});

// What the main process asks the page to show (a notification was clicked): handed to the page as if the engine had sent it
ipcRenderer.on('relay-inject', (_event, message: unknown) => handlers.forEach((handler) => handler(message)));

// Every project in Relay, with how many things need the owner and how many agents are at work in each (A.12)
let projects: unknown = null;
const projectHandlers = new Set<(value: unknown) => void>();
ipcRenderer.on('relay-projects', (_event, value: unknown) => {
  projects = value;
  projectHandlers.forEach((handler) => handler(value));
});

// Home across every project: a line of its own to each project's engine, asked for by the page
const projectPorts = new Map<string, { port?: MessagePort; queued: unknown[]; handlers: Set<(data: unknown) => void> }>();
ipcRenderer.on('relay-project-port', (event, id: string) => {
  const line = projectPorts.get(id);
  const incoming = event.ports[0];
  if (!line || !incoming) {
    incoming?.close();
    return;
  }
  line.port?.close();
  line.port = incoming;
  incoming.onmessage = (message) => line.handlers.forEach((handler) => handler(message.data));
  for (const message of line.queued.splice(0)) {
    incoming.postMessage(message);
  }
});

const STATE_KEY = 'relay.state';
let state: unknown = (() => {
  try {
    return JSON.parse(localStorage.getItem(STATE_KEY) ?? 'null');
  } catch {
    return null;
  }
})();

// An update from GitHub, downloaded and checked, ready to install (null: none)
let update: unknown = null;
const updateHandlers = new Set<(value: unknown) => void>();
ipcRenderer.on('relay-update', (_event, value: unknown) => {
  update = value;
  updateHandlers.forEach((handler) => handler(value));
});

// Live Move to Server progress updates streamed from main process to MoveToServerModal
const moveProgressHandlers = new Set<(ev: unknown) => void>();
ipcRenderer.on('relay-move-progress', (_event, ev: unknown) => {
  moveProgressHandlers.forEach((handler) => handler(ev));
});

contextBridge.exposeInMainWorld('relayApp', {
  update: {
    get: () => update,
    on(handler: (value: unknown) => void) {
      updateHandlers.add(handler);
      return () => updateHandlers.delete(handler);
    },
    install() {
      ipcRenderer.send('relay-install-update');
    },
    /** While Relay waits for agents to finish their step: quit at once (they carry on after the restart). */
    now() {
      ipcRenderer.send('relay-update-now');
    },
  },
  postMessage(message: unknown) {
    if (port) {
      port.postMessage(message);
    } else {
      queued.push(message);
    }
  },
  onMessage(handler: (data: unknown) => void) {
    handlers.add(handler);
  },
  projects: {
    get: () => projects,
    on(handler: (value: unknown) => void) {
      projectHandlers.add(handler);
      return () => projectHandlers.delete(handler);
    },
    /** Shows another project, or every project ('all'); `open` names what to open there ("slice/overview/<path>"). */
    switchTo(to: string, open?: string) {
      ipcRenderer.send('relay-switch', to, open);
    },
    // ("Add it again": a project removed with its data kept, by its folder)
    addAgain(root: string) {
      ipcRenderer.send('relay-add-again', root);
    },
    add() {
      ipcRenderer.send('relay-add-project');
    },
    /** In-app Move to Server handover API (preflight, start with live progress, cancel, open URL). */
    move: {
      preflight(id: string) {
        return ipcRenderer.invoke('relay-move-preflight', id);
      },
      start(id: string, opts: unknown) {
        return ipcRenderer.invoke('relay-move-start', id, opts);
      },
      cancel() {
        ipcRenderer.send('relay-move-cancel');
      },
      onProgress(handler: (ev: unknown) => void) {
        moveProgressHandlers.add(handler);
        return () => moveProgressHandlers.delete(handler);
      },
      finishReload() {
        ipcRenderer.send('relay-move-finish-reload');
      },
      openUrl(url: string) {
        ipcRenderer.send('relay-move-open-url', url);
      },
    },
    /** A line to one project's engine, as `relayApp` is to the project shown (messages out, messages in). */
    line(id: string) {
      let line = projectPorts.get(id);
      if (!line) {
        line = { queued: [], handlers: new Set() };
        projectPorts.set(id, line);
        ipcRenderer.send('relay-project-port', id);
      }
      const mine = line;
      return {
        postMessage(message: unknown) {
          if (mine.port) {
            mine.port.postMessage(message);
          } else {
            mine.queued.push(message);
          }
        },
        onMessage(handler: (data: unknown) => void) {
          mine.handlers.add(handler);
        },
        close() {
          mine.port?.close();
          mine.port = undefined;
          mine.queued.length = 0;
          mine.handlers.clear();
          if (projectPorts.get(id) === mine) {
            projectPorts.delete(id);
          }
        },
        getState: () => null,
        setState: () => undefined,
      };
    },
  },
  getState: () => state,
  setState(next: unknown) {
    state = next;
    try {
      localStorage.setItem(STATE_KEY, JSON.stringify(next));
    } catch {
      // (remembered state is a convenience; the app works without it)
    }
  },
});
