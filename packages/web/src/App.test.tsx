// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { App } from './App';
import type { ThemePreference } from './components/theme-preference';
import { RelaySocket } from './transport/ws';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The selector's dropdown and the page are out of scope: one button picks project p1, and the open page renders nothing.
vi.mock('./components/ProjectSelector', () => ({ ProjectSelector: ({ onSelect }: { onSelect: (projectId: string) => void }) => <button onClick={() => onSelect('p1')}>Pick p1</button> }));
vi.mock('./screens/Agents', () => ({ Agents: () => null }));

const MILESTONE = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';

type Sent = { readonly type: string; readonly subId?: string; readonly view?: { readonly name: string } };

afterEach(() => {
  document.body.innerHTML = '';
  window.location.hash = '';
});

test('the Triggers nav link and the phone menu button are dotted while the triggers view has unread runs, and clear live as they are read', async () => {
  window.location.hash = '#/agents';
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root.render(<App socket={socket} themePreference={{} as ThemePreference} />));
  const dotted = () => [
    Array.from(document.querySelectorAll<HTMLElement>('aside nav[aria-label="Project"] a')).filter((link) => link.querySelector('[aria-label="Unread"]') !== null).map((link) => link.textContent),
    document.querySelector('button[aria-label="Open navigation"] [aria-label="Unread"]') !== null,
  ];
  let rev = 0;
  const showTriggers = (unreadCount: number) =>
    act(async () => {
      const subId = sent.findLast((message) => message.type === 'view.sub' && message.view?.name === 'triggers')?.subId;
      events?.message(JSON.stringify({ type: 'view.patch', subId, rev: (rev += 1), view: { name: 'triggers', value: { triggers: [], unreadCount } } }));
    });

  expect(dotted()).toEqual([[], false]);
  act(() => document.querySelector<HTMLButtonElement>('aside button')?.click());
  await showTriggers(2);
  expect(dotted()).toEqual([['Triggers'], true]);
  await showTriggers(0);
  expect(dotted()).toEqual([[], false]);
  act(() => root.unmount());
});

test('the Releases nav link and the phone menu button are dotted while a release is awaiting the owner or held, and clear live when none is', async () => {
  window.location.hash = '#/agents';
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root.render(<App socket={socket} themePreference={{} as ThemePreference} />));
  const dotted = () => [
    Array.from(document.querySelectorAll<HTMLElement>('aside nav[aria-label="Project"] a')).filter((link) => link.querySelector('[aria-label="Unread"]') !== null).map((link) => link.textContent),
    document.querySelector('button[aria-label="Open navigation"] [aria-label="Unread"]') !== null,
  ];
  let rev = 0;
  const showReleases = (...states: string[]) =>
    act(async () => {
      const subId = sent.findLast((message) => message.type === 'view.sub' && message.view?.name === 'releases')?.subId;
      const releases = states.map((state, at) => ({
        releaseId: `r${at}`, milestoneId: MILESTONE, milestoneCode: null, milestoneTitle: 'Work screen', version: null, state, notes: '', notYet: false, notYetNote: null, steps: [],
        commitId: null, releasedAt: null, updatedAt: 1,
      }));
      events?.message(JSON.stringify({ type: 'view.patch', subId, rev: (rev += 1), view: { name: 'releases', value: { releases } } }));
    });

  act(() => document.querySelector<HTMLButtonElement>('aside button')?.click());
  await showReleases('released', 'running');
  expect(dotted()).toEqual([[], false]);
  await showReleases('awaiting_gate', 'released');
  expect(dotted()).toEqual([['Releases'], true]);
  await showReleases('held');
  expect(dotted()).toEqual([['Releases'], true]);
  await showReleases('released');
  expect(dotted()).toEqual([[], false]);
  act(() => root.unmount());
});

test('a server.lifecycle frame replaces the whole app with the update splash, which stays when the connection drops', () => {
  window.location.hash = '#/agents';
  let events: { opened(): void; message(text: string): void; closed(): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: () => undefined, close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root.render(<App socket={socket} themePreference={{} as ThemePreference} />));
  expect(document.querySelector('aside')).not.toBeNull();

  const lifecycle = { type: 'server.lifecycle', mode: 'updating', fromVersion: '3.10.0', toVersion: '3.11.0', startedAt: 1, fromBootId: 'old-boot' };
  act(() => events?.message(JSON.stringify(lifecycle)));
  const splashOnly = () => {
    expect(document.querySelector('h1')?.textContent).toBe('Updating Relay');
    expect(document.querySelector('aside')).toBeNull();
    expect(document.body.textContent).not.toMatch(/Choose a project|Reconnecting/);
  };
  splashOnly();
  act(() => events?.closed());
  splashOnly();
  expect(document.body.textContent).toContain('Previous server stopped');
  act(() => root.unmount());
});

test('the legacy Work Releases link opens the Releases page, and Work stays on Work', () => {
  const current = () => document.querySelector('aside [aria-current="page"]')?.textContent;
  const socket = new RelaySocket(() => ({ send: () => undefined, close: () => undefined }), { frames: { request: () => 1, cancel: () => undefined }, timer: () => () => undefined });
  window.location.hash = '#/work?tab=releases';
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root.render(<App socket={socket} themePreference={{} as ThemePreference} />));
  expect(current()).toBe('Releases');
  // jsdom delivers hashchange on a later task, so it is dispatched here
  act(() => {
    window.location.hash = '#/work?tab=roadmap';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  expect(current()).toBe('Work');
  act(() => root.unmount());
});
