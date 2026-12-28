// @vitest-environment jsdom
import { openWire, pageRoot, unmountPages } from '../transport/fake-wire';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { Workers } from './Workers';

Element.prototype.scrollIntoView = () => undefined;
type Sent = { readonly subId?: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };
const BOX = '00000000-0000-4000-8000-0000000000aa';
const STATE = {
  workers: [{
    id: BOX, name: 'box', status: 'online', paused: false, labels: [], createdAt: 1, lastSeenAt: 1, telemetry: null, running: 1, slots: 4, signIns: [],
    capabilities: { os: 'linux', arch: 'x64', cpuCores: 16, memoryMb: 32_768, tools: [{ name: 'git', version: '2.45', ready: true }, { name: 'codex', ready: true, signedIn: false }], browser: { ready: false, problem: 'no Chromium' }, webgl: { ready: true } },
  }],
  serverVersion: '3.93.0', requests: [], setups: [],
};
const expand = () => click(named('box').querySelector('button[aria-expanded]') as HTMLElement);

afterEach(() => { unmountPages(); vi.useRealTimers(); });

async function render() {
  const { sent, events, socket } = openWire<Sent>();
  const root = pageRoot();
  await act(async () => root.render(<TransportProvider socket={socket}><Workers /></TransportProvider>));
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  const calls = () => sent.filter((message) => message.call?.name === 'global.workers');
  return {
    inputs: () => calls().map((message) => message.call?.input),
    fail: (message: string) => say({ type: 'rpc.error', callId: calls().at(-1)?.callId, error: { code: 'failed', message } }),
    answer: (output: object, call = -1) => say({ type: 'rpc.answer', callId: calls().at(call)?.callId, answer: { name: 'global.workers', output } }),
  };
}
const named = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}"]`) as HTMLElement;
const button = (text: string) => Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.trim() === text) as HTMLButtonElement;
const click = (element: HTMLElement) => act(async () => element.click());

