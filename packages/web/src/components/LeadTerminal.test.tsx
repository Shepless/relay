// @vitest-environment jsdom
import type { ITerminalOptions } from '@xterm/xterm';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { TransportProvider } from '../transport/react';
import { RelaySocket, type OpenWire, type StreamChunk } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { LeadActivity } from './LeadRail';
import LeadTerminal from './LeadTerminal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let terminal: Screen;
let fit: () => void;
const disconnect = vi.fn();
class Screen {
  cols = 80;
  rows = 24;
  textarea = document.createElement('textarea');
  open = vi.fn((host: HTMLElement) => {
    host.append(this.textarea);
    this.textarea.addEventListener('keydown', event => {
      if (event.key === 'Escape') this.input('\x1b');
    });
  });
  focus = vi.fn(() => this.textarea.focus());
  clear = vi.fn();
  dispose = vi.fn();
  parser = { registerOscHandler: vi.fn() };
  input: (data: string) => void = () => {};
  resize = () => {};
  constructor(readonly options: ITerminalOptions) {}
  loadAddon(addon: { activate(screen: Screen): void }) { addon.activate(this); }
  onData(send: typeof this.input) { this.input = send; }
  onResize(send: typeof this.resize) { this.resize = send; }
  write = vi.fn<(data: string | Uint8Array, complete?: () => void) => void>();
  finishSnapshot() { this.write.mock.calls.at(-1)?.[1]?.(); }
}

vi.mock('@xterm/xterm', () => ({ get Terminal() { return Screen; } }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class {
  activate(screen: Screen) { terminal = screen; }
  fit() { terminal.cols += 2; terminal.resize(); }
} }));

afterEach(() => {
  unmountPages();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.documentElement.style.removeProperty('--background');
});

function observeResize() {
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { fit = callback; }
    observe() {}
    disconnect = disconnect;
  });
}

function mount() {
  observeResize();
  return renderOnWire(<LeadTerminal projectId="p" />);
}

const terminalChunk = (seq: number, snapshot: boolean, data: string): StreamChunk => ({
  seq, stream: { name: 'terminal', chunk: { snapshot, running: true, base64: btoa(data) } },
});

test('attaches at fitted size, replaces history before live bytes and detaches without closing the PTY', async () => {
  const subscribe = vi.spyOn(RelaySocket.prototype, 'subscribeStream');
  const wire = mount();
  expect(wire.calls('terminal.open')).toEqual([{ cols: 82, rows: 24 }]);
  await wire.answer('terminal.open', { ok: true });
  const [ref, listener] = subscribe.mock.calls[0]!;
  expect(ref).toEqual({ name: 'terminal', projectId: 'p' });
  expect(terminal.textarea.disabled).toBe(true);
  expect(terminal.focus).not.toHaveBeenCalled();
  act(() => listener.onChunks([terminalChunk(0, true, '\xc3'), terminalChunk(1, false, '\xa9')]));
  expect(terminal.write.mock.calls.map(([data]) => data)).toEqual(['\x1bc', Uint8Array.of(195), Uint8Array.of(169)]);
  expect(terminal.textarea.disabled).toBe(true);
  expect(terminal.focus).not.toHaveBeenCalled();
  expect(document.querySelector('[aria-label="Running"]')).toBeNull();
  expect(document.body.textContent).toContain('Connecting terminal…');
  terminal.input('\x1b[1;1R');
  expect(wire.calls('terminal.input')).toEqual([]);

  act(() => terminal.write.mock.calls[1]![1]?.());
  expect(terminal.textarea.disabled).toBe(false);
  expect(document.activeElement).toBe(terminal.textarea);
  expect(document.querySelector('[aria-label="Running"]')).not.toBeNull();
  terminal.input('ls\r');
  expect(wire.calls('terminal.input')).toEqual([{ data: 'ls\r' }]);
  fit();
  expect(wire.calls('terminal.resize')).toEqual([{ cols: 82, rows: 24 }, { cols: 84, rows: 24 }]);
  unmountPages();
  expect(disconnect).toHaveBeenCalled();
  expect(terminal.dispose).toHaveBeenCalledOnce();
  expect(wire.calls('terminal.close')).toEqual([]);
});

