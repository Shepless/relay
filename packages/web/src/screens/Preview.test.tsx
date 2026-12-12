// @vitest-environment jsdom
import { ADAPTER_CAPABILITIES, type PreviewConfig } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { AppShell } from '../layouts/AppShell';
import { parseHash } from '../layouts/nav';
import type { FrameScheduler } from '../transport/raf-batcher';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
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
function renderPreview(phone = false) {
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
        <AppShell location={parseHash(`#/p/${projectId}/preview`)} contextSwitcher={null} version={null} updateTo={null} settingsCloseHref="#/home">
          <Preview projectId={projectId} />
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
const press = (element: HTMLElement, key: string) => act(() => void element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));

afterEach(() => {
  document.body.innerHTML = '';
  delete (window as { matchMedia?: unknown }).matchMedia;
});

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

test('desktop Running Web: header link and service pills, 44px toolbar, framed page, Rebuild only for Compose, and the other states stand in for the frame', () => {
  const screen = renderPreview();
  expect(textOf('[role="status"]')).toContain('Reading the preview');
  // A preview that cannot be read says why, and reads it afresh on Try again.
  screen.say({ type: 'sub.error', subId: screen.subOf('preview'), error: { code: 'failed', message: 'The project engine stopped' } });
  expect(textOf('main [role="alert"]')).toContain('The project engine stopped');
  const failedSub = screen.subOf('preview');
  click(control('Try again'));
  expect(screen.subOf('preview')).not.toBe(failedSub);

  screen.show(web('running', { services: [{ name: 'api', state: 'running' }, { name: 'web', state: 'failed', exitCode: 1 }] }), 1);
  const header = find('header');
  expect(header.textContent).toEqual(expect.stringContaining('Running'));
  expect(header.textContent).toEqual(expect.stringContaining('api'));
  expect(header.textContent).toEqual(expect.stringContaining('web · exit 1'));
  expect(find('header a[href="http://p-a.preview.test/"]').textContent).toBe('p-a.preview.test');
  // past three services the rest are counted, never laid out
  screen.show(web('running', { services: ['a', 'b', 'c', 'd', 'e'].map((name) => ({ name: `svc-${name}`, state: 'running' })) }), 2);
  expect([header.textContent.includes('svc-c+2'), header.textContent.includes('svc-d')]).toEqual([true, false]);
  expect(header.contains(control('Stop'))).toBe(true);
  const toolbar = find('main .h-11.border-b');
  for (const label of ['Branch or worktree', 'Desktop', 'Tablet', 'Mobile', 'Reload', 'Open in new tab', 'Logs']) expect(toolbar.contains(control(label))).toBe(true);
  expect(toolbar.textContent).not.toMatch(/Stop|Start|Restart|Keep running/);
  expect(find('iframe').getAttribute('src')).toBe('http://p-a.preview.test/');
  expect(find('iframe').getAttribute('sandbox')).not.toContain('allow-top-navigation');

  // The frame narrows to the device width but never sets one.
  click(control('Mobile'));
  const frame = find('[data-frame]');
  expect([frame.dataset['frame'], frame.style.maxWidth, frame.style.width]).toEqual(['mobile', '390px', '']);
  click(control('Tablet'));
  expect(frame.style.maxWidth).toBe('768px');

  press(control('More preview actions'), 'Enter');
  expect(Array.from(document.querySelectorAll('[role="menuitem"]'), (each) => each.textContent)).toEqual(['Restart', 'Keep running']);
  press(find('[role="menu"]'), 'Escape');
  screen.show(web('running', { adapter: 'web-compose' }), 3);
  expect(menu('Rebuild').textContent).toBe('Rebuild');
  press(find('[role="menu"]'), 'Escape');
  // without a preview domain Relay serves the page at a same-origin path: still linked and openable
  screen.show(web('running', { url: '/preview/a/' }), 4);
  expect([find('header a[href="/preview/a/"]').textContent, find('main a[aria-label="Open in new tab"]').getAttribute('href')]).toEqual(['/preview/a/', '/preview/a/']);

  // Starting shows the checklist and subtitle, Failed the destructive callout, Stopped a Start button.
  screen.show(web('starting', { steps: [{ label: 'Install', state: 'done', durationMs: 1200 }, { label: 'Build', state: 'running' }] }), 5);
  expect([document.querySelector('iframe'), textOf('main [role="status"]')]).toEqual([null, expect.stringContaining('Starting preview')]);
  expect(textOf('[aria-label="Start steps"]')).toEqual(expect.stringContaining('Install1.2s'));
  expect(textOf('main [role="status"]')).toContain('main · web-process');
  screen.show(web('failed', { services: [{ name: 'api', state: 'failed', exitCode: 1, detail: 'Error: EADDRINUSE' }] }), 6);
  expect(textOf('main section')).toEqual(expect.stringContaining('api exited with code 1'));
  expect(find('main section pre').textContent).toBe('Error: EADDRINUSE');
  expect(header.contains(control('Restart'))).toBe(true);
  screen.show(web('stopped'), 7);
  expect(textOf('main [role="status"], main .title')).toContain('The preview is stopped');
  expect(control('Open in new tab').hasAttribute('disabled')).toBe(true);
  expect(find('header').textContent).toContain('No address yet');
  act(() => screen.root.unmount());
});

