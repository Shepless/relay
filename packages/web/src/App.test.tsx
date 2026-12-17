// @vitest-environment jsdom
import { existsSync } from 'node:fs';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { App } from './App';
import type { ThemePreference } from './components/theme-preference';
import { RelaySocket } from './transport/ws';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The pages are out of scope: each renders a marker, so only routing is under test.
vi.mock('./screens/Home', () => ({ Home: () => <p>Home page</p> }));
vi.mock('./screens/LeadChat', () => ({ LeadChat: ({ projectId }: { projectId: string }) => <p>Lead of {projectId}</p> }));
vi.mock('./screens/Efficiency', () => ({ Efficiency: () => null }));
vi.mock('./screens/SystemSettings', () => ({ SystemSettings: () => <p>General page</p> }));
// The Workflows chunk stays pending until the test lets it load, to watch the Settings modal meanwhile.
const workflowsChunk = vi.hoisted(() => ({ release: () => undefined as void, loaded: undefined as unknown as Promise<void> }));
workflowsChunk.loaded = new Promise<void>((resolve) => (workflowsChunk.release = resolve));
vi.mock('./screens/Workflows', async () => {
  await workflowsChunk.loaded;
  return { Workflows: () => <p>Workflows page</p> };
});

const MILESTONE = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';

type Sent = { readonly type: string; readonly subId?: string; readonly view?: { readonly name: string } };

afterEach(() => {
  document.body.innerHTML = '';
  window.history.replaceState(null, '', '#');
});

/** An existing install's `host` view, which the app waits for before painting anything. */
const EXISTING_HOST = { version: '3.20.0', updateAvailable: null, onboarding: { required: false, dismissedAt: 1, initialPath: null } };

/** The app at `hash` over a socket whose views the test patches by name; its host view is answered at once unless `host` is false. */
function renderApp(hash: string, { host = true }: { readonly host?: boolean } = {}) {
  window.history.replaceState(null, '', hash);
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void; closed(code?: number): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  const reload = vi.fn();
  act(() => root.render(<App socket={socket} themePreference={{} as ThemePreference} reload={reload} />));
  let rev = 0;
  const send = (name: string, value: object) => {
    const subId = sent.findLast((message) => message.type === 'view.sub' && message.view?.name === name)?.subId;
    events?.message(JSON.stringify({ type: 'view.patch', subId, rev: (rev += 1), view: { name, value } }));
  };
  const patch = (name: string, value: object) => act(async () => send(name, value));
  if (host) act(() => send('host', EXISTING_HOST));
  const projects = (...ids: string[]) =>
    patch('projects', { projects: ids.map((projectId) => ({ projectId, engine: 'cold', summary: { title: projectId, active: 0, queued: 0, needs: 0, releaseReady: 0, updatedAt: 1 } })) });
  return { root, events, sent, patch, projects, reload, socket };
}

