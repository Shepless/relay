import './styles/fonts';
import './styles/tokens.css';
import { LucideProvider } from 'lucide-react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ICON_STROKE_WIDTH } from './components/relay/icons';
import { ThemePreference } from './components/theme-preference';
import { navigate } from './layouts/nav';
import { installPreloadErrorGuard } from './preload-error';
import { browserWire, RelaySocket } from './transport/ws';

// Frames come from Relay's own server: a production build checks only each frame's type; dev and tests check it in full.
const socket = new RelaySocket(browserWire(), { checkInFull: !(import.meta as ImportMeta & { readonly env: { readonly PROD: boolean } }).env.PROD });
const followVisibility = () => socket.setVisible(document.visibilityState === 'visible');
followVisibility();
document.addEventListener('visibilitychange', followVisibility);
// A page restored from the back/forward cache comes with the connection it left behind.
window.addEventListener('pageshow', (event) => {
  if (event.persisted) socket.wake();
});
window.addEventListener('online', () => socket.wake());
// An installed app brought back from the app switcher may only report focus.
window.addEventListener('focus', () => socket.wake());
// index.html's head has already put this device's last theme on <html>; this validates it and follows the server's.
const themePreference = new ThemePreference({ root: document.documentElement, storage: localStorage, rpc: socket });
themePreference.loadFromServer().catch((error: unknown) => console.error('relay: could not read the saved theme', error));

// A rebuild under an open tab 404s its old hashed chunks: reload once to fetch the new ones.
installPreloadErrorGuard();

// Push needs a service worker; a notification click asks the open tab to go to its `#/...` route.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (event: MessageEvent<{ type?: string; hash?: unknown }>) => {
    const { type, hash } = event.data ?? {};
    if (type === 'relay:navigate' && typeof hash === 'string' && hash.startsWith('#/')) navigate(hash);
  });
  navigator.serviceWorker.register('/sw.js').catch((error: unknown) => console.error('relay: could not register the service worker', error));
}

const root = document.getElementById('root');
if (!root) throw new Error('index.html has no #root');
createRoot(root).render(
  <StrictMode>
    <LucideProvider strokeWidth={ICON_STROKE_WIDTH}>
      <App socket={socket} themePreference={themePreference} />
    </LucideProvider>
  </StrictMode>,
);
