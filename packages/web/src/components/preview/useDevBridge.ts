import { useCallback, useEffect, useRef, type RefObject } from 'react';

/** The page's own origin when `url` is an http(s) address, else null: a `null` or non-web origin is never trusted. */
function originOf(url: string | null): string | null {
  if (url === null) return null;
  try {
    const parsed = new URL(url, window.location.href);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin !== 'null' ? parsed.origin : null;
  } catch {
    return null;
  }
}

/** What a pick in the framed page reports: the element's selector, text and box in the page's own viewport. */
export interface BridgePick {
  readonly selector: string | null;
  readonly text: string | null;
  readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

/** Where a failure came from: the page's console (or an uncaught error) or one of its requests. */
type FailureSource = 'console' | 'network';

export interface DevBridgeHandlers {
  /** The framed page's route changed (or it said it is ready). */
  readonly onRoute: (route: string) => void;
  /** The page logged a console error, threw, or a request failed; `text` says what. */
  readonly onError: (text: string, source: FailureSource) => void;
  /** The owner clicked an element while the picker was on. */
  readonly onPick?: (pick: BridgePick) => void;
  /** How far the page is scrolled, as a whole non-negative pixel count, so a screenshot lines up with viewport-relative pins. */
  readonly onScroll?: (scrollY: number) => void;
}

const str = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** A pick message's element box, or null when any side is missing: a malformed pick never becomes a pin. */
function pickOf(data: Record<string, unknown>): BridgePick | null {
  const box = data['rect'];
  if (typeof box !== 'object' || box === null) return null;
  const { x, y, width, height } = box as Record<string, unknown>;
  const rect = { x: num(x), y: num(y), width: num(width), height: num(height) };
  if (rect.x === null || rect.y === null || rect.width === null || rect.height === null) return null;
  return { selector: str(data['selector']), text: str(data['text']), rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } };
}

/** What a bridge message reports as wrong in the page, or null when it reports nothing wrong. */
function failureOf(data: Record<string, unknown>): string | null {
  if (data['type'] === 'error') return str(data['message']) ?? 'Uncaught error';
  if (data['type'] === 'console') return data['level'] === 'error' ? (str(data['message']) ?? 'console.error') : null;
  return data['type'] === 'network' ? requestFailure(data) : null;
}

function requestFailure(data: Record<string, unknown>): string | null {
  const status = data['status'];
  if (typeof status !== 'number' || (status !== 0 && status < 400)) return null;
  return `${str(data['method']) ?? 'GET'} ${str(data['url']) ?? 'request'} ${status === 0 ? 'failed' : status}`;
}

/** `ready`, `route`, `scroll` and `pick` messages all carry the page's scroll. */
function reportScroll(handlers: DevBridgeHandlers, message: Record<string, unknown>): void {
  const scrollY = num(message['scrollY']);
  if (scrollY !== null) handlers.onScroll?.(Math.max(0, Math.round(scrollY)));
}

/** Hands one verified bridge message to the handler it is for. */
function route(handlers: DevBridgeHandlers, message: Record<string, unknown>): void {
  reportScroll(handlers, message);
  if ((message['type'] === 'ready' || message['type'] === 'route') && typeof message['route'] === 'string') return handlers.onRoute(message['route']);
  if (message['type'] === 'pick') {
    const pick = pickOf(message);
    return pick === null ? undefined : handlers.onPick?.(pick);
  }
  const failure = failureOf(message);
  if (failure !== null) handlers.onError(failure, message['type'] === 'network' ? 'network' : 'console');
  return undefined;
}

/**
 * Listens to the opt-in Dev Bridge inside the preview frame. A message counts only from the frame's own `contentWindow`
 * at the preview's own origin and with the bridge's marker, so no other window or page can pose as the product.
 */
export function useDevBridge(frame: RefObject<HTMLIFrameElement | null>, url: string | null, handlers: DevBridgeHandlers): { readonly setPicker: (enabled: boolean) => void } {
  const latest = useRef(handlers);
  latest.current = handlers;
  const expectedOrigin = originOf(url);
  // posts only to the preview's own origin, so no other page the frame has navigated to hears the owner's picker
  const setPicker = useCallback(
    (enabled: boolean) => {
      if (expectedOrigin !== null) frame.current?.contentWindow?.postMessage({ __relayDevBridge: 1, type: 'picker', enabled }, expectedOrigin);
    },
    [frame, expectedOrigin],
  );
  useEffect(() => {
    const expected = originOf(url);
    if (expected === null) return undefined;
    const onMessage = (event: MessageEvent<unknown>) => {
      if (event.origin !== expected || event.source === null || event.source !== frame.current?.contentWindow) return;
      const data = event.data;
      if (typeof data !== 'object' || data === null || (data as Record<string, unknown>)['__relayDevBridge'] !== 1) return;
      route(latest.current, data as Record<string, unknown>);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [frame, url]);
  return { setPicker };
}
