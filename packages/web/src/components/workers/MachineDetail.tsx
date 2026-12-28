import { platformLabel } from '@relay-v3/contract';
import { useState } from 'react';
import { useLastReady, useView } from '../../transport/react';
import { ConfirmModal } from '../../ui/modal';
import { WorkerLogs } from '../WorkerLogs';
import { LocalAiTools, WorkerAiTools } from '../WorkerSignIn';
import { ago } from '../work-index';
import { Button, ButtonGroup } from '../relay/Button';
import { Callout, Chip } from '../relay/Extras';
import { StatusIcon } from '../relay/Status';
import { AdminRights, InstallMissing, UpdateCallout, useProvision, useReprobe } from './machine-actions';
import { BaseTools, MachineLabels, SafetyBox } from './MachineTools';
import { LoadCard, RunningNow, SavedProjectTools } from './MachineWork';
import { missingBaseTools, type Change, type IgnoredTools, type Machine, type State } from './model';
import { SectionLabel } from './SectionLabel';

interface DetailProps {
  readonly machine: Machine;
  readonly state: State;
  readonly onChange: (change: Change) => void;
  readonly onState: (state: State) => void;
}

/** The facts under the name: what it is, where it is and which Relay it runs. */
function factsOf({ capabilities, address }: Machine): string[] {
  if (!capabilities) return address === null ? [] : [address];
  const version = capabilities.version;
  return [platformLabel(capabilities.os, capabilities.arch), ...(address === null ? [] : [address]), ...(version ? [`Relay ${version.startsWith('v') ? version : `v${version}`}`] : [])];
}

/** Everything about one machine: its banner, live work, load, AI accounts, tools, saved project tools, labels and actions. */
export function MachineDetail({ machine, state, onChange, onState }: DetailProps) {
  return (
    <div aria-label={machine.name} role="region" className="flex min-w-0 flex-col gap-5">
      <MachineHeader machine={machine} onChange={onChange} onState={onState} />
      <Banners machine={machine} state={state} onChange={onChange} onState={onState} />
      {machine.revoked ? <p className="small text-muted-foreground">This machine was revoked. To use it again, add it again.</p> : <MachineBody machine={machine} state={state} onChange={onChange} onState={onState} />}
    </div>
  );
}

/** The name, status and facts, then the actions. */
function MachineHeader({ machine, onChange, onState }: Omit<DetailProps, 'state'>) {
  return (
    <header className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
        <h2 className="title m-0 min-w-0 wrap-anywhere">{machine.name}</h2>
        {machine.main && <Chip>Main</Chip>}
        <span className="small inline-flex items-center gap-1.5 whitespace-nowrap text-muted-foreground"><StatusIcon tone={machine.status.tone} size={14} />{machine.status.label}</span>
      </div>
      <div className="small flex min-w-0 flex-wrap gap-x-4 gap-y-0.5 tabular-nums text-muted-foreground">{factsOf(machine).map((fact) => <span key={fact}>{fact}</span>)}</div>
      {!machine.revoked && <MachineActions machine={machine} onChange={onChange} onState={onState} />}
    </header>
  );
}

/** Check tools again, Logs, Pause or Resume and Revoke; the last two are for remote workers only. */
function MachineActions({ machine, onChange, onState }: Omit<DetailProps, 'state'>) {
  const [revoking, setRevoking] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const { worker } = machine;
  const reprobe = useReprobe(worker ? { op: 'reprobe', workerId: worker.id } : { op: 'reprobeLocal' }, onState);
  return (
    <>
      <ButtonGroup>
        {machine.online && <Button size="sm" variant="ghost" icon="refresh-cw" loading={reprobe.probing} onClick={reprobe.run}>Check tools again</Button>}
        {worker !== null && machine.online && <Button size="sm" variant="ghost" icon="scroll-text" onClick={() => setLogsOpen(true)}>Logs</Button>}
        {worker !== null && (
          <>
            <Button size="sm" variant="ghost" icon={machine.paused ? 'play' : 'pause'} onClick={() => onChange({ op: 'setPaused', workerId: worker.id, paused: !machine.paused })}>{machine.paused ? 'Resume' : 'Pause'}</Button>
            <Button size="sm" variant="danger" onClick={() => setRevoking(true)}>Revoke access…</Button>
          </>
        )}
      </ButtonGroup>
      {reprobe.error !== null && <p role="alert" className="small wrap-anywhere text-destructive">{reprobe.error}</p>}
      {logsOpen && worker !== null && <WorkerLogs workerId={worker.id} name={machine.name} onClose={() => setLogsOpen(false)} />}
      {worker !== null && (
        <ConfirmModal
          open={revoking}
          title={`Revoke ${machine.name}?`}
          message="It is cut off at once. To use the machine again, you add it again."
          action="Revoke access"
          onConfirm={() => { setRevoking(false); onChange({ op: 'revoke', workerId: worker.id }); }}
          onCancel={() => setRevoking(false)}
        />
      )}
    </>
  );
}