/** Lets lazy pages load. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

test('bare #/ lands on Home, replacing the entry rather than adding one', async () => {
  const length = window.history.length;
  const app = renderApp('#/');
  await settle();
  expect(window.location.hash).toBe('#/home');
  expect(window.history.length).toBe(length);
  expect(document.body.textContent).toContain('Home page');
  act(() => app.root.unmount());
});

test('a project the host does not know replaces to Home once the projects are known, and opens no page meanwhile', async () => {
  const app = renderApp('#/p/gone/lead');
  await settle();
  expect(window.location.hash).toBe('#/p/gone/lead');
  expect(document.body.textContent).not.toContain('Lead of');
  await app.projects('p1');
  await settle();
  expect(window.location.hash).toBe('#/home');
  act(() => app.root.unmount());
});

test('an old project-less link opens the only project, else Home', async () => {
  let app = renderApp('#/lead');
  await app.projects('p1');
  await settle();
  expect(window.location.hash).toBe('#/p/p1/lead');
  expect(document.body.textContent).toContain('Lead of p1');
  act(() => app.root.unmount());

  app = renderApp('#/work?tab=releases');
  await app.projects('p1');
  expect(window.location.hash).toBe('#/p/p1/releases');
  act(() => app.root.unmount());

  app = renderApp('#/work?tab=releases&settings=server.updates');
  await app.projects('p1');
  expect(window.location.hash).toBe('#/p/p1/releases?settings=server.updates');
  act(() => app.root.unmount());

  app = renderApp('#/lead');
  await app.projects('p1', 'p2');
  expect(window.location.hash).toBe('#/home');
  act(() => app.root.unmount());
});

test('the shell shows the version and update from the slow host view, and only Home or Server & Updates follow the 5-second server view', async () => {
  const app = renderApp('#/p/p1/lead');
  await app.projects('p1');
  await settle();
  await app.patch('host', { version: '3.20.0', updateAvailable: '3.21.0' });
  const followed = () => app.sent.flatMap((message) => (message.type === 'view.sub' && message.view !== undefined ? [message.view.name] : []));
  expect(followed()).toContain('host');
  expect(followed()).not.toContain('server');
  expect(document.body.textContent).toContain('3.20.0');
  act(() => app.root.unmount());
});

test('nothing of the app paints until the host view arrives, and a fresh install sees the wizard without Home behind it', async () => {
  const app = renderApp('#/home', { host: false });
  await app.projects('p1');
  await settle();
  expect(document.body.textContent).not.toContain('Home page');
  expect(document.querySelector('header')).toBeNull();
  await app.patch('host', { ...EXISTING_HOST, onboarding: { required: true, dismissedAt: null, initialPath: null } });
  await settle();
  expect(document.querySelector('[aria-label="First-run setup"]')).not.toBeNull();
  expect(document.body.textContent).not.toContain('Home page');
  expect(document.querySelector('header')).toBeNull();
  act(() => app.root.unmount());
});

test('the Theme sandbox, route placeholder, project selector and Settings shell are gone', () => {
  expect(['./screens/ThemeSandbox.tsx', './components/RoutePlaceholder.tsx', './components/ProjectSelector.tsx', './layouts/SettingsShell.tsx'].map((path) => existsSync(new URL(path, import.meta.url)))).toEqual([false, false, false, false]);
});

test('the project nav is dotted while triggers are unread or a release awaits the owner, and clear live', async () => {
  const app = renderApp('#/p/p1/efficiency');
  await app.projects('p1');
  const dotted = () => Array.from(document.querySelectorAll<HTMLElement>('nav[aria-label="Navigation"] button')).filter((link) => link.querySelector('[aria-label="Unread"]') !== null).map((link) => link.textContent);
  const releases = (...states: string[]) =>
    app.patch('releases', {
      releases: states.map((state, at) => ({
        releaseId: `r${at}`, milestoneId: MILESTONE, milestoneCode: null, milestoneTitle: 'Work screen', version: null, state, notes: '', notYet: false, notYetNote: null, steps: [],
        commitId: null, releasedAt: null, updatedAt: 1,
      })),
    });

  expect(dotted()).toEqual([]);
  await app.patch('triggers', { triggers: [], unreadCount: 2 });
  expect(dotted()).toEqual(['Triggers']);
  await app.patch('triggers', { triggers: [], unreadCount: 0 });
  await releases('released', 'running');
  expect(dotted()).toEqual([]);
  await releases('awaiting_gate', 'released');
  expect(dotted()).toEqual(['Releases']);
  await releases('held');
  expect(dotted()).toEqual(['Releases']);
  await releases('released');
  expect(dotted()).toEqual([]);
  act(() => app.root.unmount());
});

test('a server.lifecycle frame replaces the whole app with the update splash, which stays when the connection drops', () => {
  const app = renderApp('#/home');
  expect(document.querySelector('header')).not.toBeNull();

  const lifecycle = { type: 'server.lifecycle', mode: 'updating', fromVersion: '3.10.0', toVersion: '3.11.0', startedAt: 1, fromBootId: 'old-boot' };
  act(() => app.events?.message(JSON.stringify(lifecycle)));
  const splashOnly = () => {
    expect(document.querySelector('h1')?.textContent).toBe('Updating Relay');
    expect(document.querySelector('aside')).toBeNull();
    expect(document.body.textContent).not.toMatch(/Switch context|Reconnecting/);
  };
  splashOnly();
  act(() => app.events?.closed());
  splashOnly();
  expect(document.body.textContent).toContain('Previous server stopped');
  act(() => app.root.unmount());
});

const dockIcon = (section: string) => document.querySelector<HTMLButtonElement>(`[data-settings-dock] button[data-settings-section="${section}"]`);
const modalTitle = () => document.querySelector('[data-slot="modal"] h2')?.textContent;

test('Settings overlay the page: the Lead chat stays mounted through open, switch and close, the dock switches and Back closes, and the modal paints before a lazy section loads', async () => {
  const app = renderApp('#/p/p1/lead?chat=c1');
  await app.projects('p1');
  await settle();
  const lead = Array.from(document.querySelectorAll('p')).find((each) => each.textContent === 'Lead of p1');
  expect(lead).toBeDefined();
  expect(document.querySelector('[data-slot="modal"]')).toBeNull();

  act(() => dockIcon('general')?.click());
  await settle();
  expect(window.location.hash).toBe('#/p/p1/lead?chat=c1&settings=general');
  expect(modalTitle()).toBe('General');
  expect(document.querySelector('[data-slot="modal"]')?.textContent).toContain('General page');
  // the modal is a sibling of the shell, so no screen's header can land in the page's top bar
  expect(document.querySelector('header')?.contains(document.querySelector('[data-slot="modal"]'))).toBe(false);

  act(() => dockIcon('workflows')?.click());
  await settle();
  expect(window.location.hash).toBe('#/p/p1/lead?chat=c1&settings=workflows');
  expect(modalTitle()).toBe('Workflows');
  expect(document.body.textContent).not.toContain('Workflows page');
  workflowsChunk.release();
  await settle();
  expect(document.body.textContent).toContain('Workflows page');

  try {
    // jsdom queues multiple tasks for Back, so a single timer tick can precede traversal.
    await act(() => new Promise<void>((resolve) => {
      window.addEventListener('popstate', () => resolve(), { once: true });
      window.history.back();
    }));
    expect(window.location.hash).toBe('#/p/p1/lead?chat=c1');
    expect(document.querySelector('[data-slot="modal"]')).toBeNull();
    expect(Array.from(document.querySelectorAll('p')).find((each) => each.textContent === 'Lead of p1')).toBe(lead);
  } finally {
    act(() => app.root.unmount());
  }
});

test('old settings links become the overlay on the project they came from, an unknown project leaves it open over Home, and the dock is disabled offline', async () => {
  let app = renderApp('#/settings/workflows?from=p1');
  await app.projects('p1');
  await settle();
  expect(window.location.hash).toBe('#/p/p1/lead?settings=workflows');
  expect(modalTitle()).toBe('Workflows');
  act(() => app.root.unmount());

  app = renderApp('#/settings');
  await settle();
  expect(window.location.hash).toBe('#/home?settings=general');
  act(() => app.root.unmount());

  app = renderApp('#/p/gone/lead?settings=server');
  await app.projects('p1');
  await settle();
  expect(window.location.hash).toBe('#/home?settings=server');
  expect(modalTitle()).toBe('Server & Updates');

  expect(dockIcon('server')?.disabled).toBe(false);
  act(() => app.events?.closed());
  expect(dockIcon('server')?.disabled).toBe(true);
  act(() => app.root.unmount());
});

test('Cmd+K opens the quick switcher over the views already followed: opening it subscribes to nothing, a pick navigates', async () => {
  const app = renderApp('#/home');
  await app.projects('p1', 'p2');
  const subs = () => app.sent.filter((message) => message.type === 'view.sub').length;
  const before = subs();
  act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true })));
  const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((each) => each.textContent === 'p2');
  expect(option).toBeDefined();
  expect(subs()).toBe(before);
  act(() => option?.click());
  await settle();
  expect(window.location.hash).toBe('#/p/p2/lead');
  act(() => app.root.unmount());
});

test('the first-run wizard latches open when a fresh install is announced, stays through step 1 flipping it off, and never shows for an existing install', async () => {
  const fresh = renderApp('#/home', { host: false });
  await fresh.patch('host', { version: '3.20.0', updateAvailable: null, onboarding: { required: false, dismissedAt: null, initialPath: null } });
  await settle();
  expect(document.querySelector('[aria-label="First-run setup"]')).toBeNull();
  act(() => fresh.root.unmount());

  const app = renderApp('#/home', { host: false });
  await app.patch('host', { version: '3.20.0', updateAvailable: null, onboarding: { required: true, dismissedAt: null, initialPath: '~/dev' } });
  await settle();
  expect(document.querySelector('[aria-label="First-run setup"]')).not.toBeNull();
  await app.patch('host', { version: '3.20.0', updateAvailable: null, onboarding: { required: false, dismissedAt: null, initialPath: '~/dev' } });
  expect(document.querySelector('[aria-label="First-run setup"]')).not.toBeNull();
  act(() => app.root.unmount());
});

test('the server closing /ws with 4401 closes the socket for good and reloads the page into the unlock gate', async () => {
  const app = renderApp('#/home');
  act(() => app.events?.closed(4401));
  expect(app.reload).toHaveBeenCalledOnce();
  expect(app.socket.connection.get()).toBe('closed');
  act(() => app.root.unmount());
});
