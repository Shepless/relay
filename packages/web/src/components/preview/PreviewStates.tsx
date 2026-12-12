import type { RpcOutput } from '@relay-v3/contract';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { navigate, projectHref } from '../../layouts/nav';
import { messageOf } from '../../transport/error';
import { useTransport } from '../../transport/react';
import type { ViewValue } from '../../transport/ws';
import { stripAnsi } from '../ansi';
import { Badge } from '../relay/Badge';
import { BrandIcon } from '../relay/BrandIcon';
import { Button } from '../relay/Button';
import { Callout, Skeleton } from '../relay/Extras';
import { EmptyState, IconTile } from '../relay/Panel';
import { StatusIcon, type StatusTone } from '../relay/Status';

type Status = ViewValue<'preview'>;
type Detection = RpcOutput<'preview.detect'>;

/** The most of a failure's output sent to Lead: its tail is where the cause is. */
const TAIL_CHARS = 2_000;

interface Ask {
  readonly phase: 'idle' | 'sending' | 'sent';
  readonly error: string | null;
}

/** Sends `text` to the project's primary Lead chat, the way the chat's own composer does (never as a console annotation). */
function useAskLead(projectId: string) {
  const socket = useTransport();
  const [state, setState] = useState<Ask>({ phase: 'idle', error: null });
  const ask = useCallback(
    (text: string) => {
      if (state.phase === 'sending') return;
      setState({ phase: 'sending', error: null });
      socket
        .call('chat.open', { kind: 'lead' }, projectId)
        .then(({ sessionId }) => socket.call('chat.send', { kind: 'message', sessionId, text }, projectId))
        .then(() => setState({ phase: 'sent', error: null }))
        .catch((failure: unknown) => setState({ phase: 'idle', error: messageOf(failure) }));
    },
    [socket, projectId, state.phase],
  );
  return { ask, ...state };
}

/** What asking Lead did: sent (with the way to its chat) or why not. */
function LeadNote({ projectId, ask }: { readonly projectId: string; readonly ask: Ask }) {
  if (ask.error !== null) return <p role="alert" className="small text-destructive">{ask.error}</p>;
  if (ask.phase !== 'sent') return null;
  return (
    <p role="status" className="small text-muted-foreground">
      Sent to Lead · <a className="text-foreground underline underline-offset-4" href={projectHref(projectId, 'lead')}>Open Lead chat</a>
    </p>
  );
}

/** A centred, bounded column for the pre-run states, so a card reads the same at 390 px and on an ultrawide screen. */
function Centered({ children }: { readonly children: ReactNode }) {
  return (
    <div className="grid h-full place-items-start overflow-auto p-4 md:place-items-center">
      <div className="flex w-full max-w-xl flex-col gap-3">{children}</div>
    </div>
  );
}

const ROLE_LABEL: Readonly<Record<Detection['items'][number]['role'], string>> = { http_entry: 'HTTP entry', process: 'Process', compose: 'Compose', console: 'Console' };

type Found = { readonly phase: 'loading' } | { readonly phase: 'error'; readonly message: string } | { readonly phase: 'ready'; readonly detection: Detection };

/** What the checkout's manifests say it runs: read once on mount, again on Retry. */
function useDetection(projectId: string): { readonly found: Found; readonly retry: () => void } {
  const socket = useTransport();
  const [attempt, setAttempt] = useState(0);
  const [found, setFound] = useState<Found>({ phase: 'loading' });
  useEffect(() => {
    let current = true;
    setFound({ phase: 'loading' });
    socket
      .call('preview.detect', {}, projectId)
      .then((detection) => current && setFound({ phase: 'ready', detection }))
      .catch((failure: unknown) => current && setFound({ phase: 'error', message: messageOf(failure) }));
    return () => {
      current = false;
    };
  }, [socket, projectId, attempt]);
  return { found, retry: () => setAttempt((count) => count + 1) };
}

