// @vitest-environment jsdom
import { ADAPTER_CAPABILITIES, withDetails, type PreviewConfig, type SessionId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { AgentScopeProvider } from '../components/agent-scope';
import { AppShell } from '../layouts/AppShell';
import { parseHash } from '../layouts/nav';
import type { FrameScheduler } from '../transport/raf-batcher';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { EXIT_MS } from '../ui/presence';
import { BELOW_MD } from '../ui/use-media-query';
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
  surface: 'web',
  capabilities: ADAPTER_CAPABILITIES['web-process'].capabilities,
  config: null,
  adapter: 'web-process',
  target: null,
  targets: [OWN, FEATURE],
  ...extra,
});

/** The Preview page in the shell on a socket over a fake wire: `sent` is what it sent, `say` answers as the server. */
function renderPreview(phone = false, sessionId?: SessionId) {
  if (phone) (window as { matchMedia?: unknown }).matchMedia = (query: string) => ({ matches: query === BELOW_MD, addEventListener() {}, removeEventListener() {} });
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
        <AppShell location={parseHash(`#/p/${projectId}/preview`)} sidebarHeader={null} version={null} updateTo={null}>
          {sessionId ? (
            <AgentScopeProvider kind="workspace" projectId={projectId} sessionId={sessionId} targetPath={FEATURE.path} draftToAgent={vi.fn()}>
              <Preview projectId={projectId} />
            </AgentScopeProvider>
          ) : <Preview projectId={projectId} />}
        </AppShell>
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

/** The button, link or select trigger named `label` (by its text or its aria-label). */
const control = (label: string) => {
  const found = Array.from(document.querySelectorAll<HTMLElement>('button, a, [role="combobox"]')).find((each) => each.textContent.trim() === label || each.getAttribute('aria-label') === label);
  if (found === undefined) throw new Error(`no control ${label}`);
  return found;
};
/** The one element matching `selector`; the test fails if there is none. */
function find(selector: string, within: ParentNode = document): HTMLElement {
  const element = within.querySelector<HTMLElement>(selector);
  if (element === null) throw new Error(`nothing matches ${selector}`);
  return element;
}
const all = (selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector));
const textOf = (selector: string) => find(selector).textContent;
const click = (element: HTMLElement) => act(() => element.click());
/** Types into a controlled input the way a browser does. */
const type = (element: HTMLElement, value: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
const clickLine = (line: number, shiftKey = false) => act(() => void find(`[role="log"] > div:nth-of-type(${line})`).dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey })));
/** The inputs of every field labelled `label`, in page order. */
const fields = (label: string) => all('label').filter((each) => each.firstElementChild?.textContent === label).map((each) => find('input, textarea, [role="combobox"]', each));
// cancelable like a browser keydown, so a Radix layer's preventDefault is seen by later listeners
const press = (element: HTMLElement, key: string) => act(() => void element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
afterEach(() => { document.body.innerHTML = ''; window.location.hash = ''; delete (window as { matchMedia?: unknown }).matchMedia; });

/** Runs a `⋯` menu item the way a keyboard does (Radix opens a menu on Enter, never on a bare click). */
const menu = (item: string) => {
  press(control('More preview actions'), 'Enter');
  const found = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((each) => each.textContent.startsWith(item));
  if (found === undefined) throw new Error(`no menu item ${item}`);
  return found;
};
const SESSION = '3f0a1c52-7b1e-4c1d-9a55-0d2f6e8b1a10';
const WEB_CONFIG: PreviewConfig = { kind: 'web-process', services: [{ name: 'web', command: 'npm run dev', port: 'auto', entry: true }] };
const CONSOLE_CONFIG: PreviewConfig = { kind: 'console', name: 'worker', command: 'npm run worker', args: ['--queue=emails'] };
const web = (state: string, extra: object = {}) => status(state, { config: WEB_CONFIG, ...extra });
const consoleStatus = (state: string, extra: object = {}) =>
  status(state, { surface: 'console', adapter: 'console', capabilities: ADAPTER_CAPABILITIES.console.capabilities, config: CONSOLE_CONFIG, url: null, services: [{ name: 'worker', state, pid: 48213 }], ...extra });
const DETECTION = {
  source: 'package.json',
  detectedAt: 1,
  items: [{ id: 'web', name: 'acme-web', framework: 'Vite', stackIcon: 'vite', cwd: 'apps/web', command: 'npm run dev', port: 'auto', role: 'http_entry', detail: '' }],
  suggested: WEB_CONFIG,
};
test('retry resubscribes, device controls resize the sandbox and stopping disables navigation', () => {
  const screen = renderPreview();
  expect(find('main [role="status"]').getAttribute('aria-label')).toBe('Reading the preview');
  expect(find('main').textContent).not.toContain('Reading the preview…');
  screen.say({ type: 'sub.error', subId: screen.subOf('preview'), error: { code: 'failed', message: 'The project engine stopped' } });
  expect(textOf('main [role="alert"]')).toContain('Something went wrong on Relay’s side.');
  const failedSub = screen.subOf('preview');
  click(control('Try again'));
  expect(screen.subOf('preview')).not.toBe(failedSub);
  screen.show(web('running'), 1);
  expect(find('iframe').getAttribute('src')).toBe('http://p-a.preview.test/');
  expect(find('iframe').getAttribute('sandbox')).not.toContain('allow-top-navigation');
  click(control('Mobile'));
  const frame = find('[data-frame]');
  expect([frame.dataset['frame'], frame.style.maxWidth, frame.style.width]).toEqual(['mobile', '390px', '']);
  click(control('Tablet'));
  expect(frame.style.maxWidth).toBe('768px');
  screen.show(web('stopped'), 7);
  expect(control('Open in new tab').hasAttribute('disabled')).toBe(true);
  act(() => screen.root.unmount());
});

test.each([[false], [true]])('first run (phone: %s): detects the stack, then Auto-detect saves it, Ask Lead goes to chat, Configure manually opens settings', async (phone) => {
  const screen = renderPreview(phone);
  screen.show(status('stopped'), 1);
  if (!phone) expect(find('header button[disabled]').textContent).toBe('Start');
  await act(async () => screen.say({ type: 'rpc.error', callId: screen.calls('preview.detect').at(-1)?.callId, error: { code: 'failed', message: 'scan failed' } }));
  expect(textOf('[aria-label="Detected stack"] [role="alert"]')).toContain('Something went wrong on Relay’s side.');
  click(control('Try again'));
  expect(screen.calls('preview.detect')).toHaveLength(2);
  await screen.answer('preview.detect', DETECTION);
  click(control('Auto-detect'));
  expect(screen.calls('preview.configure').at(-1)?.call?.input).toEqual({ config: WEB_CONFIG, startNew: true });
  click(control('Ask Lead to configure'));
  expect(screen.calls('chat.open').at(-1)?.call?.input).toEqual({ kind: 'lead' });
  await screen.answer('chat.open', { sessionId: SESSION });
  expect(screen.calls('chat.send').at(-1)?.call?.input).toEqual({ kind: 'message', sessionId: SESSION, text: expect.stringContaining('acme-web') });
  expect(screen.calls('preview.annotate')).toHaveLength(0);
  await screen.answer('chat.send', { ok: true });
  click(control('Configure manually'));
  act(() => screen.root.unmount());
});
test('workspace setup asks its own agent directly and never opens Lead or starts the project preview', async () => {
  const screen = renderPreview(false, SESSION as SessionId);
  screen.show(status('stopped'), 1);
  click(control('Ask agent to configure'));
  expect(screen.calls('chat.open')).toHaveLength(0);
  expect(screen.calls('chat.send').at(-1)?.call?.input).toEqual({ kind: 'message', sessionId: SESSION, text: expect.stringContaining('Preview') });
  await screen.answer('chat.send', { ok: true });
  expect(textOf('main')).toContain('Sent to agent');
  expect(textOf('main')).not.toContain('Open Lead chat');
  expect(screen.calls('preview.configure')).toHaveLength(0);
  expect(screen.calls('preview.control')).toHaveLength(0);
  act(() => screen.root.unmount());
});

test('a running preview whose source moved on offers inline Update in the header pill, and it clears once current', () => {
  const screen = renderPreview();
  screen.show(web('running', { sourceUpdated: true }), 1);
  expect(find('header').textContent).toContain('Update');
  expect(find('main').textContent).not.toContain('Source updated');
  click(control('Update'));
  expect(screen.calls('preview.control').at(-1)?.call?.input).toEqual({ action: 'restart' });
  screen.show(web('running'), 2);
  expect(find('header').textContent).not.toContain('Update');
  act(() => screen.root.unmount());
});
test('a rejected workspace start opens the workspace log from the toast without navigating', async () => {
  const route = `#/p/p-a/work?worktree=${SESSION}`;
  window.history.replaceState(null, '', route);
  const screen = renderPreview(false, SESSION as SessionId);
  screen.show(web('stopped'), 1);
  const start = screen.calls('preview.control').at(-1);
  expect(start?.call?.input).toMatchObject({ action: 'start', sessionId: SESSION });
  await act(async () => screen.say({
    type: 'rpc.error', callId: start?.callId,
    error: { code: 'invalid', message: 'That folder can’t be used', reason: 'preview_folder_unusable', params: { folder: 'missing' } },
  }));
  click(within(find('[data-variant="toast"]'), 'Open logs'));
  expect(window.location.hash).toBe(route);
  expect(screen.sent.findLast(message => message.type === 'stream.sub')?.stream)
    .toEqual({ name: 'previewLog', projectId: 'p-a', sessionId: SESSION });
  act(() => screen.root.unmount());
});

test('failed previews offer recovery and keep command output under technical details', async () => {
  const screen = renderPreview(true);
  screen.show(web('failed', { lastExitCode: 2, lastError: 'boom' }), 1);
  expect(textOf('main section')).toContain('Preview stopped running');
  expect(textOf('main section')).not.toContain('boom');
  click(within(find('main section'), 'Restart'));
  expect(screen.calls('preview.control').at(-1)?.call?.input).toEqual({ action: 'restart' });
  await screen.answer('preview.control', { ok: true });
  screen.show(web('failed', { lastExitCode: 127, lastError: withDetails('The run command didn’t work.', 'exited with 127: sh: vitee: not found') }), 2);
  expect(textOf('main section')).toContain('Configure');
  click(control('Technical details'));
  expect(find('main section pre').textContent).toContain('exited with 127: sh: vitee: not found');
  click(control('Open logs'));
  expect(screen.sent.findLast(message => message.type === 'stream.sub')?.stream).toMatchObject({ name: 'previewLog', projectId: 'p-a' });
  act(() => screen.root.unmount());
});

/** Streams `lines` into the console's log. */
const output = (screen: ReturnType<typeof renderPreview>, lines: readonly string[], seq = 1) => {
  screen.say({ type: 'stream.delta', subId: screen.subOf('previewLog'), seq, stream: { name: 'previewLog', chunk: { lines } } });
  screen.flush();
};
test('desktop Console: ANSI lines, Shift-click range to a floating send bar, annotate and stdin payloads, header facts, Clear', async () => {
  const screen = renderPreview();
  screen.show(consoleStatus('running', { lastExitCode: 1 }), 1);
  expect(document.querySelector('iframe')).toBeNull();
  const cmdPill = find('header [aria-label="Command"]').textContent;
  expect(cmdPill).toContain('npm run worker --queue=emails');
  expect(cmdPill).toContain('pid 48213');
  expect(cmdPill).toContain('exit 1');
  output(screen, ['boot', '\x1b[31mfailed\x1b[0m job 7', 'retrying']);
  clickLine(1);
  clickLine(2); // a plain click moves the selection on a desktop; only Shift extends it
  expect(all('[role="log"] > div[aria-selected="true"]')).toHaveLength(1);
  clickLine(3, true);
  expect(all('[role="log"] > div[aria-selected="true"]').map((each) => each.textContent)).toEqual(['2failed job 7', '3retrying']);
  expect(document.querySelector('[aria-label="Tag"]')).toBeNull();
  const noteField = find('[aria-label="Note for Lead"]');
  expect(noteField.getAttribute('placeholder')).toBe('Add feedback…');
  type(noteField, 'why?');
  click(control('Send to Lead'));
  expect(screen.calls('preview.annotate').at(-1)?.call?.input).toEqual({ kind: 'console', fromLine: 2, toLine: 3, lines: ['failed job 7', 'retrying'], tag: 'bug', note: 'why?', command: 'npm run worker --queue=emails', target: null, exitCode: null });
  // clearing (unmounting the bar) then selecting anew survives the older call's answer
  click(control('Clear selection'));
  clickLine(1);
  await screen.answer('preview.annotate', { sessionId: SESSION, screenshotPath: null, messageSent: true });
  expect(find('[role="log"] > div[aria-selected="true"]').textContent).toContain('boot');
  click(control('Clear selection'));
  expect(document.querySelector('[aria-label="Send selection to Lead"]')).toBeNull();
  const stdin = find('input[aria-label="Standard input"]');
  expect(stdin.getAttribute('maxlength')).toBe('4095');
  type(stdin, 'yes');
  click(control('Send'));
  expect(screen.calls('preview.control').at(-1)?.call?.input).toEqual({ action: 'stdin', data: 'yes\n' });
  await screen.answer('preview.control', { ok: true });
  click(control('Clear'));
  expect(screen.calls('preview.control').at(-1)?.call?.input).toEqual({ action: 'clearLogs' });
  await screen.answer('preview.control', { ok: true });
  screen.show(consoleStatus('stopped', { lastExitCode: 0 }), 2);
  expect(document.querySelector('[role="log"]')).not.toBeNull();
  expect(document.querySelector('input[aria-label="Standard input"]')).toBeNull();
  screen.show(consoleStatus('starting', { lastExitCode: 0 }), 3);
  expect([document.querySelector('[role="log"]'), textOf('main [role="status"]')]).toEqual([null, expect.stringContaining('Starting preview')]);
  expect(find('main [role="status"] .lucide-loader-circle').getAttribute('class')).toContain('motion-safe:animate-spin');
  screen.show(consoleStatus('failed', { lastExitCode: 0, services: [], lastError: '\x1b[31mspawn npm ENOENT\x1b[0m' }), 4);
  click(control('Technical details'));
  expect([document.querySelector('[role="log"]'), textOf('main section'), find('main section pre').textContent]).toEqual([null, expect.stringContaining('Preview stopped running'), 'spawn npm ENOENT']);
  expect(textOf('main section')).not.toContain('code 0');
  screen.show(consoleStatus('stopped', { lastExitCode: 0, services: [] }), 5);
  act(() => screen.root.unmount());
});
test('phone Console: tap-range selection docks the send bar over stdin, lines past the window keep their numbers', () => {
  const screen = renderPreview(true);
  screen.show(consoleStatus('running'), 1);
  expect(find('header').contains(control('Re-run'))).toBe(true);
  output(screen, Array.from({ length: 2003 }, (_, index) => `line ${index + 1}`));
  clickLine(1);
  clickLine(3);
  expect(find('[role="log"] > div[aria-selected="true"]').textContent).toBe('4line 4');
  expect(all('[role="log"] > div[aria-selected="true"]')).toHaveLength(3);
  expect(document.querySelector('[aria-label="Tag"]')).toBeNull();
  expect(find('[aria-label="Send selection to Lead"]').textContent).toContain('Lines 4–6');
  output(screen, ['line 2004', 'line 2005', 'line 2006'], 2); // the selected 4–6 slide out of the kept 2000
  expect(control('Send to Lead').hasAttribute('disabled')).toBe(true);
  expect(document.querySelector('input[aria-label="Standard input"]')).toBeNull();
  click(control('Clear selection'));
  expect(document.querySelector('input[aria-label="Standard input"]')).not.toBeNull();
  act(() => screen.root.unmount());
});
test('External: a sandboxed frame, or a hand-off card with its integration, URL, copy and link; a non-http address is never framed', async () => {
  const screen = renderPreview();
  const external = (embedMode: string, extra: object = {}) =>
    status('running', { surface: 'embed', adapter: 'external', capabilities: ADAPTER_CAPABILITIES.external.capabilities, url: 'https://figma.example/file', config: { kind: 'external', integrationKey: 'figma', embedMode }, externalAvailable: true, ...extra });
  screen.show(external('iframe'), 1);
  expect(find('iframe').getAttribute('sandbox')).not.toContain('allow-top-navigation');
  expect(document.querySelector('[aria-label="Width"]')).toBeNull();
  screen.show(external('handoff'), 2);
  expect([document.querySelector('iframe'), textOf('main [role="status"]')]).toEqual([null, expect.stringContaining('figma')]);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
  await act(async () => control('Copy').click());
  const written: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (text: string) => (written.push(text), Promise.resolve()) } });
  await act(async () => control('Copy').click());
  expect(written).toEqual(['https://figma.example/file']);
  screen.show(external('iframe', { externalAvailable: false }), 3);
  expect([document.querySelector('iframe'), textOf('main [role="status"]')]).toEqual([null, expect.stringContaining('cannot be reached')]);
  screen.show(external('iframe', { url: 'javascript:alert(1)' }), 4);
  expect([document.querySelector('iframe'), document.querySelector('main a[href^="javascript"]')]).toEqual([null, null]);
  screen.show(external('iframe', { url: null }), 5); // running with no address: says so, not a provider outage or the starting checklist
  act(() => screen.root.unmount());
});
test('the Dev Bridge counts only messages from the frame itself at the preview origin: route and errors reach the toolbar and Logs', async () => {
  const screen = renderPreview();
  screen.show(web('running', { url: 'http://p-a.preview.test/' }), 1);
  const frame = find('iframe') as HTMLIFrameElement;
  const post = (data: object, origin = 'http://p-a.preview.test', source: MessageEventSource | null = frame.contentWindow) =>
    act(() => void window.dispatchEvent(new MessageEvent('message', { data: { __relayDevBridge: 1, ...data }, origin, source })));
  post({ type: 'route', route: '/evil' }, 'http://other.test');
  post({ type: 'route', route: '/evil' }, 'null');
  post({ type: 'route', route: '/evil' }, 'http://p-a.preview.test', window);
  post({ type: 'console', level: 'warn', message: 'meh' });
  expect(find('header').textContent).not.toContain('/evil');
  post({ type: 'route', route: '/billing' });
  post({ type: 'console', level: 'error', message: 'bad' });
  post({ type: 'network', status: 500 });
  post({ type: 'network', status: 200 });
  expect(find('header').textContent).toContain('/billing');
  expect(control('Logs, 2 console errors').textContent).toContain('2');
  click(control('Reload'));
  await screen.answer('preview.control', { ok: true });
  expect(find('header').textContent).not.toContain('/billing');
  post({ type: 'error', message: 'bad' });
  screen.show(web('running', { url: 'http://p-a.preview.test/', startedAt: 99 }), 2);
  // so is Stop then Start on the same address
  post({ type: 'error', message: 'bad' });
  click(control('Stop'));
  await screen.answer('preview.control', { ok: true });
  screen.show(web('stopped'), 3);
  click(control('Start'));
  await screen.answer('preview.control', { ok: true });
  screen.show(web('running', { url: 'http://p-a.preview.test/', startedAt: 99 }), 4);
  act(() => screen.root.unmount());
});
test('target switching, Keep running, start/stop/restart/reload call preview.control; the sheet streams previewLog', async () => {
  const screen = renderPreview();
  expect(screen.sent.find((entry) => entry.view)?.view).toEqual({ name: 'preview', projectId: 'p-a' });
  screen.show(web('stopped'), 1);
  expect(screen.calls('preview.control')).toHaveLength(0);
  const controls = () => screen.calls('preview.control').map((message) => message.call?.input);
  const pick = () => {
    press(control('Branch or worktree'), 'Enter');
    press(find('[role="option"][data-state="unchecked"]'), 'Enter');
  };
  pick();
  expect(controls().at(-1)).toEqual({ action: 'start', target: FEATURE });
  await screen.answer('preview.control', { ok: true });
  screen.show(web('running', { target: FEATURE }), 2);
  pick();
  expect(controls().at(-1)).toEqual({ action: 'restart', target: null });
  await screen.answer('preview.control', { ok: true });
  click(menu('Keep running'));
  expect(controls().at(-1)).toEqual({ action: 'pin', pinned: true });
  await screen.answer('preview.control', { ok: true });
  for (const [run, action] of [[() => click(menu('Restart')), 'restart'], [() => click(control('Reload')), 'refresh'], [() => click(control('Stop')), 'stop']] as const) {
    const shown = find('iframe');
    run();
    expect(controls().at(-1)).toEqual({ action });
    await screen.answer('preview.control', { ok: true });
    // Only refresh increments reloads immediately; restart waits for server status.startedAt so it never double-remounts.
    if (action === 'refresh') expect(find('iframe')).not.toBe(shown);
    else expect(find('iframe')).toBe(shown);
  }
  screen.show(web('stopped', { target: FEATURE }), 3);
  click(control('Start'));
  expect(controls().at(-1)).toEqual({ action: 'start' });
  screen.show(web('starting', { target: FEATURE }), 4);
  expect(control('Stop').hasAttribute('disabled')).toBe(false);
  await act(async () => screen.say({ type: 'rpc.error', callId: screen.calls('preview.control').at(-1)?.callId, error: { code: 'failed', message: 'port in use' } }));
  expect(textOf('main [role="alert"]')).toContain('Something went wrong on Relay’s side.');
  click(control('Dismiss notification'));
  expect(document.querySelector('main [role="alert"]')).toBeNull();
  expect(screen.sent.some((message) => message.type === 'stream.sub')).toBe(false);
  click(control('Logs'));
  expect(screen.sent.find((message) => message.type === 'stream.sub')?.stream).toEqual({ name: 'previewLog', projectId: 'p-a' });
  const subId = screen.subOf('previewLog');
  output(screen, ['listening on 5173'], 1);
  output(screen, ['GET / 200'], 2);
  // the log stays subscribed while its drawer slides away, then is let go
  vi.useFakeTimers();
  click(control('Close'));
  act(() => vi.advanceTimersByTime(EXIT_MS));
  vi.useRealTimers();
  expect(screen.sent.at(-1)).toEqual({ type: 'stream.unsub', subId });
  // Changing project closes the sheet and its log with it.
  click(control('Logs'));
  const reopened = screen.subOf('previewLog');
  screen.mount('p-b');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(screen.sent).toContainEqual({ type: 'stream.unsub', subId: reopened });
  act(() => screen.root.unmount());
});
test('ConfigureSheet: four surfaces, live duplicate-port validation, Dev Bridge, Save and Save & Restart call preview.configure', async () => {
  const screen = renderPreview();
  screen.show(web('stopped', { externalAvailable: false }), 1);
  click(menu('Configure'));
  const surfaces = all('[role="radiogroup"][aria-label="Surface"] [role="radio"]');
  expect(surfaces.map((each) => each.hasAttribute('disabled'))).toEqual([false, false, false, true]);
  expect(surfaces[0]?.getAttribute('aria-checked')).toBe('true');
  // two services on one port: the second says so under its port, and nothing can be saved
  type(find('input[aria-label="Port of web"]'), '3000');
  click(control('Add service'));
  type(all('input[aria-label="Service name"]')[1] as HTMLElement, 'api');
  type(fields('Command')[1] as HTMLElement, 'npm run api');
  type(find('input[aria-label="Port of api"]'), '3000');
  expect(control('Save').hasAttribute('disabled')).toBe(true);
  expect(control('Save & Restart').hasAttribute('disabled')).toBe(true);
  type(find('input[aria-label="Port of api"]'), 'auto');
  click(control('Save'));
  expect(screen.calls('preview.configure').at(-1)?.call?.input).toEqual({
    config: { kind: 'web-process', devBridge: false, services: [{ name: 'web', command: 'npm run dev', port: 3000, entry: true }, { name: 'api', command: 'npm run api', port: 'auto' }] },
    startNew: false,
  });
  await screen.answer('preview.configure', { ok: true });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  // Compose with the Dev Bridge on, saved and restarted; the other surfaces swap their editors in
  click(menu('Configure'));
  click(all('[role="radiogroup"][aria-label="Surface"] [role="radio"]')[2] as HTMLElement);
  expect(fields('Command')).toHaveLength(1);
  expect(document.querySelector('[role="switch"]')).toBeNull(); // the Dev Bridge is for web only
  click(all('[role="radiogroup"][aria-label="Surface"] [role="radio"]')[1] as HTMLElement);
  click(control('Proxy Dev Bridge'));
  click(control('Save & Restart'));
  expect(screen.calls('preview.configure').at(-1)?.call?.input).toEqual({ config: { kind: 'web-compose', composeFile: 'docker-compose.yml', devBridge: true }, startNew: true });
  await screen.answer('preview.configure', { ok: true });
  act(() => screen.root.unmount());
});
test('LogsSheet: service and Browser console chips, pause and resume, ANSI-stripped copy', async () => {
  const screen = renderPreview();
  const written: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: (text: string) => (written.push(text), Promise.resolve()) }, configurable: true });
  screen.show(web('running', { services: [{ name: 'api', state: 'running' }, { name: 'web', state: 'running' }] }), 1);
  const frame = find('iframe') as HTMLIFrameElement;
  const post = (data: object) => act(() => void window.dispatchEvent(new MessageEvent('message', { data: { __relayDevBridge: 1, ...data }, origin: 'http://p-a.preview.test', source: frame.contentWindow })));
  post({ type: 'console', level: 'error', message: 'TypeError: amount' });
  post({ type: 'network', status: 500, method: 'GET', url: '/v1/invoices' });
  click(control('Logs, 2 console errors'));
  const chips = () => all('[role="radiogroup"][aria-label="Filter by source"] [role="radio"]');
  expect(textOf('[role="log"]')).toContain('TypeError: amount');
  output(screen, ['\u001b[32mready\u001b[0m', 'GET / 200'], 1);
  click(chips()[1] as HTMLElement);
  expect(screen.sent.findLast((message) => message.type === 'stream.sub')?.stream).toEqual({ name: 'previewLog', projectId: 'p-a', service: 'api' });
  output(screen, ['api up'], 1);
  click(chips()[3] as HTMLElement);
  expect(all('[role="log"] > div')).toHaveLength(2);
  click(chips()[0] as HTMLElement);
  output(screen, ['\u001b[32mready\u001b[0m'], 1);
  click(control('Pause stream'));
  output(screen, ['late line'], 2);
  click(control('Copy logs'));
  expect(written.at(-1)).toContain('ready');
  expect(written.at(-1)).not.toContain('\u001b');
  click(control('Resume stream'));
  act(() => screen.root.unmount());
});
test('MobileControlsSheet at 390px: branch, address, services, actions, Keep running, Stop and Configure; Console, Failed and First-run variants', async () => {
  const screen = renderPreview(true);
  const controls = () => screen.calls('preview.control').map((message) => message.call?.input);
  screen.show(web('running', { sourceUpdated: true, services: [{ name: 'api', state: 'running' }, { name: 'web', state: 'failed', exitCode: 1 }] }), 1);
  expect(find('header').contains(control('Source updated, restart'))).toBe(true);
  click(control('Preview controls'));
  expect(textOf('[role="dialog"] [role="status"]')).toContain('Source updated');
  click(within(find('[role="dialog"] [role="status"]'), 'Restart'));
  expect(controls().at(-1)).toEqual({ action: 'restart' });
  await screen.answer('preview.control', { ok: true });
  click(control('Keep running'));
  expect(controls().at(-1)).toEqual({ action: 'pin', pinned: true });
  await screen.answer('preview.control', { ok: true });
  click(control('Reload'));
  expect(controls().at(-1)).toEqual({ action: 'refresh' });
  await screen.answer('preview.control', { ok: true });
  click(control('Stop'));
  expect(controls().at(-1)).toEqual({ action: 'stop' });
  await screen.answer('preview.control', { ok: true });
  click(control('Configure'));
  click(control('Cancel'));
  screen.show(consoleStatus('running'), 2);
  click(control('Preview controls'));
  click(control('Clear'));
  expect(controls().at(-1)).toEqual({ action: 'clearLogs' });
  await screen.answer('preview.control', { ok: true });
  click(control('Close'));
  screen.show(web('failed', { lastExitCode: 1 }), 3);
  click(control('Preview controls'));
  click(control('Start'));
  expect(controls().at(-1)).toEqual({ action: 'restart' });
  click(control('Close'));
  screen.show(status('stopped'), 4);
  click(control('Preview controls'));
  expect(control('Start').hasAttribute('disabled')).toBe(true);
  click(control('Configure'));
  act(() => screen.root.unmount());
});
test('web-process: start and restart do not double-remount the iframe or previewLog stream; refresh remounts even when startedAt is unchanged', async () => {
  const screen = renderPreview();
  const logSubs = () => screen.sent.filter((message) => message.type === 'stream.sub').length;
  screen.show(web('running', { startedAt: 100 }), 1);
  click(control('Logs'));
  expect(logSubs()).toBe(1);
  // Restart: RPC answer does not remount; server startedAt update remounts iframe and previewLog once.
  const frame1 = find('iframe');
  click(menu('Restart'));
  await screen.answer('preview.control', { ok: true });
  expect(find('iframe')).toBe(frame1);
  expect(logSubs()).toBe(1);
  screen.show(web('running', { startedAt: 200 }), 2);
  const frame2 = find('iframe');
  expect(frame2).not.toBe(frame1);
  expect(logSubs()).toBe(2);
  // Start from stopped: RPC answer and starting (without startedAt) do not add an extra previewLog resubscription before startedAt arrives.
  screen.show(web('stopped'), 3);
  expect(logSubs()).toBe(3);
  click(control('Start'));
  await screen.answer('preview.control', { ok: true });
  expect(logSubs()).toBe(3);
  screen.show(web('starting'), 4);
  expect(logSubs()).toBe(3);
  screen.show(web('running', { startedAt: 300 }), 5);
  const frame3 = find('iframe');
  expect(logSubs()).toBe(4);
  // Refresh: increments reloads so iframe and previewLog remount even though startedAt stays 300.
  click(control('Reload'));
  await screen.answer('preview.control', { ok: true });
  expect(find('iframe')).not.toBe(frame3);
  expect(logSubs()).toBe(5);
  act(() => screen.root.unmount());
});
test('web-compose: restart, rebuild and start without startedAt reset LogsSheet, Dev Bridge state and annotate session without double-remounting', async () => {
  const screen = renderPreview();
  const compose = (state: string, extra: object = {}) => web(state, { adapter: 'web-compose', ...extra });
  const logSubs = () => screen.sent.filter((message) => message.type === 'stream.sub').length;
  const postBridge = (data: object) => {
    const frame = find('iframe') as HTMLIFrameElement;
    act(() => void window.dispatchEvent(new MessageEvent('message', { data: { __relayDevBridge: 1, ...data }, origin: 'http://p-a.preview.test', source: frame.contentWindow })));
  };
  screen.show(compose('running'), 1);
  postBridge({ type: 'route', route: '/billing', scrollY: 0 });
  postBridge({ type: 'console', level: 'error', message: 'TypeError: stale' });
  click(control('Feedback'));
  expect(document.querySelector('[data-annotate-surface]')).not.toBeNull();
  click(control('Logs, 1 console error'));
  expect(logSubs()).toBe(1);
  // Restart with realistic WebComposeAdapter payloads (no startedAt): RPC answer and starting do not remount; entering running remounts once and clears stale bridge/annotate state.
  const frame1 = find('iframe');
  click(menu('Restart'));
  await screen.answer('preview.control', { ok: true });
  expect(find('iframe')).toBe(frame1);
  expect(logSubs()).toBe(1);
  screen.show(compose('starting'), 2);
  expect(logSubs()).toBe(1);
  screen.show(compose('running'), 3);
  expect(logSubs()).toBe(2);
  expect(document.querySelector('[data-annotate-surface]')).toBeNull();
  expect(control('Logs').getAttribute('aria-label')).toBe('Logs');
  // Rebuild: same single remount across running -> starting -> running.
  const frame2 = find('iframe');
  click(menu('Rebuild'));
  await screen.answer('preview.control', { ok: true });
  expect(find('iframe')).toBe(frame2);
  expect(logSubs()).toBe(2);
  screen.show(compose('starting'), 4);
  expect(logSubs()).toBe(2);
  screen.show(compose('running'), 5);
  expect(logSubs()).toBe(3);
  // Start from stopped without startedAt: RPC answer does not remount; entering running remounts once.
  screen.show(compose('stopped'), 6);
  expect(logSubs()).toBe(3);
  click(control('Start'));
  await screen.answer('preview.control', { ok: true });
  expect(logSubs()).toBe(3);
  screen.show(compose('starting'), 7);
  expect(logSubs()).toBe(3);
  screen.show(compose('running'), 8);
  const frame4 = find('iframe');
  expect(logSubs()).toBe(4);
  // Refresh: increments reloads so iframe and previewLog remount even without a state transition or startedAt.
  click(control('Reload'));
  await screen.answer('preview.control', { ok: true });
  expect(find('iframe')).not.toBe(frame4);
  expect(logSubs()).toBe(5);
  act(() => screen.root.unmount());
});
const within = (root: HTMLElement, label: string) => {
  const found = Array.from(root.querySelectorAll<HTMLElement>('button, a')).find((each) => each.textContent.trim() === label || each.getAttribute('aria-label') === label);
  if (found === undefined) throw new Error(`no control ${label} in the stage`);
  return found;
};
test('Fullscreen fills the window around the same frame, keeps the page tools and Escape leaves it', async () => {
  const screen = renderPreview();
  screen.show(web('running'), 1);
  const frame = find('iframe');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  click(menu('Fullscreen'));
  const stage = find('[role="dialog"]');
  expect(stage.getAttribute('aria-label')).toBe('Fullscreen preview');
  expect(find('iframe')).toBe(frame);
  const names = Array.from(stage.querySelectorAll('button, a')).map((each) => each.getAttribute('aria-label') ?? each.textContent.trim());
  for (const label of ['Reload', 'Feedback', 'Logs', 'Open in new tab', 'Exit fullscreen']) expect(names).toContain(label);
  expect(stage.querySelector('[role="radiogroup"], [role="group"]')).not.toBeNull();
  // annotating works from the bar and Escape leaves fullscreen first, not the annotate session
  click(within(stage, 'Feedback'));
  expect(document.querySelector('[data-annotate-surface]')).not.toBeNull();
  press(document.body, 'Escape');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.querySelector('[data-annotate-surface]')).not.toBeNull();
  expect(find('iframe')).toBe(frame);
  // in-place Reload keeps fullscreen open, whereas stopping or failing clears fullscreen so a later restart does not snap back
  click(menu('Fullscreen'));
  click(within(find('[role="dialog"]'), 'Reload'));
  await screen.answer('preview.control', { ok: true });
  expect(find('[role="dialog"]').getAttribute('aria-label')).toBe('Fullscreen preview');
  screen.show(web('stopped'), 2);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  screen.show(web('running'), 3);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  click(menu('Fullscreen'));
  screen.show(web('failed', { lastExitCode: 1 }), 4);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  screen.show(web('running'), 5);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  click(menu('Fullscreen'));
  const reloadedFrame = find('iframe');
  click(within(find('[role="dialog"]'), 'Exit fullscreen'));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(find('iframe')).toBe(reloadedFrame);
  act(() => screen.root.unmount());
});
test('?target= starts the matching worktree once, is stripped in place, and a missing worktree or unset preview shows a notice', async () => {
  const deepLink = (path: string) => {
    window.location.hash = `#/p/p-a/preview?target=${path}`;
    return renderPreview();
  };
  const controls = (screen: ReturnType<typeof renderPreview>) => screen.calls('preview.control').map((message) => message.call?.input);
  const stopped = deepLink(FEATURE.path);
  stopped.show(web('stopped'), 1);
  expect(controls(stopped)).toEqual([{ action: 'start', target: FEATURE }]);
  expect(window.location.hash).toBe('#/p/p-a/preview');
  stopped.show(web('stopped'), 2);
  expect(controls(stopped)).toHaveLength(1);
  act(() => stopped.root.unmount());
  const running = deepLink(FEATURE.path);
  running.show(web('running'), 1);
  expect(controls(running)).toEqual([{ action: 'restart', target: FEATURE }]);
  act(() => running.root.unmount());
  const gone = deepLink('/work/removed');
  gone.show(web('stopped'), 1);
  expect(controls(gone)).toEqual([]);
  expect(textOf('main [role="status"]')).toContain('worktree is gone');
  click(control('Dismiss notice'));
  expect(document.querySelector('main [role="status"]')).toBeNull();
  act(() => gone.root.unmount());
  const unset = deepLink(FEATURE.path);
  unset.show(status('stopped'), 1);
  expect(controls(unset)).toEqual([]);
  act(() => unset.root.unmount());
});
test('Preview Browser control: hidden when unavailable or omitted; Preview Browser, Opening… and Close Preview Browser in the ⋯ menu and fullscreen bar', async () => {
  const screen = renderPreview();
  let rev = 0;
  const controls = () => screen.calls('preview.control').map((message) => message.call?.input);
  const names = (root: ParentNode) => Array.from(root.querySelectorAll('button'), (each) => each.getAttribute('aria-label') ?? each.textContent.trim());
  const menuEntry = (item: string) => {
    press(control('More preview actions'), 'Enter');
    const found = all('[role="menuitem"]').find((each) => each.textContent.startsWith(item));
    return found;
  };
  const hasMenuItem = (item: string) => {
    const found = menuEntry(item) !== undefined;
    press(document.body, 'Escape');
    return found;
  };
  for (const browser of [undefined, { state: 'unavailable', reason: 'no Chromium on this host' }]) {
    screen.show(web('running', { browser }), ++rev);
    expect([hasMenuItem('Preview Browser'), hasMenuItem('Close Preview Browser')]).toEqual([false, false]);
    click(menu('Fullscreen'));
    expect(names(find('[role="dialog"]'))).not.toContain('Open in Preview Browser');
    press(document.body, 'Escape');
  }
  screen.show(web('stopped', { browser: { state: 'closed', reason: null } }), ++rev);
  expect(menuEntry('Preview Browser')?.hasAttribute('data-disabled')).toBe(true);
  press(document.body, 'Escape');
  screen.show(web('running', { browser: { state: 'closed', reason: null } }), ++rev);
  click(menu('Preview Browser'));
  expect(controls().at(-1)).toEqual({ action: 'openBrowser' });
  await screen.answer('preview.control', { ok: true });
  expect(hasMenuItem('Close Preview Browser')).toBe(false);
  screen.show(web('running', { browser: { state: 'launching', reason: null } }), ++rev);
  const opening = menuEntry('Opening…');
  expect(opening?.hasAttribute('data-disabled')).toBe(true);
  expect(opening?.querySelector('.lucide-loader-circle')?.getAttribute('class')).toContain('motion-safe:animate-spin');
  press(document.body, 'Escape');
  screen.show(web('running', { browser: { state: 'open', reason: null } }), ++rev);
  expect(menuEntry('Preview Browser')?.textContent).toContain('Open');
  press(document.body, 'Escape');
  click(menu('Preview Browser'));
  expect(controls().at(-1)).toEqual({ action: 'openBrowser' });
  await screen.answer('preview.control', { ok: true });
  click(menu('Fullscreen'));
  expect(names(find('[role="dialog"]'))).toContain('Focus Preview Browser');
  press(document.body, 'Escape');
  click(menu('Close Preview Browser'));
  expect(controls().at(-1)).toEqual({ action: 'closeBrowser' });
  act(() => screen.root.unmount());
});
test('Preview Browser control in the phone controls sheet: touch Browser, Opening…, Close browser; absent when unavailable', async () => {
  const screen = renderPreview(true);
  const sheet = () => Array.from(find('[role="dialog"]').querySelectorAll('button'), (each) => each.textContent.trim());
  const open = (browser: object | undefined, rev: number) => {
    screen.show(web('running', { browser }), rev);
    click(control('Preview controls'));
  };
  open({ state: 'unavailable', reason: 'headless' }, 1);
  expect(sheet().some((label) => /browser|Opening/i.test(label))).toBe(false);
  click(control('Close'));
  open({ state: 'closed', reason: null }, 2);
  click(control('Browser'));
  expect(screen.calls('preview.control').at(-1)?.call?.input).toEqual({ action: 'openBrowser' });
  await screen.answer('preview.control', { ok: true });
  click(control('Close'));
  open({ state: 'launching', reason: null }, 3);
  expect(control('Opening…').hasAttribute('disabled')).toBe(true);
  click(control('Close'));
  open({ state: 'open', reason: null }, 4);
  click(control('Close browser'));
  expect(screen.calls('preview.control').at(-1)?.call?.input).toEqual({ action: 'closeBrowser' });
  act(() => screen.root.unmount());
});

