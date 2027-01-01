import { useAgentScope } from '../agent-scope';
import { OwnerSurface } from '../relay/OwnerSurface';
import { parseSurfaceDetails, renderSurface, type RpcOutput } from '@relay-v3/contract';
import { useEffect, useState, type ReactNode } from 'react';
import { describeSurface } from '../../transport/error';
import { useTransport } from '../../transport/react';
import type { ViewValue } from '../../transport/ws';
import { stripAnsi } from '../ansi';
import { LeadNote, useAskLead } from '../ask-lead';
import { BrandIcon } from '../relay/BrandIcon';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { EmptyState, IconTile } from '../relay/Panel';
import { StatusIcon, type StatusTone } from '../relay/Status';

type Status = ViewValue<'preview'>;
type Detection = RpcOutput<'preview.detect'>;

/** A centred, bounded column for the pre-run states, so a card reads the same at 390 px and on an ultrawide screen. */
function Centered({ children }: { readonly children: ReactNode }) {
  return (
    <div className="grid h-full place-items-start overflow-auto p-4 md:place-items-center">
      <div className="flex w-full max-w-xl flex-col gap-3">{children}</div>
    </div>
  );
}

const ROLE_LABEL: Readonly<Record<Detection['items'][number]['role'], string>> = { http_entry: 'HTTP entry', process: 'Process', compose: 'Compose', console: 'Console' };

type Found = { readonly phase: 'loading' } | { readonly phase: 'error'; readonly surface: ReturnType<typeof describeSurface> } | { readonly phase: 'ready'; readonly detection: Detection };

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
      .catch((failure: unknown) => current && setFound({ phase: 'error', surface: describeSurface(failure) }));
    return () => {
      current = false;
    };
  }, [socket, projectId, attempt]);
  return { found, retry: () => setAttempt((count) => count + 1) };
}

function DetectedRow({ item }: { readonly item: Detection['items'][number] }) {
  const where = [item.cwd === '' ? '.' : item.cwd, item.command, item.port === null ? null : `:${item.port}`].filter((part) => part !== null).join(' · ');
  return (
    <li className="flex min-w-0 items-center gap-3 px-4 py-2.5">
      <BrandIcon name={item.stackIcon} size={20} tile />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="label truncate">{item.name} · {item.framework}</span>
        <span className="code caption truncate text-muted-foreground" title={where}>{where}</span>
      </div>
      <span className="caption shrink-0 whitespace-nowrap text-muted-foreground">{ROLE_LABEL[item.role]}</span>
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
    return <OwnerSurface variant="inline" surface={found.surface} onRetry={retry} />;
  }
  if (found.detection.items.length === 0) return <p className="small p-4 text-muted-foreground">Nothing was recognised in this checkout.</p>;
  return <ul className="m-0 flex list-none flex-col divide-y divide-hairline p-0">{found.detection.items.map((item) => <DetectedRow key={item.id} item={item} />)}</ul>;
}

interface FirstRunProps {
  readonly projectId: string;
  readonly busy: boolean;
  readonly onConfigure: () => void;
}

/** Configuration writes are project-wide. In a workspace, ask its agent for setup help. */
function WorkspaceSetup({ projectId }: { readonly projectId: string }) {
  const agent = useAskLead(projectId);
  return (
    <Centered>
      <p>Preview needs to be set up for this project.</p>
      <Button size="md" icon="message-square" loading={agent.phase === 'sending'}
        onClick={() => agent.ask('Please find how to run this prototype and help set up Preview for it.')}>Ask agent to configure</Button>
      <LeadNote projectId={projectId} ask={agent} />
    </Centered>
  );
}

/** A project with no saved preview: what Relay found in the checkout, and three ways to set it up. */
export function FirstRun(props: FirstRunProps) {
  const scope = useAgentScope(props.projectId);
  return scope.kind === 'workspace' ? <WorkspaceSetup projectId={props.projectId} /> : <ProjectSetup {...props} />;
}

