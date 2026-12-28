import { useMemo, useState, type ReactNode } from 'react';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { PairWorker } from './PairWorker';
import { Button, ButtonGroup } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { EmptyState, FlatGroup } from './relay/Panel';
import { MasterDetail } from './relay/Templates';
import { FleetHeader } from './workers/FleetHeader';
import { MachineDetail } from './workers/MachineDetail';
import { MachineRail } from './workers/MachineRail';
import { canUpdate, fleetOf, machinesOf, type Change, type State } from './workers/model';
import { useWorkers } from './workers/useWorkers';

/** This computer and the remote worker machines as one fleet: a summary on top, the machines beside the chosen one in full. */
export function Workers() {
  const { state, loadError, failure, change, refresh, show } = useWorkers();
  /** Counts openings, so each starts with an empty form and no old code. */
  const [pairing, setPairing] = useState({ open: false, round: 0 });
  const addButton = <Button size="sm" icon="plus" disabled={state === null} onClick={() => setPairing(({ round }) => ({ open: true, round: round + 1 }))}>Add worker</Button>;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {failure !== null && <p role="alert" className="small px-4 py-2 text-destructive md:px-6">{failure}</p>}
      {state !== null && loadError !== null && <p role="alert" className="small px-4 py-2 text-destructive md:px-6">Could not refresh: {loadError}</p>}
      {state === null ? <Loading error={loadError} onRetry={() => void refresh()} /> : <Fleet state={state} addButton={addButton} onChange={change} onState={show} />}
      <PairWorker key={pairing.round} open={pairing.open} onClose={() => setPairing((current) => ({ ...current, open: false }))} state={state} onState={show} />
    </div>
  );
}

function Fleet({ state, addButton, onChange, onState }: { readonly state: State; readonly addButton: ReactNode; readonly onChange: (change: Change) => void; readonly onState: (state: State) => void }) {
  const [chosen, setChosen] = useState<string | null>(null);
  const [opened, setOpened] = useState(false);
  const phone = useMediaQuery(BELOW_MD);
  const machines = useMemo(() => machinesOf(state), [state]);
  const fleet = useMemo(() => fleetOf(machines, state.serverVersion), [state.serverVersion, machines]);
  const updatable = useMemo(() => new Set(machines.filter((machine) => canUpdate(machine, state.serverVersion)).map((machine) => machine.key)), [state.serverVersion, machines]);
  const selected = machines.find((machine) => machine.key === chosen) ?? machines[0] ?? null;
  const select = (key: string) => { setChosen(key); setOpened(true); };
  const detailOpen = phone && opened && selected !== null;
  return (
    <>
      {state.requests.length > 0 && <JoinRequests requests={state.requests} onChange={onChange} />}
      {!detailOpen && machines.length > 0 && <FleetHeader fleet={fleet} machines={machines} onAttention={({ key }) => select(key)} />}
      {selected === null ? (
        <EmptyState size="panel" icon="server" description="No worker machines yet. Add a Linux or macOS machine to run builds and checks on it." action={addButton} />
      ) : (
        <MasterDetail
          phoneDetail={{ open: detailOpen, backLabel: 'Machines', onBack: () => setOpened(false) }}
          railHeader={<div className="flex items-center gap-2"><span className="relay-overline text-muted-foreground">Machines</span><span className="text-xs tabular-nums text-muted-foreground">{machines.length}</span><span className="flex-1" />{addButton}</div>}
          rail={<MachineRail machines={machines} selectedKey={selected.key} updatable={updatable} onSelect={select} />}
        >
          <MachineDetail key={selected.key} machine={selected} state={state} onChange={onChange} onState={onState} />
        </MasterDetail>
      )}
    </>
  );
}

function Loading({ error, onRetry }: { readonly error: string | null; readonly onRetry: () => void }) {
  if (error === null) return <div aria-busy="true" className="flex flex-col gap-3 p-4 md:p-6"><Skeleton className="h-10 w-full rounded-lg" /><Skeleton className="h-40 w-full rounded-lg" /></div>;
  return <EmptyState tone="error" size="panel" icon="circle-alert" title="Couldn’t load your machines" description={error} action={<Button size="sm" icon="refresh-cw" onClick={onRetry}>Try again</Button>} />;
}

/** Machines waiting for the owner; the check code is compared with the one the machine shows. */
function JoinRequests({ requests, onChange }: { readonly requests: State['requests']; readonly onChange: (change: Change) => void }) {
  return (
    <FlatGroup label="Waiting to join" count={requests.length} className="shrink-0 px-4 md:px-6">
      <ul aria-label="Waiting to join" className="mt-2 flex min-w-0 flex-col gap-2 pb-2">
        {requests.map((request) => (
          <li key={request.requestId} className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg border border-warning/35 bg-card px-3.5 py-2.5">
            <div className="flex min-w-0 flex-1 basis-40 flex-col">
              <span className="label truncate">{request.name}</span>
              <span className="small text-muted-foreground">Wants to join. Approve it only if it shows this code: <code className="tabular-nums">{request.checkCode}</code></span>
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
