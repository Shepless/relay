import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { TooltipProvider } from '../ui/tooltip';
import { TransportProvider } from './react';
import { RelaySocket } from './ws';

type Sent = { readonly type: string; readonly subId?: string; readonly callId?: number; readonly projectId?: string; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

export function pageRoot() {
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  return root;
}

/** Unmounts every page `renderOnWire` mounted; call from `afterEach`. */
export function unmountPages(): void {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
}

/**
 * `page` on a socket over a fake wire, for tests: `calls` reads one RPC's inputs and `calledIn` the projects it went to, `answer` / `fail` settle its latest
 * call, `show` pushes a view's value as the server would.
 */
export function renderOnWire(page: ReactNode) {
  const { sent, events, socket } = openWire<Sent>();
  const root = pageRoot();
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider>{page}</TooltipProvider></TransportProvider>));
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  const revs = new Map<string, number>();
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  return {
    socket,
    views: () => sent.flatMap((message) => (message.view === undefined ? [] : [message.view.name])),
    calls: (name: string) => named(name).map((message) => message.call?.input),
    calledIn: (name: string) => named(name).map((message) => message.projectId),
    answer: (name: string, output: object, index = -1) => say({ type: 'rpc.answer', callId: named(name).at(index)?.callId, answer: { name, output } }),
    fail: (name: string, message: string, code = 'failed') => say({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code, message } }),
    show: (name: string, value: object) => say({ type: 'view.patch', subId: sent.findLast((message) => message.view?.name === name)?.subId, rev: revs.set(name, (revs.get(name) ?? 0) + 1).get(name), view: { name, value } }),
    failView: (name: string, message: string) => say({ type: 'sub.error', subId: sent.findLast((each) => each.view?.name === name)?.subId, error: { code: 'failed', message } }),
  };
}

export function openWire<Frame>() {
  const sent: Frame[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const booked = new Set<() => void>();
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Frame), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: (callback) => (booked.add(callback), () => void booked.delete(callback)),
  });
  act(() => events?.opened());
  /** Lets every booked timer (a lingering view's 5 min, a reconnect wait) run now. */
  const elapse = () => act(() => [...booked].forEach((callback) => (booked.delete(callback), callback())));
  return { sent, events, socket, elapse };
}