function ProjectSetup({ projectId, busy, onConfigure }: FirstRunProps) {
  const socket = useTransport();
  const { found, retry } = useDetection(projectId);
  const lead = useAskLead(projectId);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<ReturnType<typeof describeSurface> | null>(null);
  const detection = found.phase === 'ready' ? found.detection : null;
  const autoDetect = () => {
    if (detection?.suggested == null) return;
    setSaving(true);
    setError(null);
    socket
      .call('preview.configure', { config: detection.suggested, startNew: true }, projectId)
      .catch((failure: unknown) => setError(describeSurface(failure)))
      .finally(() => setSaving(false));
  };
  const askLead = () => lead.ask(`Please set up Preview for this project: find how it runs and save the preview configuration.${detection === null || detection.items.length === 0 ? '' : `\n\nRelay detected: ${detection.items.map((item) => `${item.name} (${item.framework}, ${item.command})`).join('; ')}.`}`);
  return (
    <Centered>
      <section aria-label="Detected stack" className="overflow-hidden rounded-lg border border-edge bg-card">
        <header className="flex items-center justify-between gap-2 border-b border-hairline px-4 py-2.5">
          <span className="relay-overline text-muted-foreground">Detected stack</span>
          {detection === null || detection.items.length === 0 ? null : <span className="caption text-muted-foreground">from {detection.source}</span>}
        </header>
        <StackBody found={found} retry={retry} />
        <footer className="flex flex-wrap items-center gap-2 border-t border-hairline px-4 py-3 max-md:[&>button]:flex-auto">
          <Button variant="primary" size="md" icon="sparkles" disabled={saving || busy || detection?.suggested == null} onClick={autoDetect}>Auto-detect</Button>
          <Button size="md" icon="message-square" loading={lead.phase === 'sending'} onClick={askLead}>Ask Lead to configure</Button>
          <Button size="md" icon="sliders-horizontal" onClick={onConfigure}>Configure manually</Button>
        </footer>
      </section>
      {error !== null && <OwnerSurface variant="inline" surface={error} projectId={projectId} onRetry={autoDetect} onDismiss={() => setError(null)} />}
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
        <IconTile icon={<StatusIcon tone="building" size={18} />} size="lg" />
        <div className="flex min-w-0 flex-col">
          <span className="title">Starting preview</span>
          <span className="small truncate text-muted-foreground">{branch} · {status.adapter}</span>
        </div>
      </div>
      <section aria-label="Start steps" className="flex flex-col gap-3">
        {steps.length > 0 && (
          <ol className="m-0 flex list-none flex-col divide-y divide-hairline p-0">
            {steps.map((step, index) => (
              <li key={`${step.label}-${index}`} className="flex min-h-9 items-center gap-2.5 text-[13px]">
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

interface FailedProps {
  readonly projectId: string;
  readonly status: Status;
  readonly busy: boolean;
  readonly onOpenLogs?: () => void;
  readonly onRestart: () => void;
}

/** Web services store the registry sentence with their logs. Console runs can supply just an exit code. */
function previewCode(configured: boolean, exit: number | null | undefined, sentence: string) {
  const setup = !configured || exit === 126 || exit === 127 ||
    (['problem.preview_command_missing', 'problem.preview_ipv6_only', 'problem.preview_compose_failed', 'problem.preview_folder_unusable'] as const)
      .some(code => sentence.startsWith(renderSurface({ code }).title));
  const killed = [130, 137, 143].includes(exit ?? 0) || sentence.startsWith(renderSurface({ code: 'problem.preview_service_killed' }).title);
  return setup ? 'preview.config_error' : killed ? 'preview.killed' : 'preview.crashed';
}

export function PreviewFailure({ projectId, status, busy, onRestart, onOpenLogs }: FailedProps) {
  const service = status.services.find(each => each.state === 'failed');
  const exit = service?.exitCode ?? status.lastExitCode;
  const raw = stripAnsi(status.lastError || service?.detail || '');
  const { sentence, details, highlights } = parseSurfaceDetails(raw);
  const code = previewCode(status.config !== null, exit, sentence);
  const detail = [exit ? `Exit code ${exit}` : '', details ?? sentence].filter(Boolean).join('\n');
  return <OwnerSurface projectId={projectId} onOpenLogs={onOpenLogs}
    surface={{ code, highlights, detail }} onRetry={busy ? undefined : onRestart} />;
}

export function Failed(props: FailedProps) {
  return <Centered><PreviewFailure {...props} /></Centered>;
}

/** A configured preview that is not running. */
export function Stopped({ busy, onStart }: { readonly busy: boolean; readonly onStart: () => void }) {
  return (
    <div className="grid h-full place-items-center">
      <EmptyState
        icon="monitor-off"
        title="The preview is stopped"
        description="Start it to see the product here."
        action={<Button variant="primary" size="md" icon="play" disabled={busy} onClick={onStart}>Start</Button>}
      />
    </div>
  );
}