test('suspends the output stream while hidden and replays a fresh snapshot on the same PTY', async ({ onTestFinished }) => {
  observeResize();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const visibility = (value: boolean) => act(() => {
    hidden.mockReturnValue(value);
    document.dispatchEvent(new Event('visibilitychange'));
  });
  let events!: Parameters<OpenWire>[0];
  let nextFrame: (() => void) | undefined;
  const request = vi.fn((frame: () => void) => { nextFrame = frame; return 1; });
  const cancel = vi.fn(() => { nextFrame = undefined; });
  const sent: { type: string; subId?: string; callId?: number; stream?: object; call?: { name: string } }[] = [];
  const socket = new RelaySocket(handlers => {
    events = handlers;
    return { close() {}, send: message => { sent.push(JSON.parse(message) as (typeof sent)[number]); } };
  }, { frames: { request, cancel } });
  events.opened();
  const node = document.body.appendChild(document.createElement('div'));
  const root = createRoot(node);
  onTestFinished(() => { act(() => root.unmount()); socket.close(); node.remove(); });
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><LeadTerminal projectId="p" /></TooltipProvider></TransportProvider>));

  const subscriptions = () => sent.filter(message => message.type === 'stream.sub');
  const delta = (subId: string, chunk: StreamChunk) => events.message(JSON.stringify({ type: 'stream.delta', subId, ...chunk }));
  visibility(true);
  await act(async () => events.message(JSON.stringify({ type: 'rpc.answer', callId: sent.find(message => message.call?.name === 'terminal.open')?.callId,
    answer: { name: 'terminal.open', output: { ok: true } } })));
  expect(subscriptions()).toEqual([]);

  visibility(false);
  const first = subscriptions()[0]!.subId!;
  delta(first, terminalChunk(1, true, 'initial history'));
  act(() => nextFrame?.());
  const finishOldSnapshot = terminal.write.mock.calls.at(-1)?.[1];
  delta(first, terminalChunk(2, false, 'queued before hiding'));
  visibility(true);
  expect(sent).toContainEqual({ type: 'stream.unsub', subId: first });
  expect(cancel).toHaveBeenCalledOnce();
  request.mockClear();
  delta(first, terminalChunk(3, false, 'output while hidden'));
  expect(request).not.toHaveBeenCalled();

  visibility(false);
  const resumed = subscriptions()[1]!;
  expect(resumed.stream).toEqual({ name: 'terminal', projectId: 'p' });
  expect(resumed.subId).not.toBe(first);
  act(() => finishOldSnapshot?.());
  expect(terminal.textarea.disabled).toBe(true);
  expect(terminal.focus).not.toHaveBeenCalled();
  delta(resumed.subId!, terminalChunk(1, true, 'fresh history'));
  act(() => nextFrame?.());
  act(() => terminal.finishSnapshot());
  const decoder = new TextDecoder();
  expect(terminal.write.mock.calls.map(([data]) => typeof data === 'string' ? data : decoder.decode(data)))
    .toEqual(['\x1bc', 'initial history', '\x1bc', 'fresh history']);
  expect(document.querySelector('[aria-label="Running"]')).not.toBeNull();
  expect(sent.flatMap(message => message.call?.name ?? [])).toEqual(['terminal.open', 'terminal.resize']);
});

test('Escape reaches the shell from the terminal input and closes Activity from its controls', async () => {
  observeResize();
  const noop = () => undefined;
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: noop, removeEventListener: noop }));
  function Activity() {
    const [open, setOpen] = useState(true);
    return <LeadActivity open={open} onOpenChange={setOpen} projectId="p" needs={[]} runningAgents={[]} leadChats={[]}
      onOpenSlice={noop} onOpenAgent={noop} onOpenChat={noop} onOpenPlaybook={noop} />;
  }
  const subscribe = vi.spyOn(RelaySocket.prototype, 'subscribeStream');
  const wire = renderOnWire(<Activity />);
  const tab = document.querySelector<HTMLButtonElement>('[aria-label="Inspector"] button:last-child')!;
  await act(async () => tab.click());
  await wire.answer('terminal.open', { ok: true });
  act(() => subscribe.mock.calls[0]![1].onChunks([terminalChunk(1, true, '')]));
  act(() => terminal.finishSnapshot());

  const escape = () => act(() => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
  expect(document.activeElement).toBe(terminal.textarea);
  escape();
  expect(wire.calls('terminal.input')).toEqual([{ data: '\x1b' }]);
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  const close = document.querySelector<HTMLButtonElement>('[role="dialog"] [aria-label="Close"]')!;
  close.focus();
  escape();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

test('retints in place, clears locally and allows restart after an open failure', async () => {
  const root = document.documentElement;
  root.style.setProperty('--background', 'black');
  const wire = mount();
  expect(terminal.options.theme?.background).toBe('black');
  root.style.setProperty('--background', 'navy');
  await wire.fail('terminal.open', 'Shell unavailable');
  expect(terminal.options.theme?.background).toBe('navy');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Shell unavailable');
  const click = (label: string) => act(() => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
  click('Clear');
  expect(terminal.clear).toHaveBeenCalledOnce();
  click('Restart');
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(wire.calls('terminal.restart')).toEqual([{ cols: 82, rows: 24 }]);
});
