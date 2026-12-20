import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useAnnotation, type AnnotateSession, type Annotation } from '../components/preview/useAnnotation';
import { ConfigureSheet } from '../components/preview/ConfigureSheet';
import { ConsoleView } from '../components/preview/ConsoleView';
import { EmbedCanvas } from '../components/preview/EmbedCanvas';
import { LogsSheet, type BrowserEntry } from '../components/preview/LogsSheet';
import { MobileControlsSheet } from '../components/preview/MobileControlsSheet';
import { browserStateOf, isFirstRun, isLive, openableUrl, RUN_STATE, type Control, type Status } from '../components/preview/preview-state';
import { TargetPicker, targetKey } from '../components/preview/TargetPicker';
import { Failed, FirstRun, Starting, Stopped } from '../components/preview/PreviewStates';
import { useDevBridge, type BridgePick, type CapturePin } from '../components/preview/useDevBridge';
import { WebCanvas } from '../components/preview/WebCanvas';
import { Badge } from '../components/relay/Badge';
import { Button, ButtonGroup, IconButton } from '../components/relay/Button';
import { Icon } from '../components/relay/Icon';
import { ActionMenu } from '../components/relay/Menu';
import { EmptyState } from '../components/relay/Panel';
import { PageHeader, Toolbar } from '../components/relay/Shell';
import { StatusBadge, StatusDot, StatusIcon } from '../components/relay/Status';
import { CanvasPage } from '../components/relay/Templates';
import { ViewportSwitch, type ViewportMode } from '../components/relay/ViewportSwitch';
import { useLastReady, useTransport, useView } from '../transport/react';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { messageOf } from '../transport/error';
import { navigate, projectHref, useLocation } from '../layouts/nav';

/** The chosen project's running product, full canvas. */
export function Preview({ projectId }: { readonly projectId: string }) {
  // Each try reads the preview afresh: a remount ends the failed subscription and opens a new one.
  const [attempt, setAttempt] = useState(0);
  return <ProjectPreview key={`${projectId}#${attempt}`} projectId={projectId} onRetry={() => setAttempt((count) => count + 1)} />;
}

/** Control actions that renew the page without necessarily changing `status.startedAt` (e.g. Compose/external refresh). */
const RELOADS: ReadonlySet<Control['action']> = new Set(['refresh']);

/** One control call in flight; several may overlap, so each is removed by its own entry when it settles. */
interface Pending {
  readonly action: Control['action'];
}

/**
 * The preview's control calls: what is in flight (calls may overlap), the last failure, how many times the page shown
 * was renewed by a refresh, and how many times the output was cleared.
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
  readonly projectId: string;
  readonly status: Status;
  readonly phone: boolean;
  readonly busy: boolean;
  readonly stopping: boolean;
  readonly control: (input: Control) => void;
  readonly onLogs: () => void;
  readonly onConfigure: () => void;
  /** Opens the phone's controls sheet. */
  readonly onControls: () => void;
  /** Console errors the Dev Bridge counted in the page shown. */
  readonly errors: number;
  /** A running web page can be annotated. */
  readonly canAnnotate: boolean;
  readonly annotating: boolean;
  readonly onAnnotate: () => void;
  /** A desktop's running web page can fill the browser window. */
  readonly fullscreen: boolean;
  readonly onFullscreen: () => void;
}

/** What the Dev Bridge reported for one page; a new page (target, reload) starts again. */
interface Bridge {
  readonly key: string;
  readonly route: string | null;
  readonly errors: number;
  /** The newest of those errors, with what each said. */
  readonly entries: readonly BrowserEntry[];
  /** The newest console errors and failed requests, as text, for an annotation sent to Lead. */
  readonly consoleErrors: readonly string[];
  readonly networkErrors: readonly string[];
}

/** The most Dev Bridge errors kept for the Logs sheet: a noisy page does not grow the screen's memory. */
const KEEP_ENTRIES = 200;

/** The most errors of each kind an annotation carries. */
const KEEP_ANNOTATED = 10;

const freshBridge = (key: string): Bridge => ({ key, route: null, errors: 0, entries: [], consoleErrors: [], networkErrors: [] });

