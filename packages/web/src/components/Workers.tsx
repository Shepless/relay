import { compareSemver, missingInstallableTools, parseSemver, platformLabel, readinessLabel, toolLabel, WORKER_BASE_PROVISION_TOOLS, WORKER_RUNNABLE_AI_TOOLS, type RpcInput, type RpcOutput, type WorkerProvisionableTool } from '@relay-v3/contract';
import { useCallback, useEffect, useState } from 'react';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { cn } from '../ui/cn';
import { ConfirmModal } from '../ui/modal';
import { PairWorker } from './PairWorker';
import { WorkerLogs } from './WorkerLogs';
import { Button, ButtonGroup } from './relay/Button';
import { Input } from './relay/Form';
import { Chip, Skeleton } from './relay/Extras';
import { Icon } from './relay/Icon';
import { EmptyState, FlatGroup } from './relay/Panel';
import { StatusIcon, type StatusTone } from './relay/Status';
import { LocalAiTools, WorkerAiTools } from './WorkerSignIn';
import { duration } from './SliceStepTrack';
import { formatBytes } from './files-grouping';
import { ago } from './work-index';

type State = RpcOutput<'global.workers'>;
type Worker = State['workers'][number];
type Change = Extract<RpcInput<'global.workers'>, { op: 'approveJoin' | 'denyJoin' | 'revoke' | 'setPaused' | 'setLabels' }>;

/** How long after one reading the next is asked for, while the panel is shown: load and status change on their own. */
const POLL_MS = 5000;
/** The same while an SSH setup runs, so its steps keep up. */
const SETUP_POLL_MS = 1000;
const STATUS: Readonly<Record<Worker['status'], { readonly tone: StatusTone; readonly label: string }>> = {
  online: { tone: 'completed', label: 'Online' },
  offline: { tone: 'planned', label: 'Offline' },
  revoked: { tone: 'archived', label: 'Revoked' },
};

/** The workers as the server has them, re-read while shown; a change's answer replaces them at once. */
function useWorkers() {
  const socket = useTransport();
  const [state, setState] = useState<State | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const refresh = useCallback(
    () => socket.call('global.workers', { op: 'list' }).then(
      (next) => { setState(next); setLoadError(null); },
      (error: unknown) => setLoadError(messageOf(error)),
    ),
    [socket],
  );
  const settingUp = state?.setups.some((setup) => setup.status === 'running') === true;
  useEffect(() => void refresh(), [refresh]);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = (): void => {
      timer = setTimeout(() => void refresh().finally(() => { if (live) wait(); }), settingUp ? SETUP_POLL_MS : POLL_MS);
    };
    wait();
    return () => { live = false; clearTimeout(timer); };
  }, [refresh, settingUp]);
  const change = useCallback(
    (input: Change) => {
      setFailure(null);
      void socket.call('global.workers', input).then(setState, (error: unknown) => setFailure(`Not saved: ${messageOf(error)}`));
    },
    [socket],
  );
  return { state, loadError, failure, change, refresh, show: setState };
}

/** This computer and the remote worker machines: approve who asks to join, add, watch and revoke. */
export function Workers() {
  const { state, loadError, failure, change, refresh, show } = useWorkers();
  /** Counts openings, so each starts with an empty form and no old code. */
  const [pairing, setPairing] = useState({ open: false, round: 0 });
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {failure !== null && <p role="alert" className="small text-destructive max-md:px-4">{failure}</p>}
      {state !== null && loadError !== null && <p role="alert" className="small text-destructive max-md:px-4">Could not refresh: {loadError}</p>}
      {state !== null && state.requests.length > 0 && <JoinRequests requests={state.requests} onChange={change} />}
      <FlatGroup
        label="Worker machines"
        count={state?.workers.length}
        actions={<Button size="sm" icon="plus" disabled={state === null} onClick={() => setPairing(({ round }) => ({ open: true, round: round + 1 }))}>Add worker</Button>}
      >
        <WorkerList state={state} loadError={loadError} onRetry={() => void refresh()} onChange={change} onState={show} />
      </FlatGroup>
      <PairWorker key={pairing.round} open={pairing.open} onClose={() => setPairing((current) => ({ ...current, open: false }))} state={state} onState={show} />
    </div>
  );
}

