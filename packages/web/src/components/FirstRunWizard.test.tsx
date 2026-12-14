// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { FirstRunWizard } from './FirstRunWizard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly callId?: number; readonly call?: { readonly name: string; readonly input: Record<string, unknown> } };
const roots: Root[] = [];

const tool = (state: string, extra: object = {}) => ({ installed: state !== 'missing', state, version: null, detail: null, ...extra });
const CAPABILITIES = {
  claude: tool('ready', { autoAdded: true }),
  codex: tool('missing'),
  agy: tool('ready', { version: '1.0.0' }),
  git: tool('ready', { version: 'git version 2.47.1' }),
  gh: tool('needs_auth'),
  docker: { ...tool('missing'), daemonRunning: false, composeAvailable: false, viaSidecar: false },
};

const environment = (probedAt: number, dismissedAt: number | null = null) => ({
  probedAt,
  capabilities: CAPABILITIES,
  installMode: 'native-direct',
  service: { mode: 'native-direct', installed: false, enabled: false, running: true, unitName: null },
  onboarding: { required: false, dismissedAt, initialPath: null },
});

/** The wizard on a socket whose RPC calls the test answers by name. */
function render(initialPath: string | null) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const onClose = vi.fn();
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><FirstRunWizard initialPath={initialPath} projectsDir="/home/me/projects" dockerInstalled={false} onClose={onClose} /></TransportProvider>));
  const calls = (name: string) => sent.filter((message) => message.call?.name === name);
  const answer = (name: string, output: object) => act(async () => events?.message(JSON.stringify({ type: 'rpc.answer', callId: calls(name).at(-1)?.callId, answer: { name, output } })));
  return { onClose, calls, answer };
}

const inputOf = (message: Sent | undefined) => message?.call?.input;
const text = () => document.body.textContent ?? '';
const button = (label: string) => {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim().startsWith(label));
  if (found === undefined) throw new Error(`no button ${label}`);
  return found;
};
const click = (label: string) => act(() => button(label).click());

afterEach(() => {
  vi.useRealTimers();
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  window.history.replaceState(null, '', '#');
});

test('walks the three steps: scan with auto-add, debounced folder inspection, then connections and dismissal', async () => {
  vi.useFakeTimers();
  const app = render('~/dev/my-app');
  expect(inputOf(app.calls('global.host.environment')[0])).toEqual({ op: 'probe', refresh: false, autoAdd: true });
  // one Skip setup, in the header, on every step
  expect(Array.from(document.querySelectorAll('button')).filter((each) => each.textContent === 'Skip setup')).toHaveLength(1);
  expect(text()).toContain('Checking this machine');
  await app.answer('global.host.environment', environment(1));
  expect(text()).toContain('3 of 6 ready');
  expect(text()).toContain('1 needs sign-in');
  expect(text()).toContain('Connected · auto-added');
  click('Check again');
  expect(app.calls('global.host.environment')).toHaveLength(2);
  expect(inputOf(app.calls('global.host.environment')[1])).toEqual({ op: 'probe', refresh: true, autoAdd: true });

  await app.answer('global.host.environment', environment(2));
  click('Continue');
  expect(button('Add & continue').disabled).toBe(true);
  expect(app.calls('global.projects.browse')).toHaveLength(0);
  await act(async () => void vi.advanceTimersByTime(300));
  expect(inputOf(app.calls('global.projects.browse')[0])).toEqual({ op: 'inspect', path: '~/dev/my-app' });
  await app.answer('global.projects.browse', { path: '/home/me/dev/my-app', entries: [], inspection: { path: '/home/me/dev/my-app', name: 'my-app', branch: 'main', checkCommand: 'npm run check' } });
  expect(text()).toContain('Found my-app');
  click('Add & continue');
  expect(inputOf(app.calls('global.projects.add')[0])).toEqual({ op: 'folder', path: '/home/me/dev/my-app' });
  await app.answer('global.projects.add', { projectId: 'p1', said: null });

  expect(text()).toContain('Optional');
  const registry = Array.from(document.querySelectorAll('div')).find((each) => each.textContent?.startsWith('Docker RegistryPush'));
  expect(registry?.querySelector('button')?.disabled).toBe(true);
  click('Open Relay');
  expect(inputOf(app.calls('global.host.environment').at(-1))).toEqual({ op: 'dismissOnboarding' });
  await app.answer('global.host.environment', environment(3, 3));
  expect(app.onClose).toHaveBeenCalledOnce();
  expect(window.location.hash).toBe('#/p/p1/work');
});

test('a folder that is not a repository shows the reason and keeps Add & continue off', async () => {
  vi.useFakeTimers();
  const app = render('~/nowhere');
  click('Continue');
  await act(async () => void vi.advanceTimersByTime(300));
  await app.answer('global.projects.browse', { path: '/home/me/nowhere', entries: [] });
  expect(text()).toContain('No git repository at ~/nowhere.');
  expect(button('Add & continue').disabled).toBe(true);
});

test('Browse… opens the folder picker at the projects folder and a picked folder is inspected', async () => {
  vi.useFakeTimers();
  const app = render(null);
  click('Continue');
  expect(document.querySelector('input')?.getAttribute('placeholder')).toBe('/home/me/projects/my-app');
  expect(text()).toContain('Pick an existing git repository on this machine.');
  click('Browse…');
  expect(inputOf(app.calls('global.projects.browse')[0])).toEqual({ op: 'list', path: '/home/me/projects' });
  await app.answer('global.projects.browse', { path: '/home/me/projects', entries: [{ name: 'my-app', isDir: true }] });
  click('my-app');
  click('Use this folder');
  expect((document.querySelector('input') as HTMLInputElement).value).toBe('/home/me/projects/my-app');
  await act(async () => void vi.advanceTimersByTime(300));
  expect(inputOf(app.calls('global.projects.browse').at(-1))).toEqual({ op: 'inspect', path: '/home/me/projects/my-app' });
});
