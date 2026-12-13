import './styles/fonts';
import './styles/tokens.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ThemePreference } from './components/theme-preference';
import { browserWire, RelaySocket } from './transport/ws';

// Frames come from Relay's own server: a production build checks only each frame's type; dev and tests check it in full.
const socket = new RelaySocket(browserWire(), { checkInFull: !(import.meta as ImportMeta & { readonly env: { readonly PROD: boolean } }).env.PROD });
// index.html's head has already put this device's last theme on <html>; this validates it and follows the server's.
const themePreference = new ThemePreference({ root: document.documentElement, storage: localStorage, rpc: socket });
themePreference.loadFromServer().catch((error: unknown) => console.error('relay: could not read the saved theme', error));

// A rebuild under an open tab 404s its old hashed chunks: reload once to fetch the new ones. The sessionStorage stamp keeps
// a chunk that is genuinely missing from reloading the page in a loop.
const RELOAD_KEY = 'relay:preload-reload-at';
const RELOAD_WINDOW_MS = 10_000;
window.addEventListener('vite:preloadError', (event) => {
  const last = Number(sessionStorage.getItem(RELOAD_KEY) ?? 0);
  if (Date.now() - last < RELOAD_WINDOW_MS) return;
  event.preventDefault();
  sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
  window.location.reload();
});

const root = document.getElementById('root');
if (!root) throw new Error('index.html has no #root');
createRoot(root).render(
  <StrictMode>
    <App socket={socket} themePreference={themePreference} />
  </StrictMode>,
);
