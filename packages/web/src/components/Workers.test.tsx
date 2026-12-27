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
    id: BOX, name: 'box', status: 'online', createdAt: 1, lastSeenAt: 1, projectIds: [], running: 1, slots: 4, signIns: [],
    capabilities: { os: 'linux', arch: 'x64', cpuCores: 16, memoryMb: 32_768, tools: [{ name: 'git', version: '2.45', ready: true }, { name: 'codex', ready: true, signedIn: false }], browser: { ready: false, problem: 'no Chromium' }, webgl: { ready: true } },
  }],
  projects: [{ projectId: 'p1', mode: 'local', needs: [] }],
  requests: [], setups: [],
};

afterEach(() => { unmountPages(); vi.useRealTimers(); });

async function render() {
  const { sent, events, socket } = openWire<Sent>();
  const root = pageRoot();
  await act(async () => root.render(<TransportProvider socket={socket}><Workers /></TransportProvider>));
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  const calls = () => sent.filter((message) => message.call?.name === 'global.workers');
  return {
    inputs: () => calls().map((message) => message.call?.input),
    answer: (output: object, call = -1) => say({ type: 'rpc.answer', callId: calls().at(call)?.callId, answer: { name: 'global.workers', output } }),
  };
}
const named = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}"]`) as HTMLElement;
const button = (text: string) => Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.trim() === text) as HTMLButtonElement;
const click = (element: HTMLElement) => act(async () => element.click());

test('a worker shows its load and probes, and allowing a project and revoking send their own calls', async () => {
  vi.useFakeTimers();
  const screen = await render();
  await screen.answer(STATE);
  expect(named('box').textContent).toContain('Running 1 of 4 jobs');
  expect(named('box').textContent).toContain('browser: no Chromium');

  // the panel reads again on its own, so status and load stay current
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(screen.inputs()).toEqual([{ op: 'list' }, { op: 'list' }]);
  await screen.answer(STATE);

  await click(named('Let box work for p1'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'authorize', workerId: BOX, projectId: 'p1', allowed: true });
  await screen.answer({ ...STATE, projects: [{ projectId: 'p1', mode: 'prefer_remote', needs: ['git'] }] });

  const needs = named('What p1 needs on a worker') as HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(needs, 'git, Browser git');
    needs.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => void needs.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  expect(screen.inputs().at(-1)).toEqual({ op: 'setProjectRouting', projectId: 'p1', mode: 'prefer_remote', needs: ['git', 'browser'] });

  await click(button('Revoke'));
  expect(screen.inputs().at(-1)).not.toMatchObject({ op: 'revoke' }); // asks first
  await click(button('Revoke worker'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'revoke', workerId: BOX });

});

test('signing a worker\'s tool in shows the device code the worker was given, and cancels at any point', async () => {
  vi.useFakeTimers();
  const screen = await render();
  await screen.answer(STATE);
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

test('an online worker is re-probed on request, and its log sheet reads, refreshes and copies', async () => {
  vi.useFakeTimers();
  const copied: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => void copied.push(text) } });
  const screen = await render();
  await screen.answer(STATE);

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
