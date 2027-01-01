import type { ReactNode } from 'react';
import { Badge } from '../relay/Badge';
import { Button } from '../relay/Button';
import { Switch } from '../relay/Form';
import { Icon } from '../relay/Icon';
import { StatusDot } from '../relay/Status';
import { Sheet } from '../relay/Templates';
import { browserStateOf, isFirstRun, isLive, openableUrl, RUN_STATE, type Control, type Status } from './preview-state';
import { TargetPicker } from './TargetPicker';

interface MobileControlsSheetProps {
  readonly projectId: string;
  readonly status: Status;
  readonly busy: boolean;
  readonly stopping: boolean;
  readonly control: (input: Control) => void;
  readonly onReload: () => void;
  readonly onLogs: () => void;
  readonly onConfigure: () => void;
  readonly onClose: () => void;
}

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col">
      <span className="relay-overline mb-0.5 text-muted-foreground">{title}</span>
      {children}
    </section>
  );
}

const Row = ({ children }: { readonly children: ReactNode }) => (
  <div className="touch-row flex min-h-10 min-w-0 items-center gap-2.5 border-b border-hairline text-[13.5px] last:border-b-0">{children}</div>
);

/** Top highlight row offering an immediate restart when the checkout moved on since this preview started. */
function SourceUpdatedRow({ status, busy, control }: Pick<MobileControlsSheetProps, 'status' | 'busy' | 'control'>) {
  if (status.sourceUpdated !== true || status.state !== 'running') return null;
  return (
    <div role="status" className="flex items-center gap-2.5 rounded-lg bg-tile py-2.5 pr-2.5 pl-3">
      <Icon name="rotate-cw" size={16} className="shrink-0 text-primary" />
      <div className="flex min-w-0 flex-1 flex-col">
        <b className="text-[13px] leading-[18px] font-semibold">Source updated</b>
        <span className="caption text-muted-foreground">The checkout moved on since this started</span>
      </div>
      <Button variant="primary" size="sm" disabled={busy} onClick={() => control({ action: 'restart' })}>Restart</Button>
    </div>
  );
}

/** What a console runs: its commandline, and the pid while it runs. */
function CommandRow({ status }: { readonly status: Status }) {
  const config = status.config?.kind === 'console' ? status.config : null;
  const pid = status.services[0]?.pid;
  return (
    <Row>
      <Icon name="terminal" size={16} className="text-muted-foreground" />
      <span className="code min-w-0 flex-1 truncate">{config === null ? '' : [config.command, ...(config.args ?? [])].join(' ')}</span>
      {pid == null ? null : <span className="caption text-muted-foreground tabular-nums">pid {pid}</span>}
    </Row>
  );
}

