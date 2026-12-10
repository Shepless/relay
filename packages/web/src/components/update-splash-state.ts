import type { ServerLifecycle } from '@relay-v3/contract';

/**
 * The update splash as pure data: what the server announced (`lifecycle`), where the swap seems to be (`phase`), a
 * monotonic progress estimate, and a bounded telemetry log. Every change is a function of the previous state and one
 * observation (a tick, a health poll, the WebSocket dropping), so the component only feeds it and paints it.
 */
export type SplashPhase = 'stopping' | 'starting' | 'waiting' | 'slow' | 'done' | 'rollback';
export type LogTone = 'default' | 'ok' | 'warn' | 'err';

interface LogEntry {
  readonly id: number;
  /** Since the splash appeared: anchored to the client's clock, never the server's `startedAt`, so skew cannot go negative. */
  readonly offsetMs: number;
  readonly source: 'server' | 'updater' | 'docker' | 'health' | 'client';
  readonly text: string;
  readonly tone: LogTone;
}

export type HealthPollResult =
  | { readonly kind: 'ok'; readonly bootId: string; readonly version: string }
  | { readonly kind: 'http_error'; readonly status: number }
  | { readonly kind: 'network_error'; readonly reason: 'timeout' | 'refused' };

export interface SplashState {
  readonly lifecycle: ServerLifecycle;
  readonly phase: SplashPhase;
  readonly pct: number;
  readonly checks: number;
  readonly elapsedMs: number;
  /** When the server first stopped answering after it went down: the waiting estimate creeps from here. */
  readonly waitingSinceMs: number | null;
  /** The version the new boot reported, once one answered. */
  readonly detectedVersion: string | null;
  readonly log: readonly LogEntry[];
  readonly nextLogId: number;
}

export const MAX_LOG_ENTRIES = 50;
const SLOW_THRESHOLD_MS = 60_000;

const STOPPING_CAP = 30;
const STARTING_FLOOR = 38;
const STARTING_CAP = 65;
const WAITING_FLOOR = 70;
const WAITING_CAP = 95;

type Line = Omit<LogEntry, 'id' | 'offsetMs'>;

const isFinal = (phase: SplashPhase) => phase === 'done' || phase === 'rollback';
const shortBoot = (bootId: string) => bootId.slice(0, 8);

/** Appends lines at `offsetMs`, keeping only the newest `MAX_LOG_ENTRIES`. */
function logged(state: SplashState, offsetMs: number, ...lines: Line[]): Pick<SplashState, 'log' | 'nextLogId'> {
  const entries = lines.map((line, at) => ({ ...line, id: state.nextLogId + at, offsetMs }));
  return { log: [...state.log, ...entries].slice(-MAX_LOG_ENTRIES), nextLogId: state.nextLogId + lines.length };
}

/** `v3.11.0` for a plain semver, anything else (already prefixed, a digest) as it came. */
export const versionLabel = (version: string) => (/^\d/.test(version) ? `v${version}` : version);

/**
 * The pill's target: the announced version, or `latest` when the updater only knew an image digest (or nothing, in which
 * case the server announced its own version).
 */
export function formatTargetVersion(lifecycle: ServerLifecycle): string {
  const target = lifecycle.toVersion;
  return target.startsWith('sha256:') || target === lifecycle.fromVersion ? 'latest' : versionLabel(target);
}

function openingLines(lifecycle: ServerLifecycle): Line[] {
  if (lifecycle.mode === 'restarting') {
    return [
      { source: 'server', text: `Restart requested (${versionLabel(lifecycle.fromVersion)})`, tone: 'default' },
      { source: 'server', text: 'Draining connections…', tone: 'default' },
    ];
  }
  const lines: Line[] = [
    { source: 'server', text: `Update requested · ${versionLabel(lifecycle.fromVersion)} → ${formatTargetVersion(lifecycle)}`, tone: 'default' },
    { source: 'updater', text: 'Backing up data · stopping the current server…', tone: 'default' },
  ];
  if (lifecycle.toVersion.startsWith('sha256:')) lines.push({ source: 'updater', text: `Target image ${lifecycle.toVersion}`, tone: 'default' });
  return lines;
}

export function initialSplashState(lifecycle: ServerLifecycle): SplashState {
  const empty: SplashState = { lifecycle, phase: 'stopping', pct: 12, checks: 0, elapsedMs: 0, waitingSinceMs: null, detectedVersion: null, log: [], nextLogId: 0 };
  return { ...empty, ...logged(empty, 0, ...openingLines(lifecycle)) };
}

/** The old server's socket closed: it is going down, so the swap moves on to starting the new one. */
export function onWsDropped(state: SplashState, elapsedMs: number): SplashState {
  if (state.phase !== 'stopping') return state;
  const text = state.lifecycle.mode === 'updating' ? 'Previous server stopped · starting new container…' : 'Restarting server…';
  return { ...state, phase: 'starting', pct: Math.max(state.pct, STARTING_FLOOR), ...logged(state, elapsedMs, { source: 'docker', text, tone: 'default' }) };
}

const SLOW_LINE: Line = { source: 'client', text: 'Taking longer than usual', tone: 'warn' };

/** Escalates to `slow` once the wait passes the threshold, logging the transition once regardless of which event lands first. */
function withSlowEscalation(state: SplashState, elapsedMs: number): SplashState {
  if (isFinal(state.phase) || state.phase === 'slow' || elapsedMs < SLOW_THRESHOLD_MS) return state;
  return { ...state, phase: 'slow', ...logged(state, elapsedMs, SLOW_LINE) };
}

