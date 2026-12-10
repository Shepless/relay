// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { Releases } from './Releases';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly type: string; readonly subId?: string; readonly view?: { readonly name: string } };

const roots: Root[] = [];

/** `Releases` on a fake wire; `show` pushes a view to the screen. */
function render(projectId: string | null) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><Releases projectId={projectId} /></TransportProvider>));
  let rev = 0;
  return {
    show: (name: string, value: object) =>
      act(async () => {
        const subId = sent.findLast((message) => message.type === 'view.sub' && message.view?.name === name)?.subId;
        events?.message(JSON.stringify({ type: 'view.patch', subId, rev: (rev += 1), view: { name, value } }));
      }),
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = '';
});

test('with no project it asks for one; with one it shows that project\'s releases', async () => {
  render(null);
  expect(document.body.textContent).toContain('Choose a project in the sidebar to see its releases.');
  document.body.innerHTML = '';

  const screen = render('p1');
  expect(document.querySelector('h1')?.textContent).toBe('Releases');
  expect(document.body.textContent).toContain('Loading releases…');
  await screen.show('releases', { releases: [{
    releaseId: 'r1', milestoneId: '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b', milestoneCode: 'M6', milestoneTitle: 'Work screen', version: '3.6.0', state: 'awaiting_gate',
    notes: '- Board', notYet: false, notYetNote: null, steps: [], commitId: null, releasedAt: null, updatedAt: Date.now(),
  }] });
  expect(document.body.textContent).toContain('Release 3.6.0');
});
