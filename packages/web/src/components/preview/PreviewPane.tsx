import { useAgentScope } from '../agent-scope';
import { createPortal } from 'react-dom';
import { EmptyState } from '../relay/Panel';
import { OwnerSurface } from '../relay/OwnerSurface';
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useAnnotation, type AnnotateSession, type Annotation } from './useAnnotation';
import { ConfigureSheet } from './ConfigureSheet';
import { ConsoleView } from './ConsoleView';
import { EmbedCanvas } from './EmbedCanvas';
import { LogsSheet, type BrowserEntry } from './LogsSheet';
import { MobileControlsSheet } from './MobileControlsSheet';
import { browserStateOf, isFirstRun, isLive, openableUrl, RUN_STATE, type Control, type Status } from './preview-state';
import { TargetPicker, targetKey } from './TargetPicker';
import { Failed, FirstRun, Starting, Stopped } from './PreviewStates';
import { useDevBridge, type BridgePick, type CapturePin } from './useDevBridge';
import { WebCanvas } from './WebCanvas';
import { Badge } from '../relay/Badge';
import { Button, ButtonGroup, IconButton } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { Icon, Spinner, type IconName } from '../relay/Icon';
import { ActionMenu } from '../relay/Menu';
import { PageHeader } from '../relay/Shell';
import { StatusDot } from '../relay/Status';
import { CanvasPage } from '../relay/Templates';
import { ViewportSwitch, type ViewportMode } from '../relay/ViewportSwitch';
import { cn } from '../../ui/cn';
import { useLastReady, useRetryView, useTransport, useView } from '../../transport/react';
import { BELOW_MD, useMediaQuery } from '../../ui/use-media-query';
import { describeSurface } from '../../transport/error';
import { navigate, projectHref, useLocation } from '../../layouts/nav';
import { ExitPresence } from '../../ui/presence';

interface PreviewProps {
  readonly projectId: string;
  readonly toolbar?: HTMLElement | null;
}

/** Each slot owns its subscription, frame, feedback and log history. */
export function PreviewPane(props: Partial<PreviewProps>) {
  const { projectId, sessionId, targetPath } = useAgentScope(props.projectId);
  const [attempt, setAttempt] = useState(0);
  if (!projectId) throw new Error('Preview needs a project');
  return <ProjectPreview key={`${projectId}#${sessionId ?? ''}#${targetPath ?? ''}#${attempt}`} {...props} projectId={projectId} onRetry={() => setAttempt((count) => count + 1)} />;
}

/** One control call in flight; several may overlap, so each is removed by its own entry when it settles. */
interface Pending {
  readonly action: Control['action'];
}

/**
 * The preview's control calls: what is in flight (calls may overlap), the last failure, and how many times the output
 * was cleared.
 */
function usePreviewControl(projectId: string, target: Status['target']) {
  const { sessionId } = useAgentScope(projectId);
  const socket = useTransport();
  const [pending, setPending] = useState<readonly Pending[]>([]);
  const [clears, setClears] = useState(0);
  const [error, setError] = useState<{ surface: ReturnType<typeof describeSurface>; input: Control } | null>(null);
  const control = useCallback(
    (input: Control) => {
      const call: Pending = { action: input.action };
      setPending((now) => [...now, call]);
      setError(null);
      socket
        .call('preview.control', sessionId === undefined ? input : {
          ...input, sessionId,
          ...((input.action === 'start' || input.action === 'restart') && target ? { target } : {}),
        }, projectId)
        .then(() => setClears((now) => (input.action === 'clearLogs' ? now + 1 : now)))
        .catch((failure: unknown) => setError({ surface: describeSurface(failure), input }))
        .finally(() => setPending((now) => now.filter((each) => each !== call)));
    },
    [socket, projectId, sessionId, target],
  );
  const clearError = useCallback(() => setError(null), []);
  return { control, busy: pending.length > 0, stopping: pending.some((each) => each.action === 'stop'), clears, error, clearError };
}