/** What the Dev Bridge reports for the page shown, which starts again with each new page (`pageKey`), and how to ask it for picks. */
function useBridgeReport(
  frame: RefObject<HTMLIFrameElement | null>,
  status: Status,
  pageKey: string,
  onPick: (pick: BridgePick) => void,
  onPickMiss: (x: number, y: number) => void,
): Bridge & {
  readonly getScrollY: () => number;
  readonly setPicker: (enabled: boolean) => void;
  readonly hoverAt: (x: number, y: number, clear?: boolean) => void;
  readonly pickAt: (x: number, y: number) => void;
  readonly scrollBy: (deltaX: number, deltaY: number) => void;
  readonly capture: (pins: readonly CapturePin[]) => Promise<string | null>;
} {
  const [reported, setReported] = useState<Bridge>(freshBridge(pageKey));
  // Scroll events arrive at 60–120 Hz and are never rendered; keep scrollY in a ref read lazily on annotate submit.
  const scrollRef = useRef({ key: pageKey, value: 0 });
  if (scrollRef.current.key !== pageKey) scrollRef.current = { key: pageKey, value: 0 };
  const getScrollY = useCallback(() => scrollRef.current.value, []);
  const { setPicker, hoverAt, pickAt, scrollBy, capture } = useDevBridge(frame, status.surface === 'web' && status.state === 'running' ? status.url : null, {
    // functional updates: several bridge messages can land before the next render
    onRoute: (route) => setReported((prev) => ({ ...(prev.key === pageKey ? prev : freshBridge(pageKey)), route })),
    onScroll: (scrollY) => {
      scrollRef.current = { key: pageKey, value: scrollY };
    },
    onError: (text, source) =>
      setReported((prev) => {
        const now = prev.key === pageKey ? prev : freshBridge(pageKey);
        const kept = source === 'network' ? { networkErrors: [...now.networkErrors, text].slice(-KEEP_ANNOTATED) } : { consoleErrors: [...now.consoleErrors, text].slice(-KEEP_ANNOTATED) };
        return { ...now, ...kept, errors: now.errors + 1, entries: [...now.entries, { at: Date.now(), text }].slice(-KEEP_ENTRIES) };
      }),
    onPick,
    onPickMiss,
  });
  return { ...(reported.key === pageKey ? reported : freshBridge(pageKey)), getScrollY, setPicker, hoverAt, pickAt, scrollBy, capture };
}

/** The annotate session for the page shown: on only while the owner chose it for this very page, so a reload or new target ends it. */
function useAnnotateSession(
  projectId: string,
  status: Status,
  pageKey: string,
  phone: boolean,
  annotation: Annotation,
  bridge: Bridge & {
    readonly getScrollY: () => number;
    readonly setPicker: (enabled: boolean) => void;
    readonly hoverAt: (x: number, y: number, clear?: boolean) => void;
    readonly pickAt: (x: number, y: number) => void;
    readonly scrollBy: (deltaX: number, deltaY: number) => void;
    readonly capture: (pins: readonly CapturePin[]) => Promise<string | null>;
  },
) {
  const [chosen, setChosen] = useState<string | null>(null);
  const canAnnotate = status.surface === 'web' && status.state === 'running' && status.url !== null;
  const annotating = canAnnotate && chosen === pageKey;
  const onExit = useCallback(() => setChosen(null), []);
  const onAnnotate = () => {
    if (annotating) return onExit();
    annotation.reset();
    setChosen(pageKey);
  };
  const session: AnnotateSession | null = annotating
    ? {
        projectId,
        annotation,
        phone,
        connected: bridge.route !== null,
        route: bridge.route,
        getScrollY: bridge.getScrollY,
        consoleErrors: bridge.consoleErrors,
        networkErrors: bridge.networkErrors,
        target: status.target?.branch ?? null,
        setPicker: bridge.setPicker,
        hoverAt: bridge.hoverAt,
        pickAt: bridge.pickAt,
        scrollBy: bridge.scrollBy,
        capture: bridge.capture,
        onExit,
      }
    : null;
  return { session, canAnnotate, annotating, onAnnotate };
}

/** Counts runs for previews that omit `status.startedAt`, bumping whenever `status.state` enters `'running'` without one. */
function useFallbackRun(status: Status): number {
  const [prev, setPrev] = useState({ state: status.state, count: 0 });
  if (prev.state !== status.state) {
    const count = status.startedAt == null && status.state === 'running' ? prev.count + 1 : prev.count;
    setPrev({ state: status.state, count });
    return count;
  }
  return prev.count;
}

/** Only a running web page on a desktop can be full screen; leaving the running state clears the choice so a later restart does not snap back. */
function useFullscreen(phone: boolean, canShow: boolean) {
  const [chosen, setChosen] = useState(false);
  if (chosen && !canShow) setChosen(false);
  const onFullscreen = useCallback(() => setChosen((now) => !now), []);
  const exit = useCallback(() => setChosen(false), []);
  return { fullscreen: chosen && !phone && canShow, onFullscreen, exit };
}