/** Machines waiting for the owner; the check code is compared with the one the machine shows. */
function JoinRequests({ requests, onChange }: { readonly requests: State['requests']; readonly onChange: (change: Change) => void }) {
  return (
    <FlatGroup label="Waiting to join" count={requests.length}>
      <ul aria-label="Waiting to join" className="mt-2 flex min-w-0 flex-col gap-2 max-md:px-4">
        {requests.map((request) => (
          <li key={request.requestId} className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg border border-warning/35 bg-card px-3.5 py-2.5">
            <div className="flex min-w-0 flex-1 basis-40 flex-col">
              <span className="label truncate">{request.name}</span>
              <span className="small text-muted-foreground">Check code <code className="tabular-nums">{request.checkCode}</code></span>
            </div>
            <ButtonGroup>
              <Button size="sm" variant="primary" onClick={() => onChange({ op: 'approveJoin', requestId: request.requestId })}>Approve</Button>
              <Button size="sm" variant="ghost" onClick={() => onChange({ op: 'denyJoin', requestId: request.requestId })}>Deny</Button>
            </ButtonGroup>
          </li>
        ))}
      </ul>
    </FlatGroup>
  );
}

function WorkerList({ state, loadError, onRetry, onChange, onState }: {
  readonly state: State | null; readonly loadError: string | null;
  readonly onRetry: () => void; readonly onChange: (change: Change) => void; readonly onState: (state: State) => void;
}) {
  if (state === null) {
    if (loadError === null) return <div aria-busy="true" className="mt-2 max-md:px-4"><Skeleton className="h-24 w-full rounded-lg" /></div>;
    return <EmptyState tone="error" size="panel" icon="circle-alert" title="Couldn't read workers" description={loadError} action={<Button size="sm" icon="refresh-cw" onClick={onRetry}>Retry</Button>} />;
  }
  if (state.workers.length === 0 && !state.localHost) return <EmptyState size="panel" icon="server" description="No worker machines yet. Add a Linux or macOS machine to run builds and checks on it." />;
  return (
    <ul aria-label="Workers" className="mt-2 flex min-w-0 flex-col gap-2 max-md:px-4">
      {state.localHost && <LocalCard host={state.localHost} onChange={onChange} onState={onState} />}
      {state.workers.map((worker) => <WorkerCard key={worker.id} worker={worker} serverVersion={state.serverVersion} availableVersions={state.availableVersions} onChange={onChange} onState={onState} />)}
    </ul>
  );
}

const gb = (memoryMb: number): string => (memoryMb / 1024).toFixed(1);

const jobsOf = (slots: number): string => (slots === 1 ? 'job' : 'jobs');

/**
 * Online is only useful for agent work once at least one tool Relay can run there is signed in. With none signed in,
 * the machine still reads as settled when every runnable tool it reports is one the owner chose to leave signed out
 * (a machine reporting none still needs one).
 */
const signedInToRunnableTool = ({ tools }: NonNullable<Worker['capabilities']>, ignoredTools: readonly string[] = []): boolean => {
  const runnable = tools.filter((tool) => (WORKER_RUNNABLE_AI_TOOLS as readonly string[]).includes(tool.name));
  return runnable.some((tool) => tool.signedIn === true) || (runnable.length > 0 && runnable.every((tool) => ignoredTools.includes(tool.name)));
};

/** A paused machine reads as parked whatever its connection; one still draining also says how much is left. */
function statusOf({ status, paused, running, slots, provisioning, capabilities, ignoredTools }: Worker): { readonly tone: StatusTone; readonly label: string } {
  if (!paused && status === 'online' && provisioning === true) return { tone: 'building', label: 'Setting up' };
  if (!paused && status === 'online' && capabilities !== null && !signedInToRunnableTool(capabilities, ignoredTools)) return { tone: 'needs_user', label: 'Needs sign-in' };
  if (!paused || status === 'revoked') return STATUS[status];
  const draining = status === 'online' && running > 0;
  return { tone: 'held', label: draining ? `Paused · Running ${running} of ${slots} ${jobsOf(slots)}` : 'Paused' };
}