test('lightweight web feedback: click drops a point pin, drag draws a box pin, floating popover edits notes and submits preview.annotate', async () => {
  const screen = renderPreview();
  screen.show(web('running'), 1);
  click(control('Feedback'));
  expect(document.querySelector('[data-annotate-surface]')).not.toBeNull();
  const capture = find('[data-annotate-capture]');
  const pointer = (type: string, x: number, y: number) =>
    act(() => void capture.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y })));
  // Click (< 8px) without Dev Bridge drops a 28x28 point pin immediately
  pointer('pointerdown', 40, 50);
  pointer('pointerup', 42, 51);
  // Drag (>= 8px) creates a box pin and opens its floating popover
  pointer('pointerdown', 10, 20);
  pointer('pointermove', 110, 90);
  pointer('pointerup', 110, 90);
  expect(all('button[aria-label^="Pin "]')).toHaveLength(2);
  const noteInput = find('textarea[aria-label="Feedback for pin 2"]');
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(noteInput, 'fix spacing');
    noteInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  press(noteInput, 'Enter');
  expect(document.querySelector('[role="dialog"][aria-label="Feedback 2"]')).toBeNull();
  click(control('Send to Lead'));
  expect(screen.calls('preview.annotate').at(-1)?.call?.input).toMatchObject({
    kind: 'web',
    pins: [
      { n: 1, mode: 'box', category: 'bug', note: '', selector: null, rect: { width: 28, height: 28 } },
      { n: 2, mode: 'box', category: 'bug', note: 'fix spacing', selector: null, rect: { x: 10, y: 20, width: 100, height: 70 } },
    ],
  });
  await screen.answer('preview.annotate', { sessionId: SESSION, screenshotPath: null, messageSent: true });
  expect(document.querySelector('[data-annotate-surface]')).toBeNull();
  act(() => screen.root.unmount());
});
test('Escape while annotating closes an open Logs sheet first, then collapses the open pin, then leaves feedback mode', () => {
  const screen = renderPreview();
  screen.show(web('running'), 1);
  click(control('Feedback'));
  const capture = find('[data-annotate-capture]');
  const pointer = (type: string, x: number, y: number) =>
    act(() => void capture.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y })));
  pointer('pointerdown', 40, 50);
  pointer('pointerup', 40, 50);
  const popover = () => document.querySelector('[role="dialog"][aria-label="Feedback 1"]');
  expect(popover()).not.toBeNull();
  click(control('Logs'));
  expect(document.querySelector('[role="log"]')).not.toBeNull();
  press(document.body, 'Escape');
  expect(document.querySelector('[role="log"]')).toBeNull();
  expect(popover()).not.toBeNull();
  press(document.body, 'Escape');
  expect(popover()).toBeNull();
  expect(document.querySelector('[data-annotate-surface]')).not.toBeNull();
  press(document.body, 'Escape');
  expect(document.querySelector('[data-annotate-surface]')).toBeNull();
  act(() => screen.root.unmount());
});