function DetectedRow({ item }: { readonly item: Detection['items'][number] }) {
  const where = [item.cwd === '' ? '.' : item.cwd, item.command, item.port === null ? null : `:${item.port}`].filter((part) => part !== null).join(' · ');
  return (
    <li className="flex min-w-0 items-center gap-3 px-4 py-3">
      <BrandIcon name={item.stackIcon} size={20} tile />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="label truncate">{item.name} · {item.framework}</span>
        <span className="code caption truncate text-muted-foreground" title={where}>{where}</span>
      </div>
      <Badge variant="outline">{ROLE_LABEL[item.role]}</Badge>
    </li>
  );
}

/** The detected stack's body: a skeleton while reading, why it failed with a retry, or what was found. */
function StackBody({ found, retry }: { readonly found: Found; readonly retry: () => void }) {
  if (found.phase === 'loading') {
    return (
      <div role="status" aria-label="Detecting" className="flex flex-col gap-3 p-4">
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="h-4 w-1/2" />
      </div>
    );
  }
  if (found.phase === 'error') {
    return (
      <div role="alert" className="flex flex-col items-start gap-2 p-4">
        <span className="small text-destructive">{found.message}</span>
        <Button size="sm" icon="rotate-cw" onClick={retry}>Retry</Button>
      </div>
    );
  }
  if (found.detection.items.length === 0) return <p className="small p-4 text-muted-foreground">Nothing was recognised in this checkout.</p>;
  return <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">{found.detection.items.map((item) => <DetectedRow key={item.id} item={item} />)}</ul>;
}

interface FirstRunProps {
  readonly projectId: string;
  readonly phone: boolean;
  readonly busy: boolean;
}

/** A project with no saved preview: what Relay found in the checkout, and three ways to set it up. */
export function FirstRun({ projectId, phone, busy }: FirstRunProps) {
  const socket = useTransport();
  const { found, retry } = useDetection(projectId);
  const lead = useAskLead(projectId);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const size = phone ? 'touch' : 'md';
  const detection = found.phase === 'ready' ? found.detection : null;
  const autoDetect = () => {
    if (detection?.suggested == null) return;
    setSaving(true);
    setError(null);
    socket
      .call('preview.configure', { config: detection.suggested, startNew: true }, projectId)
      .catch((failure: unknown) => setError(messageOf(failure)))
      .finally(() => setSaving(false));
  };
  const askLead = () => lead.ask(`Please set up Preview for this project: find how it runs and save the preview configuration.${detection === null || detection.items.length === 0 ? '' : `\n\nRelay detected: ${detection.items.map((item) => `${item.name} (${item.framework}, ${item.command})`).join('; ')}.`}`);
  return (
    <Centered>
      <section aria-label="Detected stack" className="overflow-hidden rounded-lg border border-border bg-card">
        <header className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <span className="overline text-muted-foreground">Detected stack</span>
          {detection === null || detection.items.length === 0 ? null : <span className="caption text-muted-foreground">from {detection.source}</span>}
        </header>
        <StackBody found={found} retry={retry} />
        <footer className="flex flex-wrap items-center gap-2 border-t border-border p-3">
          <Button variant="primary" size={size} icon="sparkles" disabled={saving || busy || detection?.suggested == null} onClick={autoDetect}>Auto-detect</Button>
          <Button size={size} icon="message-square" loading={lead.phase === 'sending'} onClick={askLead}>Ask Lead to configure</Button>
          <Button size={size} icon="settings" onClick={() => navigate(projectHref(projectId, 'settings', { tab: 'integrations' }))}>Configure manually</Button>
        </footer>
      </section>
      {error !== null && <p role="alert" className="small text-destructive">{error}</p>}
      <LeadNote projectId={projectId} ask={lead} />
    </Centered>
  );
}

const STEP_TONE: Readonly<Record<NonNullable<Status['steps']>[number]['state'], StatusTone>> = { done: 'completed', running: 'building', failed: 'failed' };

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