test('join requests are decided at the top, and a card is one headline until opened, then offers pausing and revoking', async () => {
  vi.useFakeTimers();
  const screen = await render();
  const telemetry = { cpuPercent: 12.4, memUsedMb: 2048, memTotalMb: 8192, load1m: 0.4 };
  const request = (requestId: string, name: string) => ({ requestId, name, checkCode: 'ABC234', requestedAt: 1, expiresAt: 2 });
  const state = { ...STATE, workers: [{ ...STATE.workers[0], telemetry }], requests: [request('r1', 'newbox')] };
  await screen.answer(state);

  const waiting = named('Waiting to join');
  expect(waiting.textContent).toContain('ABC234');
  expect(waiting.compareDocumentPosition(named('box')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await click(button('Approve'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'approveJoin', requestId: 'r1' });
  await screen.answer({ ...state, workers: [{ ...state.workers[0], provisioning: true }] });
  expect(named('box').textContent).toContain('Setting up');
  expect(named('box').textContent).not.toContain('Online');
  await click(button('Deny'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'denyJoin', requestId: 'r1' });
  await screen.answer({ ...state, requests: [] });
  expect(named('Waiting to join')).toBeNull();
  expect(named('box').textContent).toContain('Needs sign-in'); // online, but no runnable AI tool is signed in
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  await screen.answer({ ...state, requests: [], workers: [{ ...state.workers[0], ignoredTools: ['codex'] }] });
  expect(named('box').textContent).not.toContain('Needs sign-in'); // a tool left signed out on purpose is not a warning
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  const claudeSignedOut = [...state.workers[0]!.capabilities!.tools, { name: 'claude', ready: true, signedIn: false }];
  await screen.answer({ ...state, requests: [], workers: [{ ...state.workers[0], ignoredTools: ['codex'], capabilities: { ...state.workers[0]!.capabilities, tools: claudeSignedOut } }] });
  expect(named('box').textContent).toContain('Needs sign-in'); // another runnable tool is still signed out, so nothing can run
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  await screen.answer({ ...state, requests: [] });
  expect(named('box').textContent).toContain('Needs sign-in');
  await act(async () => vi.advanceTimersByTimeAsync(5000)); // a fresh reading to answer
  const signedIn = [{ name: 'git', version: '2.45', ready: true }, { name: 'python3', ready: false, problem: 'not installed' }, { name: 'codex', version: '0.9.1', ready: true, signedIn: true }, { name: 'copilot', ready: true }];
  await screen.answer({ ...state, requests: [], workers: [{ ...state.workers[0], capabilities: { ...state.workers[0]!.capabilities, tools: signedIn } }] });

  for (const fact of ['Online', '1 / 4 jobs', 'CPU 12%', 'RAM 2.0 / 8.0 GB', 'Linux · Intel/AMD', '16 cores', '32 GB']) expect(named('box').textContent).toContain(fact);
  expect(named('box').textContent).not.toContain('Git');
  expect(button('Revoke')).toBeUndefined();

  // the panel reads again on its own, so status and load stay current
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(screen.inputs().at(-1)).toEqual({ op: 'list' });

  await expand();
  expect(named('box').textContent).toContain('Git2.45');
  expect(named('box').textContent).toContain('Tools');
  expect(named('box').textContent).not.toContain('Copilot');
  // optional languages that are not installed stay out of the strip; an AI tool shows its version once, beside its name in its row
  expect(named('box').textContent).not.toContain('Python');
  expect(named('box').textContent?.match(/0\.9\.1/g)).toHaveLength(1);
  expect(named('box').textContent).toContain('Browser · needs attention');
  expect(named('box').textContent).toContain('3D graphics');
  expect(document.querySelector('[role="switch"], [role="combobox"]')).toBeNull();
  expect(document.body.textContent).not.toContain('Where work runs');

  // pausing drains: the running job is still counted until it ends; resuming restores the card
  await click(button('Pause'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'setPaused', workerId: BOX, paused: true });
  const paused = { ...state.workers[0]!, paused: true };
  await screen.answer({ ...state, requests: [], workers: [paused] });
  expect(named('box').textContent).toContain('Paused · Running 1 of 4 jobs');
  await click(button('Resume'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'setPaused', workerId: BOX, paused: false });
  await screen.answer({ ...state, requests: [] });
  expect(named('box').textContent).not.toContain('Paused');
  expect(button('Pause')).toBeDefined();

  await click(button('Revoke'));
  expect(screen.inputs().at(-1)).not.toMatchObject({ op: 'revoke' }); // asks first
  await click(button('Revoke worker'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'revoke', workerId: BOX });
});

test('signing a worker\'s tool in shows the device code the worker was given, and cancels at any point', async () => {
  vi.useFakeTimers();
  const screen = await render();
  await screen.answer(STATE);
  await expand();
  expect(named('box').textContent).toContain('Signed out');

  await click(named('Sign in to Codex on box'));
  await click(Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.includes('ChatGPT Device Code')) as HTMLButtonElement);
  expect(screen.inputs().at(-1)).toEqual({ op: 'signIn', workerId: BOX, tool: 'codex', methodId: 'device' });

  // no link yet: the start is still unanswered, and cancelling does not wait for it
  await click(button('Cancel'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'signInCancel', workerId: BOX, tool: 'codex' });
  await screen.answer(STATE, -2);
  await screen.answer(STATE);
  await click(Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.includes('ChatGPT Device Code')) as HTMLButtonElement);

  const flow = {
    phase: 'waiting', methodId: 'device', message: null, startedAt: 1, expiresAt: 900_000,
    interaction: { kind: 'device_code', url: 'https://auth.openai.com/codex/device', code: 'ABCD-12345', prompt: 'Enter the code.', expiresAt: 900_000 },
  };
  await screen.answer({ ...STATE, workers: [{ ...STATE.workers[0], signIns: [{ tool: 'codex', flow }] }] });
  expect(document.body.textContent).toContain('ABCD-12345');
  await click(button('Cancel'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'signInCancel', workerId: BOX, tool: 'codex' });
});

