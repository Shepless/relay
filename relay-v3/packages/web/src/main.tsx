import './styles/fonts';
import './styles/tokens.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ThemePreference } from './components/theme-preference';
import { browserWire, RelaySocket } from './transport/ws';

const socket = new RelaySocket(browserWire());
// index.html's head has already put this device's last theme on <html>; this validates it and follows the server's.
const themePreference = new ThemePreference({ root: document.documentElement, storage: localStorage, rpc: socket });
themePreference.loadFromServer().catch((error: unknown) => console.error('relay: could not read the saved theme', error));

const root = document.getElementById('root');
if (!root) throw new Error('index.html has no #root');
createRoot(root).render(
  <StrictMode>
    <App socket={socket} themePreference={themePreference} />
  </StrictMode>,
);
