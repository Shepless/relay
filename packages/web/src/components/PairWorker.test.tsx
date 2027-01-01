// @vitest-environment jsdom
import { openWire, pageRoot, unmountPages } from '../transport/fake-wire';
import type { RpcOutput } from '@relay-v3/contract';
import { act, useState } from 'react';
import { afterEach, expect, test } from 'vitest';
import { TransportProvider } from '../transport/react';
import { PairWorker } from './PairWorker';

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
