import { toolLabel, type RpcInput } from '@relay-v3/contract';
import { useState } from 'react';
import { messageOf } from '../../transport/error';
import { useTransport } from '../../transport/react';
import { Button } from '../relay/Button';
import { Callout } from '../relay/Extras';
import { SectionLabel } from './SectionLabel';
import { canUpdate, type Machine, type State } from './model';

/** Has the worker install everything it is missing, keeping why any of it failed. */
export function useProvision(input: RpcInput<'global.workers'>, provisioning: boolean, onState: (state: State) => void) {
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
  return { busy: asking || provisioning, errors, run };
}

/** One click for everything missing, with its progress and whatever could not be installed. */
export function InstallMissing({ offered, provision }: { readonly offered: boolean; readonly provision: ReturnType<typeof useProvision> }) {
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

/** Scans a machine's tools again, keeping why that failed. */
export function useReprobe(input: RpcInput<'global.workers'>, onState: (state: State) => void) {
  const socket = useTransport();
  const [probing, setProbing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (): void => {
    setProbing(true);
    setError(null);
    void socket.call('global.workers', input)
      .then(onState, (failure: unknown) => setError(`Could not check tools again: ${messageOf(failure)}`))
      .finally(() => setProbing(false));
  };
  return { probing, error, run };
}

/** The Update call-out of a worker behind the server, with why an update failed. */
export function UpdateCallout({ machine, serverVersion, onState }: { readonly machine: Machine; readonly serverVersion: string; readonly onState: (state: State) => void }) {
  const socket = useTransport();
  const [updating, setUpdating] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const update = () => {
    if (machine.workerId === null) return;
    setUpdating(true);
    setUpdateError(null);
    void socket.call('global.workers', { op: 'update', workerId: machine.workerId })
      .then((state) => {
        onState(state);
        if (state.updateResult?.ok === false) setUpdateError(`Update failed: ${state.updateResult.error ?? 'the worker gave no reason'}`);
      }, (error: unknown) => setUpdateError(`Update failed: ${messageOf(error)}`))
      .finally(() => setUpdating(false));
  };
  const updatable = canUpdate(machine, serverVersion);
  if (!updatable && updateError === null) return null;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {updatable && (
        <Callout
          tone="attention"
          icon="download"
          title={`Update to v${serverVersion.replace(/^v/, '')}`}
          description={`It runs v${(machine.capabilities?.version ?? '').replace(/^v/, '')} now and updates by itself once its current jobs finish.`}
          actions={<Button size="sm" icon="download" loading={updating} onClick={update}>Update</Button>}
        />
      )}
      {updateError !== null && <p role="alert" className="small wrap-anywhere text-destructive">{updateError}</p>}
    </div>
  );
}

/**
 * What a Linux machine (this computer or a worker) still has of administrator rights, shown only while it has any; a
 * worker left with Relay's old permanent rule gets a one-click removal, anything else is changed on the machine itself.
 */
export function AdminRights({ machine, onState }: { readonly machine: Machine; readonly onState: (state: State) => void }) {
  const socket = useTransport();
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const admin = machine.capabilities?.admin;
  if (admin !== 'relay_rule' && admin !== 'other') return null;
  const { workerId } = machine;
  const remove = (id: NonNullable<Machine['workerId']>): void => {
    setRemoving(true);
    setError(null);
    void socket.call('global.workers', { op: 'dropAdmin', workerId: id })
      .then((state) => {
        onState(state);
        if (state.adminResult?.ok === false) setError(`Could not remove admin rights: ${state.adminResult.error ?? 'the worker gave no reason'}`);
      }, (failure: unknown) => setError(`Could not remove admin rights: ${messageOf(failure)}`))
      .finally(() => setRemoving(false));
  };
  return (
    <section aria-label="Admin rights" className="flex min-w-0 flex-col gap-2">
      <SectionLabel>Admin rights</SectionLabel>
      {admin === 'relay_rule' ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <p className="small min-w-0 text-muted-foreground">
            An older Relay setup left this machine with permanent administrator rights. Jobs do not need them{workerId === null ? ', and they can be removed on the machine itself.' : '.'}
          </p>
          {workerId !== null && <Button size="sm" variant="danger" loading={removing} onClick={() => remove(workerId)}>Remove admin rights</Button>}
        </div>
      ) : (
        <p className="small text-muted-foreground">This machine has administrator rights from its own setup, not Relay’s. To remove them, change them on the machine itself.</p>
      )}
      {error !== null && <p role="alert" className="small wrap-anywhere text-destructive">{error}</p>}
    </section>
  );
}