/**
 * One-shot `?target=<worktree path>` (a slice's "Preview this slice" link): starts, or restarts, the preview on that
 * worktree, then drops the parameter in place so Back and a reload do not repeat it. The notice says why nothing started.
 */
function useTargetLink(projectId: string, status: Status, control: (input: Control) => void): string | null {
  const path = useLocation().params.get('target');
  const [notice, setNotice] = useState<string | null>(null);
  const consumed = useRef<string | null>(null);
  useEffect(() => {
    if (path === null) consumed.current = null;
    if (path === null || consumed.current === path) return;
    consumed.current = path;
    navigate(projectHref(projectId, 'preview'), { replace: true });
    const target = status.targets.slice(1).find((each) => each.path === path) ?? null;
    if (isFirstRun(status) || !status.capabilities.worktrees) setNotice('Set up this project’s preview to run a slice’s worktree.');
    else if (target === null) setNotice('That slice’s worktree is gone, so there is nothing to preview.');
    else {
      setNotice(null);
      if (status.target?.path !== target.path || !isLive(status.state)) control({ action: isLive(status.state) ? 'restart' : 'start', target });
    }
  }, [path, projectId, status, control]);
  return notice;
}

function PreviewScreen({ projectId, status }: { readonly projectId: string; readonly status: Status }) {
  const phone = useMediaQuery(BELOW_MD);
  const [mode, setMode] = useState<ViewportMode>('desktop');
  const { control, busy, stopping, reloads, clears, error } = usePreviewControl(projectId);
  const notice = useTargetLink(projectId, status, control);
  // Each sheet mounts only while open: the log follows the project only that long, the form starts from what is saved.
  const [sheet, setSheet] = useState<'logs' | 'configure' | 'controls' | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const fallbackRun = useFallbackRun(status);
  // `startedAt` renews the page and output on a restart made elsewhere too (Lead Chat, another tab); `fallbackRun` covers previews that omit it
  const run = `${reloads}#${status.startedAt ?? `local-${fallbackRun}`}`;
  const pageKey = `${targetKey(status)}#${run}#${status.url ?? ''}`;
  const logKey = `${projectId}#${run}#${clears}`;
  const annotation = useAnnotation();
  const bridge = useBridgeReport(frame, status, pageKey, annotation.addPick, annotation.placePoint);
  const { session: annotate, ...annotateTools } = useAnnotateSession(projectId, status, pageKey, phone, annotation, bridge);
  const { exit: exitFullscreen, ...fullscreenTools } = useFullscreen(phone, annotateTools.canAnnotate);
  const tools: Tools = { projectId, status, phone, busy, stopping, control, onLogs: () => setSheet('logs'), onConfigure: () => setSheet('configure'), onControls: () => setSheet('controls'), errors: bridge.errors, ...annotateTools, ...fullscreenTools };
  const fullscreenStage = tools.fullscreen ? { bar: <FullscreenBar {...tools} mode={mode} onMode={setMode} route={bridge.route} onExit={exitFullscreen} />, onExit: exitFullscreen } : null;
  const firstRun = isFirstRun(status);
  return (
    <>
      <PreviewHeader {...tools} />
      <CanvasPage toolbar={phone || firstRun ? undefined : <PreviewToolbar {...tools} mode={mode} onMode={setMode} route={bridge.route} />}>
        <div className="flex h-full min-w-0 flex-col">
          <Notices error={error} notice={notice} />
          <SourceUpdatedBanner status={status} busy={busy} control={control} />
          <div className="min-h-0 min-w-0 flex-1">
            <Canvas {...tools} projectId={projectId} mode={mode} frame={frame} logKey={logKey} frameKey={pageKey} annotate={annotate} fullscreenStage={fullscreenStage} />
          </div>
        </div>
      </CanvasPage>
      {sheet === 'logs' ? <LogsSheet key={logKey} projectId={projectId} services={status.services} browser={bridge.entries} count={bridge.errors} branch={status.target?.branch ?? null} onClose={() => setSheet(null)} /> : null}
      {sheet === 'configure' ? <ConfigureSheet projectId={projectId} status={status} onClose={() => setSheet(null)} /> : null}
      {sheet === 'controls' ? <MobileControlsSheet projectId={projectId} status={status} busy={busy} stopping={stopping} control={control} onLogs={tools.onLogs} onConfigure={tools.onConfigure} onClose={() => setSheet(null)} /> : null}
    </>
  );
}

