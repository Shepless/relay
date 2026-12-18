// @vitest-environment jsdom
import type { ITerminalOptions } from '@xterm/xterm';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { RelaySocket } from '../transport/ws';
import LeadTerminal from './LeadTerminal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let terminal: Screen;
let fit: () => void;
const disconnect = vi.fn();
class Screen {
  cols = 80;
  rows = 24;
  open = vi.fn();
  focus = vi.fn();
  clear = vi.fn();
  dispose = vi.fn();
  parser = { registerOscHandler: vi.fn() };
  input: (data: string) => void = () => {};
  resize = () => {};
  constructor(readonly options: ITerminalOptions) {}
  loadAddon(addon: { activate(screen: Screen): void }) { addon.activate(this); }
  onData(send: typeof this.input) { this.input = send; }
  onResize(send: typeof this.resize) { this.resize = send; }
  write = vi.fn((_data: string | Uint8Array, complete?: () => void) => complete?.());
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

function mount() {
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { fit = callback; }
    observe() {}
    disconnect = disconnect;
  });
  return renderOnWire(<LeadTerminal projectId="p" />);
}

test('attaches at fitted size, replaces history before live bytes and detaches without closing the PTY', async () => {
  const subscribe = vi.spyOn(RelaySocket.prototype, 'subscribeStream');
  const wire = mount();
  expect(wire.calls('terminal.open')).toEqual([{ cols: 82, rows: 24 }]);
  await wire.answer('terminal.open', { ok: true });
  const [ref, listener] = subscribe.mock.calls[0]!;
  expect(ref).toEqual({ name: 'terminal', projectId: 'p' });
  act(() => listener.onChunks([true, false].map((snapshot, seq) => ({
    seq, stream: { name: 'terminal', chunk: { snapshot, running: true, base64: btoa(snapshot ? '\xc3' : '\xa9') } },
  }))));
  expect(terminal.write.mock.calls.map(([data]) => data)).toEqual(['\x1bc', Uint8Array.of(195), Uint8Array.of(169)]);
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
