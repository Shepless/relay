// @vitest-environment jsdom
import { ADAPTER_CAPABILITIES, type PreviewAdapterKind, type PreviewConfig } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { PreviewLauncher } from './PreviewLauncher';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly type: string; readonly subId?: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string; readonly projectId?: string }; readonly projectId?: string };
afterEach(() => { document.body.innerHTML = ''; });

const WEB: PreviewConfig = { kind: 'web-process', services: [{ name: 'web', command: 'npm start' }] };

const status = (state: string, adapter: PreviewAdapterKind = 'web-process', extra: object = {}) => ({
  state,
  url: state === 'running' ? `https://preview-x.example.test/` : null,
  publicUrl: 'https://preview-x.example.test/',
  pinned: false,
  services: [],
  ...ADAPTER_CAPABILITIES[adapter],
  config: WEB,
  adapter,
  target: null,
  targets: [],
  ...extra,
});

function renderLauncher(offline = false) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void; closed(): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root.render(<TransportProvider socket={socket}><PreviewLauncher relayHref="#/home" offline={offline} /></TransportProvider>));
  const say = (message: object) => act(() => events?.message(JSON.stringify(message)));
  let rev = 0;
  const subOf = (name: string, projectId?: string) => sent.findLast((each) => each.type === 'view.sub' && each.view?.name === name && each.view.projectId === projectId)?.subId;
  const projects = (...ids: string[]) =>
    say({ type: 'view.patch', subId: subOf('projects'), rev: (rev += 1), view: { name: 'projects', value: { projects: ids.map((projectId) => ({ projectId, engine: 'cold', summary: { title: projectId, active: 0, queued: 0, releaseReady: 0, updatedAt: 1 } })) } } });
  const show = (projectId: string, value: object) => say({ type: 'view.patch', subId: subOf('preview', projectId), rev: (rev += 1), view: { name: 'preview', value } });
  const controls = () => sent.filter((each) => each.call?.name === 'preview.control');
  return { root, say, projects, show, controls };
}