/** The last control's error, and why a `?target=` link started nothing. */
function Notices({ error, notice }: { readonly error: string | null; readonly notice: string | null }) {
  return (
    <>
      {error !== null && <p role="alert" className="small shrink-0 border-b border-border bg-destructive/12 px-4 py-2 text-destructive">{error}</p>}
      {notice !== null && <p role="status" className="small shrink-0 border-b border-border bg-info/12 px-4 py-2 text-info">{notice}</p>}
    </>
  );
}

/** Offers a restart while the running preview still shows source its checkout has since moved on from. */
function SourceUpdatedBanner({ status, busy, control }: Pick<Tools, 'status' | 'busy' | 'control'>) {
  if (status.sourceUpdated !== true || status.state !== 'running') return null;
  return (
    <div role="status" className="small flex shrink-0 items-center justify-between gap-3 border-b border-border bg-info/12 px-4 py-2 text-info">
      <span>Source updated</span>
      <Button icon="rotate-cw" disabled={busy} onClick={() => control({ action: 'restart' })}>Restart preview</Button>
    </div>
  );
}

interface CanvasProps extends Tools {
  readonly projectId: string;
  readonly mode: ViewportMode;
  readonly frame: RefObject<HTMLIFrameElement | null>;
  readonly logKey: string;
  readonly frameKey: string;
  readonly annotate: AnnotateSession | null;
  readonly fullscreenStage: { readonly bar: ReactNode; readonly onExit: () => void } | null;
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
  const { status, projectId, phone, busy, control, onLogs, onConfigure } = props;
  if (isFirstRun(status)) return <FirstRun projectId={projectId} busy={busy} onConfigure={onConfigure} />;
  if (status.state === 'failed') return <Failed projectId={projectId} status={status} phone={phone} busy={busy} onRestart={() => control({ action: 'restart' })} onLogs={onLogs} />;
  if (status.state === 'starting') return <Starting status={status} />;
  if (status.surface === 'console' && hasOutput(status)) {
    const context = { command: commandOf(status), target: status.target?.branch ?? null, exitCode: exitCodeOf(status) };
    return <ConsoleView key={props.logKey} projectId={projectId} phone={phone} canWrite={status.capabilities.stdin && status.state === 'running'} context={context} />;
  }
  if (status.state === 'stopped') return <Stopped busy={busy} onStart={() => control({ action: 'start' })} />;
  return <RunningCanvas {...props} />;
}

/** The page of a running preview: the checklist until it has an address, then the framed page or the embedded one. */
function RunningCanvas({ status, mode, frame, frameKey, annotate, fullscreenStage }: CanvasProps) {
  if (status.surface === 'web') return status.url === null ? <Starting status={status} /> : <WebCanvas url={status.url} mode={mode} frameKey={frameKey} frame={frame} annotate={annotate} fullscreen={fullscreenStage} />;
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
  const { status, errors, onLogs, control, busy, onControls, canAnnotate, annotating, onAnnotate } = tools;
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
          {console ? <IconButton icon="rotate-ccw" label="Re-run" size="md" disabled={busy || status.config === null} onClick={() => control({ action: 'restart' })} /> : null}
          {status.surface === 'web' ? <IconButton icon="pen-line" label="Annotate" size="md" aria-pressed={annotating} disabled={!canAnnotate} title={canAnnotate ? 'Annotate' : 'Annotate (preview not running)'} onClick={onAnnotate} /> : null}
          {!console && !isFirstRun(status) ? <LogsButton phone errors={errors} onClick={onLogs} /> : null}
          <IconButton icon="ellipsis" label="Preview controls" size="md" onClick={onControls} />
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
        <IconButton icon="scroll-text" label={label} size="md" onClick={onClick} />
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
        {status.capabilities.worktrees ? <TargetPicker projectId={tools.projectId} status={status} busy={busy} control={control} /> : null}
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
      {status.capabilities.worktrees ? <TargetPicker projectId={tools.projectId} status={status} busy={busy} control={control} /> : null}
      {status.surface === 'web' ? <ViewportSwitch value={mode} onValueChange={onMode} /> : null}
      <ReloadButton {...tools} />
      {status.surface === 'web' ? <Button variant="ghost" size="sm" icon="pen-line" aria-pressed={tools.annotating} disabled={!tools.canAnnotate} title={tools.canAnnotate ? undefined : 'Annotate (preview not running)'} onClick={tools.onAnnotate}>Annotate</Button> : null}
      {status.surface === 'web' ? <Button variant="ghost" size="sm" icon="scan" aria-pressed={tools.fullscreen} disabled={!tools.canAnnotate} title={tools.canAnnotate ? undefined : 'Fullscreen (preview not running)'} onClick={tools.onFullscreen}>Fullscreen</Button> : null}
      <OpenLink url={openableUrl(status.url)} />
      <BrowserButton status={status} busy={busy} control={control} />
      <RouteText route={route} />
    </Toolbar>
  );
}