/** The facts beside the name: what it is doing now (else when it was last seen), its live load and its hardware. */
function headlineOf({ status, paused, lastSeenAt, running, slots, telemetry, capabilities }: Worker): string[] {
  const seen = lastSeenAt === null ? 'Never connected' : `Last seen ${ago(lastSeenAt)}`;
  const online = status === 'online';
  const facts: string[] = [];
  if (online && !paused) facts.push(`${running} / ${slots} ${jobsOf(slots)}`);
  else if (status === 'offline') facts.push(...(paused ? ['Offline', seen] : [seen]));
  if (online) facts.push(...loadFacts(telemetry));
  if (status !== 'revoked') facts.push(...hardwareFacts(capabilities));
  return facts;
}

function loadFacts(telemetry: Worker['telemetry']): string[] {
  return telemetry ? [`CPU ${Math.round(telemetry.cpuPercent)}%`, `RAM ${gb(telemetry.memUsedMb)} / ${gb(telemetry.memTotalMb)} GB`] : [];
}

function hardwareFacts(capabilities: Worker['capabilities']): string[] {
  if (!capabilities) return [];
  const facts = [platformLabel(capabilities.os, capabilities.arch), `${capabilities.cpuCores} cores`, `${Math.round(capabilities.memoryMb / 1024)} GB`];
  if (capabilities.version) facts.push(capabilities.version.startsWith('v') ? capabilities.version : `v${capabilities.version}`);
  return facts;
}

/** The card's one-line summary; it opens the details unless there are none (a revoked machine). */
function Headline({ name, tag, icon, status, facts, expanded, onToggle }: {
  readonly name: string; readonly tag?: string; readonly icon: 'monitor' | 'server'; readonly status: { readonly tone: StatusTone; readonly label: string } | null;
  readonly facts: readonly string[]; readonly expanded: boolean; readonly onToggle: (() => void) | null;
}) {
  const content = (
    <>
      {onToggle !== null && <Icon name="chevron-down" size={14} className={cn('text-muted-foreground transition-transform duration-150', !expanded && '-rotate-90')} />}
      <Icon name={icon} size={14} className="text-muted-foreground" />
      <span className="label min-w-0 truncate">{name}</span>
      {tag !== undefined && <Chip>{tag}</Chip>}
      {status && (
        <span className="small inline-flex items-center gap-1.5 whitespace-nowrap text-muted-foreground">
          <StatusIcon tone={status.tone} size={14} />
          {status.label}
        </span>
      )}
      {facts.map((fact) => <span key={fact} className="small whitespace-nowrap tabular-nums text-muted-foreground">{fact}</span>)}
    </>
  );
  const layout = 'flex min-h-11 w-full min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 px-3.5 py-2';
  if (onToggle === null) return <div className={layout}>{content}</div>;
  return (
    <button type="button" aria-expanded={expanded} onClick={onToggle} className={cn(layout, 'cursor-pointer rounded-lg text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary')}>
      {content}
    </button>
  );
}

/** An online worker behind the server can be updated by hand; one reporting no version runs a build the server refuses to update. */
function canUpdate(worker: Worker, serverVersion: string): boolean {
  const version = worker.status === 'online' ? worker.capabilities?.version : undefined;
  if (!version) return false;
  const running = parseSemver(version);
  const latest = parseSemver(serverVersion);
  return running !== null && latest !== null && compareSemver(running, latest) < 0;
}

/** The base tools a machine lacks: what "Install all missing" asks for, by name, so nothing ready is upgraded. */
const missingBaseTools = (found: Worker['capabilities']): readonly WorkerProvisionableTool[] => (found ? missingInstallableTools(found, WORKER_BASE_PROVISION_TOOLS) : []);

function canProvision({ status, capabilities }: Worker): boolean {
  return status === 'online' && capabilities?.provision === true && missingBaseTools(capabilities).length > 0;
}