test('a missing AI tool is installed from the card where Relay can, and offers sign-in once it is there', async () => {
  vi.useFakeTimers();
  const screen = await render();
  const reporting = (tools: object[]) => ({ ...STATE, workers: [{ ...STATE.workers[0], capabilities: { ...STATE.workers[0]!.capabilities, tools } }] });
  await screen.answer(reporting([]));
  await expand();
  expect(named('box').textContent).toContain('GeminiNot installed');
  expect(named('Install Codex on box')).not.toBeNull();
  expect(named('Install Gemini on box')).toBeNull();

  await click(named('Install Claude on box'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'installTool', workerId: BOX, tool: 'claude' });
  expect((named('Install Codex on box') as HTMLButtonElement).disabled).toBe(true);
  await screen.answer({ ...reporting([]), installResult: { workerId: BOX, tool: 'claude', ok: false, error: 'npm failed' } });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('npm failed');

  await click(named('Install Claude on box'));
  expect(document.querySelector('[role="alert"]')).toBeNull();
  await screen.answer({ ...reporting([{ name: 'claude', ready: true, signedIn: false }]), installResult: { workerId: BOX, tool: 'claude', ok: true, error: null } });
  expect(named('Install Claude on box')).toBeNull();
  expect(named('Sign in to Claude on box')).not.toBeNull();
});

test('a signed-in tool is signed out from its row, and a failure is shown', async () => {
  vi.useFakeTimers();
  const screen = await render();
  await screen.answer({ ...STATE, workers: [{ ...STATE.workers[0], capabilities: { ...STATE.workers[0]?.capabilities, tools: [{ name: 'codex', ready: true, signedIn: true }] } }] });
  await expand();
  await click(named('Sign out of Codex on box'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'signOut', workerId: BOX, tool: 'codex' });
  await screen.fail('still signed in');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');
});

test('everything missing is installed with one click where the worker can, showing progress and each failure', async () => {
  vi.useFakeTimers();
  const screen = await render();
  const reporting = (names: string[], extra: object = {}) => ({
    ...STATE,
    workers: [{
      ...STATE.workers[0], ...extra,
      capabilities: { ...STATE.workers[0]!.capabilities, provision: true, browser: { ready: true }, tools: names.map((name) => ({ name, ready: true })) },
    }],
  });
  const all = ['git', 'python3', 'cargo', 'openscad', 'claude', 'codex', 'copilot', 'agy'];
  await screen.answer(reporting(all.slice(0, -1)));
  await expand();
  expect(named('Install Gemini on box')).not.toBeNull();

  await click(button('Install all missing'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'provision', workerId: BOX, tools: ['agy'] });
  expect(named('box').textContent).toContain('Installing tools…');
  expect((named('Install Gemini on box') as HTMLButtonElement).disabled).toBe(true);
  await screen.answer({
    ...reporting(all.slice(0, -1)),
    provisionResult: { workerId: BOX, ok: false, results: [{ tool: 'git', status: 'already_ready', error: null }, { tool: 'agy', status: 'failed', error: 'download refused' }] },
  });
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('Could not install Gemini: download refused');
  expect(named('box').textContent).not.toContain('Installing tools…');

  await click(button('Install all missing'));
  expect(document.querySelector('[role="alert"]')).toBeNull();
  await screen.fail('worker went away');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');

  // a run started elsewhere, such as on joining, is shown from what the server reports
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  await screen.answer(reporting(all.slice(0, -1), { provisioning: true }));
  expect(named('box').textContent).toContain('Installing tools…');
  expect((named('Install Gemini on box') as HTMLButtonElement).disabled).toBe(true);

  await act(async () => vi.advanceTimersByTimeAsync(5000));
  await screen.answer(reporting(all));
  expect(button('Install all missing')).toBeUndefined();
});

