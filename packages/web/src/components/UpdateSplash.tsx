import { HTTP_ROUTES, type ServerLifecycle } from '@relay-v3/contract';
import { useEffect, useReducer, useRef, useState } from 'react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible';
import { Progress } from '../ui/progress';
import { RelayLoader, RelayLogo } from '../ui/relay-logo';
import {
  formatCopyLog,
  formatElapsed,
  formatOffset,
  formatTargetVersion,
  initialSplashState,
  onElapsedTick,
  onHealthPoll,
  onWsDropped,
  versionLabel,
  type HealthPollResult,
  type LogTone,
  type SplashPhase,
  type SplashState,
} from './update-splash-state';

const POLL_TIMEOUT_MS = 1_200;
const TICK_MS = 1_000;

/** One `GET /api/health`, never from a cache, given up after `POLL_TIMEOUT_MS`; a wrong-shaped answer counts as an HTTP error. */
async function fetchHealth(signal: AbortSignal): Promise<HealthPollResult> {
  try {
    const response = await fetch('/api/health', { cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(POLL_TIMEOUT_MS)]) });
    if (!response.ok) return { kind: 'http_error', status: response.status };
    const health = HTTP_ROUTES['/api/health'].response.parse(await response.json());
    return health.ok ? { kind: 'ok', bootId: health.bootId, version: health.version } : { kind: 'http_error', status: response.status };
  } catch (error) {
    if (error instanceof DOMException && error.name === 'TimeoutError') return { kind: 'network_error', reason: 'timeout' };
    if (error instanceof TypeError || error instanceof DOMException) return { kind: 'network_error', reason: 'refused' };
    return { kind: 'http_error', status: 0 };
  }
}

const defaultReload = () => window.location.reload();

function copyToClipboard(text: string): Promise<void> {
  const clipboard = navigator.clipboard as Clipboard | undefined;
  return clipboard === undefined ? Promise.reject(new Error('No clipboard outside a secure context')) : clipboard.writeText(text);
}

interface UpdateSplashProps {
  readonly lifecycle: ServerLifecycle;
  /** Whether the old server's `/ws` is still open: its closing is the first sign the swap has begun. */
  readonly wsConnected: boolean;
  /** Seams for deterministic tests; the defaults talk to the real server, clock, window and clipboard. */
  readonly pollHealth?: (signal: AbortSignal) => Promise<HealthPollResult>;
  readonly now?: () => number;
  readonly reload?: () => void;
  readonly copyText?: (text: string) => Promise<void>;
  readonly pollIntervalMs?: number;
  readonly reloadDelayMs?: number;
}

type Action = { readonly type: 'tick' | 'dropped'; readonly elapsedMs: number } | { readonly type: 'poll'; readonly elapsedMs: number; readonly result: HealthPollResult };

function reduce(state: SplashState, action: Action): SplashState {
  if (action.type === 'poll') return onHealthPoll(state, action.result, action.elapsedMs);
  return action.type === 'tick' ? onElapsedTick(state, action.elapsedMs) : onWsDropped(state, action.elapsedMs);
}

const isFinal = (phase: SplashPhase) => phase === 'done' || phase === 'rollback';
const escalatedPhase = (phase: SplashPhase) => (phase === 'slow' || phase === 'rollback' ? phase : null);

/**
 * Shown in place of the whole app while Relay updates or restarts: a calm full-screen wait with a live telemetry log.
 * It polls `/api/health` one request at a time until a new `bootId` answers, then reloads the page into the new
 * server; a new boot still on the old version during an update is a rollback, shown rather than reloaded away.
 */