/** Has the worker install everything it is missing, keeping why any of it failed. */
function useProvision(input: RpcInput<'global.workers'>, provisioning: boolean | undefined, onState: (state: State) => void) {
  const socket = useTransport();
  const [asking, setAsking] = useState(false);
  const [errors, setErrors] = useState<readonly string[]>([]);
  const run = (): void => {
    setAsking(true);
    setErrors([]);
    const failed = (reason: string) => setErrors([`Could not install tools: ${reason}`]);
    void socket.call('global.workers', input)
      .then((state) => {
        onState(state);
        const result = state.provisionResult;
        if (!result) return;
        const reasons = result.results
          .filter((each) => each.status === 'failed')
          .map((each) => `Could not install ${toolLabel(each.tool)}: ${each.error ?? 'the worker gave no reason'}`);
        if (reasons.length > 0) setErrors(reasons);
        else if (!result.ok) failed('the worker gave no reason');
      }, (failure: unknown) => failed(messageOf(failure)))
      .finally(() => setAsking(false));
  };
  return { busy: asking || provisioning === true, errors, run };
}

/** One click for everything missing, with its progress and whatever could not be installed. */
function InstallMissing({ offered, provision }: { readonly offered: boolean; readonly provision: ReturnType<typeof useProvision> }) {
  const { busy, errors, run } = provision;
  return (
    <>
      {(offered || busy) && (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {offered && <Button size="sm" icon="download" loading={busy} onClick={run}>Install all missing</Button>}
          {busy && <span role="status" className="small text-muted-foreground">Installing tools…</span>}
        </div>
      )}
      {errors.length > 0 && (
        <div role="alert" className="flex min-w-0 flex-col gap-1">
          {errors.map((error) => <p key={error} className="small wrap-anywhere text-destructive">{error}</p>)}
        </div>
      )}
    </>
  );
}

/** The Update button of a worker behind the server, with why an update failed. */
function WorkerUpdate({ worker, serverVersion, onState }: { readonly worker: Worker; readonly serverVersion: string; readonly onState: (state: State) => void }) {
  const socket = useTransport();
  const [updating, setUpdating] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const update = () => {
    setUpdating(true);
    setUpdateError(null);
    void socket.call('global.workers', { op: 'update', workerId: worker.id })
      .then((state) => {
        onState(state);
        if (state.updateResult?.ok === false) setUpdateError(`Update failed: ${state.updateResult.error ?? 'the worker gave no reason'}`);
      }, (error: unknown) => setUpdateError(`Update failed: ${messageOf(error)}`))
      .finally(() => setUpdating(false));
  };
  const updatable = canUpdate(worker, serverVersion);
  if (!updatable && updateError === null) return null;
  return (
    <div className="flex min-w-0 flex-col gap-2 px-3.5 pb-2">
      {updatable && <div><Button size="sm" icon="download" loading={updating} onClick={update}>Update</Button></div>}
      {updateError !== null && <p role="alert" className="small wrap-anywhere text-destructive">{updateError}</p>}
    </div>
  );
}

