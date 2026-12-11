// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { AppShell } from '../layouts/AppShell';
import { parseHash } from '../layouts/nav';
import { SlideOverProvider } from '../layouts/slide-over';
import type { FrameScheduler } from '../transport/raf-batcher';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { Preview } from './Preview';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// Radix Select scrolls its chosen item into view and captures the pointer; jsdom has neither.
Element.prototype.scrollIntoView = () => undefined;
Element.prototype.hasPointerCapture = () => false;

type Sent = { readonly type: string; readonly subId?: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string }; readonly stream?: object };

// The server lists the project's own checkout first, as its null target, then its other worktrees.
const OWN = { branch: 'main', path: '/work/p-a' };
const FEATURE = { branch: 'feature/login', path: '/work/p-a-login' };
const status = (state: string, extra: object = {}) => ({
  state,
  url: state === 'running' ? 'http://p-a.preview.test/' : null,
  pinned: false,
  services: [],
  adapter: 'web-process',
  target: null,
  targets: [OWN, FEATURE],
  ...extra,
});

/** The Preview page in the shell on a socket over a fake wire: `sent` is what it sent, `say` answers as the server. */
function renderPreview() {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void; closed(): void } | undefined;
  let frame: (() => void) | undefined;
  const frames: FrameScheduler = { request: (callback) => ((frame = callback), 1), cancel: () => (frame = undefined) };
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames,
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const say = (message: object) => act(() => events?.message(JSON.stringify(message)));
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  const mount = (projectId: string) =>
    act(() =>
      root.render(
      <TransportProvider socket={socket}>
        <TooltipProvider>
          <SlideOverProvider>
            <AppShell location={parseHash(`#/p/${projectId}/preview`)} contextSwitcher={null} version={null} updateTo={null} settingsCloseHref="#/home">
              <Preview projectId={projectId} />
            </AppShell>
          </SlideOverProvider>
        </TooltipProvider>
      </TransportProvider>,
      ),
    );
  mount('p-a');
  const subOf = (name: string) => sent.findLast((message) => message.view?.name === name || (message.type === 'stream.sub' && name === 'previewLog'))?.subId;
  const show = (value: object, rev: number) => say({ type: 'view.patch', subId: subOf('preview'), rev, view: { name: 'preview', value } });
  const calls = (name: string) => sent.filter((message) => message.call?.name === name);
  const answer = async (name: string, output: object) => {
    const call = calls(name).at(-1);
    await act(async () => events?.message(JSON.stringify({ type: 'rpc.answer', callId: call?.callId, answer: { name, output } })));
  };
  const flush = () => act(() => frame?.());
  return { root, mount, sent, say, subOf, show, calls, answer, flush };
}

const control = (label: string) => {
  const found = document.querySelector<HTMLElement>(`[role="toolbar"] [aria-label="${label}"]`);
  if (found === null) throw new Error(`no toolbar control ${label}`);
  return found;
};
/** The one element matching `selector`; the test fails if there is none. */
function find(selector: string, within: ParentNode = document): HTMLElement {
  const element = within.querySelector<HTMLElement>(selector);
  if (element === null) throw new Error(`nothing matches ${selector}`);
  return element;
}
const textOf = (selector: string) => find(selector).textContent;
const click = (element: HTMLElement) => act(() => element.click());
const press = (element: HTMLElement, key: string) => act(() => void element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));

afterEach(() => {
  document.body.innerHTML = '';
});

test('Preview fills the main workspace edge to edge with a slim toolbar, frames the product at Desktop, Tablet or Mobile width, and stays within 390 px', () => {
  const screen = renderPreview();
  expect(textOf('[role="status"]')).toContain('Reading the preview');
  // A preview that cannot be read says why, not "reading" for ever, and reads it afresh on Try again.
  screen.say({ type: 'sub.error', subId: screen.subOf('preview'), error: { code: 'failed', message: 'The project engine stopped' } });
  expect(textOf('main [role="alert"]')).toContain('The project engine stopped');
  const failedSub = screen.subOf('preview');
  click(Array.from(document.querySelectorAll<HTMLElement>('main button')).find((each) => each.textContent.includes('Try again')) ?? document.body);
  expect(screen.subOf('preview')).not.toBe(failedSub);
  screen.show(status('running'), 1);

  const page = find('main > div > div');
  expect(page.className).toContain('h-full');
  expect(page.className).not.toMatch(/\bp[xy]?-\d/);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  for (const label of ['Branch or worktree', 'Open in new tab', 'Desktop', 'Tablet', 'Mobile', 'Stop', 'Restart', 'Refresh', 'Keep running', 'Logs & backups']) control(label);
  expect(control('Open in new tab').getAttribute('href')).toBe('http://p-a.preview.test/');
  expect(textOf('[role="toolbar"]')).toContain('web-process');
  expect(find('[role="toolbar"] label').className).toContain('whitespace-nowrap');
  expect(find('iframe').getAttribute('src')).toBe('http://p-a.preview.test/');

  // The frame narrows to the device width but never sets one, so it shrinks with a 390 px screen.
  click(control('Mobile'));
  const frame = find('[data-frame]');
  expect(frame.dataset['frame']).toBe('mobile');
  expect(frame.style.maxWidth).toBe('390px');
  expect(frame.style.width).toBe('');
  click(control('Tablet'));
  expect(frame.style.maxWidth).toBe('768px');
  // On a phone the toolbar wraps rather than scrolling sideways, and leaves out the frame toggle.
  expect(find('[role="toolbar"]').className).toContain('flex-wrap');
  expect(find('[role="group"][aria-label="Frame"]').className).toMatch(/\bhidden\b.*\bmd:flex\b/);

  screen.show(status('stopped'), 2);
  expect(document.querySelector('iframe')).toBeNull();
  expect(textOf('main [role="status"]')).toContain('The preview is stopped');
  expect(control('Open in new tab').hasAttribute('disabled')).toBe(true);
  act(() => screen.root.unmount());
});