test('an online worker is re-probed on request, and its log sheet reads, refreshes and copies', async () => {
  vi.useFakeTimers();
  const copied: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => void copied.push(text) } });
  const screen = await render();
  await screen.answer(STATE);
  await expand();

  await click(button('Re-probe'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'reprobe', workerId: BOX });
  expect(button('Re-probe').disabled).toBe(true);
  await screen.answer({ ...STATE, workers: [{ ...STATE.workers[0], capabilities: { ...STATE.workers[0]!.capabilities, cpuCores: 32 } }] });
  expect(named('box').textContent).toContain('32 cores');
  expect(button('Re-probe').disabled).toBe(false);

  await click(button('Logs'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'logs', workerId: BOX });
  await screen.answer({ ...STATE, logs: { workerId: BOX, lines: ['Connected', 'Job 1 failed'], truncated: false, fetchedAt: 1 } });
  expect(named('Daemon log').textContent).toBe('Connected\nJob 1 failed');
  await click(named('Copy log'));
  expect(copied).toEqual(['Connected\nJob 1 failed']);

  await click(button('Refresh'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'logs', workerId: BOX });
  await screen.answer({ ...STATE, logs: { workerId: BOX, lines: [], truncated: false, fetchedAt: 2 } });
  expect(document.body.textContent).toContain('has not logged anything');
});

test('a worker shows its version and offers Update only while behind the server, surfacing a failed update', async () => {
  vi.useFakeTimers();
  const screen = await render();
  const running = (version: string) => ({ ...STATE, workers: [{ ...STATE.workers[0], capabilities: { ...STATE.workers[0]!.capabilities, version } }] });
  await screen.answer(running('3.93.0'));
  expect(named('box').textContent).toContain('v3.93.0');
  expect(button('Update')).toBeUndefined();

  await act(async () => vi.advanceTimersByTimeAsync(5000));
  await screen.answer(running('3.92.1'));
  expect(named('box').textContent).toContain('v3.92.1');
  await click(button('Update'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'update', workerId: BOX });
  await screen.fail('worker is busy');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');

  await click(button('Update'));
  expect(document.querySelector('[role="alert"]')).toBeNull();
  await screen.answer({ ...running('3.92.1'), updateResult: { workerId: BOX, ok: false, error: 'disk full' } });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Update failed: disk full');
});