test('phone: one top bar with an accessible state dot, a full-bleed frame, no strip or footer, and Start on the stopped state', () => {
  const screen = renderPreview(true);
  screen.show(web('running'), 1);
  expect(find('header h1').textContent).toBe('Preview');
  expect(find('header [role="img"]').getAttribute('aria-label')).toBe('Running');
  expect([document.querySelector('main .h-11.border-b'), document.querySelector('main .border-t.bg-background')]).toEqual([null, null]);
  expect(find('header').contains(control('Logs'))).toBe(true);
  expect(find('[data-frame]').className.split(' ').filter((each) => /border|rounded/.test(each) && !each.startsWith('md:'))).toEqual([]);
  expect(() => control('Tablet')).toThrow();
  expect(menu('Reload').textContent).toBe('Reload');
  press(find('[role="menu"]'), 'Escape');
  click(control('Logs'));
  expect(find('[role="dialog"]').textContent).toContain('Preview logs');
  click(control('Close'));

  screen.show(web('stopped'), 2);
  expect(find('header [role="img"]').getAttribute('aria-label')).toBe('Stopped');
  click(find('main button'));
  expect(screen.calls('preview.control').at(-1)?.call?.input).toEqual({ action: 'start' });
  act(() => screen.root.unmount());
});

test.each([[false], [true]])('first run (phone: %s): detects the stack, then Auto-detect saves it, Ask Lead goes to chat, Configure manually opens settings', async (phone) => {
  const screen = renderPreview(phone);
  screen.show(status('stopped'), 1);
  expect(find('header').textContent).toContain(phone ? '' : 'Not configured');
  if (!phone) expect(find('header').textContent).toContain('Set up how Relay runs this project');
  if (!phone) expect(find('header button[disabled]').textContent).toBe('Start');
  expect(document.querySelector('main .h-11.border-b')).toBeNull();
  // a failed detection can be tried again
  await act(async () => screen.say({ type: 'rpc.error', callId: screen.calls('preview.detect').at(-1)?.callId, error: { code: 'failed', message: 'scan failed' } }));
  expect(textOf('[aria-label="Detected stack"] [role="alert"]')).toContain('scan failed');
  click(control('Retry'));
  expect(screen.calls('preview.detect')).toHaveLength(2);
  await screen.answer('preview.detect', DETECTION);
  const card = find('[aria-label="Detected stack"]');
  expect(card.textContent).toEqual(expect.stringContaining('from package.json'));
  expect(card.textContent).toEqual(expect.stringContaining('acme-web · Vite'));
  expect(card.textContent).toEqual(expect.stringContaining('apps/web · npm run dev · :auto'));
  expect(card.textContent).toContain('HTTP entry');
  expect(card.querySelector('[data-brand-tile="vite"]')).not.toBeNull();

  click(control('Auto-detect'));
  expect(screen.calls('preview.configure').at(-1)?.call?.input).toEqual({ config: WEB_CONFIG, startNew: true });
  click(control('Ask Lead to configure'));
  expect(screen.calls('chat.open').at(-1)?.call?.input).toEqual({ kind: 'lead' });
  await screen.answer('chat.open', { sessionId: SESSION });
  expect(screen.calls('chat.send').at(-1)?.call?.input).toEqual({ kind: 'message', sessionId: SESSION, text: expect.stringContaining('acme-web') });
  expect(screen.calls('preview.annotate')).toHaveLength(0);
  await screen.answer('chat.send', { ok: true });
  expect(textOf('main [role="status"]')).toContain('Sent to Lead');
  click(control('Configure manually'));
  expect(window.location.hash).toBe('#/p/p-a/settings?tab=integrations');
  act(() => screen.root.unmount());
});