function ProjectPreview({ onRetry, ...props }: PreviewProps & { readonly onRetry: () => void }) {
  const { projectId } = props;
  const { sessionId, targetPath } = useAgentScope(projectId);
  const ref = { name: 'preview', projectId, ...(sessionId && { sessionId }) } as const;
  const view = useView(ref);
  const retry = useRetryView(ref);
  const status = useLastReady(view);
  if (status === null) {
    const message = view.status === 'error' ? view.message : null;
    if (sessionId === undefined) return <Unready message={message} onRetry={onRetry} />;
    return message === null ? <div role="status" aria-label="Reading the preview"><Skeleton className="shimmer h-8" /></div> : <OwnerSurface failure={message} onRetry={retry} />;
  }
  if (sessionId === undefined) return <PreviewScreen {...props} status={status} target={null} />;
  if (!isFirstRun(status) && !status.capabilities.worktrees) return <EmptyState size="panel" icon="eye" title="Prototype preview unavailable" description="This preview cannot run prototypes." />;
  if (!targetPath) return <EmptyState size="panel" icon="eye" title="Waiting for the prototype folder" description="Preview will start when the folder is ready." />;
  // Git may list a different spelling. Only the server can resolve filesystem aliases.
  const target = status.targets.find((entry, index) => index > 0 && entry.path === targetPath) ?? { path: targetPath, branch: null };
  return <PreviewScreen {...props} status={status} target={target} />;
}