test('target switching, Keep running, start/stop/restart/refresh call preview.control; the slide-over streams previewLog and backs up and restores data', async () => {
  const screen = renderPreview();
  screen.show(status('stopped'), 1);
  const controls = () => screen.calls('preview.control').map((message) => message.call?.input);

  // The own checkout is listed once, by its branch; a stopped preview starts on the picked branch, a running one restarts.
  const pick = () => {
    press(control('Branch or worktree'), 'Enter');
    const options = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
    expect(options.map((each) => each.textContent)).toEqual(['main', 'feature/login']);
    press(find('[role="option"][data-state="unchecked"]'), 'Enter');
  };
  expect(control('Branch or worktree').textContent).toContain('main');
  pick();
  expect(controls().at(-1)).toEqual({ action: 'start', target: FEATURE });
  await screen.answer('preview.control', { ok: true });
  screen.show(status('running', { target: FEATURE }), 2);
  expect(control('Branch or worktree').textContent).toContain('feature/login');
  pick();
  expect(controls().at(-1)).toEqual({ action: 'restart', target: null });
  await screen.answer('preview.control', { ok: true });

  click(control('Keep running'));
  expect(controls().at(-1)).toEqual({ action: 'pin', pinned: true });
  await screen.answer('preview.control', { ok: true });
  for (const [label, action] of [['Restart', 'restart'], ['Refresh', 'refresh'], ['Stop', 'stop']] as const) {
    const shown = find('iframe');
    click(control(label));
    expect(controls().at(-1)).toEqual({ action });
    await screen.answer('preview.control', { ok: true });
    // The same address after a refresh is a new page: the frame loads it again.
    if (action === 'refresh') expect(find('iframe')).not.toBe(shown);
  }
  screen.show(status('stopped', { target: FEATURE }), 3);
  click(control('Start'));
  expect(controls().at(-1)).toEqual({ action: 'start' });
  // A launch that hangs can still be stopped while it starts.
  screen.show(status('starting', { target: FEATURE }), 4);
  expect(control('Stop').hasAttribute('disabled')).toBe(false);
  await act(async () => screen.say({ type: 'rpc.error', callId: screen.calls('preview.control').at(-1)?.callId, error: { code: 'failed', message: 'port in use' } }));
  expect(textOf('[role="alert"]')).toBe('port in use');

  // The log is followed only while the slide-over shows it.
  expect(screen.sent.some((message) => message.type === 'stream.sub')).toBe(false);
  click(control('Logs & backups'));
  expect(screen.sent.find((message) => message.type === 'stream.sub')?.stream).toEqual({ name: 'previewLog', projectId: 'p-a' });
  const subId = screen.subOf('previewLog');
  screen.say({ type: 'stream.delta', subId, seq: 1, stream: { name: 'previewLog', chunk: { lines: ['listening on 5173'] } } });
  screen.say({ type: 'stream.delta', subId, seq: 2, stream: { name: 'previewLog', chunk: { lines: ['GET / 200'] } } });
  screen.flush();
  expect(textOf('[role="log"]')).toBe('listening on 5173\nGET / 200');

  const dialog = find('[role="dialog"]');
  const button = (text: string) => Array.from(dialog.querySelectorAll<HTMLElement>('button')).find((each) => each.textContent.trim() === text) ?? dialog;
  click(button('Back up data'));
  expect(screen.calls('preview.backup').at(-1)?.call?.input).toEqual({ op: 'backup' });
  await screen.answer('preview.backup', { backupId: 'b-1' });
  click(find('[aria-label="Restore b-1"]', dialog));
  expect(screen.calls('preview.backup').at(-1)?.call?.input).toEqual({ op: 'restore', backupId: 'b-1' });
  await screen.answer('preview.backup', { backupId: 'b-1' });
  expect(dialog.textContent).toContain('Restored b-1.');

  click(button('Close'));
  expect(screen.sent.at(-1)).toEqual({ type: 'stream.unsub', subId });

  // Changing project closes the drawer and its log with it.
  click(control('Logs & backups'));
  const reopened = screen.subOf('previewLog');
  screen.mount('p-b');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(screen.sent).toContainEqual({ type: 'stream.unsub', subId: reopened });
  act(() => screen.root.unmount());
});
