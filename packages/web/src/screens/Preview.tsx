import type { PreviewTarget, RpcInput } from '@relay-v3/contract';
import { useCallback, useState } from 'react';
import { PreviewDrawer, type BackupList } from '../components/PreviewDrawer';
import { CanvasNotice, FRAME_MODES, PreviewFrame, type FrameMode } from '../components/PreviewFrame';
import { Badge } from '../components/relay/Badge';
import { Button, ButtonGroup, IconButton } from '../components/relay/Button';
import { Icon, type IconName } from '../components/relay/Icon';
import { ActionMenu } from '../components/relay/Menu';
import { MobileFooter } from '../components/relay/Mobile';
import { SegmentedControl } from '../components/relay/SegmentedControl';
import { Select } from '../components/relay/Form';
import { PageHeader, Toolbar } from '../components/relay/Shell';
import { StatusBadge, type StatusTone } from '../components/relay/Status';
import { CanvasPage, Sheet } from '../components/relay/Templates';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Store } from '../transport/store';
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
const FRAME_ICONS: Record<FrameMode, IconName> = { desktop: 'monitor', tablet: 'tablet', mobile: 'smartphone' };
const FRAME_KEYS = Object.keys(FRAME_MODES) as FrameMode[];

/** Control actions after which the page shown is a fresh one, so the frame loads it again. */
const RELOADS: ReadonlySet<Control['action']> = new Set(['refresh', 'restart']);

/** How each run state reads in the header: one word in the tone every screen gives that state. */
const RUN_STATE: Readonly<Record<RunState, { readonly word: string; readonly tone: StatusTone }>> = {
  stopped: { word: 'Stopped', tone: 'planned' },
  starting: { word: 'Starting', tone: 'building' },
  running: { word: 'Running', tone: 'completed' },
  failed: { word: 'Failed', tone: 'failed' },
};

/** A preview that is up or coming up: a new target restarts it, and it can be stopped. */
const isLive = (state: RunState): boolean => state === 'running' || state === 'starting';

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
  const phone = useMediaQuery(BELOW_MD);
  const view = useView({ name: 'preview', projectId });
  const status = useLastReady(view);
  const [mode, setMode] = useState<FrameMode>('desktop');
  const { control, busy, stopping, reloads, error } = usePreviewControl(projectId);
  // Kept by the screen, not the sheet, so a backup's id outlives closing it.
  const [backups] = useState<BackupList>(() => new Store<readonly string[]>([]));
  // The sheet follows this project's log: it mounts only while open, and the screen is keyed on the project.
  const [logsOpen, setLogsOpen] = useState(false);

  if (status === null) return <Unready message={view.status === 'error' ? view.message : null} onRetry={onRetry} />;
  const tools: Tools = { status, phone, busy, control };
  const logs = () => setLogsOpen(true);
  return (
    <>
      <PreviewHeader {...tools} stopping={stopping} onLogs={logs} />
      <CanvasPage toolbar={phone ? <PhoneStrip {...tools} /> : <PreviewToolbar {...tools} mode={mode} onMode={setMode} onLogs={logs} />}>
        <PreviewFrame adapter={status.adapter} state={status.state} url={status.url} mode={mode} frameKey={`${status.target?.path ?? OWN_CHECKOUT}#${reloads}`} error={error} />
      </CanvasPage>
      {phone && <MobileFooter><TargetPicker {...tools} /><RunToggle {...tools} stopping={stopping} /></MobileFooter>}
      <Sheet open={logsOpen} onOpenChange={setLogsOpen} kind="inspector" title="Preview logs & backups">
        <PreviewDrawer projectId={projectId} backups={backups} />
      </Sheet>
    </>
  );
}

/** What the header, toolbar and footer share: the preview's status, how it lays out and how it is controlled. */
interface Tools {
  readonly status: Status;
  readonly phone: boolean;
  readonly busy: boolean;
  readonly control: (input: Control) => void;
}

/** The top bar's part: run state, address and adapter with Start/Stop and the rest on a desktop; Logs and the rest on a phone. */
function PreviewHeader({ status, phone, busy, stopping, control, onLogs }: Tools & { readonly stopping: boolean; readonly onLogs: () => void }) {
  const more = <MoreActions status={status} busy={busy} size={phone ? 'touch' : 'md'} control={control} />;
  if (phone) return <PageHeader title="Preview" actions={<ButtonGroup className="gap-1"><IconButton icon="scroll-text" label="Logs & backups" size="touch" onClick={onLogs} />{more}</ButtonGroup>} />;
  return <PageHeader title="Preview" meta={<RunSummary status={status} />} actions={<ButtonGroup><RunToggle status={status} phone={false} busy={busy} stopping={stopping} control={control} />{more}</ButtonGroup>} />;
}