function WorkerCard({ worker, serverVersion, availableVersions, onChange, onState }: {
  readonly worker: Worker; readonly serverVersion: string; readonly availableVersions: State['availableVersions']; readonly onChange: (change: Change) => void; readonly onState: (state: State) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const socket = useTransport();
  const toggle = worker.status === 'revoked' ? null : () => setExpanded((open) => !open);
  const provision = useProvision({ op: 'provision', workerId: worker.id, tools: missingBaseTools(worker.capabilities) }, worker.provisioning, onState);
  const reprobe = () => {
    setProbing(true);
    setProbeError(null);
    void socket.call('global.workers', { op: 'reprobe', workerId: worker.id })
      .then(onState, (error: unknown) => setProbeError(`Re-probe failed: ${messageOf(error)}`))
      .finally(() => setProbing(false));
  };
  return (
    <li aria-label={worker.name} className="flex min-w-0 flex-col rounded-lg border border-edge bg-card">
      <Headline name={worker.name} icon="server" status={statusOf(worker)} facts={headlineOf(worker)} expanded={expanded} onToggle={toggle} />
      <WorkerUpdate worker={worker} serverVersion={serverVersion} onState={onState} />
      {expanded && worker.status !== 'revoked' && (
        <div className="flex min-w-0 flex-col gap-3 border-t border-hairline px-3.5 py-3">
          <Capabilities capabilities={worker.capabilities} hideCopilot />
          <MachineLabels labels={worker.labels} onSave={(labels) => onChange({ op: 'setLabels', workerId: worker.id, labels })} />
          <InstallMissing offered={canProvision(worker)} provision={provision} />
          <WorkerAiTools worker={worker} availableVersions={availableVersions} provisioning={provision.busy} onState={onState} />
          <ButtonGroup>
            {worker.status === 'online' && (
              <>
                <Button size="sm" variant="ghost" icon="refresh-cw" loading={probing} onClick={reprobe}>Re-probe</Button>
                <Button size="sm" variant="ghost" icon="scroll-text" onClick={() => setLogsOpen(true)}>Logs</Button>
              </>
            )}
            <Button size="sm" variant="ghost" icon={worker.paused ? 'play' : 'pause'} onClick={() => onChange({ op: 'setPaused', workerId: worker.id, paused: !worker.paused })}>
              {worker.paused ? 'Resume' : 'Pause'}
            </Button>
            <Button size="sm" variant="danger" onClick={() => setRevoking(true)}>Revoke</Button>
          </ButtonGroup>
          {probeError !== null && <p role="alert" className="small wrap-anywhere text-destructive">{probeError}</p>}
        </div>
      )}
      {logsOpen && <WorkerLogs workerId={worker.id} name={worker.name} onClose={() => setLogsOpen(false)} />}
      <ConfirmModal
        open={revoking}
        title={`Revoke ${worker.name}?`}
        message="It is cut off at once. To use the machine again you pair it again."
        action="Revoke worker"
        onConfirm={() => { setRevoking(false); onChange({ op: 'revoke', workerId: worker.id }); }}
        onCancel={() => setRevoking(false)}
      />
    </li>
  );
}

/** The owner's own labels for a machine, which a project's `requires` is matched against; each add or remove saves the whole list. */
function MachineLabels({ labels, onSave }: { readonly labels: readonly string[]; readonly onSave: (labels: string[]) => void }) {
  const [draft, setDraft] = useState('');
  const add = (): void => {
    const label = draft.trim().toLowerCase();
    if (label === '') return;
    setDraft('');
    if (!labels.includes(label)) onSave([...labels, label]);
  };
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className="small text-muted-foreground">Machine labels</span>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {labels.map((label) => <Chip key={label} onRemove={() => onSave(labels.filter((each) => each !== label))} removeLabel={`Remove label ${label}`}>{label}</Chip>)}
        <form className="flex min-w-0 items-center gap-1.5" onSubmit={(event) => { event.preventDefault(); add(); }}>
          <Input aria-label="New machine label" maxLength={64} placeholder="e.g. xcode-16" className="w-40 max-md:text-base" value={draft} onChange={(event) => setDraft(event.target.value)} />
          <Button size="sm" variant="ghost" icon="plus" type="submit" disabled={draft.trim() === ''}>Add label</Button>
        </form>
      </div>
    </div>
  );
}

const AI_TOOL_NAMES: ReadonlySet<string> = new Set(WORKER_RUNNABLE_AI_TOOLS);
/** Languages a machine may simply not need: shown only once installed, so a healthy machine carries no noisy failures. */
const OPTIONAL_TOOLS: ReadonlySet<string> = new Set(['python3', 'cargo', 'openscad']);
/** The main host cannot draw a page, so its WebGL probe reports this instead of a result (see NOT_DRAWN in the server's local-host). */
const isUnchecked = (probe: { readonly ready: boolean; readonly problem?: string | undefined }): boolean => !probe.ready && probe.problem?.startsWith('not checked') === true;

