import { contextBridge, ipcRenderer } from 'electron';

/**
 * Minimal hardened preload injected into Electron Remote Server windows (`persist:relay-remote`).
 * Bridges ONLY safe native macOS capabilities (Dock badge, Menu Bar live status, native notifications,
 * multi-window open, and VS Code Remote-SSH launch) while keeping nodeIntegration=false & contextIsolation=true.
 */
contextBridge.exposeInMainWorld('relayDesktop', {
  isElectronRemote: true,
  reportStatus(payload: { totalNeeds: number; working: number; projects: { id: string; name: string; root: string; up: boolean; needs: number | null; working: number; problem: string | null }[] }) {
    ipcRenderer.send('relay-remote-status', payload);
  },
  notify(payload: { title: string; body: string; url?: string }) {
    ipcRenderer.send('relay-remote-notify', payload);
  },
  openNewWindow(relativePath?: string) {
    ipcRenderer.send('relay-remote-new-window', relativePath ?? '/all');
  },
  openRemoteSsh(remoteFolder: string) {
    ipcRenderer.send('relay-remote-open-ssh', remoteFolder);
  },
});
