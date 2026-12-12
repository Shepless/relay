import type { PreviewTarget, RpcInput } from '@relay-v3/contract';
import { useCallback, useRef, useState, type ReactNode, type RefObject } from 'react';
import { PreviewDrawer } from '../components/PreviewDrawer';
import { ConsoleView } from '../components/preview/ConsoleView';
import { EmbedCanvas, httpUrl } from '../components/preview/EmbedCanvas';
import { Failed, FirstRun, Starting, Stopped } from '../components/preview/PreviewStates';
import { useDevBridge } from '../components/preview/useDevBridge';
import { WebCanvas } from '../components/preview/WebCanvas';
import { Badge } from '../components/relay/Badge';
import { Button, ButtonGroup, IconButton } from '../components/relay/Button';
import { Select } from '../components/relay/Form';
import { Icon } from '../components/relay/Icon';
import { ActionMenu } from '../components/relay/Menu';
import { EmptyState } from '../components/relay/Panel';
import { PageHeader, Toolbar } from '../components/relay/Shell';
import { StatusBadge, StatusDot, StatusIcon, type StatusTone } from '../components/relay/Status';
import { CanvasPage, Sheet } from '../components/relay/Templates';
import { ViewportSwitch, type ViewportMode } from '../components/relay/ViewportSwitch';
import { useLastReady, useTransport, useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';
import { Button as LinkButton } from '../ui/button';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { messageOf } from '../transport/error';

/** The chosen project's running product, full canvas. */
export function Preview({ projectId }: { readonly projectId: string }) {
  // Each try reads the preview afresh: a remount ends the failed subscription and opens a new one.
  const [attempt, setAttempt] = useState(0);
  return <ProjectPreview key={`${projectId}#${attempt}`} projectId={projectId} onRetry={() => setAttempt((count) => count + 1)} />;
}

type Control = RpcInput<'preview.control'>;
type RunState = ViewValue<'preview'>['state'];
type Status = ViewValue<'preview'>;
/** The Select's value for the project's own checkout; a branch/worktree is keyed by its folder. */
const OWN_CHECKOUT = 'own-checkout';

/** Control actions after which the page shown is a fresh one, so the frame loads it again. */
const RELOADS: ReadonlySet<Control['action']> = new Set(['start', 'refresh', 'restart', 'rebuild']);

/** How each run state reads in the header: one word in the tone every screen gives that state. */
const RUN_STATE: Readonly<Record<RunState, { readonly word: string; readonly tone: StatusTone }>> = {
  stopped: { word: 'Stopped', tone: 'planned' },
  starting: { word: 'Starting', tone: 'building' },
  running: { word: 'Running', tone: 'completed' },
  failed: { word: 'Failed', tone: 'failed' },
};

/** A preview that is up or coming up: a new target restarts it, and it can be stopped. */
const isLive = (state: RunState): boolean => state === 'running' || state === 'starting';

/** A project with no saved preview yet: nothing to start, so the page onboards instead. */
const isFirstRun = (status: Status): boolean => status.config === null && status.state === 'stopped';

/** One control call in flight; several may overlap, so each is removed by its own entry when it settles. */
interface Pending {
  readonly action: Control['action'];
}

/**
 * The preview's control calls: what is in flight (calls may overlap), the last failure, how many times the page shown
 * was renewed by a refresh, restart or rebuild, and how many times the output was cleared.
 */
function usePreviewControl(projectId: string) {
  const socket = useTransport();
  const [pending, setPending] = useState<readonly Pending[]>([]);
  const [counts, setCounts] = useState({ reloads: 0, clears: 0 });
  const [error, setError] = useState<string | null>(null);
  const control = useCallback(
    (input: Control) => {
      const call: Pending = { action: input.action };
      setPending((now) => [...now, call]);
      setError(null);
      socket
        .call('preview.control', input, projectId)
        .then(() => setCounts((now) => (RELOADS.has(input.action) ? { ...now, reloads: now.reloads + 1 } : input.action === 'clearLogs' ? { ...now, clears: now.clears + 1 } : now)))
        .catch((failure: unknown) => setError(messageOf(failure)))
        .finally(() => setPending((now) => now.filter((each) => each !== call)));
    },
    [socket, projectId],
  );
  return { control, busy: pending.length > 0, stopping: pending.some((each) => each.action === 'stop'), ...counts, error };
}

function ProjectPreview({ projectId, onRetry }: { readonly projectId: string; readonly onRetry: () => void }) {
  const view = useView({ name: 'preview', projectId });
  const status = useLastReady(view);
  if (status === null) return <Unready message={view.status === 'error' ? view.message : null} onRetry={onRetry} />;
  return <PreviewScreen projectId={projectId} status={status} />;
}

/** What the header, toolbar and menus share: the preview's status, how it lays out and how it is controlled. */
interface Tools {
  readonly status: Status;
  readonly phone: boolean;
  readonly busy: boolean;
  readonly stopping: boolean;
  readonly control: (input: Control) => void;
  readonly onLogs: () => void;
  /** Console errors the Dev Bridge counted in the page shown. */
  readonly errors: number;
}

/** What the Dev Bridge reported for one page; a new page (target, reload) starts again. */
interface Bridge {
  readonly key: string;
  readonly route: string | null;
  readonly errors: number;
}

function PreviewScreen({ projectId, status }: { readonly projectId: string; readonly status: Status }) {
  const phone = useMediaQuery(BELOW_MD);
  const [mode, setMode] = useState<ViewportMode>('desktop');
  const { control, busy, stopping, reloads, clears, error } = usePreviewControl(projectId);
  // The sheet follows this project's log: it mounts only while open, and the screen is keyed on the project.
  const [logsOpen, setLogsOpen] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  // `startedAt` renews the page and output on a restart made elsewhere too (Lead Chat, another tab)
  const run = `${reloads}#${status.startedAt ?? ''}`;
  const pageKey = `${status.target?.path ?? OWN_CHECKOUT}#${run}#${status.url ?? ''}`;
  const logKey = `${projectId}#${run}#${clears}`;
  const [reported, setReported] = useState<Bridge>({ key: pageKey, route: null, errors: 0 });
  const bridge = reported.key === pageKey ? reported : { key: pageKey, route: null, errors: 0 };
  useDevBridge(frame, status.surface === 'web' && status.state === 'running' ? status.url : null, {
    // functional updates: several bridge messages can land before the next render
    onRoute: (route) => setReported((prev) => (prev.key === pageKey ? { ...prev, route } : { key: pageKey, route, errors: 0 })),
    onError: () => setReported((prev) => (prev.key === pageKey ? { ...prev, errors: prev.errors + 1 } : { key: pageKey, route: null, errors: 1 })),
  });
  const tools: Tools = { status, phone, busy, stopping, control, onLogs: () => setLogsOpen(true), errors: bridge.errors };
  const firstRun = isFirstRun(status);
  return (
    <>
      <PreviewHeader {...tools} />
      <CanvasPage toolbar={phone || firstRun ? undefined : <PreviewToolbar {...tools} mode={mode} onMode={setMode} route={bridge.route} />}>
        <div className="flex h-full min-w-0 flex-col">
          {error !== null && <p role="alert" className="small shrink-0 border-b border-border bg-destructive/12 px-4 py-2 text-destructive">{error}</p>}
          <div className="min-h-0 min-w-0 flex-1">
            <Canvas {...tools} projectId={projectId} mode={mode} frame={frame} logKey={logKey} frameKey={pageKey} />
          </div>
        </div>
      </CanvasPage>
      <Sheet open={logsOpen} onOpenChange={setLogsOpen} kind="inspector" title="Preview logs">
        <PreviewDrawer key={logKey} projectId={projectId} />
      </Sheet>
    </>
  );
}

interface CanvasProps extends Tools {
  readonly projectId: string;
  readonly mode: ViewportMode;
  readonly frame: RefObject<HTMLIFrameElement | null>;
  readonly logKey: string;
  readonly frameKey: string;
}

/** The commandline a console preview runs: its command and the arguments saved with it. */
function commandOf(status: Status): string {
  return status.config?.kind === 'console' ? [status.config.command, ...(status.config.args ?? [])].join(' ') : '';
}

/** A console shows its output while it runs and once a run has ended of itself; a stop forgets the run and its output. */
const hasOutput = (status: Status): boolean => status.state === 'running' || (status.state === 'stopped' && status.services.length > 0);

/** How the run shown ended: none while it runs, so a previous run's code is never sent with this one's lines. */
const exitCodeOf = (status: Status): number | null => (status.state === 'running' ? null : (status.services[0]?.exitCode ?? status.lastExitCode ?? null));

/** What the canvas shows, from the preview's state and surface alone. */
function Canvas(props: CanvasProps) {
  const { status, projectId, phone, busy, control, onLogs } = props;
  if (isFirstRun(status)) return <FirstRun projectId={projectId} phone={phone} busy={busy} />;
  if (status.state === 'failed') return <Failed projectId={projectId} status={status} phone={phone} busy={busy} onRestart={() => control({ action: 'restart' })} onLogs={onLogs} />;
  if (status.state === 'starting') return <Starting status={status} />;
  if (status.surface === 'console' && hasOutput(status)) {
    const context = { command: commandOf(status), target: status.target?.branch ?? null, exitCode: exitCodeOf(status) };
    return <ConsoleView key={props.logKey} projectId={projectId} phone={phone} canWrite={status.capabilities.stdin && status.state === 'running'} context={context} />;
  }
  if (status.state === 'stopped') return <Stopped phone={phone} busy={busy} onStart={() => control({ action: 'start' })} />;
  return <RunningCanvas {...props} />;
}

/** The page of a running preview: the checklist until it has an address, then the framed page or the embedded one. */
function RunningCanvas({ status, mode, frame, frameKey }: CanvasProps) {
  if (status.surface === 'web') return status.url === null ? <Starting status={status} /> : <WebCanvas url={status.url} mode={mode} frameKey={frameKey} frame={frame} />;
  // an external preview may run with no address: its handoff card says so, it is not still starting
  const config = status.config?.kind === 'external' ? status.config : null;
  return <EmbedCanvas url={status.url} mode={config?.embedMode ?? 'iframe'} available={status.externalAvailable !== false} integrationKey={config?.integrationKey} frameKey={frameKey} />;
}

/** Reading the preview, or why it could not be read and a way to read it again. */
function Unready({ message, onRetry }: { readonly message: string | null; readonly onRetry: () => void }) {
  return (
    <>
      <PageHeader title="Preview" />
      <CanvasPage>
        <div role={message === null ? 'status' : 'alert'} className="grid h-full place-items-center">
          {message === null ? (
            <EmptyState icon="monitor-play" title="Reading the preview…" description="The product shows here once it has been read." />
          ) : (
            <EmptyState icon="triangle-alert" title="The preview could not be read" description={message} action={<Button icon="rotate-cw" onClick={onRetry}>Try again</Button>} />
          )}
        </div>
      </CanvasPage>
    </>
  );
}

/** An address the owner can open: an http(s) URL, or the same-origin `/preview/<id>/` path Relay serves without a preview domain. */
const openableUrl = (url: string | null): string | null => (url !== null && url.startsWith('/') && !url.startsWith('//') ? url : httpUrl(url));

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** The word the status dot and badge show: a project with no saved preview is not "stopped", it is not set up. */
const wordOf = (status: Status): string => (isFirstRun(status) ? 'Not configured' : RUN_STATE[status.state].word);

/** One service of the preview: its state and, once it failed, how it exited. */
function ServicePill({ service }: { readonly service: Status['services'][number] }) {
  return (
    <Badge>
      <StatusIcon tone={RUN_STATE[service.state].tone} size={14} />
      {service.name}
      {service.state === 'failed' && service.exitCode != null ? ` · exit ${service.exitCode}` : ''}
    </Badge>
  );
}

/** The most service pills the header shows; the rest are counted, so a large Compose project never widens the bar. */
const SHOWN_SERVICES = 3;

function ServicePills({ services }: { readonly services: Status['services'] }) {
  const rest = services.slice(SHOWN_SERVICES);
  return (
    <>
      {services.slice(0, SHOWN_SERVICES).map((service) => <ServicePill key={service.name} service={service} />)}
      {rest.length === 0 ? null : <Badge variant="outline" title={rest.map((service) => `${service.name}: ${RUN_STATE[service.state].word}`).join(', ')}>+{rest.length}</Badge>}
    </>
  );
}

/** The console's process: its name, then pid and how the last run ended. */
function ConsoleSummary({ status }: { readonly status: Status }) {
  const pid = status.services[0]?.pid;
  const name = status.config?.kind === 'console' ? status.config.name : 'console';
  return (
    <>
      <Badge><Icon name="terminal" size={12} />{name}</Badge>
      {pid == null ? null : <span className="caption">pid {pid}</span>}
      {status.lastExitCode == null ? null : <span className={status.lastExitCode === 0 ? 'caption' : 'caption text-destructive'}>last run exit {status.lastExitCode}</span>}
    </>
  );
}

/** The page's address as a link, and the services (or the adapter) behind it. */
function WebSummary({ status }: { readonly status: Status }) {
  const url = openableUrl(status.url);
  return (
    <>
      {url === null ? (
        <span className="caption">No address yet</span>
      ) : (
        <a className="caption inline-flex min-w-0 items-center gap-1 text-foreground underline-offset-4 hover:underline" href={url} target="_blank" rel="noreferrer" title={`Open ${url}`}>
          <Icon name="globe" size={12} /><span className="truncate">{hostOf(url)}</span>
        </a>
      )}
      {status.services.length > 0 ? <ServicePills services={status.services} /> : <Badge variant="outline" title="Preview adapter">{status.adapter}</Badge>}
    </>
  );
}

/** Run state and what runs, in the header's meta slot (a desktop only: a phone's top bar has no room). */
function RunSummary({ status }: { readonly status: Status }) {
  if (isFirstRun(status)) return <><Badge variant="outline">Not configured</Badge><span className="caption">Set up how Relay runs this project</span></>;
  const { word, tone } = RUN_STATE[status.state];
  // bounded: a long address or many services clip here instead of crushing the title or widening the bar
  return (
    <span className="flex min-w-0 items-center gap-2 overflow-hidden">
      <StatusBadge tone={tone}>{word}</StatusBadge>
      {status.surface === 'console' ? <ConsoleSummary status={status} /> : <WebSummary status={status} />}
    </span>
  );
}

/** The top bar: run state and the run controls on a desktop; the one 52px bar with the state dot and a few icons on a phone. */
function PreviewHeader(tools: Tools) {
  const { status, phone } = tools;
  if (phone) return <PhoneHeader {...tools} />;
  return (
    <PageHeader
      title="Preview"
      meta={<RunSummary status={status} />}
      actions={
        <ButtonGroup>
          <RunToggle {...tools} />
          <MoreActions {...tools} />
        </ButtonGroup>
      }
    />
  );
}

function PhoneHeader(tools: Tools) {
  const { status, errors, onLogs, control, busy } = tools;
  const console = status.surface === 'console';
  const word = wordOf(status);
  const lead = (
    <>
      <h1 className="title m-0 shrink-0 whitespace-nowrap">{console ? 'Console' : 'Preview'}</h1>
      <span role="img" aria-label={word} title={word}><StatusDot tone={isFirstRun(status) ? 'archived' : RUN_STATE[status.state].tone} /></span>
      {console && status.config?.kind === 'console' ? <Badge className="min-w-0 shrink" title={status.config.name}><Icon name="terminal" size={12} /><span className="truncate">{status.config.name}</span></Badge> : null}
    </>
  );
  return (
    <PageHeader
      title={lead}
      actions={
        <ButtonGroup className="gap-1">
          {console ? <IconButton icon="rotate-ccw" label="Re-run" size="touch" disabled={busy || status.config === null} onClick={() => control({ action: 'restart' })} /> : null}
          {!console && !isFirstRun(status) ? <LogsButton phone errors={errors} onClick={onLogs} /> : null}
          <MoreActions {...tools} />
        </ButtonGroup>
      }
    />
  );
}

/** The Logs button, with how many console errors the Dev Bridge counted in the page. */
function LogsButton({ phone, errors, onClick }: { readonly phone: boolean; readonly errors: number; readonly onClick: () => void }) {
  const label = errors > 0 ? `Logs, ${errors} console ${errors === 1 ? 'error' : 'errors'}` : 'Logs';
  const count = errors > 0 ? <span aria-hidden="true" className="inline-grid h-4 min-w-4 place-items-center rounded-full bg-destructive px-1 text-[10px] font-medium text-destructive-foreground tabular-nums">{errors}</span> : null;
  if (phone) {
    return (
      <span className="relative inline-flex">
        <IconButton icon="scroll-text" label={label} size="touch" onClick={onClick} />
        {count === null ? null : <span className="pointer-events-none absolute -top-0.5 -right-0.5">{count}</span>}
      </span>
    );
  }
  return <Button variant="ghost" size="sm" icon="scroll-text" aria-label={label} onClick={onClick}>Logs{count}</Button>;
}

/** The desktop's canvas tools in the 44px toolbar, by surface. */
function PreviewToolbar({ mode, onMode, route, ...tools }: Tools & { readonly mode: ViewportMode; readonly onMode: (mode: ViewportMode) => void; readonly route: string | null }) {
  const { status, control, busy, errors, onLogs } = tools;
  const logs = <LogsButton phone={false} errors={errors} onClick={onLogs} />;
  if (status.surface === 'console') {
    return (
      <Toolbar result={logs}>
        {status.capabilities.worktrees ? <TargetPicker {...tools} /> : null}
        <span className="inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md bg-secondary px-2">
          <Icon name="terminal" size={14} className="text-muted-foreground" />
          <span className="code truncate" title={commandOf(status)}>{commandOf(status)}</span>
        </span>
        <Button size="sm" icon="rotate-ccw" disabled={busy} onClick={() => control({ action: 'restart' })}>Re-run</Button>
        <Button variant="ghost" size="sm" icon="trash-2" disabled={busy} onClick={() => control({ action: 'clearLogs' })}>Clear</Button>
      </Toolbar>
    );
  }
  return (
    <Toolbar result={logs}>
      {status.capabilities.worktrees ? <TargetPicker {...tools} /> : null}
      {status.surface === 'web' ? <ViewportSwitch value={mode} onValueChange={onMode} /> : null}
      <ReloadButton {...tools} />
      <OpenLink url={openableUrl(status.url)} touch={false} />
      {route === null ? null : <span className="code caption min-w-0 truncate text-muted-foreground" title="Page route">{route}</span>}
    </Toolbar>
  );
}

function ReloadButton({ status, busy, control }: Tools) {
  return <IconButton icon="refresh-cw" label="Reload" size="sm" disabled={busy || status.state !== 'running'} onClick={() => control({ action: 'refresh' })} />;
}

/** Start, Stop or (after a failure) Restart. A launch that hangs can still be stopped: Stop waits only for another stop. */
function RunToggle({ status, busy, stopping, control }: Tools) {
  if (isLive(status.state)) return <Button icon="square" disabled={stopping || (busy && status.state !== 'starting')} onClick={() => control({ action: 'stop' })}>Stop</Button>;
  if (status.state === 'failed') return <Button icon="rotate-ccw" disabled={busy} onClick={() => control({ action: 'restart' })}>Restart</Button>;
  return <Button variant="primary" icon="play" disabled={busy || status.config === null} title={status.config === null ? 'Configure Preview first' : undefined} onClick={() => control({ action: 'start' })}>Start</Button>;
}

type MenuItem = { readonly id: string; readonly label: string; readonly icon: 'play' | 'square' | 'rotate-ccw' | 'refresh-cw' | 'trash-2' | 'external-link' | 'scroll-text' | 'wrench' | 'pin'; readonly disabled?: boolean; readonly trailing?: ReactNode; readonly onSelect: () => void };

/** What a phone's `⋯` carries beyond a desktop's: the run toggle and the canvas controls the toolbar and strip no longer hold. */
function phoneItems({ status, busy, stopping, control, onLogs }: Tools): readonly MenuItem[] {
  const live = isLive(status.state);
  const toggle: MenuItem = live
    ? { id: 'stop', label: 'Stop', icon: 'square', disabled: stopping || (busy && status.state !== 'starting'), onSelect: () => control({ action: 'stop' }) }
    : { id: 'start', label: status.state === 'failed' ? 'Restart' : 'Start', icon: status.state === 'failed' ? 'rotate-ccw' : 'play', disabled: busy || status.config === null, onSelect: () => control({ action: status.state === 'failed' ? 'restart' : 'start' }) };
  if (isFirstRun(status)) return [toggle];
  if (status.surface === 'console') return [toggle, { id: 'clear', label: 'Clear', icon: 'trash-2', disabled: busy, onSelect: () => control({ action: 'clearLogs' }) }, { id: 'logs', label: 'Logs', icon: 'scroll-text', onSelect: onLogs }];
  const url = openableUrl(status.url);
  return [
    toggle,
    { id: 'reload', label: 'Reload', icon: 'refresh-cw', disabled: busy || status.state !== 'running', onSelect: () => control({ action: 'refresh' }) },
    { id: 'open', label: 'Open in new tab', icon: 'external-link', disabled: url === null, onSelect: () => url !== null && window.open(url, '_blank', 'noopener,noreferrer') },
  ];
}

/** Restart, Rebuild (a Compose preview), whether the preview is kept running while nobody looks at it, and on a phone the rest. */
function MoreActions(tools: Tools) {
  const { status, busy, phone, control } = tools;
  const items: MenuItem[] = [
    ...(phone ? phoneItems(tools) : []),
    // a finished one-shot run can be run again, so Restart needs only a saved config; a phone's failed toggle already restarts
    ...(phone && status.state === 'failed' ? [] : [{ id: 'restart', label: status.surface === 'console' ? 'Re-run' : 'Restart', icon: 'rotate-ccw', disabled: busy || status.config === null, onSelect: () => control({ action: 'restart' }) } satisfies MenuItem]),
    ...(status.adapter === 'web-compose' ? [{ id: 'rebuild', label: 'Rebuild', icon: 'wrench' as const, disabled: busy, onSelect: () => control({ action: 'rebuild' }) }] : []),
    { id: 'pin', label: 'Keep running', icon: 'pin', disabled: busy || status.config === null, ...(status.pinned ? { trailing: <Icon name="check" size={14} className="text-primary" /> } : {}), onSelect: () => control({ action: 'pin', pinned: !status.pinned }) },
  ];
  return <ActionMenu label="More preview actions" size={phone ? 'touch' : 'md'} items={items} />;
}

/** The product in a new tab: a link while it has an address, else a disabled button. */
function OpenLink({ url, touch }: { readonly url: string | null; readonly touch: boolean }) {
  if (url === null) return <IconButton icon="external-link" label="Open in new tab" size={touch ? 'touch' : 'sm'} disabled />;
  return (
    <LinkButton asChild size={touch ? 'icon-touch' : 'icon-sm'} variant="ghost">
      <a href={url} target="_blank" rel="noreferrer" aria-label="Open in new tab" title="Open in new tab"><Icon name="external-link" size={touch ? 18 : 16} /></a>
    </LinkButton>
  );
}

/**
 * The project's other branches/worktrees: `targets` lists its own checkout first, which is the null target, so it is
 * left out; the running target stays listed even after its worktree is gone, so the picker never shows blank.
 */
function worktreesOf(target: PreviewTarget | null, targets: readonly PreviewTarget[]): readonly PreviewTarget[] {
  const rest = targets.slice(1);
  return target === null || rest.some((each) => each.path === target.path) ? rest : [...rest, target];
}

const targetLabel = (target: PreviewTarget): string => target.branch ?? `Detached · ${target.path.split('/').at(-1) ?? target.path}`;

/** Which branch/worktree the preview runs: picking one (re)starts the preview on it. */
function TargetPicker({ status, busy, control }: Tools) {
  const own = status.targets[0];
  const worktrees = worktreesOf(status.target, status.targets);
  const onChange = (value: string) => {
    const target = value === OWN_CHECKOUT ? null : (worktrees.find((each) => each.path === value) ?? null);
    control({ action: isLive(status.state) ? 'restart' : 'start', target });
  };
  return (
    <Select
      aria-label="Branch or worktree"
      size="sm"
      disabled={busy}
      className="w-48"
      value={status.target?.path ?? OWN_CHECKOUT}
      onValueChange={onChange}
      options={[{ value: OWN_CHECKOUT, label: own === undefined ? 'Project checkout' : targetLabel(own) }, ...worktrees.map((each) => ({ value: each.path, label: targetLabel(each) }))]}
    />
  );
}