test('Failed: the callout names the failure with its log tail, Ask Lead to fix goes to Lead chat, Restart and Open logs act', async () => {
  const screen = renderPreview(true);
  screen.show(web('failed', { lastExitCode: 2, lastError: 'boom' }), 1);
  expect(textOf('main section')).toEqual(expect.stringContaining('Preview exited with code 2'));
  click(control('Ask Lead to fix'));
  await screen.answer('chat.open', { sessionId: SESSION });
  expect(screen.calls('chat.send').at(-1)?.call?.input).toEqual({ kind: 'message', sessionId: SESSION, text: expect.stringContaining('boom') });
  click(control('Restart'));
  expect(screen.calls('preview.control').at(-1)?.call?.input).toEqual({ action: 'restart' });
  click(control('Open logs'));
  expect(find('[role="dialog"]').textContent).toContain('Preview logs');
  act(() => screen.root.unmount());
});

/** Streams `lines` into the console's log. */
const output = (screen: ReturnType<typeof renderPreview>, lines: readonly string[], seq = 1) => {
  screen.say({ type: 'stream.delta', subId: screen.subOf('previewLog'), seq, stream: { name: 'previewLog', chunk: { lines } } });
  screen.flush();
};

test('desktop Console: ANSI lines, Shift-click range to a floating send bar, annotate and stdin payloads, header facts, Clear', async () => {
  const screen = renderPreview();
  // the previous run's exit code is shown in the header but never sent with this run's lines
  screen.show(consoleStatus('running', { lastExitCode: 1 }), 1);
  expect(find('header').textContent).toEqual(expect.stringContaining('worker'));
  expect(find('header').textContent).toEqual(expect.stringContaining('pid 48213'));
  const toolbar = find('main .h-11.border-b');
  expect(toolbar.textContent).toContain('npm run worker --queue=emails');
  for (const label of ['Re-run', 'Clear', 'Logs']) expect(toolbar.contains(control(label))).toBe(true);
  expect(document.querySelector('iframe')).toBeNull();
  output(screen, ['boot', '\x1b[31mfailed\x1b[0m job 7', 'retrying']);
  expect(find('[role="log"] > div:nth-of-type(2) .text-destructive').textContent).toBe('failed');
  expect(find('[role="log"]').textContent).not.toContain('\x1b');

  clickLine(1);
  clickLine(2); // a plain click moves the selection on a desktop; only Shift extends it
  expect(all('[role="log"] > div[aria-selected="true"]')).toHaveLength(1);
  clickLine(3, true);
  expect(all('[role="log"] > div[aria-selected="true"]').map((each) => each.textContent)).toEqual(['2failed job 7', '3retrying']);
  expect(find('[role="log"]').className).toContain('pb-20'); // the last lines scroll clear of the floating bar
  expect(find('[aria-label="Send selection to Lead"]').className).toContain('absolute');
  expect(find('[aria-label="Send selection to Lead"]').className).toContain('bottom-16');
  type(find('[aria-label="Note for Lead"]'), 'why?');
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
  expect(textOf('[role="log"]')).toBe('No output yet.');

  // A finished exit-0 run stays readable, with no way to write to it.
  screen.show(consoleStatus('stopped', { lastExitCode: 0 }), 2);
  expect(document.querySelector('[role="log"]')).not.toBeNull();
  expect(document.querySelector('input[aria-label="Standard input"]')).toBeNull();
  // the kept exit code never stands in for the run's own state: a new start, a failure and a stop each show theirs
  screen.show(consoleStatus('starting', { lastExitCode: 0 }), 3);
  expect([document.querySelector('[role="log"]'), textOf('main [role="status"]')]).toEqual([null, expect.stringContaining('Starting preview')]);
  screen.show(consoleStatus('failed', { lastExitCode: 0, services: [], lastError: '\x1b[31mspawn npm ENOENT\x1b[0m' }), 4);
  expect([document.querySelector('[role="log"]'), textOf('main section'), find('main section pre').textContent]).toEqual([null, expect.stringContaining('Preview failed to start'), 'spawn npm ENOENT']);
  expect(textOf('main section')).not.toContain('code 0');
  screen.show(consoleStatus('stopped', { lastExitCode: 0, services: [] }), 5);
  expect([document.querySelector('[role="log"]'), textOf('main .title')]).toEqual([null, 'The preview is stopped']);
  act(() => screen.root.unmount());
});

