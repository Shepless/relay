// @vitest-environment jsdom
import { openWire, pageRoot, unmountPages } from '../transport/fake-wire';
import { act, useState } from 'react';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { TransportProvider } from '../transport/react';
import { BELOW_MD } from '../ui/use-media-query';
import { Workers } from './Workers';
import { type RpcOutput } from '@relay-v3/contract';
import { PairWorker } from './PairWorker';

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
/** A machine's detail pane, and its row in the list. */
const detail = (label: string) => document.querySelector<HTMLElement>(`[role="region"][aria-label="${label}"]`) as HTMLElement;
const row = (label: string) => Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((each) => each.textContent?.includes(label)) as HTMLElement;
const pick = (label: string) => click(row(label));
const button = (text: string) => Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.trim() === text) as HTMLButtonElement;
const click = (element: HTMLElement) => act(async () => element.click());

test('join requests are decided at the top, and the machine list shows each status, its jobs and load, and the pause and revoke actions', async () => {
  vi.useFakeTimers();
  const screen = await render();
  const telemetry = { cpuPercent: 12.4, memUsedMb: 2048, memTotalMb: 8192, load1m: 0.4 };
  const request = (requestId: string, name: string) => ({ requestId, name, checkCode: 'ABC234', requestedAt: 1, expiresAt: 2 });
  const state = { ...STATE, workers: [{ ...STATE.workers[0], telemetry }], requests: [request('r1', 'newbox')] };
  await screen.answer(state);

  const waiting = named('Waiting to join');
  expect(waiting.textContent).toContain('ABC234');
  expect(waiting.compareDocumentPosition(row('box')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await click(button('Approve'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'approveJoin', requestId: 'r1' });
  await screen.answer({ ...state, workers: [{ ...state.workers[0], provisioning: true }] });
  expect(row('box').textContent).toContain('Setting up');
  await click(button('Deny'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'denyJoin', requestId: 'r1' });
  await screen.answer({ ...state, requests: [] });
  expect(named('Waiting to join')).toBeNull();
  expect(row('box').textContent).toContain('Needs sign-in'); // online, but no runnable AI tool is signed in
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  await screen.answer({ ...state, requests: [], workers: [{ ...state.workers[0], ignoredTools: ['codex'] }] });
  expect(row('box').textContent).not.toContain('Needs sign-in'); // a tool left signed out on purpose is not a warning
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  const claudeSignedOut = [...state.workers[0]!.capabilities!.tools, { name: 'claude', ready: true, signedIn: false }];
  await screen.answer({ ...state, requests: [], workers: [{ ...state.workers[0], ignoredTools: ['codex'], capabilities: { ...state.workers[0]!.capabilities, tools: claudeSignedOut } }] });
  expect(row('box').textContent).toContain('Needs sign-in'); // another runnable tool is still signed out, so nothing can run
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  const signedIn = [{ name: 'git', version: '2.45', ready: true }, { name: 'python3', ready: false, problem: 'not installed' }, { name: 'codex', version: '0.9.1', ready: true, signedIn: true }, { name: 'copilot', ready: true }];
  await screen.answer({ ...state, requests: [], workers: [{ ...state.workers[0], capabilities: { ...state.workers[0]!.capabilities, tools: signedIn } }] });

  for (const fact of ['Online', '1 / 4 jobs', 'CPU', '12%', 'RAM']) expect(row('box').textContent).toContain(fact);
  const pane = detail('box');
  for (const fact of ['Linux · Intel/AMD', '16 cores', '2.0 / 8.0 GB', '25% used', 'Check tools again', 'Saved project tools']) expect(pane.textContent).toContain(fact);
  expect(pane.textContent).toContain('Git2.45');
  expect(pane.textContent).not.toContain('Copilot');
  expect(pane.textContent).not.toContain('Python'); // an optional language that is not installed stays out of the strip
  expect(pane.textContent?.match(/0\.9\.1/g)).toHaveLength(1);
  expect(pane.textContent).toContain('Browser · needs attention');
  expect(pane.textContent).toContain('3D graphics');
  expect(document.body.textContent).not.toContain('Where work runs');

  // the panel reads again on its own, so status and load stay current
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(screen.inputs().at(-1)).toEqual({ op: 'list' });

  // pausing drains: the running job is still counted until it ends; resuming restores the machine
  await click(button('Pause'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'setPaused', workerId: BOX, paused: true });
  const paused = { ...state.workers[0]!, paused: true };
  await screen.answer({ ...state, requests: [], workers: [paused] });
  expect(row('box').textContent).toContain('Paused · finishing 1 job');
  expect(detail('box').textContent).toContain('No new jobs while paused');
  await click(button('Resume'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'setPaused', workerId: BOX, paused: false });
  await screen.answer({ ...state, requests: [] });
  expect(row('box').textContent).not.toContain('Paused');

  await click(button('Revoke access…'));
  expect(screen.inputs().at(-1)).not.toMatchObject({ op: 'revoke' }); // asks first
  await click(button('Revoke access'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'revoke', workerId: BOX });
});

test('the fleet header counts machines and jobs, and its attention button jumps to the machine that needs an update, a sign-in or a check', async () => {
  vi.useFakeTimers();
  const screen = await render();
  const worker = (id: string, name: string, extra: object) => ({
    ...STATE.workers[0], id, name, running: 0,
    capabilities: { ...STATE.workers[0]!.capabilities, version: '3.93.0', tools: [{ name: 'codex', ready: true, signedIn: true }] },
    ...extra,
  });
  const capabilitiesBehind = { ...STATE.workers[0]!.capabilities, version: '3.92.0', tools: [{ name: 'codex', ready: true, signedIn: true }] };
  const job = { projectId: 'p1', projectName: 'Atlas', title: 'Offline maps', step: 'Build', startedAt: Date.now() - 65_000 };
  await screen.answer({
    ...STATE,
    workers: [
      worker('00000000-0000-4000-8000-000000000001', 'calm', { running: 1, liveJobs: [job] }),
      worker('00000000-0000-4000-8000-000000000002', 'stale', { capabilities: capabilitiesBehind }),
      worker('00000000-0000-4000-8000-000000000003', 'flaky', { reliability: { overruledSlices: 3, lastSeenAt: 1 } }),
      worker('00000000-0000-4000-8000-000000000004', 'gone', { status: 'offline' }),
    ],
  });
  const header = named('All machines at a glance');
  expect(header.textContent).toContain('3 / 4 online');
  expect(header.textContent).toContain('1 active job across 1 project');
  const attention = header.querySelector('button') as HTMLButtonElement;
  expect(attention.textContent).toContain('stale · Update available');
  expect(attention.textContent).toContain('+1 more');
  expect(detail('calm')).not.toBeNull(); // the first machine is open until the owner picks another
  await click(attention);
  expect(detail('stale').textContent).toContain('Update to v3.93.0');
  await click(button('Update'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'update', workerId: '00000000-0000-4000-8000-000000000002' });
  await screen.fail('worker is busy');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');
  await click(button('Update'));
  expect(document.querySelector('[role="alert"]')).toBeNull();
  await screen.answer({ ...STATE, workers: [worker('00000000-0000-4000-8000-000000000002', 'stale', { capabilities: capabilitiesBehind })], updateResult: { workerId: '00000000-0000-4000-8000-000000000002', ok: false, error: 'disk full' } });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Update failed');

  await act(async () => vi.advanceTimersByTimeAsync(5000));
  await screen.answer({ ...STATE, workers: [worker('00000000-0000-4000-8000-000000000003', 'flaky', { reliability: { overruledSlices: 3, lastSeenAt: 1 } })] });
  expect(named('All machines at a glance').textContent).toContain('flaky · Unreliable checks');
  expect(detail('flaky').textContent).toContain('Checks on this machine can’t be trusted right now');
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  await screen.answer({ ...STATE, workers: [worker('00000000-0000-4000-8000-000000000003', 'flaky', {})] });
  expect(named('All machines at a glance').textContent).toContain('Nothing needs you');
});

test('a machine shows the jobs it is running with a live clock, why it runs fewer at once, and the project tools it has saved', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000_000);
  const screen = await render();
  const job = { projectId: 'p1', projectName: 'Atlas', title: 'Offline maps on iPhone', step: 'Build', startedAt: 10_000_000 - 24 * 60_000 - 10_000 };
  const worker = {
    ...STATE.workers[0], running: 1, slots: 3, baseSlots: 12, throttleReason: 'cpu', liveJobs: [job], address: '203.0.113.41',
    telemetry: { cpuPercent: 91, memUsedMb: 49_152, memTotalMb: 65_536, load1m: 9 },
    cachedEnvs: [{ projectId: 'p1', projectName: 'Atlas', key: 'node-22', sizeBytes: 100 * 1024 ** 2, updatedAt: 1 }, { projectId: 'p1', key: 'node-24', sizeBytes: 42 * 1024 ** 2, updatedAt: 2 }],
    capabilities: { ...STATE.workers[0]!.capabilities, tools: [{ name: 'codex', ready: true, signedIn: true }] },
  };
  await screen.answer({ ...STATE, workers: [worker] });
  const pane = detail('box');
  expect(pane.textContent).toContain('203.0.113.41');
  expect(pane.textContent).toContain('Offline maps on iPhone');
  expect(pane.textContent).toContain('24m 10s');
  expect(pane.textContent).toContain('Lowered from 12, CPU busy');
  expect(pane.textContent).toContain('Atlas');
  expect(pane.textContent).toContain('Ready');
  expect(pane.textContent).toContain('142 MB'); // both cached revisions of Atlas are one row
  expect(pane.textContent).toContain('2 versions');
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(detail('box').textContent).toContain('24m 12s');
  await act(async () => vi.advanceTimersByTimeAsync(3000)); // the next reading is asked for
  await screen.answer({ ...STATE, workers: [{ ...worker, running: 0, liveJobs: [], cachedEnvs: [] }] });
  expect(detail('box').textContent).toContain('Idle');
  expect(detail('box').textContent).toContain('None yet');
});