test('the main host heads the list like a worker card, and offers re-probing and installing what is missing', async () => {
  vi.useFakeTimers();
  const screen = await render();
  const capabilities = { ...STATE.workers[0]!.capabilities, provision: true, version: '3.93.0' };
  const localHost = { name: 'mac', version: '3.93.0', running: 2, slots: 8, telemetry: { cpuPercent: 40.2, memUsedMb: 4096, memTotalMb: 16_384, load1m: 1 }, capabilities, provisioning: false, labels: [], uptimeMs: 90_000_000, activeEngines: 2, totalEngines: 5, disk: { freeBytes: 50 * 1024 ** 3, totalBytes: 200 * 1024 ** 3 } };
  const state = { ...STATE, localHost };
  await screen.answer(state);
  const card = named('mac');
  expect(card.compareDocumentPosition(named('box')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  for (const fact of ['macMain', '2 / 8 jobs', 'CPU 40%', 'RAM 4.0 / 16.0 GB', 'Linux · Intel/AMD', '16 cores', 'v3.93.0']) expect(card.textContent).toContain(fact);
  expect(card.textContent).not.toContain('Git');

  await click(card.querySelector('button[aria-expanded]') as HTMLElement);
  expect(card.textContent).toContain('Git2.45');
  for (const fact of ['Uptime1d', 'Active engines2 / 5', 'Free disk50 GB of 200 GB']) expect(card.textContent).toContain(fact);
  await click(button('Install all missing'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'provisionLocal', tools: ['browser', 'claude', 'agy'] });
  expect(card.textContent).toContain('Installing tools…');
  await screen.fail('docker missing');
  expect(card.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');

  // an unprobed WebGL alone is not installable, so nothing is left to "install all"; Copilot stays listed here
  const ready = (name: string) => ({ name, ready: true, signedIn: true });
  const complete = { ...capabilities, tools: ['git', 'python3', 'cargo', 'openscad', 'claude', 'codex', 'agy', 'copilot'].map(ready), browser: { ready: true }, webgl: { ready: false, problem: 'not checked: this computer only looks for a browser' } };
  await click(button('Re-probe'));
  await screen.answer({ ...state, localHost: { ...localHost, capabilities: complete } });
  expect(button('Install all missing')).toBeUndefined();
  expect(named('mac').textContent).toContain('GitHub Copilot');
  expect(named('mac').textContent).not.toContain('3D graphics');

  await click(button('Re-probe'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'reprobeLocal' });
  await screen.answer({ ...state, localHost: { ...localHost, capabilities: { ...capabilities, cpuCores: 24 } } });
  expect(card.textContent).toContain('24 cores');
});

test('the main host lists its AI tools and signs a signed-in one out of its local subscriptions, then re-reads the host', async () => {
  vi.useFakeTimers();
  const screen = await render();
  const tools = [{ name: 'claude', ready: true, signedIn: true }, { name: 'codex', ready: true, signedIn: false }];
  const capabilities = { ...STATE.workers[0]!.capabilities, tools };
  const localHost = { name: 'mac', version: '3.93.0', running: 0, slots: 8, telemetry: null, capabilities, provisioning: false, labels: [] };
  await screen.answer({ ...STATE, localHost });
  await click(named('mac').querySelector('button[aria-expanded]') as HTMLElement);
  expect(named('Sign in to Codex')).not.toBeNull();
  expect(named('mac').textContent).toContain('Signed out');
  await click(named('Sign out of Claude'));
  await act(async () => undefined);
  expect(screen.inputs().at(-1)).toEqual({ op: 'reprobeLocal' });
});

test('remote workers hide Copilot and offer an AI tool Update only while behind the newest version', async () => {
  vi.useFakeTimers();
  const screen = await render();
  const reporting = (version: string, availableVersions: object[]) => ({
    ...STATE, availableVersions,
    workers: [{ ...STATE.workers[0], capabilities: { ...STATE.workers[0]!.capabilities, tools: [{ name: 'claude', version, ready: true, signedIn: true }] } }],
  });
  await screen.answer(reporting('2.1.0', [{ tool: 'claude', version: '2.1.0' }]));
  await expand();
  expect(named('box').textContent).not.toContain('Copilot');
  expect(named('Update Claude on box')).toBeNull();

  await act(async () => vi.advanceTimersByTimeAsync(5000));
  await screen.answer(reporting('2.0.9', [{ tool: 'claude', version: '2.1.0' }]));
  await click(named('Update Claude on box'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'installTool', workerId: BOX, tool: 'claude' });
});

test('machine labels show on a worker and on this computer, and each add or remove saves the whole list', async () => {
  vi.useFakeTimers();
  const screen = await render();
  const capabilities = STATE.workers[0]!.capabilities;
  const localHost = { name: 'mac', version: '3.93.0', running: 0, slots: 8, telemetry: null, capabilities, provisioning: false, labels: ['solidworks'] };
  const state = { ...STATE, workers: [{ ...STATE.workers[0], labels: ['gpu'] }], localHost };
  await screen.answer(state);
  await expand();
  await click(named('mac').querySelector('button[aria-expanded]') as HTMLElement);
  expect(named('box').textContent).toContain('gpu');
  expect(named('mac').textContent).toContain('solidworks');

  const add = async (card: string, text: string) => {
    const field = named(card).querySelector<HTMLInputElement>('input[aria-label="New machine label"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, text);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(Array.from(named(card).querySelectorAll('button')).find((each) => each.textContent === 'Add label') as HTMLElement);
  };
  await add('box', ' Xcode-16 ');
  expect(screen.inputs().at(-1)).toEqual({ op: 'setLabels', workerId: BOX, labels: ['gpu', 'xcode-16'] });
  await click(named('Remove label gpu'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'setLabels', workerId: BOX, labels: [] });
  await add('mac', 'gpu');
  expect(screen.inputs().at(-1)).toEqual({ op: 'setLabels', labels: ['solidworks', 'gpu'] });
});