export function UpdateSplash({
  lifecycle,
  wsConnected,
  pollHealth = fetchHealth,
  now = Date.now,
  reload = defaultReload,
  copyText = copyToClipboard,
  pollIntervalMs = 1_500,
  reloadDelayMs = 400,
}: UpdateSplashProps) {
  const [state, dispatch] = useReducer(reduce, lifecycle, initialSplashState);
  const [reloading, setReloading] = useState(false);
  const [startedAt] = useState(now);
  const elapsed = () => now() - startedAt;
  const polling = !isFinal(state.phase) && !reloading;

  useEffect(() => {
    if (!wsConnected) dispatch({ type: 'dropped', elapsedMs: elapsed() });
    // Only the connection dropping is the event; `elapsed` just reads the clock.
  }, [wsConnected]);

  useEffect(() => {
    if (!polling) return;
    const ticker = setInterval(() => dispatch({ type: 'tick', elapsedMs: elapsed() }), TICK_MS);
    return () => clearInterval(ticker);
  }, [polling]);

  useEffect(() => {
    if (!polling) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Sequential: the next request is booked only once the last one answered, so at most one is ever in flight.
    const poll = async () => {
      const result = await pollHealth(abort.signal);
      if (abort.signal.aborted) return;
      dispatch({ type: 'poll', result, elapsedMs: elapsed() });
      timer = setTimeout(() => void poll(), pollIntervalMs);
    };
    timer = setTimeout(() => void poll(), pollIntervalMs);
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [polling, pollHealth, pollIntervalMs]);

  useEffect(() => {
    if (state.phase !== 'done') return;
    const timer = setTimeout(reload, reloadDelayMs);
    return () => clearTimeout(timer);
  }, [state.phase, reload, reloadDelayMs]);

  const reloadNow = () => {
    setReloading(true);
    reload();
  };

  return (
    <div className="fixed inset-0 z-50 flex min-h-0 flex-col items-center overflow-x-hidden overflow-y-auto bg-background px-4 py-8 text-foreground">
      <div aria-hidden className="pointer-events-none fixed inset-0 flex items-center justify-center overflow-hidden">
        <div className="splash-glow size-[36rem] shrink-0 rounded-full bg-[radial-gradient(closest-side,color-mix(in_oklab,var(--primary)_9%,transparent),transparent)]" />
      </div>
      <main className="relative my-auto flex w-full max-w-md min-w-0 flex-col items-center text-center">
        <SplashHero state={state} />
        <SplashConsole state={state} reloading={reloading} onReload={reloadNow} copyText={copyText} />
      </main>
    </div>
  );
}

function heading(state: SplashState): string {
  const { lifecycle, phase, detectedVersion } = state;
  if (phase === 'rollback') return 'Update rolled back';
  if (phase === 'done') {
    const updated = lifecycle.mode === 'updating' && detectedVersion !== null;
    return updated ? `Updated to ${versionLabel(detectedVersion)} · reloading…` : 'Relay is back · reloading…';
  }
  return lifecycle.mode === 'updating' ? 'Updating Relay' : 'Restarting Relay';
}

const STAGES: Record<Exclude<SplashPhase, 'rollback'>, string> = {
  stopping: 'Stopping the current server…',
  starting: 'Starting the new server…',
  waiting: 'Waiting for the new server to answer…',
  slow: 'Still waiting for the new server…',
  done: 'Reloading into the new server…',
};

function stage(state: SplashState): string {
  if (state.phase === 'rollback') return `Restored ${versionLabel(state.lifecycle.fromVersion)}`;
  if (state.phase === 'stopping' && state.lifecycle.mode === 'restarting') return 'Draining connections…';
  return STAGES[state.phase];
}

const progressTone = (phase: SplashPhase) => (phase === 'rollback' ? 'destructive' : phase === 'slow' ? 'warning' : 'default');

function SplashHero({ state }: { readonly state: SplashState }) {
  const { lifecycle, phase } = state;
  const pill = lifecycle.mode === 'updating' ? `${versionLabel(lifecycle.fromVersion)} → ${formatTargetVersion(lifecycle)}` : versionLabel(lifecycle.fromVersion);
  return (
    <>
      {phase === 'rollback' ? (
        <RelayLogo className="size-18 opacity-45 sm:size-24" />
      ) : (
        <RelayLoader pace="calm" label={lifecycle.mode === 'updating' ? 'Updating Relay' : 'Restarting Relay'} className="size-18 sm:size-24" />
      )}
      <h1 className={cn('mt-6 text-lg font-semibold tracking-tight sm:text-xl', phase === 'rollback' && 'text-destructive')}>{heading(state)}</h1>
      <Badge variant="outline" shape="pill" size="md" className="mt-2.5 max-w-full truncate font-mono">
        {pill}
      </Badge>
      <Progress value={state.pct} tone={progressTone(phase)} aria-label="Update progress" className="mt-6 h-1 max-w-xs" />
      <div className="mt-3 flex w-full min-w-0 max-w-xs items-baseline justify-between gap-3">
        <p className={cn('min-w-0 text-left text-[13px]', phase !== 'rollback' && 'truncate')}>{stage(state)}</p>
        <span className="shrink-0 font-mono text-xs text-muted-foreground/70 tabular-nums">{formatElapsed(state.elapsedMs)}</span>
      </div>
    </>
  );
}

const TONE_CLASS: Record<LogTone, string> = { default: 'text-foreground/85', ok: 'text-success', warn: 'text-warning', err: 'text-destructive' };

/** The one live line under the log: the check count and what the polls are waiting for, never appended to the log. */
function heartbeat(state: SplashState): string {
  if (state.phase === 'done') return `Health check #${state.checks} · new boot answered`;
  if (state.phase === 'rollback') return `Health check #${state.checks} · rolled back`;
  const waiting = state.phase === 'stopping' ? 'old server to stop' : 'new boot';
  const checks = state.checks === 0 ? 'Waiting for the first health check' : `Health check #${state.checks} · waiting for ${waiting}`;
  return `${checks} · ${formatElapsed(state.elapsedMs)}`;
}

interface ConsoleProps {
  readonly state: SplashState;
  readonly reloading: boolean;
  readonly onReload: () => void;
  readonly copyText: (text: string) => Promise<void>;
}

function SplashConsole({ state, reloading, onReload, copyText }: ConsoleProps) {
  const logRef = useRef<HTMLOListElement>(null);
  const newest = state.log.at(-1)?.id;
  useEffect(() => {
    const log = logRef.current;
    if (log !== null) log.scrollTop = log.scrollHeight;
  }, [newest]);
  return (
    <section aria-label="Update log" className="mt-6 w-full min-w-0 overflow-hidden rounded-lg border bg-card/60 text-left">
      <ol ref={logRef} className="max-h-32 overflow-y-auto px-3 py-2.5 font-mono text-[11px] leading-5 sm:text-xs">
        {state.log.map((entry) => (
          <li key={entry.id} className="flex min-w-0 gap-2">
            <span className="shrink-0 text-muted-foreground/70 tabular-nums">{formatOffset(entry.offsetMs)}</span>
            <span className="w-14 shrink-0 text-muted-foreground">{entry.source}</span>
            <span className={cn('min-w-0 truncate', TONE_CLASS[entry.tone])}>{entry.text}</span>
          </li>
        ))}
      </ol>
      <div className="flex min-w-0 items-center gap-2 border-t px-3 py-2 font-mono text-[11px] sm:text-xs">
        <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full bg-primary', !isFinal(state.phase) && 'splash-hb')} />
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{heartbeat(state)}</span>
      </div>
      <SplashHelp state={state} reloading={reloading} onReload={onReload} copyText={copyText} />
    </section>
  );
}

function SplashHelp({ state, reloading, onReload, copyText }: ConsoleProps) {
  const rollback = state.phase === 'rollback';
  // Opens by itself each time the wait escalates (slow, then rollback); in between the owner folds it at will.
  const escalation = escalatedPhase(state.phase);
  const [open, setOpen] = useState(escalation !== null);
  const [seen, setSeen] = useState(escalation);
  if (seen !== escalation) {
    setSeen(escalation);
    if (escalation !== null) setOpen(true);
  }
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="border-t">
      <CollapsibleTrigger className="w-full px-3 py-2 text-left text-xs text-muted-foreground hover:text-foreground">
        {rollback ? 'What happened?' : 'Taking longer than usual?'}
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-3 px-3 pb-3 text-xs text-muted-foreground">
        <p>
          {rollback
            ? 'The updater started the new version, but it failed its health check, so the previous version was restored. Your data is safe. Copy the log to report it, then reload to keep working.'
            : 'Pulling a new image or running a backup can take a few minutes. Your data is safe; this page reloads by itself when Relay answers. If it seems stuck, reload now.'}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={onReload} disabled={reloading}>
            {reloading ? 'Reloading…' : 'Reload now'}
          </Button>
          {rollback && <CopyLogButton text={formatCopyLog(state)} copyText={copyText} />}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function CopyLogButton({ text, copyText }: { readonly text: string; readonly copyText: (text: string) => Promise<void> }) {
  const [copied, setCopied] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copy = () =>
    copyText(text).then(
      () => setCopied('copied'),
      () => setCopied('failed'),
    );
  return (
    <Button size="sm" variant="outline" onClick={() => void copy()}>
      {copied === 'copied' ? 'Copied' : copied === 'failed' ? 'Copy failed' : 'Copy log'}
    </Button>
  );
}
