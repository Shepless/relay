/**
 * Relay never asks for the macOS keychain (the owner, 2026-11-30). Electron's Chromium keeps a key in the keychain,
 * "Relay Safe Storage", to encrypt its cookies; an app signed ad hoc (`npm run app:install`) gets a new code hash at
 * every install, so macOS asked for that key again after each one. Relay uses no cookies and no `safeStorage`: its
 * window loads only Relay's own pages (files, and `relay-file:`), what those pages keep in local and session storage
 * is not encrypted by Chromium, and any token Relay keeps is in its own files. So Chromium is given a stand-in
 * keychain and never touches the real one. Set before the app is ready, as a switch must be.
 */
export function keepOffKeychain(app: { commandLine: { appendSwitch(name: string): void } }, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'darwin') {
    return false;
  }
  app.commandLine.appendSwitch('use-mock-keychain');
  return true;
}