/** What the header, toolbar and menus share: the preview's status, how it lays out and how it is controlled. */
interface Tools {
  readonly projectId: string;
  readonly status: Status;
  readonly phone: boolean;
  readonly busy: boolean;
  readonly stopping: boolean;
  readonly control: (input: Control) => void;
  /** Loads the page shown again; the preview itself keeps running. */
  readonly onReload: () => void;
  readonly onLogs: () => void;
  readonly onConfigure: () => void;
  /** Opens the phone's controls sheet. */
  readonly onControls: () => void;
  /** Console errors the Dev Bridge counted in the page shown. */
  readonly errors: number;
  /** A running web page can be annotated. */
  readonly canAnnotate: boolean;
  readonly annotating: boolean;
  /** Pins waiting while annotating is paused; zero while it is on. */
  readonly savedPins: number;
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

/**
 * The annotate session for the page shown: on only while the owner chose it for this very page. Turning it off pauses it
 * and keeps the pins; a reload or new target ends it and drops them.
 */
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
  const [pinPage, setPinPage] = useState(pageKey);
  if (pinPage !== pageKey) {
    setPinPage(pageKey);
    annotation.reset();
  }
  const canAnnotate = status.surface === 'web' && status.state === 'running' && status.url !== null;
  const annotating = canAnnotate && chosen === pageKey;
  const onExit = useCallback(() => setChosen(null), []);
  const onAnnotate = () => {
    if (annotating) return onExit();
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
  const savedPins = annotating ? 0 : annotation.pins.length;
  return { session, canAnnotate, annotating, savedPins, onAnnotate };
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
function useTargetLink(projectId: string, status: Status, embedded: boolean, control: (input: Control) => void): { readonly notice: string | null; readonly clearNotice: () => void } {
  const location = useLocation();
  const path = embedded ? null : location.params.get('target');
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
  const clearNotice = useCallback(() => setNotice(null), []);
  return { notice, clearNotice };
}

function PreviewScreen({ projectId, status, target, toolbar }: PreviewProps & { readonly status: Status; readonly target: Status['target'] }) {
  const { sessionId } = useAgentScope(projectId);
  const embedded = sessionId !== undefined;
  const started = useRef(false);
  const [sent, setSent] = useState(false);
  const phone = useMediaQuery(BELOW_MD);
  const [mode, setMode] = useState<ViewportMode>('desktop');
  const { control, busy, stopping, clears, error, clearError } = usePreviewControl(projectId, target);
  const [reloads, setReloads] = useState(0);
  const onReload = useCallback(() => setReloads((now) => now + 1), []);
  useEffect(() => {
    if (!embedded || started.current || isFirstRun(status)) return;
    started.current = true;
    const needsStart = status.state === 'stopped' && !(status.surface === 'console' && hasOutput(status));
    const checkTarget = isLive(status.state) && status.target?.path !== target?.path;
    if (needsStart || checkTarget) control({ action: 'start' });
  }, [embedded, status, control, target]);
  const { notice, clearNotice } = useTargetLink(projectId, status, embedded, control);
  // Each sheet mounts only while open: the log follows the project only that long, the form starts from what is saved.
  const [sheet, setSheet] = useState<'logs' | 'configure' | 'controls' | null>(null);
  const requestedSheet = useLocation().params.get('sheet');
  useEffect(() => {
    if (embedded || (requestedSheet !== 'logs' && requestedSheet !== 'configure')) return;
    setSheet(requestedSheet);
    navigate(projectHref(projectId, 'preview'), { replace: true });
  }, [projectId, requestedSheet, embedded]);
  const frame = useRef<HTMLIFrameElement>(null);
  const fallbackRun = useFallbackRun(status);
  // `startedAt` renews the page and output on a restart made elsewhere too (Lead Chat, another tab); `fallbackRun` covers previews that omit it
  const run = status.startedAt ?? `local-${fallbackRun}`;
  const pageKey = `${targetKey(status)}#${run}#${reloads}#${status.url ?? ''}`;
  const logKey = `${projectId}#${run}#${clears}`;
  const annotation = useAnnotation();
  const bridge = useBridgeReport(frame, status, pageKey, annotation.addPick, annotation.placePoint);
  const { session: annotate, ...annotateTools } = useAnnotateSession(projectId, status, pageKey, phone, annotation, bridge);
  const { exit: exitFullscreen, ...fullscreenTools } = useFullscreen(phone, annotateTools.canAnnotate);
  const tools: Tools = { projectId, status, phone, busy, stopping, control, onReload, onLogs: () => setSheet('logs'), onConfigure: () => setSheet('configure'), onControls: () => setSheet('controls'), errors: bridge.errors, ...annotateTools, ...fullscreenTools };
  const onSent = () => setSent(true);
  const feedback = annotate && embedded ? { ...annotate, sessionId, onSent } : annotate;
  const fullscreenStage = tools.fullscreen ? { bar: <FullscreenBar {...tools} mode={mode} onMode={setMode} route={bridge.route} onExit={exitFullscreen} />, onExit: exitFullscreen } : null;
  return (
    <>
      {embedded ? !isFirstRun(status) && <WorkspaceHeader tools={tools} toolbar={toolbar} /> :
        <PreviewHeader {...tools} mode={mode} onMode={setMode} route={bridge.route} />}
      {sent && <div role="status" className="small flex items-center justify-between px-3">Feedback sent to this prototype<IconButton size="sm" label="Dismiss confirmation" icon="x" onClick={() => setSent(false)} /></div>}
      <CanvasPage>
        <div className="relative flex h-full min-w-0 flex-col">
          <NoticeToasts projectId={projectId} onOpenLogs={tools.onLogs} control={control} error={error} notice={notice} onDismissError={clearError} onDismissNotice={clearNotice} />
          <div className="min-h-0 min-w-0 flex-1">
            <Canvas {...tools} onSent={onSent} projectId={projectId} mode={mode} frame={frame} logKey={logKey} frameKey={pageKey} annotate={feedback} fullscreenStage={fullscreenStage} />
          </div>
        </div>
      </CanvasPage>
      <ExitPresence value={sheet === 'logs' || null}>{() => <LogsSheet key={logKey} projectId={projectId} services={status.services} browser={bridge.entries} count={bridge.errors} branch={status.target?.branch ?? null} onClose={() => setSheet(null)} />}</ExitPresence>
      <ExitPresence value={sheet === 'configure' || null}>{() => <ConfigureSheet projectId={projectId} status={status} onClose={() => setSheet(null)} />}</ExitPresence>
      <ExitPresence value={sheet === 'controls' || null}>{() => <MobileControlsSheet projectId={projectId} status={status} busy={busy} stopping={stopping} control={control} onReload={onReload} onLogs={tools.onLogs} onConfigure={tools.onConfigure} onClose={() => setSheet(null)} />}</ExitPresence>
    </>
  );
}

/** A workspace's preview controls, shown in its panel header: Annotate, Reload page (Re-run for a console) and `⋯`. */
function WorkspaceHeader({ tools, toolbar }: { readonly tools: Tools; readonly toolbar: HTMLElement | null | undefined }) {
  const { status, busy, stopping, control, onReload, errors } = tools;
  const url = openableUrl(status.url);
  const console = status.surface === 'console';
  const items: (MenuItem | 'separator')[] = [
    logsMenuItem(tools),
    // a console has no address, and its Re-run button already restarts it
    ...(console ? [] : [{ id: 'open', label: 'Open in new tab', icon: 'external-link' as const, disabled: url === null, onSelect: () => void (url && window.open(url, '_blank', 'noopener,noreferrer')) }]),
    'separator',
    ...(console ? [] : [{ id: 'restart', label: 'Restart preview', icon: 'rotate-ccw' as const, disabled: busy || status.config === null, onSelect: () => control({ action: 'restart' }) }]),
    { id: 'stop', label: 'Stop preview', icon: 'square', disabled: !isLive(status.state) || stopBlocked(status, busy, stopping), onSelect: () => control({ action: 'stop' }) },
  ];
  const actions = (
    <div className="flex items-center gap-1">
      {status.surface === 'web' && <AnnotateButton tools={tools} />}
      {console ? <RerunButton {...tools} variant="toolbar" /> : <IconButton variant="toolbar" icon="refresh-cw" label="Reload page" size="sm" disabled={status.state !== 'running'} onClick={onReload} />}
      <OverflowMenu errors={errors} items={items} />
    </div>
  );
  return toolbar ? createPortal(actions, toolbar) : <div className="flex justify-end px-3 py-1">{actions}</div>;
}

/** Transient control error and `?target=` notice, floated in the corner so the canvas never shifts. */
function NoticeToasts({ projectId, onOpenLogs, control, error, notice, onDismissError, onDismissNotice }: { readonly projectId: string; readonly onOpenLogs: Tools['onLogs']; readonly control: Tools['control']; readonly error: ReturnType<typeof usePreviewControl>['error']; readonly notice: string | null; readonly onDismissError: () => void; readonly onDismissNotice: () => void }) {
  if (error === null && notice === null) return null;
  return (
    <div className="pointer-events-none absolute top-3 right-3 left-3 z-20 flex flex-col items-end gap-2 md:left-auto md:w-80">
      {error && <OwnerSurface variant="toast" projectId={projectId} surface={error.surface}
        onOpenLogs={onOpenLogs} onRetry={() => control(error.input)} onDismiss={onDismissError} />}
      {notice !== null ? (
        <div role="status" className="small pointer-events-auto flex w-full items-start gap-2.5 rounded-lg border border-raised-edge bg-card/95 py-2 pr-1.5 pl-3 text-foreground shadow-glass backdrop-blur-md">
          <Icon name="circle-alert" size={16} className="mt-0.5 shrink-0 text-info" />
          <p className="m-0 min-w-0 flex-1 wrap-anywhere">{notice}</p>
          <IconButton icon="x" label="Dismiss notice" size="sm" className="-mt-0.5 size-6 shrink-0" onClick={onDismissNotice} />
        </div>
      ) : null}
    </div>
  );
}

interface CanvasProps extends Tools {
  readonly onSent: () => void;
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
  const { status, projectId, phone, busy, control, onConfigure } = props;
  if (isFirstRun(status)) return <FirstRun projectId={projectId} busy={busy} onConfigure={onConfigure} />;
  if (status.state === 'failed') return <Failed onOpenLogs={props.onLogs} projectId={projectId} status={status} busy={busy} onRestart={() => control({ action: 'restart' })} />;
  if (status.state === 'starting') return <Starting status={status} />;
  if (status.surface === 'console' && hasOutput(status)) {
    const context = { command: commandOf(status), target: status.target?.branch ?? null, exitCode: exitCodeOf(status) };
    return <ConsoleView onSent={props.onSent} key={props.logKey} projectId={projectId} phone={phone} canWrite={status.capabilities.stdin && status.state === 'running'} context={context} />;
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

/** Reading the preview (layout-stable shimmer matching the loaded bar and canvas), or why it could not be read and a retry. */
function Unready({ message, onRetry }: { readonly message: string | null; readonly onRetry: () => void }) {
  if (message !== null) {
    return (
      <>
        <PageHeader title="Preview" />
        <CanvasPage>
          <div className="grid h-full place-items-center">
            <OwnerSurface failure={message} onRetry={onRetry} />
          </div>
        </CanvasPage>
      </>
    );
  }
  return (
    <>
      <PageHeader
        title={
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <h1 className="title m-0 shrink-0 whitespace-nowrap">Preview</h1>
            <Skeleton className="size-2 rounded-full" />
            <Skeleton className="hidden h-[30px] w-72 rounded-full md:block" />
          </span>
        }
        actions={
          <span className="flex shrink-0 items-center gap-1.5" aria-hidden="true">
            <Skeleton className="hidden h-7 w-16 rounded-md md:block" />
            <Skeleton className="size-7 rounded-md" />
          </span>
        }
      />
      <CanvasPage>
        <div role="status" aria-label="Reading the preview" className="grid h-full place-items-center p-4">
          <div className="flex w-full flex-col gap-3 md:w-96">
            <Skeleton className="h-[22px] w-2/5" />
            <Skeleton className="h-24 w-full rounded-lg" />
            <Skeleton className="h-3.5 w-4/5" />
            <Skeleton className="h-3.5 w-3/5" />
          </div>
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

/** The word the status dot shows: a project with no saved preview is not "stopped", it is not set up. */
const wordOf = (status: Status): string => (isFirstRun(status) ? 'Not configured' : RUN_STATE[status.state].word);

const toneOf = (status: Status) => (isFirstRun(status) ? 'archived' : RUN_STATE[status.state].tone);

/** Inline Update mini-pill shown when the checkout moved on since this preview started. */
function UpdatePill({ busy, phone, onRestart }: { readonly busy: boolean; readonly phone?: boolean; readonly onRestart: () => void }) {
  return (
    <Button
      size="sm"
      variant="ghost"
      disabled={busy}
      aria-label={phone ? 'Source updated, restart' : undefined}
      title="Source updated — restart to load it"
      onClick={onRestart}
      className={cn(
        'gap-1 rounded-full bg-tile text-xs text-primary hover:bg-primary/20 hover:text-primary',
        !phone && 'touch-target h-[22px] px-2 pointer-coarse:h-[22px]',
      )}
    >
      <Icon name="rotate-cw" size={12} />
      Update
    </Button>
  );
}

/** Unified rounded pill: globe + host + live Dev Bridge route + inline Update mini-pill + Reload + Open in new tab. */
function AddressPill({ status, busy, route, control, onReload }: Pick<Tools, 'status' | 'busy' | 'control' | 'onReload'> & { readonly route: string | null }) {
  const url = openableUrl(status.url);
  const fullUrl = url === null ? undefined : route === null ? url : `${url.replace(/\/$/, '')}${route}`;
  const updated = status.sourceUpdated === true && status.state === 'running';
  return (
    <div role="group" aria-label="Page address" className="flex h-[30px] min-w-0 flex-1 items-center gap-2 rounded-full border border-field-edge bg-secondary pr-0.5 pl-3" style={{ maxWidth: 560 }}>
      <Icon name="globe" size={14} className="shrink-0 text-muted-foreground" />
      <span className="flex min-w-0 flex-1 overflow-hidden font-mono text-xs whitespace-nowrap" title={fullUrl}>
        {url === null ? (
          <span className="truncate text-muted-foreground">No address yet</span>
        ) : (
          <>
            <span className="shrink-0 text-foreground">{hostOf(url)}</span>
            {route === null ? null : <span className="min-w-0 truncate text-muted-foreground">{route}</span>}
          </>
        )}
      </span>
      {updated ? <UpdatePill busy={busy} onRestart={() => control({ action: 'restart' })} /> : null}
      <IconButton icon="refresh-cw" label="Reload page" size="sm" disabled={status.state !== 'running'} className="touch-target size-6 rounded-full pointer-coarse:size-6" onClick={onReload} />
      <OpenLink url={url} />
    </div>
  );
}

/** Unified rounded pill for console previews: terminal + command + pid + non-zero exit code. */
function CommandPill({ status }: Pick<Tools, 'status'>) {
  const cmd = commandOf(status);
  const pid = status.services[0]?.pid;
  const exit = status.services[0]?.exitCode ?? status.lastExitCode ?? null;
  const showExit = exit !== null && exit !== 0;
  return (
    <div role="group" aria-label="Command" className="flex h-[30px] min-w-0 flex-1 items-center gap-2 rounded-full border border-field-edge bg-secondary pr-3 pl-3" style={{ maxWidth: 560 }}>
      <Icon name="terminal" size={14} className="shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground" title={cmd}>{cmd}</span>
      {pid == null ? null : <span className="shrink-0 font-mono text-[11.5px] whitespace-nowrap text-muted-foreground tabular-nums">pid {pid}</span>}
      {showExit ? <span className="shrink-0 font-mono text-[11.5px] whitespace-nowrap text-destructive tabular-nums">exit {exit}</span> : null}
    </div>
  );
}

const annotateLabel = (name: string, savedPins: number): string => (savedPins === 0 ? name : `${name}, ${savedPins} saved ${savedPins === 1 ? 'pin' : 'pins'}`);

/** The Annotate pill of the desktop toolbars; narrow panels keep its icon only. */
function AnnotateButton({ tools }: { readonly tools: Tools }) {
  return (
    <Button
      variant="toolbar"
      size="sm"
      icon="pen-line"
      aria-label={annotateLabel('Annotate', tools.savedPins)}
      aria-pressed={tools.annotating}
      disabled={!tools.canAnnotate}
      title={tools.canAnnotate ? undefined : 'Annotate (preview not running)'}
      className={cn(tools.annotating && 'border-primary/30 bg-tile text-primary hover:bg-tile hover:text-primary')}
      onClick={tools.onAnnotate}
    >
      <span className="@max-[22rem]:sr-only">Annotate</span>
      {tools.savedPins > 0 && <Badge>{tools.savedPins}</Badge>}
    </Button>
  );
}

type HeaderProps = Tools & { readonly mode: ViewportMode; readonly onMode: (mode: ViewportMode) => void; readonly route: string | null };

/** The single top bar: 52px desktop (`PageHeader` consolidating target, address/command, Update, viewport, Annotate, run and `⋯`), 44px phone. */
function PreviewHeader(props: HeaderProps) {
  if (props.phone) return <PhoneHeader {...props} />;
  return <DesktopHeader {...props} />;
}

function DesktopLead({ route, ...tools }: Pick<HeaderProps, 'projectId' | 'status' | 'busy' | 'control' | 'onReload' | 'route'>) {
  const { status, busy, control } = tools;
  const firstRun = isFirstRun(status);
  const word = wordOf(status);
  return (
    <div className="flex min-w-0 flex-auto items-center gap-2">
      <h1 className="title m-0 shrink-0 whitespace-nowrap">Preview</h1>
      <StatusDot tone={toneOf(status)} label={word} />
      {firstRun ? <span className="small shrink-0 whitespace-nowrap text-muted-foreground">{word}</span> : null}
      {!firstRun && status.capabilities.worktrees ? <TargetPicker projectId={tools.projectId} status={status} busy={busy} control={control} /> : null}
      {firstRun ? null : status.surface === 'console' ? <CommandPill status={status} /> : <AddressPill status={status} busy={busy} route={route} control={control} onReload={tools.onReload} />}
    </div>
  );
}

function DesktopHeader({ mode, onMode, route, ...tools }: HeaderProps) {
  const web = !isFirstRun(tools.status) && tools.status.surface === 'web';
  const actions = (
    <ButtonGroup className="shrink-0 flex-nowrap gap-1.5">
      {web ? <ViewportSwitch value={mode} onValueChange={onMode} /> : null}
      {web ? <AnnotateButton tools={tools} /> : null}
      <RunToggle {...tools} />
      <MoreActions {...tools} />
    </ButtonGroup>
  );
  return <PageHeader title={<DesktopLead {...tools} route={route} />} actions={actions} />;
}

function PhoneLead({ status, busy, control }: Pick<Tools, 'status' | 'busy' | 'control'>) {
  const word = wordOf(status);
  const console = status.surface === 'console';
  const updated = status.sourceUpdated === true && status.state === 'running';
  const consoleName = console && status.config?.kind === 'console' ? status.config.name : null;
  return (
    <>
      <h1 className="title m-0 shrink-0 whitespace-nowrap">{console ? 'Console' : 'Preview'}</h1>
      <StatusDot tone={toneOf(status)} label={word} />
      {updated ? (
        <UpdatePill phone busy={busy} onRestart={() => control({ action: 'restart' })} />
      ) : consoleName === null ? null : (
        <Badge className="min-w-0 shrink" title={consoleName}><Icon name="terminal" size={12} /><span className="truncate">{consoleName}</span></Badge>
      )}
    </>
  );
}

function RerunButton({ status, busy, control, variant = 'ghost' }: Pick<Tools, 'status' | 'busy' | 'control'> & { variant?: 'ghost' | 'toolbar' }) {
  return <IconButton variant={variant} icon="rotate-ccw" label="Re-run" size="sm" disabled={busy || status.config === null} onClick={() => control({ action: 'restart' })} />;
}

function PhoneHeader(tools: Tools) {
  const { status, errors, onLogs, control, busy, onControls, canAnnotate, annotating, savedPins, onAnnotate } = tools;
  const console = status.surface === 'console';
  const showLogs = !console && !isFirstRun(status);
  return (
    <PageHeader
      title={<PhoneLead status={status} busy={busy} control={control} />}
      actions={
        <ButtonGroup className="flex-nowrap gap-0.5">
          {console ? <RerunButton {...tools} /> : null}
          {status.surface !== 'web' ? null : savedPins > 0 ? (
            <Button variant="ghost" size="sm" icon="message-square" aria-label={annotateLabel('Feedback', savedPins)} aria-pressed={false} disabled={!canAnnotate} onClick={onAnnotate}><Badge>{savedPins}</Badge></Button>
          ) : <IconButton icon="message-square" label="Feedback" size="sm" aria-pressed={annotating} disabled={!canAnnotate} title={canAnnotate ? 'Feedback' : 'Feedback (preview not running)'} className={cn(annotating && 'bg-tile text-primary')} onClick={onAnnotate} />}
          {showLogs ? <LogsButton phone errors={errors} onClick={onLogs} /> : null}
          <IconButton icon="ellipsis" label="Preview controls" size="sm" onClick={onControls} />
        </ButtonGroup>
      }
    />
  );
}

/** The Logs icon button, with a tabular count badge for console errors reported by the Dev Bridge. */
function LogsButton({ phone, errors, onClick }: { readonly phone: boolean; readonly errors: number; readonly onClick: () => void }) {
  const label = errors > 0 ? `Logs, ${errors} console ${errors === 1 ? 'error' : 'errors'}` : 'Logs';
  const count = errors > 0 ? <span aria-hidden="true" className={cn('pointer-events-none absolute inline-grid h-4 min-w-4 place-items-center rounded-full bg-destructive px-1 text-[10px] leading-none font-semibold text-destructive-foreground tabular-nums', phone ? '-top-0.5 -right-0.5' : '-top-1 -right-1')}>{errors}</span> : null;
  return (
    <Button variant="ghost" size="sm" aria-label={label} title="Logs" onClick={onClick} className="touch-target relative w-7 shrink-0 p-0 text-muted-foreground hover:text-foreground pointer-coarse:w-8">
      <Icon name="scroll-text" size={16} />
      {count}
    </Button>
  );
}

/** Icon button for Preview Browser in the compact fullscreen strip; nothing when unavailable. */
function FullscreenBrowserButton({ status, busy, control }: Pick<Tools, 'status' | 'busy' | 'control'>) {
  const state = browserStateOf(status);
  if (state === null) return null;
  if (state === 'launching') {
    return (
      <Button variant="ghost" size="sm" disabled aria-label="Opening…" title="Opening Preview Browser…" className="size-7 p-0">
        <Spinner size={14} />
      </Button>
    );
  }
  const open = state === 'open';
  const label = open ? 'Focus Preview Browser' : 'Open in Preview Browser';
  return <IconButton icon="app-window" label={label} size="sm" aria-pressed={open || undefined} disabled={busy || status.state !== 'running'} onClick={() => control({ action: 'openBrowser' })} />;
}

/** The matching single compact strip for a full-screen preview. */
function FullscreenBar({ mode, onMode, route, onExit, ...tools }: HeaderProps & { readonly onExit: () => void }) {
  return (
    <>
      <ViewportSwitch value={mode} onValueChange={onMode} />
      <AddressPill status={tools.status} busy={tools.busy} route={route} control={tools.control} onReload={tools.onReload} />
      <AnnotateButton tools={tools} />
      <LogsButton phone={false} errors={tools.errors} onClick={tools.onLogs} />
      <FullscreenBrowserButton status={tools.status} busy={tools.busy} control={tools.control} />
      <span className="min-w-0 flex-1" />
      <Button size="sm" icon="x" onClick={onExit}>Exit fullscreen</Button>
    </>
  );
}

/** A launch that hangs can still be stopped: Stop waits only for another stop. */
const stopBlocked = (status: Status, busy: boolean, stopping: boolean): boolean => stopping || (busy && status.state !== 'starting');

/** Start, Stop or (after a failure) Restart. */
function RunToggle({ status, busy, stopping, control }: Tools) {
  if (isLive(status.state)) return <Button variant="toolbar" size="sm" icon="square" disabled={stopBlocked(status, busy, stopping)} onClick={() => control({ action: 'stop' })}>Stop</Button>;
  if (status.state === 'failed') return <Button variant="toolbar" size="sm" icon="rotate-ccw" disabled={busy} onClick={() => control({ action: 'restart' })}>Restart</Button>;
  return <Button variant="primary" size="sm" icon="play" className="rounded-full" disabled={busy || status.config === null} title={status.config === null ? 'Configure Preview first' : undefined} onClick={() => control({ action: 'start' })}>Start</Button>;
}

type MenuItem = { readonly id: string; readonly label: string; readonly icon: IconName; readonly disabled?: boolean; readonly trailing?: ReactNode; readonly onSelect: () => void };

/** Logs, with the count of console errors the Dev Bridge reported. */
function logsMenuItem({ errors, onLogs }: Pick<Tools, 'errors' | 'onLogs'>): MenuItem {
  const count = errors > 0 ? <span className="text-xs font-semibold text-destructive tabular-nums">{errors} {errors === 1 ? 'error' : 'errors'}</span> : null;
  return { id: 'logs', label: 'Logs', icon: 'scroll-text', trailing: count, onSelect: onLogs };
}

/** The round `⋯` of a preview toolbar, with a red dot while its Logs hold console errors. */
function OverflowMenu({ errors, items }: { readonly errors: number; readonly items: (MenuItem | 'separator')[] }) {
  const label = errors > 0 ? `More preview actions, ${errors} console ${errors === 1 ? 'error' : 'errors'}` : 'More preview actions';
  return (
    <span className="relative inline-flex">
      <ActionMenu variant="toolbar" size="sm" label={label} items={items} />
      {errors > 0 ? <span aria-hidden="true" data-error-dot className="pointer-events-none absolute top-0 right-0 size-2 rounded-full bg-destructive" /> : null}
    </span>
  );
}

function browserMenuItem({ status, busy, control }: Pick<Tools, 'status' | 'busy' | 'control'>): MenuItem | null {
  const state = browserStateOf(status);
  if (state === null) return null;
  if (state === 'launching') return { id: 'browser', label: 'Opening…', icon: 'loader-circle', disabled: true, onSelect: () => undefined };
  return {
    id: 'browser',
    label: 'Preview Browser',
    icon: 'app-window',
    disabled: busy || status.state !== 'running',
    ...(state === 'open' ? { trailing: <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"><StatusDot tone="completed" />Open</span> } : {}),
    onSelect: () => control({ action: 'openBrowser' }),
  };
}

/** Logs, Fullscreen, Preview Browser, Keep running, Restart/Re-run, Clear, Rebuild, Close Preview Browser, and Configure. */
function MoreActions({ status, busy, control, errors, onLogs, canAnnotate, onFullscreen, onConfigure }: Tools) {
  const browser = browserMenuItem({ status, busy, control });
  const items: (MenuItem | 'separator')[] = [
    ...(isFirstRun(status) ? [] : [logsMenuItem({ errors, onLogs })]),
    ...(status.surface === 'web' ? [{ id: 'fullscreen', label: 'Fullscreen', icon: 'scan' as const, disabled: !canAnnotate, onSelect: onFullscreen }] : []),
    ...(browser === null ? [] : [browser]),
    { id: 'pin', label: 'Keep running', icon: 'pin', disabled: busy || status.config === null, ...(status.pinned ? { trailing: <Icon name="check" size={14} className="text-primary" /> } : {}), onSelect: () => control({ action: 'pin', pinned: !status.pinned }) },
    'separator',
    // a finished one-shot run can be run again, so Restart needs only a saved config
    { id: 'restart', label: status.surface === 'console' ? 'Re-run' : 'Restart preview', icon: 'rotate-ccw', disabled: busy || status.config === null, onSelect: () => control({ action: 'restart' }) },
    ...(status.surface === 'console' && !isFirstRun(status) ? [{ id: 'clear', label: 'Clear', icon: 'trash-2' as const, disabled: busy, onSelect: () => control({ action: 'clearLogs' }) }] : []),
    ...(status.adapter === 'web-compose' ? [{ id: 'rebuild', label: 'Rebuild', icon: 'wrench' as const, disabled: busy, trailing: <span className="text-xs text-muted-foreground">Compose</span>, onSelect: () => control({ action: 'rebuild' }) }] : []),
    ...(browserStateOf(status) === 'open' ? [{ id: 'closeBrowser', label: 'Close Preview Browser', icon: 'x' as const, disabled: busy, onSelect: () => control({ action: 'closeBrowser' }) }] : []),
    'separator',
    { id: 'configure', label: 'Configure', icon: 'sliders-horizontal', onSelect: onConfigure },
  ];
  return <OverflowMenu errors={errors} items={items} />;
}

/** The product in a new tab: a link while it has an address, else a disabled button. */
function OpenLink({ url }: { readonly url: string | null }) {
  return <IconButton icon="external-link" label="Open in new tab" size="sm" href={url ?? undefined} disabled={url === null} className="touch-target size-6 rounded-full pointer-coarse:size-6" />;
}