function failedText(result: Exclude<HealthPollResult, { kind: 'ok' }>, check: number): string {
  if (result.kind === 'http_error') return `#${check} ${result.status} starting`;
  return result.reason === 'timeout' ? `#${check} timed out` : `#${check} connection refused`;
}

/** No answer: the first failure means the old server is gone, the next ones that the new one is still coming up. */
function onPollFailed(state: SplashState, result: Exclude<HealthPollResult, { kind: 'ok' }>, elapsedMs: number, checks: number): SplashState {
  const phase: SplashPhase = state.phase === 'stopping' ? 'starting' : state.phase === 'starting' ? 'waiting' : state.phase;
  const waitingSinceMs = state.waitingSinceMs ?? (phase === 'waiting' ? elapsedMs : null);
  const pct = phase === 'starting' ? Math.max(state.pct, STARTING_FLOOR) : state.pct;
  const next: SplashState = { ...state, phase, pct, checks, waitingSinceMs, ...logged(state, elapsedMs, { source: 'health', text: failedText(result, checks), tone: 'warn' }) };
  return withSlowEscalation(next, elapsedMs);
}

function onNewBoot(state: SplashState, result: Extract<HealthPollResult, { kind: 'ok' }>, elapsedMs: number, checks: number): SplashState {
  const { lifecycle } = state;
  const boot = shortBoot(result.bootId);
  // The updater restores the previous image when the new one fails its health soak: a new boot on the old version.
  if (lifecycle.mode === 'updating' && result.version === lifecycle.fromVersion) {
    const line: Line = { source: 'updater', text: `Rollback detected (boot ${boot}, still ${versionLabel(result.version)})`, tone: 'err' };
    return { ...state, phase: 'rollback', pct: Math.max(state.pct, 90), checks, detectedVersion: result.version, ...logged(state, elapsedMs, line) };
  }
  const lines: Line[] = [
    { source: 'health', text: `#${checks} 200 ok · boot ${boot} (${versionLabel(result.version)})`, tone: 'ok' },
    { source: 'client', text: 'Reloading…', tone: 'ok' },
  ];
  return { ...state, phase: 'done', pct: 100, checks, detectedVersion: result.version, ...logged(state, elapsedMs, ...lines) };
}

/** One `/api/health` answer. Only a new `bootId` proves a new server: the dying one may still answer 200 for a while. */
export function onHealthPoll(state: SplashState, result: HealthPollResult, elapsedMs: number): SplashState {
  if (isFinal(state.phase)) return state;
  const checks = state.checks + 1;
  if (result.kind !== 'ok') return onPollFailed(state, result, elapsedMs, checks);
  if (result.bootId !== state.lifecycle.fromBootId) return onNewBoot(state, result, elapsedMs, checks);
  const line: Line = { source: 'health', text: `#${checks} 200 ok · waiting for old boot to stop`, tone: 'default' };
  return withSlowEscalation({ ...state, checks, ...logged(state, elapsedMs, line) }, elapsedMs);
}

/** Where the estimate would be now in `phase`; `slow` holds wherever it got to. */
function estimate(state: SplashState, elapsedMs: number): number {
  const seconds = elapsedMs / 1000;
  switch (state.phase) {
    case 'stopping':
      return Math.min(STOPPING_CAP, 12 + seconds * 2);
    case 'starting':
      return Math.min(STARTING_CAP, STARTING_FLOOR + seconds * 2);
    case 'waiting': {
      const waitingSec = (elapsedMs - (state.waitingSinceMs ?? elapsedMs)) / 1000;
      return Math.min(WAITING_CAP, WAITING_FLOOR + (1 - Math.exp(-waitingSec / 12)) * 25);
    }
    default:
      return state.pct;
  }
}

/** The clock moved: progress creeps (never back), and a wait past the threshold turns `slow`. */
export function onElapsedTick(state: SplashState, elapsedMs: number): SplashState {
  if (isFinal(state.phase)) return state;
  const pct = Math.min(100, Math.max(state.pct, estimate(state, elapsedMs)));
  return withSlowEscalation({ ...state, pct, elapsedMs }, elapsedMs);
}

const pad = (value: number) => String(value).padStart(2, '0');

/** `m:ss`, for the elapsed timer. */
export function formatElapsed(elapsedMs: number): string {
  const total = Math.max(0, Math.floor(elapsedMs / 1000));
  return `${Math.floor(total / 60)}:${pad(total % 60)}`;
}

/** `+mm:ss.t`, for a log line. */
export function formatOffset(offsetMs: number): string {
  const tenths = Math.max(0, Math.floor(offsetMs / 100));
  const seconds = Math.floor(tenths / 10);
  return `+${pad(Math.floor(seconds / 60))}:${pad(seconds % 60)}.${tenths % 10}`;
}

/** The telemetry log as plain text, for the owner to paste into a bug report. */
export function formatCopyLog(state: SplashState): string {
  const { lifecycle } = state;
  const header = `Relay ${lifecycle.mode} · from ${versionLabel(lifecycle.fromVersion)} (boot ${shortBoot(lifecycle.fromBootId)}) · phase ${state.phase} · ${state.checks} health checks`;
  return [header, ...state.log.map((entry) => `${formatOffset(entry.offsetMs)} ${entry.source.padEnd(7)} ${entry.text}`)].join('\n');
}