/** The machine's own tools (Claude, Codex and Gemini have rows below; Copilot has none, so the main host's strip keeps it); hovering one that is not ready says why. */
function Capabilities({ capabilities, hideCopilot = false }: { readonly capabilities: Worker['capabilities']; readonly hideCopilot?: boolean }) {
  if (capabilities === null) return <span className="small text-muted-foreground">Capabilities appear once the machine connects.</span>;
  const { tools, browser, webgl } = capabilities;
  const probes = [
    ...tools.filter((tool) => !AI_TOOL_NAMES.has(tool.name) && !(hideCopilot && tool.name === 'copilot') && (tool.ready || !OPTIONAL_TOOLS.has(tool.name))),
    { name: 'browser', version: undefined, ...browser },
    ...(isUnchecked(webgl) ? [] : [{ name: 'webgl', version: undefined, ...webgl }]),
  ];
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className="small text-muted-foreground">Tools</span>
      <div className="flex min-w-0 flex-wrap gap-1.5">
        {probes.map((probe) => {
          const wrong = readinessLabel(probe);
          return (
            <span key={probe.name} title={probe.ready ? undefined : probe.problem} className={cn('inline-flex h-6 max-w-full items-center gap-1.5 rounded-sm border px-2 text-xs', probe.ready ? 'border-hairline bg-secondary' : 'border-destructive/30 bg-destructive/5')}>
              <StatusIcon tone={probe.ready ? 'completed' : 'failed'} size={14} />
              <span className="truncate font-medium">{toolLabel(probe.name)}{wrong === null ? '' : ` · ${wrong}`}</span>
              {probe.version !== undefined && <span className="text-muted-foreground tabular-nums">{probe.version}</span>}
            </span>
          );
        })}
      </div>
    </div>
  );
}

/** What the retired Host tab showed: how long the server has run, its awake engines and the disk left. */
function HostStats({ host: { uptimeMs, activeEngines, totalEngines, disk } }: { readonly host: NonNullable<State['localHost']> }) {
  const stats = [
    uptimeMs === undefined ? null : ['Uptime', duration(uptimeMs)],
    activeEngines === undefined ? null : ['Active engines', totalEngines === undefined ? `${activeEngines}` : `${activeEngines} / ${totalEngines}`],
    disk === undefined ? null : ['Free disk', `${formatBytes(disk.freeBytes)} of ${formatBytes(disk.totalBytes)}`],
  ].filter((stat): stat is [string, string] => stat !== null);
  if (stats.length === 0) return null;
  return (
    <dl aria-label="Host stats" className="small flex min-w-0 flex-wrap gap-x-6 gap-y-1 tabular-nums">
      {stats.map(([label, value]) => (
        <div key={label} className="flex gap-1.5"><dt className="text-muted-foreground">{label}</dt><dd>{value}</dd></div>
      ))}
    </dl>
  );
}

/** This computer, as a machine that runs Relay work: the same card as a remote worker, minus pairing, pausing and revoking. */
function LocalCard({ host, onChange, onState }: { readonly host: NonNullable<State['localHost']>; readonly onChange: (change: Change) => void; readonly onState: (state: State) => void }) {
  const [expanded, setExpanded] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const socket = useTransport();
  const subscriptions = useLastReady(useView({ name: 'subscriptions' }))?.subscriptions ?? [];
  const provision = useProvision({ op: 'provisionLocal', tools: missingBaseTools(host.capabilities) }, host.provisioning, onState);
  const reprobe = () => {
    setProbing(true);
    setProbeError(null);
    void socket.call('global.workers', { op: 'reprobeLocal' })
      .then(onState, (error: unknown) => setProbeError(`Re-probe failed: ${messageOf(error)}`))
      .finally(() => setProbing(false));
  };
  const facts = [`${host.running} / ${host.slots} ${jobsOf(host.slots)}`, ...loadFacts(host.telemetry), ...hardwareFacts(host.capabilities)];
  return (
    <li aria-label={host.name} className="flex min-w-0 flex-col rounded-lg border border-edge bg-card">
      <Headline name={host.name} tag="Main" icon="monitor" status={null} facts={facts} expanded={expanded} onToggle={() => setExpanded((open) => !open)} />
      {expanded && (
        <div className="flex min-w-0 flex-col gap-3 border-t border-hairline px-3.5 py-3">
          <HostStats host={host} />
          <Capabilities capabilities={host.capabilities} />
          <MachineLabels labels={host.labels} onSave={(labels) => onChange({ op: 'setLabels', labels })} />
          <InstallMissing offered={missingBaseTools(host.capabilities).length > 0} provision={provision} />
          {host.capabilities !== null && <LocalAiTools capabilities={host.capabilities} subscriptions={subscriptions} onState={onState} />}
          <ButtonGroup>
            <Button size="sm" variant="ghost" icon="refresh-cw" loading={probing} onClick={reprobe}>Re-probe</Button>
          </ButtonGroup>
          {probeError !== null && <p role="alert" className="small wrap-anywhere text-destructive">{probeError}</p>}
        </div>
      )}
    </li>
  );
}