/** The desktop's canvas tools in the 44px toolbar: surface, viewport, reload, open, logs. */
function PreviewToolbar({ mode, onMode, onLogs, ...tools }: Tools & { readonly mode: FrameMode; readonly onMode: (mode: FrameMode) => void; readonly onLogs: () => void }) {
  return (
    <Toolbar result={<Button variant="ghost" size="sm" icon="scroll-text" onClick={onLogs}>Logs</Button>}>
      <TargetPicker {...tools} />
      <SegmentedControl
        size="sm"
        aria-label="Frame"
        value={mode}
        items={FRAME_KEYS.map((each) => ({ value: each, label: <><Icon name={FRAME_ICONS[each]} size={14} /><span className="sr-only">{FRAME_MODES[each].label}</span></> }))}
        onValueChange={(next) => {
          const chosen = FRAME_KEYS.find((each) => each === next);
          if (chosen !== undefined) onMode(chosen);
        }}
      />
      <ReloadButton {...tools} />
      <OpenLink url={tools.status.url} touch={false} />
    </Toolbar>
  );
}

/** The phone's one row under the top bar: run state and address, reload and open. */
function PhoneStrip(tools: Tools) {
  return (
    <Toolbar result={<ButtonGroup className="gap-1"><ReloadButton {...tools} /><OpenLink url={tools.status.url} touch /></ButtonGroup>}>
      <RunSummary status={tools.status} compact />
    </Toolbar>
  );
}

function ReloadButton({ status, phone, busy, control }: Tools) {
  return <IconButton icon="refresh-cw" label="Reload" size={phone ? 'touch' : 'sm'} disabled={busy || status.state !== 'running'} onClick={() => control({ action: 'refresh' })} />;
}

/** Reading the preview, or why it could not be read and a way to read it again. */
function Unready({ message, onRetry }: { readonly message: string | null; readonly onRetry: () => void }) {
  return (
    <>
      <PageHeader title="Preview" />
      <CanvasPage>
        {message === null ? (
          <CanvasNotice role="status" icon="monitor-play" title="Reading the preview…" description="The product shows here once it has been read." />
        ) : (
          <CanvasNotice role="alert" icon="triangle-alert" title="The preview could not be read" description={message} action={<Button icon="rotate-cw" onClick={onRetry}>Try again</Button>} />
        )}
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

/** Run state, address and (on a desktop) the adapter: the header's passive status, or the phone's strip under the top bar. */
function RunSummary({ status, compact = false }: { readonly status: Status; readonly compact?: boolean }) {
  const { word, tone } = RUN_STATE[status.state];
  return (
    <>
      <StatusBadge tone={tone}>{word}</StatusBadge>
      <span className="caption truncate" title={status.url ?? undefined}>{status.url === null ? 'No address yet' : hostOf(status.url)}</span>
      {compact ? null : <Badge variant="outline" title="Preview adapter">{status.adapter}</Badge>}
    </>
  );
}

/** Start or Stop. A launch that hangs can still be stopped: Stop waits only for another stop. */
function RunToggle({ status, phone, busy, stopping, control }: Tools & { readonly stopping: boolean }) {
  const size = phone ? 'touch' : 'md';
  return isLive(status.state) ? (
    <Button size={size} icon="square" disabled={stopping || (busy && status.state !== 'starting')} onClick={() => control({ action: 'stop' })}>Stop</Button>
  ) : (
    <Button variant="primary" size={size} icon="play" disabled={busy} onClick={() => control({ action: 'start' })}>Start</Button>
  );
}

interface MoreActionsProps {
  readonly status: Status;
  readonly busy: boolean;
  readonly size: 'md' | 'touch';
  readonly control: (input: Control) => void;
}

/** Restart, and whether the preview is kept running while nobody looks at it. */
function MoreActions({ status, busy, size, control }: MoreActionsProps) {
  return (
    <ActionMenu
      label="More preview actions"
      size={size}
      items={[
        { id: 'restart', label: 'Restart', icon: 'rotate-ccw', disabled: busy || !isLive(status.state), onSelect: () => control({ action: 'restart' }) },
        { id: 'pin', label: 'Keep running', icon: 'play', disabled: busy, ...(status.pinned ? { trailing: <Icon name="check" size={14} className="text-primary" /> } : {}), onSelect: () => control({ action: 'pin', pinned: !status.pinned }) },
      ]}
    />
  );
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
function TargetPicker({ status, phone, busy, control }: Tools) {
  const own = status.targets[0];
  const worktrees = worktreesOf(status.target, status.targets);
  const onChange = (value: string) => {
    const target = value === OWN_CHECKOUT ? null : (worktrees.find((each) => each.path === value) ?? null);
    control({ action: isLive(status.state) ? 'restart' : 'start', target });
  };
  return (
    <Select
      aria-label="Branch or worktree"
      size={phone ? 'touch' : 'sm'}
      disabled={busy}
      {...(phone ? {} : { className: 'w-48' })}
      value={status.target?.path ?? OWN_CHECKOUT}
      onValueChange={onChange}
      options={[{ value: OWN_CHECKOUT, label: own === undefined ? 'Project checkout' : targetLabel(own) }, ...worktrees.map((each) => ({ value: each.path, label: targetLabel(each) }))]}
    />
  );
}
