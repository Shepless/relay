import { useEffect, useRef, type RefObject } from 'react';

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

export interface DevBridgeHandlers {
  /** The framed page's route changed (or it said it is ready). */
  readonly onRoute: (route: string) => void;
  /** The page logged a console error, threw, or a request failed; `text` says what. */
  readonly onError: (text: string) => void;
}

const str = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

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

/**
 * Listens to the opt-in Dev Bridge inside the preview frame. A message counts only from the frame's own `contentWindow`
 * at the preview's own origin and with the bridge's marker, so no other window or page can pose as the product.
 */
export function useDevBridge(frame: RefObject<HTMLIFrameElement | null>, url: string | null, handlers: DevBridgeHandlers): void {
  const latest = useRef(handlers);
  latest.current = handlers;
  useEffect(() => {
    const expected = originOf(url);
    if (expected === null) return undefined;
    const onMessage = (event: MessageEvent<unknown>) => {
      if (event.origin !== expected || event.source === null || event.source !== frame.current?.contentWindow) return;
      const data = event.data;
      if (typeof data !== 'object' || data === null || (data as Record<string, unknown>)['__relayDevBridge'] !== 1) return;
      const message = data as Record<string, unknown>;
      if ((message['type'] === 'ready' || message['type'] === 'route') && typeof message['route'] === 'string') latest.current.onRoute(message['route']);
      else {
        const failure = failureOf(message);
        if (failure !== null) latest.current.onError(failure);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [frame, url]);
}
