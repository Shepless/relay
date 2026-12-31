// @vitest-environment jsdom
import { PARITY_HIGH, PARITY_VIEW } from '@relay-v3/contract/testing';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { App, CrashBoundary } from './App';
import { GlobalInboxTile } from './components/home/GlobalInboxTile';
import { ProjectsTile } from './components/home/ProjectsTile';
import { LeadRail } from './components/LeadRail';
import type { ThemePreference } from './components/theme-preference';
import { navigate } from './layouts/nav';
import { renderOnWire, unmountPages } from './transport/fake-wire';
import { RelaySocket } from './transport/ws';
import { XL_UP } from './ui/use-media-query';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The pages are out of scope: each renders a marker, so only routing is under test.
vi.mock('./screens/Home', () => ({ Home: () => <p>Home page</p> }));
vi.mock('./screens/LeadChat', () => ({ LeadChat: ({ projectId }: { projectId: string }) => <p>Lead of {projectId}</p> }));
vi.mock('./screens/Releases', () => ({ Releases: ({ projectId }: { projectId: string }) => <p>Releases of {projectId}</p> }));
vi.mock('./screens/Efficiency', () => ({ Efficiency: () => null }));
vi.mock('./screens/PreviewLauncher', () => ({ PreviewLauncher: ({ relayHref }: { relayHref: string }) => <p>Launcher to {relayHref}</p> }));
vi.mock('./screens/SystemSettings', () => ({ SystemSettings: () => <p>General page</p> }));
vi.mock('./screens/Subscriptions', () => ({ Subscriptions: () => <p data-page>Accounts page</p> }));
vi.mock('./screens/Integrations', () => ({ Integrations: () => <p data-page>Connections page</p> }));
vi.mock('./screens/Workers', () => ({ Workers: () => <p data-page>Machines page</p> }));
// The Workflows chunk stays pending until the test lets it load, to watch the Settings modal meanwhile.
const workflowsChunk = vi.hoisted(() => ({ release: () => undefined as void, loaded: undefined as unknown as Promise<void> }));
workflowsChunk.loaded = new Promise<void>((resolve) => (workflowsChunk.release = resolve));
vi.mock('./screens/Workflows', async () => {
  await workflowsChunk.loaded;
  return { Workflows: () => <p>Workflows page</p> };
});
const workChunk = vi.hoisted(() => ({ fetched: false }));
vi.mock('./screens/Work', () => {
  workChunk.fetched = true;
  return { Work: () => null };
});
type Sent = { readonly type: string; readonly subId?: string; readonly view?: { readonly name: string } };
afterEach(() => { document.body.innerHTML = ''; window.history.replaceState(null, '', '#'); });

/** An existing install's `host` view, which the app waits for before painting anything. */
const EXISTING_HOST = { version: '3.20.0', updateAvailable: null, onboarding: { required: false, dismissedAt: 1, initialPath: null } };

/** The app at `hash` over a socket whose views the test patches by name; its host view is answered at once unless `host` is false. */
function renderApp(hash: string, { host = true, bundleVersion, hostname }: { readonly host?: boolean; readonly bundleVersion?: string; readonly hostname?: string } = {}) {
  window.history.replaceState(null, '', hash);
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void; closed(code?: number): void } | undefined;
  let reconnect: (() => void) | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    // only the short reconnect waits are kept, for `retry` to run
    timer: (callback, ms) => (ms < 2_000 && (reconnect = callback), () => undefined),
  });
  const retry = () => act(() => reconnect?.());
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  const reload = vi.fn();
  act(() => root.render(<App socket={socket} themePreference={{} as ThemePreference} reload={reload} {...(bundleVersion === undefined ? {} : { bundleVersion })} {...(hostname === undefined ? {} : { hostname })} />));
  let rev = 0;
  const send = (name: string, value: object) => {
    const subId = sent.findLast((message) => message.type === 'view.sub' && message.view?.name === name)?.subId;
    events?.message(JSON.stringify({ type: 'view.patch', subId, rev: (rev += 1), view: { name, value } }));
  };
  const patch = (name: string, value: object) => act(async () => send(name, value));
  const subError = (name: string, message: string) => {
    const subId = sent.findLast((each) => each.type === 'view.sub' && each.view?.name === name)?.subId;
    act(() => events?.message(JSON.stringify({ type: 'sub.error', subId, error: { code: 'failed', message } })));
  };
  if (host) act(() => send('host', EXISTING_HOST));
  const projects = (...ids: string[]) =>
    patch('projects', { projects: ids.map((projectId) => ({ projectId, engine: 'cold', summary: { title: projectId, active: 0, queued: 0, releaseReady: 0, updatedAt: 1 } })) });
  return { root, get events() { return events; }, sent, patch, subError, projects, reload, socket, retry };
}