/** A start under way: what it is starting, the steps so far and a placeholder for the page to come. */
export function Starting({ status }: { readonly status: Status }) {
  const branch = status.target?.branch ?? status.targets[0]?.branch ?? 'project checkout';
  const steps = status.steps ?? [];
  return (
    <Centered>
      <div role="status" className="flex items-center gap-3">
        <IconTile icon="loader-circle" size="lg" />
        <div className="flex min-w-0 flex-col">
          <span className="title">Starting preview</span>
          <span className="small truncate text-muted-foreground">{branch} · {status.adapter}</span>
        </div>
      </div>
      <section aria-label="Start steps" className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4">
        {steps.length > 0 && (
          <ol className="m-0 flex list-none flex-col gap-2 p-0">
            {steps.map((step, index) => (
              <li key={`${step.label}-${index}`} className="flex items-center gap-2 text-[13px]">
                <StatusIcon tone={STEP_TONE[step.state]} />
                <span className="min-w-0 flex-1 truncate">{step.label}</span>
                {step.durationMs == null ? null : <span className="caption tabular-nums text-muted-foreground">{seconds(step.durationMs)}</span>}
              </li>
            ))}
          </ol>
        )}
        <div className="flex flex-col gap-2" aria-hidden="true">
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-4/5" />
          <Skeleton className="h-3 w-3/5" />
        </div>
      </section>
    </Centered>
  );
}

/** What went wrong in a failed start: the service that failed and its exit code, or the preview's own last error. */
function failureOf(status: Status): { readonly title: string; readonly tail: string | null } {
  const service = status.services.find((each) => each.state === 'failed');
  // a 0 exit code is a previous run's clean exit, never the cause of a failed start
  const rawCode = service?.exitCode ?? status.lastExitCode ?? null;
  const code = rawCode === 0 ? null : rawCode;
  // the processes run with colour on: their codes are noise on screen and in Lead's chat
  const raw = service?.detail ?? status.lastError ?? null;
  const tail = raw === null ? null : stripAnsi(raw);
  if (service !== undefined) return { title: code === null ? `${service.name} failed` : `${service.name} exited with code ${code}`, tail };
  return { title: code === null ? 'Preview failed to start' : `Preview exited with code ${code}`, tail };
}

interface FailedProps {
  readonly projectId: string;
  readonly status: Status;
  readonly phone: boolean;
  readonly busy: boolean;
  readonly onRestart: () => void;
  readonly onLogs: () => void;
}

/** A failed start: why, and the three things to do about it. */
export function Failed({ projectId, status, phone, busy, onRestart, onLogs }: FailedProps) {
  const lead = useAskLead(projectId);
  const { title, tail } = failureOf(status);
  const size = phone ? 'touch' : 'md';
  const askFix = () => lead.ask(`The preview failed: ${title}.${tail === null ? '' : `\n\nLast output:\n${tail.slice(-TAIL_CHARS)}`}\n\nPlease find the cause and fix it.`);
  return (
    <Centered>
      <Callout
        tone="destructive"
        icon="triangle-alert"
        title={title}
        description="The product is not running."
        stacked={phone}
        actions={
          <>
            <Button variant="primary" size={size} icon="sparkles" loading={lead.phase === 'sending'} onClick={askFix}>Ask Lead to fix</Button>
            <Button size={size} icon="rotate-ccw" disabled={busy} onClick={onRestart}>Restart</Button>
            <Button size={size} icon="scroll-text" onClick={onLogs}>Open logs</Button>
          </>
        }
      >
        {tail === null ? null : <pre className="code max-h-48 overflow-auto rounded-md border border-border bg-background p-3 whitespace-pre-wrap break-words">{tail}</pre>}
      </Callout>
      <LeadNote projectId={projectId} ask={lead} />
    </Centered>
  );
}

/** A configured preview that is not running. */
export function Stopped({ phone, busy, onStart }: { readonly phone: boolean; readonly busy: boolean; readonly onStart: () => void }) {
  return (
    <div className="grid h-full place-items-center">
      <EmptyState
        icon="monitor-off"
        title="The preview is stopped"
        description="Start it to see the product here."
        action={<Button variant="primary" size={phone ? 'touch' : 'md'} icon="play" disabled={busy} onClick={onStart}>Start</Button>}
      />
    </div>
  );
}
