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
