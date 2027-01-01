import { useAgentScope } from '../agent-scope';
import { ANNOTATE_LIMITS, type SessionId, type RpcInput, type RenderedSurface } from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { describeSurface } from '../../transport/error';
import { useTransport } from '../../transport/react';
import type { BridgePick, CapturePin } from './useDevBridge';

type WebAnnotation = Extract<RpcInput<'preview.annotate'>, { kind: 'web' }>;
export type Pin = WebAnnotation['pins'][number];

type Rect = Pin['rect'];

/** Where a pin sits: a free box or a picked element. */
type Placement = Pick<Pin, 'mode' | 'rect' | 'selector' | 'text'>;

/** Side length (px) of the fallback box dropped when a click hits no pickable DOM element. */
const POINT_SIZE = 28;

/** One axis clipped at the viewport's leading edge: the overhang past 0 is cut off, so the far edge stays put. */
const clip = (start: number, size: number): readonly [number, number] => {
  const from = Math.max(0, Math.round(start));
  return [from, Math.max(0, Math.round(start + size) - from)];
};

/** The contract takes whole, non-negative boxes; a picked element or a dragged box may start above or left of the viewport. */
const whole = (rect: Rect): Rect => {
  const [x, width] = clip(rect.x, rect.width);
  const [y, height] = clip(rect.y, rect.height);
  return { x, y, width, height };
};

function clampAxis(center: number, size: number, limit: number): readonly [number, number] {
  const side = Math.min(size, Math.max(1, Math.round(limit)));
  const max = Math.max(0, Math.round(limit) - side);
  return [Math.max(0, Math.min(Math.round(center - side / 2), max)), side];
}

/** A clamped `28×28` fallback box centered at `(x, y)` inside `bounds`, or non-negative when `bounds` is empty/absent. */
function pointRect(x: number, y: number, bounds: DOMRect | undefined): Rect {
  if (bounds === undefined || bounds.width <= 0 || bounds.height <= 0) {
    return { x: Math.max(0, Math.round(x - POINT_SIZE / 2)), y: Math.max(0, Math.round(y - POINT_SIZE / 2)), width: POINT_SIZE, height: POINT_SIZE };
  }
  const [px, width] = clampAxis(x, POINT_SIZE, bounds.width);
  const [py, height] = clampAxis(y, POINT_SIZE, bounds.height);
  return { x: px, y: py, width, height };
}

export interface Annotation {
  readonly pins: readonly Pin[];
  /** The pin whose details show (the phone's pin sheet, the tray's lit card); null for none. */
  readonly selected: number | null;
  readonly full: boolean;
  /** The element the pins are drawn on, which is also the page's size at the time of sending. */
  readonly surface: RefObject<HTMLDivElement | null>;
  readonly select: (n: number | null) => void;
  readonly place: (placement: Placement) => void;
  readonly placePoint: (x: number, y: number) => void;
  readonly addPick: (pick: BridgePick) => void;
  readonly update: (n: number, patch: Partial<Pick<Pin, 'category' | 'note'>>) => void;
  readonly remove: (n: number) => void;
  readonly reset: () => void;
  /** Drops the pins that were sent, even if annotating was paused before the answer; later pins and edits stay. */
  readonly discard: (sent: readonly Pin[]) => void;
}

interface Marks {
  readonly pins: readonly Pin[];
  readonly selected: number | null;
}

const NONE: Marks = { pins: [], selected: null };

/** The pins drawn on one page, numbered 1..n in order; deleting one renumbers the rest. */
export function useAnnotation(): Annotation {
  // pins and the selection change together (a new pin is selected at once), so they are one state
  const [{ pins, selected }, setMarks] = useState<Marks>(NONE);
  const surface = useRef<HTMLDivElement>(null);
  // functional updates: several picks can land before the next render
  const place = useCallback((placement: Placement) => {
    setMarks((now) => {
      if (now.pins.length >= ANNOTATE_LIMITS.pins) return now;
      const n = now.pins.length + 1;
      return { pins: [...now.pins, { ...placement, rect: whole(placement.rect), n, category: 'bug', note: '' }], selected: n };
    });
  }, []);
  const placePoint = useCallback(
    (x: number, y: number) => place({ mode: 'box', rect: pointRect(x, y, surface.current?.getBoundingClientRect()), selector: null, text: null }),
    [place],
  );
  const addPick = useCallback(
    (pick: BridgePick) => place({ mode: 'element', rect: pick.rect, selector: pick.selector, text: pick.text }),
    [place],
  );
  const select = useCallback((n: number | null) => setMarks((now) => ({ ...now, selected: n })), []);
  return {
    pins,
    selected,
    full: pins.length >= ANNOTATE_LIMITS.pins,
    surface,
    select,
    place,
    placePoint,
    addPick,
    update: (n, patch) => setMarks((now) => ({ ...now, pins: now.pins.map((pin) => (pin.n === n ? { ...pin, ...patch } : pin)) })),
    remove: (n) => setMarks((now) => ({ pins: now.pins.filter((pin) => pin.n !== n).map((pin, index) => ({ ...pin, n: index + 1 })), selected: null })),
    reset: () => setMarks(NONE),
    discard: (sent) =>
      setMarks((now) => {
        const kept = now.pins.filter((pin) => !sent.includes(pin));
        return kept.length === now.pins.length ? now : { pins: kept.map((pin, index) => ({ ...pin, n: index + 1 })), selected: null };
      }),
  };
}

