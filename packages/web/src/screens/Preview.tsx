import type { PreviewTarget, RpcInput } from '@relay-v3/contract';
import { ExternalLink, Logs, Monitor, Play, RefreshCw, RotateCcw, RotateCw, Smartphone, Square, Tablet, type LucideIcon } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { PreviewDrawer, type BackupList } from '../components/PreviewDrawer';
import { FRAME_MODES, PreviewFrame, type FrameMode } from '../components/PreviewFrame';
import { useSlideOver } from '../layouts/slide-over';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Store } from '../transport/store';
import type { ViewValue } from '../transport/ws';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Switch } from '../ui/switch';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';

/** The chosen project's running product, full canvas; with no project chosen, it says to choose one. */
export function Preview({ projectId }: { readonly projectId: string | null }) {
  // Each try reads the preview afresh: a remount ends the failed subscription and opens a new one.
  const [attempt, setAttempt] = useState(0);
  if (projectId === null) {
    return (
      <div className="p-4 md:p-8">
        <Card>
          <CardHeader>
            <CardTitle>Preview</CardTitle>
            <CardDescription>Choose a project in the sidebar to preview its product.</CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }
  return <ProjectPreview key={`${projectId}#${attempt}`} projectId={projectId} onRetry={() => setAttempt((count) => count + 1)} />;
}

type Control = RpcInput<'preview.control'>;
/** The Select's value for the project's own checkout; a branch/worktree is keyed by its folder. */
const OWN_CHECKOUT = 'own-checkout';
const FRAME_ICONS: Record<FrameMode, LucideIcon> = { desktop: Monitor, tablet: Tablet, mobile: Smartphone };
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Control actions after which the page shown is a fresh one, so the frame loads it again. */
const RELOADS: ReadonlySet<Control['action']> = new Set(['refresh', 'restart']);

/** One control call in flight; several may overlap, so each is removed by its own entry when it settles. */
interface Pending {
  readonly action: Control['action'];
}

/**
 * The preview's control calls: what is in flight (calls may overlap), the last failure, and how many times the page
 * shown was renewed by a refresh or restart.
 */
function usePreviewControl(projectId: string) {
  const socket = useTransport();
  const [pending, setPending] = useState<readonly Pending[]>([]);
  const [reloads, setReloads] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const control = useCallback(
    (input: Control) => {
      const call: Pending = { action: input.action };
      setPending((now) => [...now, call]);
      setError(null);
      socket
        .call('preview.control', input, projectId)
        .then(() => RELOADS.has(input.action) && setReloads((count) => count + 1))
        .catch((failure: unknown) => setError(messageOf(failure)))
        .finally(() => setPending((now) => now.filter((each) => each !== call)));
    },
    [socket, projectId],
  );
  return { control, busy: pending.length > 0, stopping: pending.some((each) => each.action === 'stop'), reloads, error };
}

function ProjectPreview({ projectId, onRetry }: { readonly projectId: string; readonly onRetry: () => void }) {
  const slideOver = useSlideOver();
  const view = useView({ name: 'preview', projectId });
  const status = useLastReady(view);
  const [mode, setMode] = useState<FrameMode>('desktop');
  const { control, busy, stopping, reloads, error } = usePreviewControl(projectId);
  // Kept by the screen, not the slide-over, so a backup's id outlives closing it.
  const [backups] = useState<BackupList>(() => new Store<readonly string[]>([]));
  const drawerOpen = useRef(false);
  // The drawer follows this project's log: leaving the screen or the project closes it with the stream.
  useEffect(() => () => void (drawerOpen.current && slideOver.close()), [slideOver]);

  const openDrawer = () => {
    drawerOpen.current = true;
    slideOver.open({ title: 'Preview logs & backups', description: 'The live log and data backups of this preview.', body: <PreviewDrawer projectId={projectId} backups={backups} /> });
  };

  if (status === null) return view.status === 'error' ? <ReadFailed message={view.message} onRetry={onRetry} /> : <Loading />;
  const worktrees = worktreesOf(status.target, status.targets);
  const switchTarget = (value: string) => {
    const target = value === OWN_CHECKOUT ? null : (worktrees.find((each) => each.path === value) ?? null);
    control({ action: isLive(status.state) ? 'restart' : 'start', target });
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <div role="toolbar" aria-label="Preview" className="flex shrink-0 flex-wrap items-center gap-1 border-b px-2 py-1 xl:flex-nowrap">
        <TargetPicker target={status.target} own={status.targets[0]} worktrees={worktrees} disabled={busy} onChange={switchTarget} />
        <span className="hidden min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground lg:block" title={status.url ?? undefined}>
          {status.url ?? 'No address yet'}
        </span>
        <span className="flex-1 lg:hidden" />
        <IconAction label="Open in new tab" icon={ExternalLink} href={status.url} />
        <FrameToggle mode={mode} onChange={setMode} />
        <RunControls state={status.state} busy={busy} stopping={stopping} control={control} />
        <label className="flex items-center gap-1.5 px-1 text-sm whitespace-nowrap">
          <Switch aria-label="Keep running" checked={status.pinned} disabled={busy} onCheckedChange={(pinned) => control({ action: 'pin', pinned })} />
          <span className="hidden sm:inline">Keep running</span>
        </label>
        <Badge variant="outline" className="hidden font-mono sm:inline-flex" title="Preview adapter">
          {status.adapter}
        </Badge>
        <IconAction label="Logs & backups" icon={Logs} onClick={openDrawer} />
      </div>
      {error !== null && (
        <p role="alert" className="shrink-0 border-b bg-destructive/10 px-3 py-1.5 text-sm text-destructive">
          {error}
        </p>
      )}
      <PreviewFrame adapter={status.adapter} state={status.state} url={status.url} mode={mode} frameKey={`${status.target?.path ?? OWN_CHECKOUT}#${reloads}`} />
    </div>
  );
}

function Loading() {
  return (
    <div role="status" className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
      Reading the preview…
    </div>
  );
}

type RunState = ViewValue<'preview'>['state'];
/** A preview that is up or coming up: a new target restarts it, and it can be stopped. */
const isLive = (state: RunState): boolean => state === 'running' || state === 'starting';

interface RunControlsProps {
  readonly state: RunState;
  readonly busy: boolean;
  readonly stopping: boolean;
  readonly control: (input: Control) => void;
}

/** Start or Stop, Restart and Refresh. A launch that hangs can still be stopped: Stop waits only for another stop. */
function RunControls({ state, busy, stopping, control }: RunControlsProps) {
  const live = isLive(state);
  return (
    <>
      {live ? (
        <IconAction label="Stop" icon={Square} disabled={stopping || (busy && state !== 'starting')} onClick={() => control({ action: 'stop' })} />
      ) : (
        <IconAction label="Start" icon={Play} disabled={busy} onClick={() => control({ action: 'start' })} />
      )}
      <IconAction label="Restart" icon={RotateCcw} disabled={busy || !live} onClick={() => control({ action: 'restart' })} />
      <IconAction label="Refresh" icon={RefreshCw} disabled={busy || state !== 'running'} onClick={() => control({ action: 'refresh' })} />
    </>
  );
}

/** The preview could not be read before it was ever shown: why, and a way to read it again. */
function ReadFailed({ message, onRetry }: { readonly message: string; readonly onRetry: () => void }) {
  return (
    <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm text-destructive">
      <p>{message}</p>
      <Button size="sm" variant="outline" onClick={onRetry}>
        <RotateCw /> Try again
      </Button>
    </div>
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

interface TargetPickerProps {
  readonly target: PreviewTarget | null;
  /** The project's own checkout, named as it is checked out; absent outside git. */
  readonly own: PreviewTarget | undefined;
  readonly worktrees: readonly PreviewTarget[];
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}

/** Which branch/worktree the preview runs: picking one (re)starts the preview on it. */
function TargetPicker({ target, own, worktrees, disabled, onChange }: TargetPickerProps) {
  return (
    <Select value={target?.path ?? OWN_CHECKOUT} disabled={disabled} onValueChange={onChange}>
      <SelectTrigger size="sm" aria-label="Branch or worktree" className="max-w-48 min-w-0">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={OWN_CHECKOUT}>{own === undefined ? 'Project checkout' : targetLabel(own)}</SelectItem>
        {worktrees.map((each) => (
          <SelectItem key={each.path} value={each.path}>
            {targetLabel(each)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Desktop, Tablet or Mobile width; on a phone the canvas already is one, so the toggle is left out. */
function FrameToggle({ mode, onChange }: { readonly mode: FrameMode; readonly onChange: (mode: FrameMode) => void }) {
  return (
    <div role="group" aria-label="Frame" className="hidden items-center rounded-md border p-0.5 md:flex">
      {(Object.keys(FRAME_MODES) as FrameMode[]).map((each) => (
        <IconAction key={each} label={FRAME_MODES[each].label} icon={FRAME_ICONS[each]} pressed={mode === each} onClick={() => onChange(each)} />
      ))}
    </div>
  );
}

interface IconActionProps {
  readonly label: string;
  readonly icon: LucideIcon;
  readonly onClick?: () => void;
  /** A link instead of a button; null shows it disabled. */
  readonly href?: string | null;
  readonly disabled?: boolean;
  readonly pressed?: boolean;
}

/** One toolbar icon with its name as label and tooltip. */
function IconAction({ label, icon: Icon, onClick, href, disabled = false, pressed }: IconActionProps) {
  const variant = pressed === true ? 'secondary' : 'ghost';
  let control: ReactNode;
  if (href === undefined || href === null) {
    control = (
      <Button size="icon" variant={variant} className="size-8" aria-label={label} aria-pressed={pressed} disabled={disabled || href === null} onClick={onClick}>
        <Icon />
      </Button>
    );
  } else {
    control = (
      <Button asChild size="icon" variant={variant} className="size-8">
        <a href={href} target="_blank" rel="noreferrer" aria-label={label}>
          <Icon />
        </a>
      </Button>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger asChild>{control}</TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
