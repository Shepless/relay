// @vitest-environment jsdom
import type { ServerLifecycle } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { HealthPollResult } from './update-splash-state';
import { UpdateSplash } from './UpdateSplash';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const UPDATING: ServerLifecycle = { type: 'server.lifecycle', mode: 'updating', fromVersion: '3.10.0', toVersion: '3.11.0', startedAt: 1, fromBootId: 'old-boot-1111' };
const RESTARTING: ServerLifecycle = { ...UPDATING, mode: 'restarting', toVersion: '3.10.0' };
const OLD: HealthPollResult = { kind: 'ok', bootId: UPDATING.fromBootId, version: '3.10.0' };
const REFUSED: HealthPollResult = { kind: 'network_error', reason: 'refused' };

let root: Root;
let reload: ReturnType<typeof vi.fn<() => void>>;

beforeEach(() => {
  vi.useFakeTimers();
  reload = vi.fn<() => void>();
  root = createRoot(document.body.appendChild(document.createElement('div')));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
});

/** Answers each poll with the next scripted result, repeating the last one once the script runs out. */
function scripted(...results: HealthPollResult[]) {
  return vi.fn<(signal: AbortSignal) => Promise<HealthPollResult>>(() => Promise.resolve(results.length > 1 ? results.shift()! : results[0]!));
}

function show(lifecycle: ServerLifecycle, pollHealth: (signal: AbortSignal) => Promise<HealthPollResult>, extra: { wsConnected?: boolean; copyText?: (text: string) => Promise<void> } = {}) {
  act(() => root.render(<UpdateSplash lifecycle={lifecycle} wsConnected={extra.wsConnected ?? true} pollHealth={pollHealth} now={() => Date.now()} reload={reload} {...(extra.copyText === undefined ? {} : { copyText: extra.copyText })} />));
}

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const text = () => document.body.textContent ?? '';
const heading = () => document.querySelector('h1')?.textContent;
const button = (label: string) => Array.from(document.querySelectorAll('button')).find((each) => each.textContent === label);
const logLines = () => document.querySelectorAll('section[aria-label="Update log"] li');
const heartbeat = () => document.querySelector('section[aria-label="Update log"] .splash-hb')?.nextElementSibling?.textContent ?? '';
const helpTrigger = () => document.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!;

test('an update waits out the old boot and the restart, then reloads once the new boot answers on the new version', async () => {
  const pollHealth = scripted(OLD, REFUSED, { kind: 'http_error', status: 503 }, { kind: 'ok', bootId: 'new-boot-2222', version: '3.11.0' });
  show(UPDATING, pollHealth);
  expect(heading()).toBe('Updating Relay');
  expect(text()).toContain('v3.10.0 → v3.11.0');

  await advance(1_500);
  expect(heartbeat()).toContain('Health check #1 · waiting for old server to stop');
  expect(logLines()).toHaveLength(2); // the dying server answering adds nothing to the log
  show(UPDATING, pollHealth, { wsConnected: false });
  expect(text()).toContain('Previous server stopped · starting new container…');
  await advance(1_500 * 2);
  expect(heartbeat()).toContain('Health check #3 · waiting for new boot');
  expect(text()).toContain('Waiting for new server to answer…');
  expect(text()).not.toContain('connection refused');

  await advance(1_500);
  expect(heading()).toBe('Updated to v3.11.0 · reloading…');
  expect(text()).toContain('v3.11.0 online · reloading…');
  expect(reload).not.toHaveBeenCalled();
  await advance(400);
  expect(reload).toHaveBeenCalledOnce();
  await advance(10_000);
  expect(pollHealth).toHaveBeenCalledTimes(4);
});

test('a restart reloads as soon as a new boot answers, even on the same version', async () => {
  show(RESTARTING, scripted({ kind: 'ok', bootId: 'new-boot-2222', version: '3.10.0' }));
  expect(heading()).toBe('Restarting Relay');
  await advance(1_500);
  expect(heading()).toBe('Relay is back · reloading…');
  await advance(400);
  expect(reload).toHaveBeenCalledOnce();
});

test('a new boot still on the old version during an update is a rollback: shown, not reloaded, with the log to copy', async () => {
  const copyText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
  const pollHealth = scripted({ kind: 'ok', bootId: 'new-boot-2222', version: '3.10.0' });
  show(UPDATING, pollHealth, { copyText });
  expect(document.querySelector('[role="img"][aria-label="Updating Relay"]')).not.toBeNull();

  await advance(1_500);
  expect(heading()).toBe('Update rolled back');
  expect(document.querySelector('[role="img"]')).toBeNull(); // the still logo replaces the loader
  expect(helpTrigger().textContent).toBe('What happened?');
  expect(helpTrigger().getAttribute('aria-expanded')).toBe('true');
  await advance(30_000);
  expect(reload).not.toHaveBeenCalled();
  expect(pollHealth).toHaveBeenCalledOnce();

  await act(async () => button('Copy log')!.click());
  expect(copyText.mock.calls[0]![0]).toContain('Rollback detected (boot new-boot, still v3.10.0)');
  expect(button('Copied')).toBeDefined();
  act(() => button('Reload now')!.click());
  expect(reload).toHaveBeenCalledOnce();
});

test('after 60 s with no new boot the bar turns to warning, the help opens by itself, and Reload now reloads once', async () => {
  const pollHealth = scripted(OLD);
  show(UPDATING, pollHealth);
  expect(helpTrigger().getAttribute('aria-expanded')).toBe('false');
  await advance(59_000);
  expect(document.querySelector('[data-slot="progress-indicator"]')!.className).toContain('bg-primary');

  await advance(1_000);
  expect(document.querySelector('[data-slot="progress-indicator"]')!.className).toContain('bg-warning');
  expect(document.querySelector('section[aria-label="Update log"]')?.textContent).toContain('Taking longer than usual');
  expect(helpTrigger().textContent).toBe('Taking longer than usual?');
  expect(helpTrigger().getAttribute('aria-expanded')).toBe('true');
  act(() => button('Reload now')!.click());
  expect(button('Reloading…')!.disabled).toBe(true);
  expect(reload).toHaveBeenCalledOnce();
  const polls = pollHealth.mock.calls.length;
  await advance(10_000);
  expect(pollHealth).toHaveBeenCalledTimes(polls);
});

test('a long wait updates one heartbeat line and logs each stage once, never one line per failed poll', async () => {
  show(UPDATING, scripted(REFUSED), { wsConnected: false });
  await advance(1_500 * 20);
  expect(logLines()).toHaveLength(4); // requested, backup, previous server stopped, waiting for the new one
  expect(heartbeat()).toContain('Health check #20 · waiting for new boot');
});

test('unmounting aborts the poll in flight and clears every timer', async () => {
  let signal: AbortSignal | undefined;
  show(UPDATING, (polled) => ((signal = polled), new Promise<HealthPollResult>(() => undefined)));
  await advance(1_500);
  expect(signal?.aborted).toBe(false);
  act(() => root.unmount());
  expect(signal?.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  root = createRoot(document.createElement('div')); // afterEach unmounts a fresh root
});
