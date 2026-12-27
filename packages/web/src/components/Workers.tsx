import type { RpcInput, RpcOutput } from '@relay-v3/contract';
import { useCallback, useEffect, useState } from 'react';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { ConfirmModal } from '../ui/modal';
import { PairWorker } from './PairWorker';
import { WorkerLogs } from './WorkerLogs';
import { Button, ButtonGroup } from './relay/Button';
import { Chip, Skeleton } from './relay/Extras';
import { Input, Select, Switch } from './relay/Form';
import { EmptyState, FlatGroup } from './relay/Panel';
import { StatusIcon, type StatusTone } from './relay/Status';
import { useDraft } from './SettingsPanel';
import { WorkerAiTools } from './WorkerSignIn';
import { ago } from './work-index';

type State = RpcOutput<'global.workers'>;
type Worker = State['workers'][number];
type Routing = State['projects'][number];
type Change = Extract<RpcInput<'global.workers'>, { op: 'setProjectRouting' | 'authorize' | 'revoke' }>;
interface Project {
  readonly id: string;
  readonly title: string;
}

/** How long after one reading the next is asked for, while the panel is shown: load and status change on their own. */
const POLL_MS = 5000;
/** The same while an SSH setup runs, so its steps keep up. */
const SETUP_POLL_MS = 1000;
const PROJECTS_VIEW = { name: 'projects' } as const;
const MODES = [
  { value: 'local', label: 'This computer' },
  { value: 'prefer_remote', label: 'Prefer workers' },
  { value: 'remote_only', label: 'Workers only' },
] as const;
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

/** Server Settings' remote worker machines: add, watch, choose which projects each may work for, and revoke. */
export function Workers() {
  const { state, loadError, failure, change, refresh, show } = useWorkers();
  const views = useLastReady(useView(PROJECTS_VIEW))?.projects;
  const titles = new Map(views?.map((project) => [project.projectId, project.summary.title]));
  const projects = state?.projects.map(({ projectId }) => ({ id: projectId, title: titles.get(projectId) || projectId })) ?? [];
  /** Counts openings, so each starts with an empty form and no old code. */
  const [pairing, setPairing] = useState({ open: false, round: 0 });
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <FlatGroup
        label="Worker machines"
        count={state?.workers.length}
        actions={<Button size="sm" icon="plus" disabled={state === null} onClick={() => setPairing(({ round }) => ({ open: true, round: round + 1 }))}>Add worker</Button>}
      >
        {failure !== null && <p role="alert" className="small py-2 text-destructive max-md:px-4">{failure}</p>}
        {state !== null && loadError !== null && <p role="alert" className="small py-2 text-destructive max-md:px-4">Could not refresh: {loadError}</p>}
        <WorkerList state={state} loadError={loadError} projects={projects} onRetry={() => void refresh()} onChange={change} onState={show} />
      </FlatGroup>
      {state !== null && state.workers.some((worker) => worker.status !== 'revoked') && (
        <FlatGroup label="Where work runs">
          <div className="flex min-w-0 flex-col divide-y divide-hairline max-md:px-4">
            {state.projects.map((routing, index) => (
              <RoutingRow key={routing.projectId} routing={routing} title={projects[index]?.title ?? routing.projectId} onChange={change} />
            ))}
          </div>
        </FlatGroup>
      )}
      <PairWorker key={pairing.round} open={pairing.open} onClose={() => setPairing((current) => ({ ...current, open: false }))} state={state} onState={show} />
    </div>
  );
}

function WorkerList({ state, loadError, projects, onRetry, onChange, onState }: {
  readonly state: State | null; readonly loadError: string | null; readonly projects: readonly Project[];
  readonly onRetry: () => void; readonly onChange: (change: Change) => void; readonly onState: (state: State) => void;
}) {
  if (state === null) {
    if (loadError === null) return <div aria-busy="true" className="max-md:px-4"><Skeleton className="h-24 w-full rounded-lg" /></div>;
    return <EmptyState tone="error" size="panel" icon="circle-alert" title="Couldn't read workers" description={loadError} action={<Button size="sm" icon="refresh-cw" onClick={onRetry}>Retry</Button>} />;
  }
  if (state.workers.length === 0) return <EmptyState size="panel" icon="server" description="No worker machines yet. Add a Linux or macOS machine to run builds and checks on it." />;
  return (
    <ul aria-label="Workers" className="flex min-w-0 flex-col gap-3 max-md:px-4">
      {state.workers.map((worker) => <WorkerCard key={worker.id} worker={worker} projects={projects} onChange={onChange} onState={onState} />)}
    </ul>
  );
}

function summaryOf(worker: Worker): string {
  const seen = worker.lastSeenAt === null ? 'Never connected' : `Last seen ${ago(worker.lastSeenAt)}`;
  if (worker.status !== 'online') return seen;
  return `Running ${worker.running} of ${worker.slots} ${worker.slots === 1 ? 'job' : 'jobs'}`;
}