function MachineBody({ machine, state, onChange, onState }: DetailProps) {
  const { worker } = machine;
  const provision = useProvision(worker ? { op: 'provision', workerId: worker.id, tools: missingBaseTools(machine.capabilities) } : { op: 'provisionLocal', tools: missingBaseTools(machine.capabilities) }, machine.provisioning, onState);
  const setIgnored = (tools: IgnoredTools) => onChange({ op: 'setIgnoredTools', ...(worker && { workerId: worker.id }), tools });
  const subscriptions = useLastReady(useView({ name: 'subscriptions' }))?.subscriptions ?? [];
  const missing = missingBaseTools(machine.capabilities).length > 0;
  return (
    <>
      <RunningNow machine={machine} />
      <LoadCard machine={machine} />
      <section aria-label="AI accounts" className="flex min-w-0 flex-col">
        <SectionLabel>AI accounts on this machine</SectionLabel>
        {machine.capabilities === null ? <p className="small text-muted-foreground">Accounts appear once the machine connects.</p> : worker !== null ? (
          <WorkerAiTools worker={worker} availableVersions={state.availableVersions} provisioning={provision.busy} onState={onState} onIgnoredChange={setIgnored} />
        ) : (
          <LocalAiTools capabilities={machine.capabilities} subscriptions={subscriptions} ignoredTools={machine.ignoredTools} machine={machine.name} onState={onState} onIgnoredChange={setIgnored} />
        )}
      </section>
      <section aria-label="Tools" className="flex min-w-0 flex-col gap-3">
        <BaseTools capabilities={machine.capabilities} />
        <InstallMissing offered={missing && (machine.main || (machine.online && machine.capabilities?.provision === true))} provision={provision} />
      </section>
      <SafetyBox capabilities={machine.capabilities} />
      <AdminRights machine={machine} onState={onState} />
      <SavedProjectTools envs={machine.cachedEnvs} />
      <MachineLabels labels={machine.labels} onSave={(labels) => onChange({ op: 'setLabels', ...(worker && { workerId: worker.id }), labels })} />
    </>
  );
}

/** The one thing that needs the owner on this machine, said plainly with what to do about it. */
function Banners({ machine, state, onChange, onState }: DetailProps) {
  const { worker } = machine;
  return (
    <>
      <UpdateCallout machine={machine} serverVersion={state.serverVersion} onState={onState} />
      {machine.status.label === 'Needs sign-in' && (
        <Callout tone="attention" icon="key-round" title="Sign in to an AI account to start work here" description="Until then this machine can run checks, but not builds or reviews. Or choose Leave signed out below if that is on purpose." />
      )}
      {machine.overruledSlices > 0 && worker !== null && !machine.revoked && (
        <Callout
          tone="attention"
          icon="triangle-alert"
          title="Checks on this machine can’t be trusted right now"
          description={`${machine.overruledSlices} ${machine.overruledSlices === 1 ? 'change' : 'changes'} had a failing check here that you overruled. Pause it to keep new work away while you look.`}
          actions={!machine.paused ? <Button size="sm" icon="pause" onClick={() => onChange({ op: 'setPaused', workerId: worker.id, paused: true })}>Pause machine</Button> : undefined}
        />
      )}
      {!machine.online && !machine.revoked && (
        <Callout tone="attention" icon="triangle-alert" title="Relay can’t reach this machine" description={`${machine.lastSeenAt === null ? 'It has never connected.' : `Last seen ${ago(machine.lastSeenAt)}.`} Check that it is switched on and online. Relay reconnects by itself.`} />
      )}
    </>
  );
}