const card = (id: string) => Array.from(document.querySelectorAll('article')).find((each) => each.querySelector('h2')?.textContent === id) as HTMLElement;
const button = (label: string) => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`) as HTMLButtonElement;
const text = () => document.body.textContent;

test('loading shows skeletons, and no projects an empty state', () => {
  const app = renderLauncher();
  expect(document.querySelector('[aria-label="Loading previews"]')).not.toBeNull();
  app.projects();
  expect(text()).toContain('No projects yet');
  act(() => app.root.unmount());
});

test('each state reads its status, detail and the controls that apply', () => {
  const app = renderLauncher();
  app.projects('up', 'booting', 'idle', 'broken', 'hosted', 'cli', 'bare');
  app.show('up', status('running', 'web-compose', { pinned: true, startedAt: Date.now() - 24 * 60_000 }));
  app.show('booting', status('starting', 'web-compose', { config: { kind: 'web-compose', composeFile: 'c.yml' } }));
  app.show('idle', status('stopped'));
  app.show('broken', status('failed', 'web-process', { lastError: 'Port 4170 exited with code 1' }));
  app.show('hosted', status('running', 'external', { config: { kind: 'external', integrationKey: 'x' }, url: 'https://handbook.example.com/' }));
  app.show('cli', status('running', 'console', { config: { kind: 'console', name: 'cli', command: 'npm run cli' }, url: null }));
  app.show('bare', status('stopped', 'web-process', { config: null }));

  expect(text()).toContain('3 running · 7 projects');
  expect(card('up').textContent).toMatch(/Running.*Docker Compose.*Up 24m.*Pinned/);
  expect(button('Open up preview in a new tab').getAttribute('href')).toBe('https://preview-x.example.test/');
  expect(card('booting').textContent).toContain('Starting containers…');
  expect(button('Stop booting').disabled).toBe(false);
  expect(button('Open booting preview').disabled).toBe(true);
  expect(card('idle').textContent).toContain('Local dev server');
  expect(card('idle').textContent).toContain('preview-x.example.test');
  expect(button('Start idle').disabled).toBe(false);
  expect(card('broken').textContent).not.toContain('Port 4170 exited with code 1');
  const recovery = (label: string) => Array.from(card('broken').querySelectorAll('button')).find(b => b.textContent === label)!;
  act(() => recovery('Restart').click());
  expect(app.controls().at(-1)).toMatchObject({ projectId: 'broken', call: { input: { action: 'restart' } } });
  act(() => recovery('Open logs').click());
  expect(window.location.hash).toBe('#/p/broken/preview?sheet=logs');
  expect(card('hosted').textContent).toContain('External');
  expect(button('Open hosted preview in a new tab').getAttribute('href')).toBe('https://handbook.example.com/');
  expect(card('cli').textContent).toContain('npm run cli');
  expect(button('Open in Relay: cli').getAttribute('href')).toBe('#/p/cli/preview');
  expect(card('bare').textContent).toContain('Not configured');
  expect(button('Configure in Relay: bare preview').getAttribute('href')).toBe('#/p/bare/preview');
  act(() => app.root.unmount());
});

test('Start and Stop call preview.control for the project, show as pending, and a refusal stays in an alert', async () => {
  const app = renderLauncher();
  app.projects('idle', 'up');
  app.show('idle', status('stopped'));
  app.show('up', status('running'));
  act(() => button('Start idle').click());
  expect(app.controls().at(-1)).toMatchObject({ projectId: 'idle', call: { input: { action: 'start' } } });
  expect(button('Start idle').getAttribute('aria-busy')).toBe('true');
  await act(async () => app.say({ type: 'rpc.error', callId: app.controls().at(-1)?.callId, error: { code: 'failed', message: 'Port 5173 is already in use.' } }));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');
  act(() => button('Dismiss notification').click());
  expect(document.querySelector('[role="alert"]')).toBeNull();

  act(() => button('Stop up').click());
  expect(app.controls().at(-1)).toMatchObject({ projectId: 'up', call: { input: { action: 'stop' } } });
  expect(card('up').textContent).toContain('Stopping…');
  expect(button('Stop up').disabled).toBe(true);
  act(() => app.root.unmount());
});

test('a finished Stop reads Stopping… until the preview view shows it, while a refused one or a newer run is live at once', async () => {
  const app = renderLauncher();
  app.projects('up');
  app.show('up', status('running', 'web-process', { startedAt: 1 }));
  const stop = async (reply: object) => {
    act(() => button('Stop up').click());
    await act(async () => app.say({ callId: app.controls().at(-1)?.callId, ...reply }));
  };
  const done = { type: 'rpc.answer', answer: { name: 'preview.control', output: { ok: true } } };

  await stop({ type: 'rpc.error', error: { code: 'failed', message: 'busy' } });
  expect(button('Stop up').disabled).toBe(false);

  await stop(done);
  expect(card('up').textContent).toContain('Stopping…');
  expect(button('Open up preview').disabled).toBe(true);
  app.show('up', status('stopped'));
  expect(card('up').textContent).toContain('Stopped');
  expect(button('Start up').disabled).toBe(false);
  // later runs, started from anywhere, are not taken for the stopped one
  app.show('up', status('starting'));
  expect(card('up').textContent).toContain('Starting…');

  app.show('up', status('running', 'web-process', { startedAt: 2 }));
  await stop(done);
  app.show('up', status('running', 'web-process', { startedAt: 3 }));
  expect(button('Stop up').disabled).toBe(false);
  act(() => app.root.unmount());
});

test('while offline the last known status is kept and every control is off', () => {
  const app = renderLauncher(true);
  app.projects('up');
  app.show('up', status('running'));
  expect(text()).toContain('Offline');
  expect(document.querySelector('[data-slot="owner-surface"][data-code="problem.relay_unreachable"]')?.textContent).toContain('Showing what was running');
  expect(card('up').textContent).toContain('Was running');
  expect(button('Stop up').disabled).toBe(true);
  expect(button('Open up preview').disabled).toBe(true);
  act(() => app.root.unmount());
});