function WorkerCard({ worker, projects, onChange, onState }: {
  readonly worker: Worker; readonly projects: readonly Project[]; readonly onChange: (change: Change) => void; readonly onState: (state: State) => void;
}) {
  const [revoking, setRevoking] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const socket = useTransport();
  const reprobe = () => {
    setProbing(true);
    setProbeError(null);
    void socket.call('global.workers', { op: 'reprobe', workerId: worker.id })
      .then(onState, (error: unknown) => setProbeError(`Re-probe failed: ${messageOf(error)}`))
      .finally(() => setProbing(false));
  };
  const status = STATUS[worker.status];
  const revoked = worker.status === 'revoked';
  return (
    <li aria-label={worker.name} className="flex min-w-0 flex-col gap-3 rounded-lg border border-edge bg-card px-3.5 py-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-1 basis-40 flex-col">
          <span className="label truncate">{worker.name}</span>
          <span className="small inline-flex flex-wrap items-center gap-1.5 tabular-nums text-muted-foreground">
            <StatusIcon tone={status.tone} size={14} />
            {status.label}
            {!revoked && <> · {summaryOf(worker)}</>}
          </span>
        </div>
        {!revoked && (
          <ButtonGroup>
            {worker.status === 'online' && (
              <>
                <Button size="sm" variant="ghost" icon="refresh-cw" loading={probing} onClick={reprobe}>Re-probe</Button>
                <Button size="sm" variant="ghost" icon="scroll-text" onClick={() => setLogsOpen(true)}>Logs</Button>
              </>
            )}
            <Button size="sm" variant="danger" onClick={() => setRevoking(true)}>Revoke</Button>
          </ButtonGroup>
        )}
      </div>
      {probeError !== null && <p role="alert" className="small wrap-anywhere text-destructive">{probeError}</p>}
      {logsOpen && <WorkerLogs workerId={worker.id} name={worker.name} onClose={() => setLogsOpen(false)} />}
      {!revoked && <Capabilities capabilities={worker.capabilities} />}
      {!revoked && <WorkerAiTools worker={worker} onState={onState} />}
      {!revoked && projects.length > 0 && (
        <div className="flex min-w-0 flex-col border-t border-hairline pt-1">
          {projects.map((project) => (
            <div key={project.id} className="flex min-h-11 min-w-0 items-center gap-3 md:min-h-8">
              <span className="small min-w-0 flex-1 truncate">{project.title}</span>
              <Switch
                aria-label={`Let ${worker.name} work for ${project.title}`}
                checked={worker.projectIds.includes(project.id)}
                onCheckedChange={(allowed) => onChange({ op: 'authorize', workerId: worker.id, projectId: project.id, allowed })}
              />
            </div>
          ))}
        </div>
      )}
      <ConfirmModal
        open={revoking}
        title={`Revoke ${worker.name}?`}
        message="It is cut off at once and loses its project access. To use the machine again you pair it again."
        action="Revoke worker"
        onConfirm={() => { setRevoking(false); onChange({ op: 'revoke', workerId: worker.id }); }}
        onCancel={() => setRevoking(false)}
      />
    </li>
  );
}

/** What the worker found on its own machine; what failed its probe says why. */
function Capabilities({ capabilities }: { readonly capabilities: Worker['capabilities'] }) {
  if (capabilities === null) return <span className="small text-muted-foreground">Capabilities appear once the machine connects.</span>;
  const { os, arch, cpuCores, memoryMb, tools, browser, webgl } = capabilities;
  const probes = [...tools, { name: 'browser', version: undefined, ...browser }, { name: 'webgl', version: undefined, ...webgl }];
  const failed = probes.filter((probe) => !probe.ready && probe.problem !== undefined);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <span className="small tabular-nums text-muted-foreground">{os} {arch} · {cpuCores} cores · {Math.round(memoryMb / 1024)} GB memory</span>
      <div className="flex min-w-0 flex-wrap gap-1.5">
        {probes.map((probe) => (
          <Chip key={probe.name} icon={probe.ready ? 'check' : 'x'}>
            {probe.name}{probe.version === undefined ? '' : ` ${probe.version}`}{probe.ready ? '' : ' (not ready)'}
          </Chip>
        ))}
      </div>
      {failed.map((probe) => <span key={probe.name} className="small wrap-anywhere text-muted-foreground">{probe.name}: {probe.problem}</span>)}
    </div>
  );
}

const needsOf = (text: string): string[] => [...new Set(text.toLowerCase().split(/[\s,]+/).filter((need) => need !== ''))];

function RoutingRow({ routing, title, onChange }: { readonly routing: Routing; readonly title: string; readonly onChange: (change: Change) => void }) {
  const saved = routing.needs.join(', ');
  const [draft, setDraft] = useDraft(saved);
  const save = (mode: Routing['mode'], needs: readonly string[]) => onChange({ op: 'setProjectRouting', projectId: routing.projectId, mode, needs: [...needs] });
  const commit = () => {
    const needs = needsOf(draft);
    if (needs.join(', ') !== saved) save(routing.mode, needs);
  };
  return (
    <div className="flex min-w-0 flex-col gap-2 py-3 md:flex-row md:items-center md:gap-3 md:py-2">
      <span className="label min-w-0 flex-1 truncate">{title}</span>
      {routing.mode !== 'local' && (
        <Input
          code
          aria-label={`What ${title} needs on a worker`}
          placeholder="Needs, e.g. git, browser"
          className="w-full max-md:text-base md:w-56"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => { if (event.key === 'Enter') commit(); }}
        />
      )}
      <Select
        aria-label={`Where ${title} runs`}
        className="w-full md:w-44"
        value={routing.mode}
        options={MODES}
        onValueChange={(mode) => save(mode as Routing['mode'], routing.needs)}
      />
    </div>
  );
}