/** Opens, or focuses, the host's Preview Browser on this preview; renders nothing where the host has none. */
function BrowserButton({ status, busy, control }: Pick<Tools, 'status' | 'busy' | 'control'>) {
  const state = browserStateOf(status);
  if (state === null) return null;
  if (state === 'launching') return <Button variant="ghost" size="sm" loading>Opening…</Button>;
  const running = status.state === 'running';
  const open = state === 'open';
  const title = !running ? 'Preview Browser (preview not running)' : open ? 'Focus Preview Browser' : 'Open in Preview Browser';
  return (
    <Button variant="ghost" size="sm" icon="app-window" aria-pressed={open || undefined} disabled={busy || !running} title={title} onClick={() => control({ action: 'openBrowser' })}>
      Browser{open ? <StatusDot tone="completed" /> : null}
    </Button>
  );
}

function RouteText({ route }: { readonly route: string | null }) {
  return route === null ? null : <span className="code caption min-w-0 truncate text-muted-foreground" title="Page route">{route}</span>;
}

/** The compact bar of a full-screen page: the toolbar's page tools and the way out. */
function FullscreenBar({ mode, onMode, route, onExit, ...tools }: Tools & { readonly mode: ViewportMode; readonly onMode: (mode: ViewportMode) => void; readonly route: string | null; readonly onExit: () => void }) {
  return (
    <>
      <ViewportSwitch value={mode} onValueChange={onMode} />
      <ReloadButton {...tools} />
      <Button variant="ghost" size="sm" icon="pen-line" aria-pressed={tools.annotating} onClick={tools.onAnnotate}>Annotate</Button>
      <LogsButton phone={false} errors={tools.errors} onClick={tools.onLogs} />
      <OpenLink url={openableUrl(tools.status.url)} />
      <BrowserButton status={tools.status} busy={tools.busy} control={tools.control} />
      <RouteText route={route} />
      <Button size="sm" icon="x" className="ml-auto" onClick={onExit}>Exit fullscreen</Button>
    </>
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

type MenuItem = { readonly id: string; readonly label: string; readonly icon: 'sliders-horizontal' | 'rotate-ccw' | 'wrench' | 'pin' | 'x'; readonly disabled?: boolean; readonly trailing?: ReactNode; readonly onSelect: () => void };

/** Configure, Restart, Rebuild (a Compose preview), whether the preview is kept running while nobody looks at it, and closing an open Preview Browser. */
function MoreActions({ status, busy, control, onConfigure }: Tools) {
  const items: MenuItem[] = [
    { id: 'configure', label: 'Configure', icon: 'sliders-horizontal', onSelect: onConfigure },
    // a finished one-shot run can be run again, so Restart needs only a saved config
    { id: 'restart', label: status.surface === 'console' ? 'Re-run' : 'Restart', icon: 'rotate-ccw', disabled: busy || status.config === null, onSelect: () => control({ action: 'restart' }) },
    ...(status.adapter === 'web-compose' ? [{ id: 'rebuild', label: 'Rebuild', icon: 'wrench' as const, disabled: busy, onSelect: () => control({ action: 'rebuild' }) }] : []),
    { id: 'pin', label: 'Keep running', icon: 'pin', disabled: busy || status.config === null, ...(status.pinned ? { trailing: <Icon name="check" size={14} className="text-primary" /> } : {}), onSelect: () => control({ action: 'pin', pinned: !status.pinned }) },
    ...(browserStateOf(status) === 'open' ? [{ id: 'closeBrowser', label: 'Close Preview Browser', icon: 'x' as const, disabled: busy, onSelect: () => control({ action: 'closeBrowser' }) }] : []),
  ];
  return <ActionMenu label="More preview actions" items={items} />;
}

/** The product in a new tab: a link while it has an address, else a disabled button. */
function OpenLink({ url }: { readonly url: string | null }) {
  return <IconButton icon="external-link" label="Open in new tab" size="sm" href={url ?? undefined} disabled={url === null} />;
}