/** Everything one annotate session needs from the page around it. */
export interface AnnotateSession {
  readonly sessionId?: SessionId;
  readonly onSent?: () => void;
  readonly projectId: string;
  readonly annotation: Annotation;
  readonly phone: boolean;
  /** The page's Dev Bridge has spoken, so it can pick elements and report errors. */
  readonly connected: boolean;
  readonly route: string | null;
  /** Reads how far the page is scrolled on send, so scroll events never re-render the screen. */
  readonly getScrollY: () => number;
  readonly consoleErrors: readonly string[];
  readonly networkErrors: readonly string[];
  readonly target: string | null;
  readonly setPicker: (enabled: boolean) => void;
  readonly hoverAt: (x: number, y: number, clear?: boolean) => void;
  readonly pickAt: (x: number, y: number) => void;
  readonly scrollBy: (deltaX: number, deltaY: number) => void;
  /** Asks the page for a live screenshot with the pins drawn on; null when it cannot or is too slow. */
  readonly capture: (pins: readonly CapturePin[]) => Promise<string | null>;
  readonly onExit: () => void;
}

/** Contract bounds for the page's size, so a tiny or huge frame still sends. */
const clampSize = (value: number): number => Math.min(16_384, Math.max(1, Math.round(value)));

export interface Sender {
  readonly sending: boolean;
  readonly error: RenderedSurface | null;
  readonly send: () => void;
}

/** Sends the pins, with the page's route, size and captured errors, to the active chat; a sent annotation drops its pins and ends the session. */
export function useSendAnnotation(session: AnnotateSession | null): Sender {
  const socket = useTransport();
  const { sessionId } = useAgentScope(session?.projectId);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<RenderedSurface | null>(null);
  // each session (and each send) gets its own generation: an answer for a session the owner already left is ignored
  const generation = useRef(0);
  const open = session !== null;
  useEffect(() => {
    generation.current += 1;
    setSending(false);
    setError(null);
  }, [open]);
  const send = () => {
    if (session === null || sending || session.annotation.pins.length === 0) return;
    const mine = ++generation.current;
    const current = () => generation.current === mine;
    setSending(true);
    setError(null);
    const submit = (screenshotDataUrl: string | null) => {
      if (!current()) return;
      const page = session.annotation.surface.current?.getBoundingClientRect();
      const input: WebAnnotation = {
        kind: 'web',
        ...(sessionId && { sessionId }),
        route: session.route ?? '/',
        scrollY: session.getScrollY(),
        viewport: { width: clampSize(page?.width ?? 0), height: clampSize(page?.height ?? 0) },
        target: session.target,
        pins: [...session.annotation.pins],
        consoleErrors: [...session.consoleErrors],
        networkErrors: [...session.networkErrors],
        ...(screenshotDataUrl === null ? {} : { screenshotDataUrl }),
      };
      socket
        .call('preview.annotate', input, session.projectId)
        .then(() => {
          session.annotation.discard(input.pins);
          if (!current()) return;
          session.onSent?.();
          session.onExit();
        })
        .catch((failure: unknown) => {
          if (current()) setError(describeSurface(failure));
        })
        .finally(() => {
          if (current()) setSending(false);
        });
    };
    // only a page whose bridge has spoken can capture; any other send goes straight to the engine's own capture
    if (session.connected) void session.capture(session.annotation.pins.map(({ n, rect }) => ({ n, rect }))).then(submit, () => submit(null));
    else submit(null);
  };
  return { sending, error, send };
}
