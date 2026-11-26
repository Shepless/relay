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

const STATE_KEY = 'relay.state';
let state: unknown = (() => {
  try {
    return JSON.parse(localStorage.getItem(STATE_KEY) ?? 'null');
  } catch {
    return null;
  }
})();

contextBridge.exposeInMainWorld('relayApp', {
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