/** Lets lazy pages load. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
test('screens not yet visited are preloaded only once the browser is idle', async () => {
  const idle: IdleRequestCallback[] = [];
  vi.stubGlobal('requestIdleCallback', (run: IdleRequestCallback) => idle.push(run));
  vi.stubGlobal('cancelIdleCallback', () => undefined);
  const app = renderApp('#/home');
  expect(document.querySelector('header')).not.toBeNull();
  expect(workChunk.fetched).toBe(false);
  await vi.waitFor(() =>
    act(async () => {
      idle.shift()?.({ didTimeout: false, timeRemaining: () => 50 });
      expect(workChunk.fetched).toBe(true);
    }),
  );
  act(() => app.root.unmount());
  vi.unstubAllGlobals();
});
test('bare #/ lands on Home, replacing the entry rather than adding one', async () => {
  const length = window.history.length;
  const app = renderApp('#/');
  await settle();
  expect(window.location.hash).toBe('#/home');
  expect(window.history.length).toBe(length);
  act(() => app.root.unmount());
});
test('a project the host does not know replaces to Home once the projects are known, and opens no page meanwhile', async () => {
  const app = renderApp('#/p/gone/lead');
  await settle();
  expect(window.location.hash).toBe('#/p/gone/lead');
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
test('nothing of the app paints until the host view arrives, and a fresh install sees the wizard without Home behind it', async () => {
  const app = renderApp('#/home', { host: false });
  await app.projects('p1');
  await settle();
  expect(document.querySelector('header')).toBeNull();
  await app.patch('host', { ...EXISTING_HOST, onboarding: { required: true, dismissedAt: null, initialPath: null } });
  await settle();
  expect(document.querySelector('[aria-label="First-run setup"]')).not.toBeNull();
  expect(document.querySelector('header')).toBeNull();
  act(() => app.root.unmount());
});
test('a server.lifecycle frame replaces the whole app with the update splash, which stays when the connection drops', () => {
  const app = renderApp('#/home');
  expect(document.querySelector('header')).not.toBeNull();
  const lifecycle = { type: 'server.lifecycle', mode: 'updating', fromVersion: '3.10.0', toVersion: '3.11.0', startedAt: 1, fromBootId: 'old-boot' };
  act(() => app.events?.message(JSON.stringify(lifecycle)));
  const splashOnly = () => { expect(document.querySelector('aside')).toBeNull(); };
  splashOnly();
  act(() => app.events?.closed());
  splashOnly();
  act(() => app.root.unmount());
});
const reloadButton = () => Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.startsWith('Reload for'));
const homePill = () => document.querySelector('header span.rounded-full, header button.rounded-full')?.textContent;
test('a tab behind the host after a reconnect offers a reload in the status pill, which never reloads by itself; matching versions, offline and the update splash show none', async () => {
  const app = renderApp('#/home', { bundleVersion: '3.20.0' });
  expect(reloadButton()).toBeUndefined();
  await app.patch('host', { ...EXISTING_HOST, version: 'v3.21.0', updateAvailable: 'v3.22.0' });
  expect(reloadButton()?.textContent).toBe('Reload for v3.21.0');
  expect(document.querySelector('[role="status"]')).toBeNull();
  expect(app.reload).not.toHaveBeenCalled();
  act(() => reloadButton()?.click());
  expect(app.reload).toHaveBeenCalledTimes(1);
  await app.patch('host', { ...EXISTING_HOST, version: 'v3.20.0', updateAvailable: 'v3.22.0' });
  expect(reloadButton()).toBeUndefined();
  expect(homePill()).toBe('v3.20.0 · Update to v3.22.0');
  await app.patch('host', { ...EXISTING_HOST, version: 'v3.21.0' });
  act(() => app.events?.closed());
  expect(reloadButton()).toBeUndefined();
  expect(homePill()).toBe('Offline · v3.21.0');
  act(() => app.root.unmount());
});
test('the reload control is reachable on phone Home', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(max-width: 999px)', addEventListener() {}, removeEventListener() {} }));
  const app = renderApp('#/home', { bundleVersion: '3.20.0' });
  await app.patch('host', { ...EXISTING_HOST, version: 'v3.21.0' });
  act(() => reloadButton()?.click());
  expect(app.reload).toHaveBeenCalledTimes(1);
  act(() => app.root.unmount());
  vi.unstubAllGlobals();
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
  expect(document.querySelector('header')?.contains(document.querySelector('[data-slot="modal"]'))).toBe(false);
  act(() => dockIcon('workflows')?.click());
  await settle();
  expect(window.location.hash).toBe('#/p/p1/lead?chat=c1&settings=workflows');
  expect(modalTitle()).toBe('Workflows');
  workflowsChunk.release();
  await settle();
  try {
    // jsdom queues multiple tasks for Back, so a single timer tick can precede traversal.
    await act(() => new Promise<void>((resolve) => {
      window.addEventListener('popstate', () => resolve(), { once: true });
      window.history.back();
    }));
    expect(window.location.hash).toBe('#/p/p1/lead?chat=c1');
    expect(document.querySelector('[data-slot="modal"]')).toBeNull();
    expect(Array.from(document.querySelectorAll('p')).find((each) => each.textContent === 'Lead of p1')).toBe(lead);
  } finally { act(() => app.root.unmount()); }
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
test('Accounts & Connections shows the screen its tab belongs to, and Workers has a section of its own', async () => {
  const app = renderApp('#/home');
  const shownAt = async (settings: string) => {
    act(() => navigate(`#/home?settings=${settings}`));
    await settle();
    return document.querySelector('[data-slot="modal"] [data-page]')?.textContent;
  };
  expect(await shownAt('subscriptions')).toBe('Accounts page');
  expect(await shownAt('subscriptions.usage')).toBe('Accounts page');
  expect(await shownAt('subscriptions.registries')).toBe('Connections page');
  expect(await shownAt('subscriptions.tools')).toBe('Connections page');
  expect(await shownAt('workers')).toBe('Machines page');
  act(() => app.root.unmount());
});
test('Cmd+K opens the quick switcher over the views already followed: opening it subscribes to nothing, a pick navigates', async () => {
  const app = renderApp('#/home');
  await app.projects('p1', 'p2');
  const subs = () => app.sent.filter((message) => message.type === 'view.sub').length;
  const before = subs();
  act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true })));
  const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((each) => each.querySelector(':scope > :not([aria-hidden])')?.textContent === 'p2');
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

test('switching top-level screens applies motion-screen after first mount, while in-screen drill params keep the screen mounted', async () => {
  const app = renderApp('#/p/p1/lead');
  await app.projects('p1');
  await settle();
  const lead = Array.from(document.querySelectorAll('p')).find((each) => each.textContent === 'Lead of p1')!;
  const leadWrapper = lead.parentElement!;
  expect(leadWrapper.className).not.toContain('motion-screen');

  act(() => {
    window.history.replaceState(null, '', '#/p/p1/lead?milestone=m1&slice=s1');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await settle();
  expect(Array.from(document.querySelectorAll('p')).find((each) => each.textContent === 'Lead of p1')).toBe(lead);
  expect(lead.parentElement).toBe(leadWrapper);

  act(() => {
    window.history.replaceState(null, '', '#/home');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await settle();
  const home = Array.from(document.querySelectorAll('p')).find((each) => each.textContent === 'Home page')!;
  expect(home.parentElement?.className).toContain('motion-screen');
  act(() => app.root.unmount());
});

const retryButton = () => Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.trim() === 'Retry');
const hostSubs = (sent: readonly Sent[]) => sent.filter((message) => message.type === 'view.sub' && message.view?.name === 'host').length;

test('when the first host read is loading, a skeleton renders and neither Home nor the first-run wizard paints', async () => {
  const app = renderApp('#/home', { host: false });
  await app.projects('p1');
  await settle();
  expect(document.querySelector('[role="status"][aria-busy="true"]')).not.toBeNull();
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(document.querySelector('header')).toBeNull();
  expect(document.querySelector('[aria-label="First-run setup"]')).toBeNull();
  expect(Array.from(document.querySelectorAll('p')).find((each) => each.textContent === 'Home page')).toBeUndefined();
  act(() => app.root.unmount());
});

test('when the first host read fails, an error state with Retry renders and Retry resubscribes or reconnects', async () => {
  const app = renderApp('#/home', { host: false });
  app.subError('host', 'Server refused the read');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Relay couldn’t do that. Something went wrong on Relay’s side.');
  expect(document.querySelector('header')).toBeNull();
  expect(document.querySelector('[aria-label="First-run setup"]')).toBeNull();

  const beforeSub = hostSubs(app.sent);
  act(() => retryButton()?.click());
  expect(hostSubs(app.sent)).toBe(beforeSub + 1);
  expect(document.querySelector('[role="status"][aria-busy="true"]')).not.toBeNull();
  expect(document.querySelector('[role="alert"]')).toBeNull();

  // A brief drop before the first host patch keeps loading; once reconnects keep failing, Retry wakes the socket immediately.
  act(() => app.events?.closed());
  expect(document.querySelector('[role="alert"]')).toBeNull();
  for (let attempt = 0; attempt < 2; attempt++) {
    app.retry();
    act(() => app.events?.closed());
  }
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
  const beforeWake = hostSubs(app.sent);
  act(() => retryButton()?.click());
  expect(hostSubs(app.sent)).toBe(beforeWake + 1);
  expect(app.socket.connection.get()).toBe('connecting');
  expect(document.querySelector('[role="status"][aria-busy="true"]')).not.toBeNull();

  await app.patch('host', EXISTING_HOST);
  await settle();
  expect(document.querySelector('header')).not.toBeNull();
  expect(document.querySelector('[role="alert"]')).toBeNull();
  act(() => app.root.unmount());
});

test('after one successful host read, a later error or loading status keeps showing the last value', async () => {
  const app = renderApp('#/home');
  await settle();
  expect(document.querySelector('header')).not.toBeNull();

  app.subError('host', 'Temporary error');
  expect(document.querySelector('header')).not.toBeNull();
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(document.querySelector('[role="status"][aria-busy="true"]')).toBeNull();

  // Drop and reconnect: the ended host view stays `error`, then loads until its next patch arrives.
  act(() => app.events?.closed());
  expect(document.querySelector('header')).not.toBeNull();
  expect(document.querySelector('[role="alert"]')).toBeNull();
  act(() => app.socket.wake());
  expect(document.querySelector('header')).not.toBeNull();
  expect(document.querySelector('[role="status"][aria-busy="true"]')).toBeNull();
  act(() => app.root.unmount());
});

test('direct load onto a known project screen seeds Home and Lead parents without triggering motion-screen', async () => {
  const releasesApp = renderApp('#/p/p1/releases');
  await releasesApp.projects('p1');
  await settle();
  const releases = Array.from(document.querySelectorAll('p')).find((each) => each.textContent === 'Releases of p1')!;
  expect(window.location.hash).toBe('#/p/p1/releases');
  expect(releases.parentElement?.className).not.toContain('motion-screen');
  expect(window.history.state).toEqual({
    relayTrail: 2,
    relayStack: ['#/home', '#/p/p1/lead', '#/p/p1/releases'],
  });
  await act(() => new Promise<void>((resolve) => {
    window.addEventListener('popstate', () => resolve(), { once: true });
    window.history.back();
  }));
  await settle();
  expect(window.location.hash).toBe('#/p/p1/lead');
  await act(() => new Promise<void>((resolve) => {
    window.addEventListener('popstate', () => resolve(), { once: true });
    window.history.back();
  }));
  await settle();
  expect(window.location.hash).toBe('#/home');
  act(() => releasesApp.root.unmount());

  const leadApp = renderApp('#/p/p1/lead');
  await leadApp.projects('p1');
  await settle();
  const lead = Array.from(document.querySelectorAll('p')).find((each) => each.textContent === 'Lead of p1')!;
  expect(window.location.hash).toBe('#/p/p1/lead');
  expect(lead.parentElement?.className).not.toContain('motion-screen');
  expect(window.history.state).toEqual({
    relayTrail: 1,
    relayStack: ['#/home', '#/p/p1/lead'],
  });
  await act(() => new Promise<void>((resolve) => {
    window.addEventListener('popstate', () => resolve(), { once: true });
    window.history.back();
  }));
  await settle();
  expect(window.location.hash).toBe('#/home');
  act(() => leadApp.root.unmount());
});

test('Lead alone carries the High count, the same one both switchers show, and an old Inbox link opens Lead\'s Inbox', async () => {
  const app = renderApp('#/p/p1/inbox');
  await app.projects('p1', 'p2');
  expect(window.location.hash).toBe('#/p/p1/lead?panel=inbox');
  await act(async () => navigate('#/p/p1/releases'));
  const head = (projectId: string, high: number, stale = false) => ({ projectId, syncedAt: 1, stale, counts: { high }, items: [] });
  await app.patch('globalInbox', { projects: [head('p1', 4), head('p2', 2, true)] });
  const marked = Array.from(document.querySelectorAll('nav button'), (each) => each.textContent).filter((text) => text?.includes('high priority'));
  expect(marked).toEqual(['Lead4 high priority']);
  const expected = ['p14 high priority', 'p22 high priority, may be out of date'];
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Switch project: p1"]')!.click());
  expect(Array.from(document.querySelectorAll('[role="menuitem"]'), (each) => each.textContent).slice(1, 3)).toEqual(expected.map((text) => `P${text}`));
  await act(async () => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  await act(async () => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true })));
  expect(Array.from(document.querySelectorAll('[role="option"]'), (each) => each.textContent).slice(1, 3)).toEqual(expected.map((text) => `P${text}`));
  expect(app.sent.some((message) => ['inbox', 'chats', 'triggers'].includes(message.view?.name ?? ''))).toBe(false);
  act(() => app.root.unmount());
});

test('Home and both switchers count host-wide items separately, and each Lead Inbox includes them once', async () => {
  const noop = () => undefined;
  const projects = ['p-a', 'p-b'].map((projectId) => ({ projectId, engine: 'cold' as const, summary: { title: projectId, active: 0, queued: 0, releaseReady: 0, updatedAt: 1 } }));

  const app = renderApp('#/p/p-a/releases');
  await app.projects('p-a', 'p-b');
  await app.patch('globalInbox', PARITY_VIEW);
  const badge = Array.from(document.querySelectorAll('nav button'), (each) => each.textContent).filter((text) => text?.includes('high priority'));
  expect(badge).toEqual([`Lead${PARITY_HIGH['p-a']} high priority`]);
  const switched = [`Pp-a${PARITY_HIGH['p-a']} high priority`, `Pp-b${PARITY_HIGH['p-b']} high priority`];
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Switch project: p-a"]')!.click());
  expect(Array.from(document.querySelectorAll('[role="menuitem"]'), (each) => each.textContent).slice(1, 3)).toEqual(switched);
  await act(async () => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  await act(async () => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true })));
  expect(Array.from(document.querySelectorAll('[role="option"]'), (each) => each.textContent).slice(1, 3)).toEqual(switched);
  act(() => app.root.unmount());
  document.body.innerHTML = '';

  const titles = (root: ParentNode) => Array.from(root.querySelectorAll('h4'), (each) => each.textContent!).sort();
  const waitingTitles = (scope: 'all' | 'p-a' | 'p-b') => [
    ...PARITY_VIEW.projects.filter(({ projectId }) => scope === 'all' || projectId === scope).flatMap(({ items }) => items),
    ...PARITY_VIEW.host!.items.filter(({ projectId }) => scope === 'all' || projectId === undefined || projectId === scope).map(({ item }) => item),
  ].map((item) => item.title).sort();
  const home = renderOnWire(<><GlobalInboxTile projects={projects} /><ProjectsTile projects={projects} error={null} onRetry={noop} onRemove={noop} setup={null} /></>);
  await home.show('globalInbox', PARITY_VIEW);
  expect(titles(document.querySelector('section[aria-label="Inbox"]')!)).toEqual(waitingTitles('all'));
  expect(Array.from(document.querySelectorAll('ul[aria-label="Projects"] > li'), (row) => row.querySelector('[data-high]')?.firstChild?.textContent))
    .toEqual([String(PARITY_HIGH['p-a']), String(PARITY_HIGH['p-b'])]);
  unmountPages();

  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === XL_UP, addEventListener: noop, removeEventListener: noop }));
  for (const projectId of ['p-a', 'p-b'] as const) {
    window.location.hash = `#/p/${projectId}/lead?panel=inbox`;
    const lead = renderOnWire(<LeadRail projectId={projectId} runningAgents={[]} leadChats={[]} onOpenSlice={noop} onViewCode={noop} onOpenAgent={noop} onOpenMessage={noop} onOpenPlaybook={noop} />);
    // the project's own view holds only what its engine knows of
    const own = PARITY_VIEW.projects.find((head) => head.projectId === projectId)!.items;
    await lead.show('inbox', { items: own, counts: { high: own.filter((item) => item.priority === 'high').length, normal: 0, low: 0 }, more: [], snoozed: [] });
    await lead.show('globalInbox', PARITY_VIEW);
    expect(document.querySelector('[aria-label="Inspector"] [data-state="on"]')!.textContent).toBe(`Inbox${PARITY_HIGH[projectId] + PARITY_HIGH.host} high priority`);
    expect(titles(document.querySelector('aside[aria-label="Lead panel"]')!)).toEqual(waitingTitles(projectId));
    unmountPages();
  }
  vi.unstubAllGlobals();
});

test('an untitled project is named by its folder, else "Untitled project", never by its ID', async () => {
  const noop = () => undefined;
  const summary = { title: '', active: 0, queued: 0, releaseReady: 0, updatedAt: 1 };
  const projects = [{ projectId: 'id-1', path: '/code/shop-api', engine: 'cold' as const, summary }, { projectId: 'id-2', engine: 'cold' as const, summary }];
  renderOnWire(<ProjectsTile projects={projects} error={null} onRetry={noop} onRemove={noop} setup={null} />);
  const list = document.querySelector('ul[aria-label="Projects"]')!;
  expect(list.textContent).toContain('shop-api');
  expect(list.textContent).toContain('Untitled project');
  expect(list.textContent).not.toContain('id-');
  unmountPages();
});

test('the preview host shows the launcher at its root and at #/previews, without the shell, and still opens the workspace', async () => {
  const hosted = { ...EXISTING_HOST, previewDomain: 'example.test', relayHost: 'relay.example.test' };
  const app = renderApp('#', { host: false, hostname: 'preview.example.test' });
  await app.patch('host', hosted);
  await settle();
  expect(document.body.textContent).toContain('Launcher to https://relay.example.test/');
  expect(window.location.hash).toBe('');
  expect(document.querySelector('header')).toBeNull();
  await app.projects('p1');
  act(() => navigate('#/p/p1/lead'));
  await settle();
  expect(document.body.textContent).toContain('Lead of p1');
  act(() => app.root.unmount());
});
test('#/previews opens the launcher from any host, and the root of another host is still Home', async () => {
  let app = renderApp('#/previews');
  await settle();
  expect(document.body.textContent).toContain('Launcher to #/home');
  act(() => app.root.unmount());
  app = renderApp('#', { hostname: 'relay.example.test' });
  await settle();
  expect(window.location.hash).toBe('#/home');
  expect(document.body.textContent).toContain('Home page');
  act(() => app.root.unmount());
});

test('an unexpected render crash shows a recovery screen with Reload and folded technical details, never a blank page', () => {
  const reload = vi.fn();
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const Broken = (): never => {
    throw new Error('Cannot read properties of undefined');
  };
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root.render(<CrashBoundary reload={reload}><Broken /></CrashBoundary>));
  expect(document.body.textContent).toContain('Relay hit a problem');
  expect(document.body.textContent).not.toContain('Cannot read properties');
  act(() => Array.from(document.querySelectorAll('button')).find((each) => each.textContent === 'Reload')?.click());
  expect(reload).toHaveBeenCalledOnce();
  act(() => root.unmount());
  quiet.mockRestore();
});