test('phone Console: tap-range selection docks the send bar over stdin, lines past the window keep their numbers', () => {
  const screen = renderPreview(true);
  screen.show(consoleStatus('running'), 1);
  expect(find('header h1').textContent).toBe('Console');
  expect(find('header').contains(control('Re-run'))).toBe(true);
  output(screen, Array.from({ length: 2003 }, (_, index) => `line ${index + 1}`));
  expect(find('[role="log"] > div:first-of-type').textContent).toBe('4line 4'); // 2000 kept, the first 3 slid out
  clickLine(1);
  clickLine(3);
  expect(find('[role="log"] > div[aria-selected="true"]').textContent).toBe('4line 4');
  expect(all('[role="log"] > div[aria-selected="true"]')).toHaveLength(3);
  expect(find('[aria-label="Send selection to Lead"]').className).not.toContain('absolute');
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
  expect(find('main [role="status"] a[href="https://figma.example/file"]').textContent).toContain('Open in new tab');
  // on non-HTTPS origins navigator.clipboard is undefined: clicking Copy must not throw
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
  await act(async () => control('Copy').click());
  expect(control('Copy').textContent).toBe('Copy');
  const written: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (text: string) => (written.push(text), Promise.resolve()) } });
  await act(async () => control('Copy').click());
  expect([written, control('Copied').textContent]).toEqual([['https://figma.example/file'], 'Copied']);
  screen.show(external('iframe', { externalAvailable: false }), 3);
  expect([document.querySelector('iframe'), textOf('main [role="status"]')]).toEqual([null, expect.stringContaining('cannot be reached')]);
  screen.show(external('iframe', { url: 'javascript:alert(1)' }), 4);
  expect([document.querySelector('iframe'), document.querySelector('main a[href^="javascript"]')]).toEqual([null, null]);
  screen.show(external('iframe', { url: null }), 5); // running with no address: says so, not a provider outage or the starting checklist
  expect(textOf('main [role="status"]')).toContain('No preview URL configured');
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
  expect(find('main .h-11.border-b').textContent).not.toContain('/evil');
  post({ type: 'route', route: '/billing' });
  post({ type: 'console', level: 'error', message: 'bad' });
  post({ type: 'network', status: 500 });
  post({ type: 'network', status: 200 });
  expect(find('main .h-11.border-b').textContent).toContain('/billing');
  expect(control('Logs, 2 console errors').textContent).toContain('2');
  // a refresh is a new page: the route and count start again
  click(control('Reload'));
  await screen.answer('preview.control', { ok: true });
  expect(find('main .h-11.border-b').textContent).not.toContain('/billing');
  expect(control('Logs').textContent).toBe('Logs');
  // a restart made elsewhere (Lead Chat) is a new run too
  post({ type: 'error', message: 'bad' });
  screen.show(web('running', { url: 'http://p-a.preview.test/', startedAt: 99 }), 2);
  expect(control('Logs').textContent).toBe('Logs');
  // so is Stop then Start on the same address
  post({ type: 'error', message: 'bad' });
  click(control('Stop'));
  await screen.answer('preview.control', { ok: true });
  screen.show(web('stopped'), 3);
  click(control('Start'));
  await screen.answer('preview.control', { ok: true });
  screen.show(web('running', { url: 'http://p-a.preview.test/', startedAt: 99 }), 4);
  expect(control('Logs').textContent).toBe('Logs');
  act(() => screen.root.unmount());
});

test('target switching, Keep running, start/stop/restart/reload call preview.control; the sheet streams previewLog', async () => {
  const screen = renderPreview();
  screen.show(web('stopped'), 1);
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
  screen.show(web('running', { target: FEATURE }), 2);
  expect(control('Branch or worktree').textContent).toContain('feature/login');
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
    // The same address after a refresh is a new page: the frame loads it again.
    if (action !== 'stop') expect(find('iframe')).not.toBe(shown);
  }
  screen.show(web('stopped', { target: FEATURE }), 3);
  click(control('Start'));
  expect(controls().at(-1)).toEqual({ action: 'start' });
  // A launch that hangs can still be stopped while it starts.
  screen.show(web('starting', { target: FEATURE }), 4);
  expect(control('Stop').hasAttribute('disabled')).toBe(false);
  await act(async () => screen.say({ type: 'rpc.error', callId: screen.calls('preview.control').at(-1)?.callId, error: { code: 'failed', message: 'port in use' } }));
  expect(textOf('main [role="alert"]')).toBe('port in use');

  // The log is followed only while the sheet shows it.
  expect(screen.sent.some((message) => message.type === 'stream.sub')).toBe(false);
  click(control('Logs'));
  expect(screen.sent.find((message) => message.type === 'stream.sub')?.stream).toEqual({ name: 'previewLog', projectId: 'p-a' });
  const subId = screen.subOf('previewLog');
  output(screen, ['listening on 5173'], 1);
  output(screen, ['GET / 200'], 2);
  expect(textOf('[role="dialog"] [role="log"]')).toBe('listening on 5173\nGET / 200');

  click(control('Close'));
  expect(screen.sent.at(-1)).toEqual({ type: 'stream.unsub', subId });

  // Changing project closes the sheet and its log with it.
  click(control('Logs'));
  const reopened = screen.subOf('previewLog');
  screen.mount('p-b');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(screen.sent).toContainEqual({ type: 'stream.unsub', subId: reopened });
  act(() => screen.root.unmount());
});