test('an AI account is left signed out from its row, and a signed-out account that is left that way is no longer a warning', async () => {
  vi.useFakeTimers();
  const screen = await render();
  await screen.answer(STATE);
  expect(detail('box').textContent).toContain('Leave signed out');
  await click(named('Leave Codex signed out on box'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'setIgnoredTools', workerId: BOX, tools: ['codex'] });
  await screen.answer({ ...STATE, workers: [{ ...STATE.workers[0], ignoredTools: ['codex'] }] });
  expect(detail('box').textContent).toContain('Left signed out');
  expect(row('box').textContent).not.toContain('Needs sign-in');
  await click(named('Leave Codex signed out on box'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'setIgnoredTools', workerId: BOX, tools: [] });
});

test('signing a worker\'s tool in shows the device code the worker was given, and cancels at any point', async () => {
  vi.useFakeTimers();
  const screen = await render();
  await screen.answer(STATE);
  expect(detail('box').textContent).toContain('Signed out');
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
  expect(detail('box').textContent).toContain('GeminiNot installed');
  expect(named('Install Codex on box')).not.toBeNull();
  expect(named('Install Gemini on box')).toBeNull();

  await click(named('Install Claude on box'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'installTool', workerId: BOX, tool: 'claude' });
  expect((named('Install Codex on box') as HTMLButtonElement).disabled).toBe(true);
  await screen.answer({ ...reporting([]), installResult: { workerId: BOX, tool: 'claude', ok: false, error: 'npm failed' } });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Couldn’t install Claude');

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
  expect(named('Install Gemini on box')).not.toBeNull();

  await click(button('Install all missing'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'provision', workerId: BOX, tools: ['agy'] });
  expect(detail('box').textContent).toContain('Installing tools…');
  expect((named('Install Gemini on box') as HTMLButtonElement).disabled).toBe(true);
  await screen.answer({
    ...reporting(all.slice(0, -1)),
    provisionResult: { workerId: BOX, ok: false, results: [{ tool: 'git', status: 'already_ready', error: null }, { tool: 'agy', status: 'failed', error: 'download refused' }] },
  });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Couldn’t install Gemini');
  expect(detail('box').textContent).not.toContain('download refused');
  await click(button('Technical details'));
  expect(detail('box').textContent).toContain('download refused');
  expect(detail('box').textContent).not.toContain('Installing tools…');

  const count = screen.inputs().length;
  await click(button('Try again'));
  expect(screen.inputs()).toHaveLength(count + 1);
  expect(screen.inputs().at(-1)).toEqual({ op: 'provision', workerId: BOX, tools: ['agy'] });
  expect(document.querySelector('[role="alert"]')).toBeNull();
  await screen.fail('worker went away');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');

  // a run started elsewhere, such as on joining, is shown from what the server reports
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  await screen.answer(reporting(all.slice(0, -1), { provisioning: true }));
  expect(detail('box').textContent).toContain('Installing tools…');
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

  await click(button('Check tools again'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'reprobe', workerId: BOX });
  expect(button('Check tools again').disabled).toBe(true);
  await screen.answer({ ...STATE, workers: [{ ...STATE.workers[0], capabilities: { ...STATE.workers[0]!.capabilities, cpuCores: 32 } }] });
  expect(detail('box').textContent).toContain('32 cores');
  expect(button('Check tools again').disabled).toBe(false);

  await click(button('Logs'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'logs', workerId: BOX });
  await screen.fail('log unavailable');
  expect(document.body.textContent).not.toContain('log unavailable');
  await click(button('Technical details'));
  expect(document.querySelector('[data-slot="surface-details"] pre')?.textContent).toBe('log unavailable');
  await click(button('Try again'));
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

test('the main host heads the list with its own stats, and offers checking tools again and installing what is missing', async () => {
  vi.useFakeTimers();
  const screen = await render();
  const capabilities = { ...STATE.workers[0]!.capabilities, provision: true, version: '3.93.0' };
  const localHost = { name: 'mac', version: '3.93.0', running: 2, slots: 8, telemetry: { cpuPercent: 40.2, memUsedMb: 4096, memTotalMb: 16_384, load1m: 1 }, capabilities, provisioning: false, labels: [], uptimeMs: 90_000_000, activeEngines: 2, totalEngines: 5, disk: { freeBytes: 50 * 1024 ** 3, totalBytes: 200 * 1024 ** 3 } };
  const state = { ...STATE, localHost };
  await screen.answer(state);
  expect(row('mac').compareDocumentPosition(row('box')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  for (const fact of ['Main', '2 / 8 jobs']) expect(row('mac').textContent).toContain(fact);
  const card = detail('mac'); // the main computer is open first
  for (const fact of ['Linux · Intel/AMD', 'Relay v3.93.0', '4.0 / 16.0 GB', 'Git2.45', 'Running for1d', 'Projects awake2 of 5', 'Free disk50 GB of 200 GB']) expect(card.textContent).toContain(fact);
  await click(button('Install all missing'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'provisionLocal', tools: ['browser', 'claude', 'agy'] });
  expect(card.textContent).toContain('Installing tools…');
  await screen.fail('docker missing');
  expect(card.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');

  // an unprobed WebGL alone is not installable, so nothing is left to "install all"; Copilot is no base tool
  const ready = (name: string) => ({ name, ready: true, signedIn: true });
  const complete = { ...capabilities, tools: ['git', 'python3', 'cargo', 'openscad', 'claude', 'codex', 'agy', 'copilot'].map(ready), browser: { ready: true }, webgl: { ready: false, problem: 'not checked: this computer only looks for a browser' } };
  await click(button('Check tools again'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'reprobeLocal' });
  await screen.answer({ ...state, localHost: { ...localHost, capabilities: complete } });
  expect(button('Install all missing')).toBeUndefined();
  expect(detail('mac').textContent).not.toContain('GitHub Copilot');
  expect(detail('mac').textContent).not.toContain('3D graphics');
});

test('the main host lists its AI tools, leaves one signed out, and signs a signed-in one out of its local subscriptions, then re-reads the host', async () => {
  vi.useFakeTimers();
  const screen = await render();
  const tools = [{ name: 'claude', ready: true, signedIn: true }, { name: 'codex', ready: true, signedIn: false }];
  const capabilities = { ...STATE.workers[0]!.capabilities, tools };
  const localHost = { name: 'mac', version: '3.93.0', running: 0, slots: 8, telemetry: null, capabilities, provisioning: false, labels: [] };
  await screen.answer({ ...STATE, localHost });
  expect(named('Sign in to Codex')).not.toBeNull();
  expect(detail('mac').textContent).toContain('Signed out');
  await click(named('Leave Codex signed out on mac'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'setIgnoredTools', tools: ['codex'] });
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
  expect(detail('box').textContent).not.toContain('Copilot');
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
  expect(detail('mac').textContent).toContain('solidworks');
  await pick('box');
  expect(detail('box').textContent).toContain('gpu');

  const add = async (card: string, text: string) => {
    const field = detail(card).querySelector<HTMLInputElement>('input[aria-label="New machine label"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, text);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(Array.from(detail(card).querySelectorAll('button')).find((each) => each.textContent === 'Add label') as HTMLElement);
  };
  await add('box', ' Xcode-16 ');
  expect(screen.inputs().at(-1)).toEqual({ op: 'setLabels', workerId: BOX, labels: ['gpu', 'xcode-16'] });
  await click(named('Remove label gpu'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'setLabels', workerId: BOX, labels: [] });
  await pick('mac');
  await add('mac', 'gpu');
  expect(screen.inputs().at(-1)).toEqual({ op: 'setLabels', labels: ['solidworks', 'gpu'] });
});

test('on a phone the machines stack as cards with their live work, a card opens its page and Back returns to the list', async () => {
  vi.useFakeTimers();
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({ matches: query === BELOW_MD, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
  try {
    const screen = await render();
    const job = { projectId: 'p1', projectName: 'Atlas', title: 'Offline maps', step: 'Build', startedAt: 1 };
    await screen.answer({ ...STATE, workers: [{ ...STATE.workers[0], liveJobs: [job] }] });
    expect(named('Live work on box').textContent).toContain('Offline maps');
    expect(detail('box')).toBeNull();
    expect(named('All machines at a glance')).not.toBeNull();

    await pick('box');
    expect(detail('box')).not.toBeNull();
    expect(named('All machines at a glance')).toBeNull();
    await click(named('Back to Machines'));
    expect(detail('box')).toBeNull();
    expect(row('box')).toBeDefined();
  } finally {
    window.matchMedia = original;
  }
});

test('leftover admin rights show only when a machine has them, the main computer included, and one click removes a worker’s old Relay rule', async () => {
  vi.useFakeTimers();
  const reporting = (admin?: string) => ({ ...STATE, workers: [{ ...STATE.workers[0], capabilities: { ...STATE.workers[0]!.capabilities, ...(admin && { admin }) } }] });
  // the main computer reports its rights too, but is changed on the machine itself; a worker reporting none shows no row
  const capabilities = { ...STATE.workers[0]!.capabilities, admin: 'relay_rule' };
  const localHost = { name: 'mac', version: '3.93.0', running: 0, slots: 8, telemetry: null, capabilities, provisioning: false, labels: [] };
  const main = await render();
  await main.answer({ ...reporting(), localHost });
  expect(detail('mac').querySelector('[aria-label="Admin rights"]')?.textContent).toContain('removed on the machine itself');
  expect(button('Remove admin rights')).toBeUndefined();
  await pick('box');
  expect(named('Admin rights')).toBeNull();
  unmountPages();

  const other = await render();
  await other.answer(reporting('other'));
  expect(button('Remove admin rights')).toBeUndefined();
  expect(named('Admin rights').textContent).toContain('change them on the machine itself');
  unmountPages();

  const screen = await render();
  await screen.answer(reporting('relay_rule'));
  await click(button('Remove admin rights'));
  expect(screen.inputs().at(-1)).toEqual({ op: 'dropAdmin', workerId: BOX });
  await screen.answer({ ...reporting('relay_rule'), adminResult: { workerId: BOX, ok: false, error: 'sudo refused', admin: 'relay_rule' } });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Couldn’t remove admin rights');
  await click(button('Remove admin rights'));
  await screen.answer({ ...reporting('none'), adminResult: { workerId: BOX, ok: true, error: null, admin: 'none' } });
  expect(named('Admin rights')).toBeNull();
});

describe('PairWorker', () => {
  Element.prototype.scrollIntoView = () => undefined;
  type State = RpcOutput<'global.workers'>;
  type Sent = { readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown } };
  const EMPTY: State = { serverVersion: '3.93.0', workers: [], requests: [], setups: [] };

  afterEach(unmountPages);

  function Dialog({ initial }: { readonly initial: State }) {
    const [state, setState] = useState<State | null>(initial);
    return <PairWorker open onClose={() => undefined} state={state} onState={setState} />;
  }

  async function render(initial = EMPTY) {
    const { sent, events, socket } = openWire<Sent>();
    const root = pageRoot();
    await act(async () => root.render(<TransportProvider socket={socket}><Dialog initial={initial} /></TransportProvider>));
    const calls = () => sent.filter((message) => message.call?.name === 'global.workers');
    return {
      input: () => calls().at(-1)?.call?.input,
      answer: (output: object) => act(async () => events?.message(JSON.stringify({ type: 'rpc.answer', callId: calls().at(-1)?.callId, answer: { name: 'global.workers', output } }))),
    };
  }
  const named = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}"]`) as HTMLElement;
  const button = (text: string) => Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.trim() === text) as HTMLButtonElement;
  const click = (element: HTMLElement) => act(async () => element.click());
  const type = (input: HTMLElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

  test('each way of adding a machine sends its own call and shows what came back', async () => {
    const screen = await render();
    const serverUrl = window.location.origin;

    await type(named('Machine address'), ' 203.0.113.10 ');
    await click(button('Set up'));
    expect(screen.input()).toEqual({ op: 'sshSetup', host: '203.0.113.10', serverUrl });
    await screen.answer({
      ...EMPTY,
      sshPublicKey: 'ssh-ed25519 AAAAC3Nza relay-server',
      setups: [{ id: 's1', host: '203.0.113.10', status: 'failed', error: 'Permission denied', steps: [{ label: 'Connect over SSH', status: 'failed' }] }],
    });
    expect(named('Setup progress').textContent).toBe('Connect over SSH');
    expect(named('Relay SSH public key').textContent).toBe('ssh-ed25519 AAAAC3Nza relay-server');
    expect(document.body.textContent).toContain('Couldn’t set up this worker');
    expect(button('Try again')).toBeDefined();

    await click(button('Manual install'));
    // opened at localhost, the address must be corrected before the command is any use elsewhere
    expect(document.body.textContent).toContain('only works on the Relay computer itself');
    await type(named('Server address'), 'https://relay.example.com');
    expect(document.body.textContent).not.toContain('only works on the Relay computer itself');
    expect(named('Install command').textContent).toMatch(/install\.sh \| sh -s -- --no-service && ~\/\.relay\/bin\/relay worker join https:\/\/relay\.example\.com$/);
  });

  test('a machine set up before can be set up again, and the new setup shows its own result', async () => {
    const ready = (id: string) => ({ id, host: 'me@box', status: 'ready' as const, error: null, steps: [{ label: 'Connect over SSH', status: 'done' as const }] });
    const screen = await render({ ...EMPTY, setups: [ready('old')] });
    await type(named('Machine address'), 'me@box');
    expect(named('Setup progress')).toBeNull();
    await click(button('Set up'));
    expect(screen.input()).toMatchObject({ op: 'sshSetup', host: 'me@box' });
    await screen.answer({ ...EMPTY, setups: [ready('old'), ready('new')] });
    expect(document.body.textContent).toContain('The worker is online');
    expect(document.body.textContent).toContain('sign in to Claude, Codex, or Gemini');
    expect(button('Set up')).toBeUndefined();
  });
});
