import { useCallback, useEffect, useRef, type RefObject } from 'react';

/** How long a live capture may take before the owner's send goes on without it. */
const CAPTURE_TIMEOUT_MS = 3_000;

/** How long a coordinate pick waits for the Dev Bridge before falling back to a point pin. */
const PICK_TIMEOUT_MS = 120;

/** One callout as the framed page draws it: its number and box in the page's viewport. */
export interface CapturePin {
  readonly n: number;
  readonly rect: BridgePick['rect'];
}

interface PendingCapture {
  readonly resolve: (dataUrl: string | null) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface PendingPick {
  readonly id: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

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
  /** The framed page could not pick a DOM element at `(x, y)` (empty, bridge UI, canvas, iframe, unbridged, or timed out). */
  readonly onPickMiss?: (x: number, y: number) => void;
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

function answerPick(handlers: DevBridgeHandlers, message: Record<string, unknown>, pending: PendingPick | null, clearPendingPick: () => void): void {
  // The legacy picker reports clicks independently of coordinate requests.
  const legacy = message['type'] === 'pick' && message['id'] === undefined;
  if (!legacy && (pending === null || pending.id !== message['id'])) return;
  if (message['type'] === 'pick') {
    const pick = pickOf(message);
    if (pick === null) return;
    if (!legacy) clearPendingPick();
    reportScroll(handlers, message);
    return handlers.onPick?.(pick);
  }
  const x = num(message['x']);
  const y = num(message['y']);
  if (x === null || y === null) return;
  clearPendingPick();
  handlers.onPickMiss?.(x, y);
}

/** Hands one verified bridge message to the handler it is for. */
function route(handlers: DevBridgeHandlers, message: Record<string, unknown>): void {
  reportScroll(handlers, message);
  const type = message['type'];
  if ((type === 'ready' || type === 'route') && typeof message['route'] === 'string') return handlers.onRoute(message['route']);
  const failure = failureOf(message);
  if (failure !== null) handlers.onError(failure, type === 'network' ? 'network' : 'console');
  return undefined;
}

/** Hands a `captured` answer to the request waiting for it; anything but an image data URL counts as no capture. */
function answerCapture(pending: ReadonlyMap<string, PendingCapture>, message: Record<string, unknown>): void {
  const id = str(message['id']);
  const dataUrl = str(message['dataUrl']);
  if (id !== null) pending.get(id)?.resolve(dataUrl !== null && dataUrl.startsWith('data:image/') ? dataUrl : null);
}

/**
 * Listens to the opt-in Dev Bridge inside the preview frame. A message counts only from the frame's own `contentWindow`
 * at the preview's own origin and with the bridge's marker, so no other window or page can pose as the product.
 */
export function useDevBridge(
  frame: RefObject<HTMLIFrameElement | null>,
  url: string | null,
  handlers: DevBridgeHandlers,
): {
  readonly setPicker: (enabled: boolean) => void;
  readonly hoverAt: (x: number, y: number, clear?: boolean) => void;
  readonly pickAt: (x: number, y: number) => void;
  readonly scrollBy: (deltaX: number, deltaY: number) => void;
  readonly capture: (pins: readonly CapturePin[]) => Promise<string | null>;
} {
  const latest = useRef(handlers);
  latest.current = handlers;
  const pending = useRef(new Map<string, PendingCapture>());
  const pendingPick = useRef<PendingPick | null>(null);
  const nextId = useRef(0);
  const expectedOrigin = originOf(url);
  const clearPendingPick = useCallback(() => {
    if (pendingPick.current === null) return;
    clearTimeout(pendingPick.current.timer);
    pendingPick.current = null;
  }, []);
  // posts only to the preview's own origin, so no other page the frame has navigated to hears the owner's controls
  const post = useCallback(
    (message: Record<string, unknown>) => {
      if (expectedOrigin !== null) frame.current?.contentWindow?.postMessage({ __relayDevBridge: 1, ...message }, expectedOrigin);
    },
    [frame, expectedOrigin],
  );
  const setPicker = useCallback((enabled: boolean) => post({ type: 'picker', enabled }), [post]);
  const hoverAt = useCallback(
    (x: number, y: number, clear = false) => post(clear ? { type: 'hover', x, y, clear: true } : { type: 'hover', x, y }),
    [post],
  );
  const scrollBy = useCallback((deltaX: number, deltaY: number) => post({ type: 'wheel', deltaX, deltaY }), [post]);
  // falls back to onPickMiss at once when unbridged/detached, or after 120ms with no pick/pickMiss answer
  const pickAt = useCallback(
    (x: number, y: number) => {
      clearPendingPick();
      const target = frame.current?.contentWindow;
      if (expectedOrigin === null || !target) return latest.current.onPickMiss?.(x, y);
      const id = ++nextId.current;
      const timer = setTimeout(() => {
        pendingPick.current = null;
        latest.current.onPickMiss?.(x, y);
      }, PICK_TIMEOUT_MS);
      pendingPick.current = { id, timer };
      try {
        target.postMessage({ __relayDevBridge: 1, type: 'pickAt', id, x, y }, expectedOrigin);
      } catch {
        clearPendingPick();
        latest.current.onPickMiss?.(x, y);
      }
      return undefined;
    },
    [frame, expectedOrigin, clearPendingPick],
  );
  // resolves null on a missing bridge, a null answer or the timeout, so the caller always carries on
  const capture = useCallback(
    (pins: readonly CapturePin[]) =>
      new Promise<string | null>((resolve) => {
        const target = frame.current?.contentWindow;
        if (expectedOrigin === null || !target) return resolve(null);
        const id = `capture-${++nextId.current}`;
        const settle = (dataUrl: string | null) => {
          clearTimeout(pending.current.get(id)?.timer);
          pending.current.delete(id);
          resolve(dataUrl);
        };
        pending.current.set(id, { resolve: settle, timer: setTimeout(() => settle(null), CAPTURE_TIMEOUT_MS) });
        try {
          target.postMessage({ __relayDevBridge: 1, type: 'capture', id, pins }, expectedOrigin);
        } catch {
          // a frame that has navigated away or cannot take the message leaves the engine's own capture to carry on
          settle(null);
        }
      }),
    [frame, expectedOrigin],
  );
  useEffect(() => {
    const waiting = pending.current;
    return () => {
      [...waiting.values()].forEach((entry) => entry.resolve(null));
      clearPendingPick();
    };
  }, [clearPendingPick]);
  useEffect(() => {
    const expected = originOf(url);
    if (expected === null) return undefined;
    const onMessage = (event: MessageEvent<unknown>) => {
      if (event.origin !== expected || event.source === null || event.source !== frame.current?.contentWindow) return;
      const data = event.data;
      if (typeof data !== 'object' || data === null || (data as Record<string, unknown>)['__relayDevBridge'] !== 1) return;
      const message = data as Record<string, unknown>;
      if (message['type'] === 'captured') return answerCapture(pending.current, message);
      if (message['type'] === 'pick' || message['type'] === 'pickMiss') return answerPick(latest.current, message, pendingPick.current, clearPendingPick);
      route(latest.current, message);
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      clearPendingPick();
    };
  }, [frame, url, clearPendingPick]);
  return { setPicker, hoverAt, pickAt, scrollBy, capture };
}