function UrlRow({ url }: { readonly url: string | null }) {
  return (
    <Row>
      <Icon name="globe" size={16} className="text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]">{url === null ? 'No address yet' : url.replace(/^https?:\/\//, '')}</span>
      {url === null ? null : <Button size="sm" icon="external-link" onClick={() => window.open(url, '_blank', 'noopener,noreferrer')} aria-label="Open preview in new tab">Open</Button>}
    </Row>
  );
}

function ServiceRows({ services }: { readonly services: Status['services'] }) {
  return (
    <>
      {services.map((service) => (
        <Row key={service.name}>
          <StatusDot tone={RUN_STATE[service.state].tone} />
          <b className="text-[13px] font-semibold">{service.name}</b>
          <span className="caption flex-1 text-muted-foreground">{service.state === 'failed' && service.exitCode != null ? `Exited · code ${service.exitCode}` : RUN_STATE[service.state].word}</span>
        </Row>
      ))}
    </>
  );
}

/** The run toggle: Stop while it is up, else Start (Restart's action after a failure). */
function RunToggle({ status, busy, stopping, control }: Pick<MobileControlsSheetProps, 'status' | 'busy' | 'stopping' | 'control'>) {
  if (isLive(status.state)) return <Button block size="md" icon="square" disabled={stopping || (busy && status.state !== 'starting')} onClick={() => control({ action: 'stop' })}>Stop</Button>;
  return (
    <Button block size="md" icon="play" disabled={busy || status.config === null} title={status.config === null ? 'Configure Preview first' : undefined} onClick={() => control({ action: status.state === 'failed' ? 'restart' : 'start' })}>
      Start
    </Button>
  );
}

/** What runs: the address and services of a web preview, the commandline of a console. */
function Facts({ status }: { readonly status: Status }) {
  if (status.surface === 'console') return <Section title="Command"><CommandRow status={status} /></Section>;
  return (
    <Section title="Page">
      <UrlRow url={openableUrl(status.url)} />
      <ServiceRows services={status.services} />
    </Section>
  );
}

/** Opens or closes the host's Preview Browser; nothing where the host has none. */
function BrowserAction({ status, busy, control }: Pick<MobileControlsSheetProps, 'status' | 'busy' | 'control'>) {
  const state = browserStateOf(status);
  if (state === null) return null;
  if (state === 'launching') return <Button size="md" loading>Opening…</Button>;
  if (state === 'open') return <Button size="md" icon="x" disabled={busy} onClick={() => control({ action: 'closeBrowser' })}>Close browser</Button>;
  return <Button size="md" icon="app-window" disabled={busy || status.state !== 'running'} onClick={() => control({ action: 'openBrowser' })}>Browser</Button>;
}

function Actions({ status, busy, control, onReload, onLogs, onClose }: Pick<MobileControlsSheetProps, 'status' | 'busy' | 'control' | 'onReload' | 'onLogs' | 'onClose'>) {
  const rerunnable = busy || status.config === null;
  return (
    <div className="grid grid-cols-2 gap-2">
      {status.surface === 'console' ? (
        <>
          <Button size="md" icon="rotate-ccw" disabled={rerunnable} onClick={() => control({ action: 'restart' })}>Re-run</Button>
          <Button size="md" icon="trash-2" disabled={busy} onClick={() => control({ action: 'clearLogs' })}>Clear</Button>
        </>
      ) : (
        <>
          <Button size="md" icon="refresh-cw" disabled={status.state !== 'running'} onClick={() => { onReload(); onClose(); }}>Reload page</Button>
          <Button size="md" icon="rotate-ccw" disabled={rerunnable} onClick={() => control({ action: 'restart' })}>Restart preview</Button>
        </>
      )}
      <Button size="md" icon="scroll-text" onClick={onLogs}>Logs</Button>
      <BrowserAction status={status} busy={busy} control={control} />
      {status.adapter === 'web-compose' ? <Button size="md" icon="wrench" disabled={busy} onClick={() => control({ action: 'rebuild' })}>Rebuild</Button> : null}
    </div>
  );
}

function KeepRunning({ status, busy, control }: Pick<MobileControlsSheetProps, 'status' | 'busy' | 'control'>) {
  return (
    <div className="flex items-start gap-3">
      <Switch touch checked={status.pinned} disabled={busy || status.config === null} onCheckedChange={(pinned) => control({ action: 'pin', pinned })} aria-label="Keep running" />
      <div className="flex min-w-0 flex-col">
        <span className="label">Keep running</span>
        <span className="small text-muted-foreground">Don’t stop the preview when you leave this screen or the project goes idle.</span>
      </div>
    </div>
  );
}

const captionOf = (status: Status): string => (isFirstRun(status) ? 'Not configured' : `${status.config?.kind === 'console' ? status.config.name : status.adapter} · ${RUN_STATE[status.state].word}`);

/** The phone's one controls sheet (the top bar's `···`): Source updated, branch, hairline page/service rows, actions, Keep running, Stop/Start and Configure. */
export function MobileControlsSheet(props: MobileControlsSheetProps) {
  const { projectId, status, busy, control, onConfigure, onClose } = props;
  const first = isFirstRun(status);
  return (
    <Sheet
      open
      onOpenChange={(open) => !open && onClose()}
      kind="picker"
      side="bottom"
      title="Preview controls"
      badges={<Badge variant="outline">{captionOf(status)}</Badge>}
      footer={
        <>
          <RunToggle {...props} />
          <Button block variant="primary" size="md" icon="sliders-horizontal" onClick={onConfigure}>Configure</Button>
        </>
      }
    >
      <div className="flex flex-col gap-3.5 px-4 pb-4">
        <SourceUpdatedRow status={status} busy={busy} control={control} />
        {status.capabilities.worktrees && !first ? <Section title="Branch / worktree"><TargetPicker projectId={projectId} status={status} busy={busy} control={control} block /></Section> : null}
        {first ? <p className="small text-muted-foreground">No services yet. Configure how Relay runs this project to enable Start, Reload and Feedback.</p> : <><Facts status={status} /><Actions {...props} /><KeepRunning {...props} /></>}
      </div>
    </Sheet>
  );
}
